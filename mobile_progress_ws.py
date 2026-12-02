"""Progress delivery for CueForge's foreground socket and Live Activity relay.

The node's own asyncio loop watches comfy_execution.progress's registry
in-process (a dict read, not a network call) and pushes a message to connected
clients the instant the value changes, so delivery latency is bounded by the
tick interval below rather than a client-chosen poll interval.

Connected apps still receive the low-latency WebSocket stream. Independently,
when at least one native app is paired, the same watcher combines execution
progress with ComfyUI's authoritative queue and publishes coalesced ActivityKit
snapshots through the relay. That second path keeps working after iOS suspends
the app and, critically, emits `done` when running and pending are both empty.
"""
import asyncio
from collections import deque
import json
import logging
import os
import time

from aiohttp import web, WSMsgType
from json_cache_io import atomic_write_json
import mobile_common as _mobile_common
import mobile_viewer_scope as _viewer_scope

try:
    import mobile_app_push as _mobile_app_push
except Exception:  # pragma: no cover - unavailable only outside the node
    _mobile_app_push = None

try:
    import mobile_push_prefs as _mobile_push_prefs
except Exception:  # pragma: no cover - unavailable only outside the node
    _mobile_push_prefs = None

try:
    import mobile_queue_metadata as _mobile_queue_metadata
except Exception:  # pragma: no cover - labels are optional
    _mobile_queue_metadata = None

logger = logging.getLogger(__name__)

# Optional: absent on a single-user server, which is the common case.
try:
    import mobile_auth as _mobile_auth
except Exception:  # pragma: no cover - import guard
    _mobile_auth = None

# The viewer on a server with no accounts: everybody, indistinguishable from
# everybody else, which is what this channel assumed before it had to route.
ANONYMOUS_VIEWER = {"id": None, "admin": False, "foreign_ok": False}

# What a viewer who may not watch the running job still learns: the server is
# occupied. Shaped like an idle snapshot -- no prompt id, no progress, no node
# name -- plus the marker the queue panel uses to explain why the viewer's own
# pending items are not moving yet.
_FOREIGN_BUSY_SNAPSHOT = {
    "prompt_id": None, "value": 0, "max": 0,
    "nodes_total": 0, "nodes_done": 0, "node_name": None,
    "foreign_busy": True,
}
_IDLE_SNAPSHOT = {
    "prompt_id": None, "value": 0, "max": 0,
    "nodes_total": 0, "nodes_done": 0, "node_name": None,
}

_clients = {}
_watch_task = None
_relay_task = None
# Newest routine (replaceable) frame per recipient, {owner: (payload, t)}:
# one owner's sampler tick must never overwrite another owner's frame.
_relay_pending = {}
_relay_keyframes = deque()
_relay_last_sent_at = 0.0
_relay_last_routine_sent_at = {}
_relay_was_active = False
_relay_last_prompt_id = None
_relay_active_prompt_id = None
_relay_active_prompt_was_running = False
_relay_last_payload = None
_relay_finished_phases = {}
# Per-owner activity lifecycles on a server with accounts ({owner: lane}).
# The module-level _relay_* lifecycle above is the shared lane: the whole
# queue when there are no accounts.
_relay_owner_lanes = {}
_workflow_cache = {}
_TICK_SECONDS = 0.1

# --- Foreground socket pacing --------------------------------------------
#
# 3.2.4 pushed every connected app a snapshot the instant the sampler moved,
# which is ~10 messages/second. On a LAN that is free. Over a hole-punched or
# relayed tunnel it is not: every message needs a TCP ack back, so the stream
# is ~20 packets/second in each direction while carrying almost no data, and
# a path that cannot sustain that rate spends its time renegotiating instead
# of delivering. So the cadence is negotiable, and coalescing is
# last-writer-wins: a slowed-down client sees fewer snapshots, never staler
# ones.
#
# A client that never negotiates keeps the 3.2.4 rate, so upgrading the node
# alone changes nothing for an app already in the field. It is still covered
# by the server-side backoff below, which is the half that does not need the
# client to cooperate.
_PROTOCOL_VERSION = 1
# The watcher's own tick is the floor: nothing can be delivered faster than
# the registry is sampled.
_MIN_CLIENT_INTERVAL_S = _TICK_SECONDS
_MAX_CLIENT_INTERVAL_S = 60.0
# How far the server will slow a client down on its own, and how many
# consecutive stalled sends it takes to do it. Deliberately well short of
# _MAX_CLIENT_INTERVAL_S: this is a link that is struggling, not a client
# that asked to idle, and the Live Activity relay is already covering the
# low-frequency case.
_BACKOFF_INTERVAL_CEILING_S = 4.0
_SLOW_SENDS_BEFORE_BACKOFF = 2

_stats = {
    "connections": 0,
    "dropped": 0,
    "slow_sends": 0,
    "backoffs": 0,
}

# Routine APNs updates remain lower-frequency than the foreground socket, but
# two seconds is granular enough to show meaningful motion in a 10–20 second
# sampler. Only routine states coalesce; prompt start/completion keyframes have
# their own FIFO and can never be overwritten by a newer sampler tick.
_RELAY_COALESCE_SECONDS = 2.0
_RELAY_HEARTBEAT_SECONDS = 30.0
_RELAY_RETRY_SECONDS = 3.0
_RELAY_PUMP_TICK_SECONDS = 0.25
# APNs timestamps have one-second precision. Spacing every outbound state by a
# little more than one second makes completion → next-start ordering explicit
# even when both transitions happen in the same ComfyUI event-loop tick.
_RELAY_MIN_SEND_GAP_SECONDS = 1.1
_WORKFLOW_CACHE_SECONDS = 30.0
# The shared constant, not a re-derived path: if the cache dir ever moves,
# the workflow-label lookup must move with it rather than silently reading
# an empty file at the old location.
_QUEUE_METADATA_PATH = _mobile_common.QUEUE_METADATA_CACHE_PATH
_RELAY_STATE_VERSION = 1


class _ClientState:
    """Pacing state for one connected foreground socket."""

    __slots__ = ("interval", "negotiated", "forced", "last_sent",
                 "last_prompt_id", "pending", "slow_sends", "lock", "viewer", "resolve_user")

    def __init__(self):
        # Zero, not one tick: an un-negotiated client must be bit-for-bit
        # 3.2.4 — every change, the moment it happens. Gating it on an
        # interval equal to the tick sounds equivalent but is not, because
        # the two clocks jitter against each other and occasional changes
        # get coalesced away. Upgrading the node alone changes nothing.
        # Who is on the other end, for routing. Replaced at handshake.
        self.viewer = dict(ANONYMOUS_VIEWER)
        self.interval = 0.0
        # Distinguishes "asked for this rate" from "left at the default", so
        # server-side backoff can be reported back as advice rather than
        # silently overriding what the client requested.
        self.negotiated = False
        # Set once the server has had to slow this client down on its own.
        # Sticky for the life of the connection: it is live evidence about
        # this link, and a later re-probe must not be able to talk past it.
        self.forced = False
        self.last_sent = 0.0
        # Sentinel, not None: an idle registry reports prompt_id None, and the
        # first snapshot must count as an edge either way.
        self.last_prompt_id = _UNSET
        self.pending = None
        self.resolve_user = None
        self.slow_sends = 0
        # aiohttp does not serialise writers. Pongs are answered on the read
        # task while the watch loop may be mid-send on the same socket, and
        # interleaved frames would corrupt the stream.
        self.lock = asyncio.Lock()


_UNSET = object()


def _now():
    return asyncio.get_running_loop().time()


def _clamp_interval(value):
    """A client's requested milliseconds as seconds, or None if unusable."""
    try:
        ms = float(value)
    except (TypeError, ValueError):
        return None
    if ms != ms or ms in (float("inf"), float("-inf")):
        return None
    return min(max(ms / 1000.0, _MIN_CLIENT_INTERVAL_S), _MAX_CLIENT_INTERVAL_S)


_RELAY_STATE_FILE = "live_activity_relay_state.json"


def _legacy_relay_state_path():
    """Where a build without the push directory kept the state."""
    return os.path.join(_mobile_common.CACHE_DIR, _RELAY_STATE_FILE)


def _relay_state_path():
    # The user's push directory, where 3.4.x kept it: the extension's own
    # cache is not promised to be writable and is wiped by reinstalls.
    if _mobile_push_prefs is not None:
        try:
            return os.path.join(_mobile_push_prefs._push_dir(), _RELAY_STATE_FILE)
        except Exception:
            pass
    return _legacy_relay_state_path()


def _save_relay_state():
    """Atomically persist semantic lifecycle state and the keyframe outbox."""
    state = {
        "version": _RELAY_STATE_VERSION,
        "was_active": _relay_was_active,
        "last_prompt_id": _relay_last_prompt_id,
        "active_prompt_id": _relay_active_prompt_id,
        "active_prompt_was_running": _relay_active_prompt_was_running,
        "last_payload": _relay_last_payload,
        "finished_phases": dict(_relay_finished_phases),
        # [owner, lane] pairs rather than a dict: an owner id is not promised
        # to be a string, and a JSON object key would have to be one.
        "owner_lanes": [
            [owner, dict(lane)] for owner, lane in _relay_owner_lanes.items()
        ],
        # Monotonic retry deadlines cannot survive a reboot. Only payloads are
        # durable; restored entries become immediately eligible for delivery.
        "keyframes": [payload for payload, _ in _relay_keyframes],
    }
    try:
        atomic_write_json(_relay_state_path(), state, prefix=".live_activity_relay.")
    except Exception as exc:
        logger.warning("[Mobile Live Activity] failed to save relay state: %s", exc)


def _restore_relay_state():
    global _relay_was_active, _relay_last_prompt_id
    global _relay_active_prompt_id, _relay_active_prompt_was_running
    global _relay_last_payload, _relay_finished_phases
    path = _relay_state_path()
    try:
        try:
            with open(path, "r", encoding="utf-8") as handle:
                state = json.load(handle)
        except FileNotFoundError:
            # A build that fell back to the extension cache left its outbox
            # there; it is only read when the real location has none.
            legacy = _legacy_relay_state_path()
            if legacy == path:
                return
            with open(legacy, "r", encoding="utf-8") as handle:
                state = json.load(handle)
    except FileNotFoundError:
        return
    except Exception as exc:
        logger.warning("[Mobile Live Activity] failed to restore relay state: %s", exc)
        return
    if not isinstance(state, dict) or state.get("version") != _RELAY_STATE_VERSION:
        return
    _relay_was_active = state.get("was_active") is True
    _relay_last_prompt_id = state.get("last_prompt_id") \
        if isinstance(state.get("last_prompt_id"), str) else None
    _relay_active_prompt_id = state.get("active_prompt_id") \
        if isinstance(state.get("active_prompt_id"), str) else None
    _relay_active_prompt_was_running = state.get("active_prompt_was_running") is True
    last_payload = state.get("last_payload")
    if isinstance(last_payload, dict):
        _relay_last_payload = dict(last_payload)
        # Older releases persisted the prompt start time for an elapsed timer.
        # Do not let that removed field escape again after an in-place upgrade.
        _relay_last_payload.pop("started_at", None)
    else:
        _relay_last_payload = None
    phases = state.get("finished_phases")
    _relay_finished_phases = {
        key: value
        for key, value in (phases.items() if isinstance(phases, dict) else [])
        if isinstance(key, str) and value in ("done", "error")
    }
    _relay_owner_lanes.clear()
    lanes = state.get("owner_lanes")
    for item in lanes if isinstance(lanes, list) else []:
        if not (isinstance(item, list) and len(item) == 2 and isinstance(item[1], dict)):
            continue
        owner, stored = item
        if owner is None or stored.get("was_active") is not True:
            continue
        lane = _new_relay_lane()
        lane["was_active"] = True
        for key in ("last_prompt_id", "active_prompt_id"):
            if isinstance(stored.get(key), str):
                lane[key] = stored[key]
        lane["active_prompt_was_running"] = stored.get("active_prompt_was_running") is True
        if isinstance(stored.get("last_payload"), dict):
            lane["last_payload"] = dict(stored["last_payload"])
        _relay_owner_lanes[owner] = lane
    _relay_keyframes.clear()
    for payload in state.get("keyframes", []):
        if isinstance(payload, dict) and payload.get("delivery") == "keyframe":
            restored_payload = dict(payload)
            restored_payload.pop("started_at", None)
            _relay_keyframes.append((restored_payload, 0.0))


# Cached node ids per prompt, captured from the server's own
# `execution_cached` broadcast. The progress registry only ever hears about
# nodes that enter the execution list; upstream nodes satisfied entirely from
# cache never do, so counting registry Finished states alone reads a mostly-
# cached re-run as "2/18" while it races to completion. ComfyUI's own web
# frontend marks every id in `execution_cached` as done the moment the message
# arrives (handleExecutionCached), and these counts must agree with that bar.
_cached_node_ids_by_prompt = {}
_CACHED_PROMPTS_KEPT = 4
_execution_cached_hook_installed = False


def _remember_cached_nodes(prompt_id, node_ids):
    _cached_node_ids_by_prompt[prompt_id] = node_ids
    while len(_cached_node_ids_by_prompt) > _CACHED_PROMPTS_KEPT:
        _cached_node_ids_by_prompt.pop(next(iter(_cached_node_ids_by_prompt)))


def _install_execution_cached_hook():
    """Observe `execution_cached` by wrapping PromptServer.send_sync.

    Pass-through and defensive on purpose: this must never be able to break
    ComfyUI's own event delivery, so the observation is wrapped in its own
    try/except and the original is always called with the original arguments.
    """
    global _execution_cached_hook_installed
    if _execution_cached_hook_installed:
        return
    try:
        import server
        instance = getattr(server.PromptServer, "instance", None)
        original = getattr(instance, "send_sync", None)
        if not callable(original):
            return

        def send_sync_observing_cached(event, data, *args, **kwargs):
            try:
                if event == "execution_cached" and isinstance(data, dict):
                    prompt_id = data.get("prompt_id")
                    nodes = data.get("nodes")
                    if isinstance(prompt_id, str) and isinstance(nodes, (list, tuple, set)):
                        _remember_cached_nodes(prompt_id, {str(n) for n in nodes})
            except Exception:
                pass
            return original(event, data, *args, **kwargs)

        instance.send_sync = send_sync_observing_cached
        _execution_cached_hook_installed = True
    except Exception:
        pass


def _node_totals(registry, NodeState):
    """Overall progress for the prompt, as a count of nodes rather than steps.

    `value`/`max` below describe whichever node is running *right now*, so they
    restart at zero every time execution moves to the next node — a client
    drawing them as one bar sees the percentage fall back to 0 mid-generation.
    That is what these two fields fix, and they are counted the same way
    ComfyUI's own web frontend counts them: finished-or-cached nodes over
    total nodes, never per-step.

    Cached nodes need the `execution_cached` capture above: `execution.py`
    calls `finish_progress` only for cached nodes that enter the execution
    list, and upstream nodes satisfied from cache never do. Unioning the
    broadcast's ids with the registry's Finished states makes a mostly-cached
    re-run jump to nearly-done at start — exactly like the desktop bar —
    instead of crawling from 2/18 and never arriving.

    `all_node_ids()` covers ephemeral nodes too, so the total can still grow
    mid-run when a node expands into a subgraph. That is rare, and a total that
    grows is far less jarring than a value that resets.
    """
    done_states = (NodeState.Finished, NodeState.Error)
    done_ids = {
        str(nid) for nid, n in registry.nodes.items()
        if n.get('state') in done_states
    }
    cached_ids = _cached_node_ids_by_prompt.get(registry.prompt_id, set())
    done = len(done_ids | cached_ids)
    total = 0
    dynprompt = getattr(registry, 'dynprompt', None)
    if dynprompt is not None:
        try:
            total = len(dynprompt.all_node_ids())
        except Exception:
            total = 0
    # Never report more done than total; a client dividing the two should not
    # have to defend against a ratio above 1.
    if total and done > total:
        done = total
    return total, done


def _running_node_name(registry, node_id):
    """A human label for the node currently executing.

    Prefers the title the user gave the node in the graph, falling back to its
    class type. A client showing "Generating" for two minutes tells you nothing;
    "KSampler" or "Upscale (2x)" tells you where in the workflow you are.

    Every lookup is defensive: this runs on the node's event loop inside a 0.1s
    tick, and a malformed or mid-expansion prompt must degrade to no label
    rather than take the socket down for every connected client.
    """
    dynprompt = getattr(registry, 'dynprompt', None)
    if dynprompt is None or node_id is None:
        return None
    try:
        node = dynprompt.get_node(node_id)
    except Exception:
        return None
    if not isinstance(node, dict):
        return None
    meta = node.get('_meta')
    if isinstance(meta, dict):
        title = meta.get('title')
        if isinstance(title, str) and title.strip():
            return title.strip()
    class_type = node.get('class_type')
    return class_type if isinstance(class_type, str) and class_type else None


def _snapshot():
    from comfy_execution.progress import get_progress_state, NodeState
    registry = get_progress_state()
    if not registry.prompt_id:
        return {
            "prompt_id": None, "value": 0, "max": 0,
            "nodes_total": 0, "nodes_done": 0, "node_name": None,
        }
    total, done = _node_totals(registry, NodeState)
    running_id, running = next(
        (
            (nid, n) for nid, n in registry.nodes.items()
            if n.get('state') == NodeState.Running
        ),
        (None, None),
    )
    if running is None:
        return {
            "prompt_id": registry.prompt_id,
            "value": 0,
            "max": 0,
            "nodes_total": total,
            "nodes_done": done,
            "node_name": None,
        }
    return {
        "prompt_id": registry.prompt_id,
        "value": running.get('value', 0),
        "max": running.get('max', 0),
        "nodes_total": total,
        "nodes_done": done,
        "node_name": _running_node_name(registry, running_id),
    }


def _current_queue_entries():
    """Return (running, pending), or None when ComfyUI is not ready.

    An unavailable queue is deliberately different from an empty queue. Only
    the latter is authoritative enough to end a remotely updated activity.
    """
    try:
        import server
        instance = getattr(server.PromptServer, "instance", None)
        prompt_queue = getattr(instance, "prompt_queue", None)
        get_current_queue = getattr(prompt_queue, "get_current_queue", None)
        if not callable(get_current_queue):
            return None
        current = get_current_queue()
        if not isinstance(current, (tuple, list)) or len(current) != 2:
            return None
        running, pending = current
        if not isinstance(running, (tuple, list)) or not isinstance(pending, (tuple, list)):
            return None
        # Stock returns its heap backing array. After owner filtering, a
        # subsequence of that array need not start with the next job.
        ordered = sorted(pending, key=_pending_order)
        return list(running), ordered
    except Exception as exc:
        logger.debug("[Mobile Progress WS] queue read failed: %s", exc)
        return None



def _pending_order(entry):
    if isinstance(entry, (tuple, list)) and entry and isinstance(entry[0], (int, float)):
        return entry[0], _entry_prompt_id(entry) or ""
    return float("inf"), ""

def _entry_prompt_id(entry):
    # Core PromptQueue entries are (number, prompt_id, prompt, extra_data,
    # outputs_to_execute). Accept a dict too so this remains resilient if core
    # eventually exposes a named representation.
    if isinstance(entry, (tuple, list)) and len(entry) > 1:
        value = entry[1]
    elif isinstance(entry, dict):
        value = entry.get("prompt_id") or entry.get("promptId")
    else:
        return None
    return value if isinstance(value, str) and value else None


def _workflow_label(prompt_id):
    if not prompt_id or _mobile_queue_metadata is None:
        return None
    now = time.monotonic()
    cached = _workflow_cache.get(prompt_id)
    if cached is not None and now - cached[0] < _WORKFLOW_CACHE_SECONDS:
        return cached[1]
    label = None
    try:
        metadata = _mobile_queue_metadata.get_prompt_metadata(
            _QUEUE_METADATA_PATH, [prompt_id]
        ).get(prompt_id, {})
        value = metadata.get("workflowLabel") if isinstance(metadata, dict) else None
        if isinstance(value, str) and value.strip():
            label = value.strip()[:200]
    except Exception as exc:
        logger.debug("[Mobile Progress WS] workflow label read failed: %s", exc)
    if len(_workflow_cache) >= 64:
        _workflow_cache.clear()
    _workflow_cache[prompt_id] = (now, label)
    return label


def _fraction(value, maximum):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    if not isinstance(maximum, (int, float)) or isinstance(maximum, bool) or maximum <= 0:
        return None
    return min(max(float(value) / float(maximum), 0.0), 1.0)


def _live_activity_payload(snapshot, running, pending, terminal_prompt_id=None,
                           terminal_phase=None):
    """Map one queue/progress sample to the relay's bounded wire contract."""
    if terminal_phase is not None:
        prompt_id = terminal_prompt_id
        phase = terminal_phase
    elif running:
        prompt_id = _entry_prompt_id(running[0]) or snapshot.get("prompt_id")
        phase = "generating"
    elif pending:
        prompt_id = _entry_prompt_id(pending[0]) or snapshot.get("prompt_id")
        phase = "queued"
    else:
        return None

    terminal = phase in ("done", "error")
    same_prompt = prompt_id is not None and snapshot.get("prompt_id") == prompt_id
    node_fraction = _fraction(snapshot.get("value"), snapshot.get("max")) if same_prompt else None
    nodes_total = snapshot.get("nodes_total") if same_prompt else 0
    nodes_done = snapshot.get("nodes_done") if same_prompt else 0
    if not isinstance(nodes_total, int) or nodes_total < 0:
        nodes_total = 0
    if not isinstance(nodes_done, int) or nodes_done < 0:
        nodes_done = 0
    if nodes_total > 0:
        overall = (min(nodes_done, nodes_total) + (node_fraction or 0.0)) / nodes_total
    else:
        overall = node_fraction or 0.0
    if not terminal:
        overall = min(overall, 0.99)

    node_name = snapshot.get("node_name") if same_prompt and phase == "generating" else None
    if not isinstance(node_name, str) or not node_name:
        node_name = None
    node_index = min(nodes_done + 1, nodes_total) if node_name and nodes_total > 0 else None
    return {
        "phase": phase,
        "progress": 1.0 if terminal else (0.0 if phase == "queued" else overall),
        "queue_position": 0 if terminal else len(pending),
        "prompt_id": prompt_id,
        "node_name": node_name,
        "workflow_label": _workflow_label(prompt_id),
        "node_index": node_index,
        "node_count": nodes_total if node_index is not None else None,
        "node_progress": node_fraction if node_name else None,
    }


def _relay_controlled(payload, delivery="routine", activity_event="update"):
    """Attach relay-only controls that never enter ActivityKit ContentState."""
    return {
        **dict(payload),
        "delivery": delivery,
        "activity_event": activity_event,
    }


def _relay_start_payload(payload):
    """A deterministic zero-percent frame for a newly running prompt."""
    started = dict(payload)
    started["progress"] = 0.0
    if started.get("node_name"):
        started["node_progress"] = 0.0
    return _relay_controlled(started, delivery="keyframe")


def _relay_completion_payload(prompt_id, phase, queue_position, last_payload=_UNSET):
    """A per-prompt 100% frame that updates, but does not end, the activity."""
    if last_payload is _UNSET:
        last_payload = _relay_last_payload
    previous = (
        last_payload
        if isinstance(last_payload, dict)
        and last_payload.get("prompt_id") == prompt_id
        else {}
    )
    return _relay_controlled({
        "phase": "error" if phase == "error" else "done",
        "progress": 1.0,
        "queue_position": max(0, queue_position),
        "prompt_id": prompt_id,
        "node_name": None,
        "workflow_label": previous.get("workflow_label") or _workflow_label(prompt_id),
        "node_index": None,
        "node_count": None,
        "node_progress": None,
    }, delivery="keyframe")


def _new_relay_lane():
    return {
        "was_active": False,
        "last_prompt_id": None,
        "active_prompt_id": None,
        "active_prompt_was_running": False,
        "last_payload": None,
    }


def _default_lane():
    """The shared lane's state, read out of the module globals."""
    return {
        "was_active": _relay_was_active,
        "last_prompt_id": _relay_last_prompt_id,
        "active_prompt_id": _relay_active_prompt_id,
        "active_prompt_was_running": _relay_active_prompt_was_running,
        "last_payload": _relay_last_payload,
    }


def _store_default_lane(lane):
    global _relay_was_active, _relay_last_prompt_id
    global _relay_active_prompt_id, _relay_active_prompt_was_running
    global _relay_last_payload
    _relay_was_active = lane["was_active"]
    _relay_last_prompt_id = lane["last_prompt_id"]
    _relay_active_prompt_id = lane["active_prompt_id"]
    _relay_active_prompt_was_running = lane["active_prompt_was_running"]
    _relay_last_payload = lane["last_payload"]


def _entry_owner(entry):
    """Whose job one queue entry is: an owner, None (nobody's), or _UNSET.

    _UNSET means the auth node is gating but could not answer, which is not
    the same as "nobody's": the caller must not treat that entry as gone.
    """
    lookup = getattr(_mobile_auth, "prompt_owner_or_unknown", None)
    if callable(lookup) and isinstance(entry, (tuple, list)):
        try:
            owner = lookup(entry)
        except Exception:
            return _UNSET
        if owner is getattr(_mobile_auth, "OWNER_UNKNOWN", _UNSET):
            return _UNSET
        return owner
    try:
        return _owner_of(_entry_prompt_id(entry))
    except Exception:
        return _UNSET


def _relay_resolve_phase(prompt_id):
    """The terminal phase for a prompt that left the queue.

    The queue is watched faster than mobile_push polls history, so a failed
    run can leave the queue before its error has been announced; reporting
    "done" then would close the activity as a success the relay never
    corrects. ComfyUI writes the history entry in the same locked step that
    takes the prompt out of the running list, so history already has it;
    a prompt it lacks was cleared, and there is nothing to wait for.
    """
    recorded = _relay_finished_phases.pop(prompt_id, None)
    if recorded is not None:
        return recorded
    try:
        import server
        entry = server.PromptServer.instance.prompt_queue.history.get(prompt_id)
        status = entry.get("status")
        return "error" if status.get("status_str") == "error" else "done"
    except Exception:
        return "done"


def _relay_lane_step(lane, snapshot, running, pending):
    """Advance one activity's lifecycle by one queue observation.

    `running`/`pending` are the entries this lane's activity is about: the
    whole queue on a server without accounts, the owner's own entries with
    them. Mutates `lane` and returns its ordered relay events.
    """
    if running or pending:
        payload = _live_activity_payload(snapshot, running, pending)
        if payload is None:
            return []
        prompt_id = payload.get("prompt_id")
        is_running = bool(running) and _entry_prompt_id(running[0]) == prompt_id
        events = []
        if prompt_id != lane["active_prompt_id"]:
            if lane["active_prompt_id"] and lane["active_prompt_was_running"]:
                phase = _relay_resolve_phase(lane["active_prompt_id"])
                events.append(_relay_completion_payload(
                    lane["active_prompt_id"],
                    phase,
                    len(running) + len(pending),
                    lane["last_payload"],
                ))
            lane["active_prompt_id"] = prompt_id
            lane["active_prompt_was_running"] = is_running
            lane["last_payload"] = payload
            if is_running:
                events.append(_relay_start_payload(payload))
            else:
                events.append(_relay_controlled(payload))
        elif is_running and not lane["active_prompt_was_running"]:
            lane["active_prompt_was_running"] = True
            lane["last_payload"] = payload
            events.append(_relay_start_payload(payload))
        else:
            lane["last_payload"] = payload
            events.append(_relay_controlled(payload))
        lane["was_active"] = True
        if prompt_id:
            lane["last_prompt_id"] = prompt_id
        return events
    if not lane["was_active"]:
        # Do not fire an idle `end` merely because the server/app paired while
        # no generation existed. We need a real active -> empty transition.
        return []
    prompt_id = lane["active_prompt_id"] or lane["last_prompt_id"]
    never_started = bool(lane["active_prompt_id"]) and not lane["active_prompt_was_running"]
    recorded_phase = None
    if not never_started:
        recorded_phase = _relay_resolve_phase(prompt_id)
    else:
        recorded_phase = _relay_finished_phases.pop(prompt_id, None)
    # A prompt that was only ever queued — cancelled or cleared before
    # execution reached it — has no completion to report. The prompt-change
    # branch above already gates its completion frame on
    # `active_prompt_was_running`; the queue-drain path has to make the
    # same distinction, or a cancelled prompt tells the Live Activity that a
    # generation finished at 100% when it never ran a single node.
    events = []
    if recorded_phase is not None or not never_started:
        ending_base = _relay_completion_payload(
            prompt_id, recorded_phase or "done", 0, lane["last_payload"]
        )
        events.append(ending_base)
    else:
        # End from the last real state (a `queued` frame at 0%) rather than
        # inventing either a completion or a new phase the app would have to
        # learn. The activity still closes; it just doesn't claim success.
        ending_base = _relay_controlled(
            {**(lane["last_payload"] or {"prompt_id": prompt_id}), "queue_position": 0},
            delivery="keyframe",
        )
    events.append({**ending_base, "activity_event": "end"})
    lane.update(_new_relay_lane())
    return events


def _relay_snapshot(snapshot):
    """Return ordered relay events for one authoritative queue observation.

    Routine progress is a single latest-value stream per activity. Prompt
    boundaries are a pair of keyframes — 100% for the old prompt, then 0% for
    the new prompt — and queue-empty adds a final ActivityKit `end` after the
    completion frame.

    On a server with accounts each owner has an activity of their own, driven
    by their own entries only: another account's job starting is the END of
    this owner's activity when they have nothing left, never a silent hand-off
    that leaves their phone showing a stale frame. Owner lanes' events carry
    `_owner` already, so they are routed to that owner and nobody else.
    """
    queue = _current_queue_entries()
    if queue is None:
        return []
    running, pending = queue
    by_owner = {}
    if _accounts_enabled():
        for bucket, entries in ((0, running), (1, pending)):
            for entry in entries:
                owner = _entry_owner(entry)
                if owner is _UNSET:
                    # Cannot say whose: this observation is no more
                    # authoritative than an unreadable queue. Ending an
                    # activity on it could close one whose job is still there.
                    return []
                if owner is None:
                    # Nobody's job, on a server where every frame needs an
                    # owner to go to: it has no activity at all.
                    continue
                by_owner.setdefault(owner, ([], []))[bucket].append(entry)
        shared = ([], [])
    else:
        shared = (running, pending)

    events = []
    lane = _default_lane()
    events.extend(_relay_lane_step(lane, snapshot, *shared))
    _store_default_lane(lane)
    # Lanes that are ending first, so an owner's `end` is never queued behind
    # the next owner's start.
    owners = list(_relay_owner_lanes) + [o for o in by_owner if o not in _relay_owner_lanes]
    owners.sort(key=lambda o: o in by_owner)
    for owner in owners:
        lane = _relay_owner_lanes.setdefault(owner, _new_relay_lane())
        for event in _relay_lane_step(lane, snapshot, *by_owner.get(owner, ([], []))):
            event["_owner"] = owner
            events.append(event)
        if not lane["was_active"]:
            _relay_owner_lanes.pop(owner, None)
    return events


def _relay_available():
    try:
        return (
            _mobile_app_push is not None
            and _mobile_app_push.is_available()
            and _mobile_app_push.live_activity_target_count() > 0
        )
    except Exception:
        return False


def _accounts_enabled() -> bool:
    """Whether jobs on this server belong to accounts.

    No auth module, or one without a gate, means no accounts. A gate whose
    state cannot be read counts as on: the caller is deciding whether a frame
    may go to every paired device, and "unknown" must not mean "everyone".
    """
    is_enabled = getattr(_mobile_auth, "is_enabled", None)
    if is_enabled is None:
        return False
    try:
        return bool(is_enabled())
    except Exception:
        return True


def _late_owner(payload):
    """One more owner lookup, at send time, for a frame stamped with None.

    The stamp is taken when the frame is queued, and a lookup can miss then
    for a reason that has passed by the time the frame is sent (the instant
    between the queue popping a prompt and the history write). A found owner
    is written back so a retry, and the persisted keyframe, keep it.
    """
    try:
        owner = _owner_of(payload.get("prompt_id"))
    except Exception:
        return None
    if owner is not None:
        payload["_owner"] = owner
    return owner


def _queue_relay(payload):
    """Queue keyframes losslessly while retaining only the newest routine state."""
    global _relay_task
    stamped = dict(payload)
    # Resolve the owner here, while the prompt is still in the queue or fresh
    # in history, and carry it with the item: keyframes persist across
    # restarts, after which the prompt may be gone from both. `_owner` never
    # reaches the relay wire -- the send loop strips it.
    if "_owner" not in stamped:
        stamped["_owner"] = _owner_of(stamped.get("prompt_id"))
    item = (stamped, 0.0)
    if payload.get("delivery") == "keyframe":
        # A routine snapshot from before this semantic transition must never
        # arrive afterward and make the Live Activity move backwards.
        _relay_pending.pop(stamped.get("_owner"), None)
        _relay_keyframes.append(item)
        _save_relay_state()
    else:
        _relay_pending[stamped.get("_owner")] = item
    if _relay_task is None or _relay_task.done():
        _relay_task = asyncio.ensure_future(_relay_send_loop())


async def _relay_send_loop():
    global _relay_task, _relay_last_sent_at
    this_task = asyncio.current_task()
    try:
        while _relay_keyframes or _relay_pending:
            loop = asyncio.get_running_loop()
            now = loop.time()
            gap_due = _relay_last_sent_at + _RELAY_MIN_SEND_GAP_SECONDS
            keyframe_lanes = set()
            candidates = []
            for index, (payload, not_before) in enumerate(_relay_keyframes):
                lane = payload.get("_owner")
                if lane not in keyframe_lanes:
                    keyframe_lanes.add(lane)
                    candidates.append((max(not_before, gap_due), index, lane, payload))
            for lane, (payload, not_before) in _relay_pending.items():
                if lane not in keyframe_lanes:
                    due = max(
                        not_before, gap_due,
                        _relay_last_routine_sent_at.get(lane, 0.0) + _RELAY_COALESCE_SECONDS,
                    )
                    candidates.append((due, None, lane, payload))
            due, index, lane, payload = min(candidates, key=lambda candidate: candidate[0])
            is_keyframe = index is not None
            if now < due:
                await asyncio.sleep(min(due - now, _RELAY_PUMP_TICK_SECONDS))
                continue

            if not is_keyframe:
                # Clear only the routine sample being sent. A fresher snapshot
                # arriving during the executor call remains pending.
                _relay_pending.pop(lane, None)
            owner = payload.get("_owner")
            withheld = False
            if owner is None and _accounts_enabled():
                # "Unowned" and "owner could not be determined" both arrive
                # as None (see _may_see), and only the first may go to every
                # paired device. With accounts on, ask once more; a frame
                # whose owner is still unknown goes to nobody.
                owner = _late_owner(payload)
                withheld = owner is None
            wire_payload = {k: v for k, v in payload.items() if k != "_owner"}
            if withheld:
                (logger.warning if is_keyframe else logger.debug)(
                    "[Mobile Live Activity] withholding %s frame for prompt %s: "
                    "its owner could not be determined",
                    payload.get("phase"), payload.get("prompt_id"),
                )
                # Nothing a retry could help: a keyframe is dropped rather
                # than left to wedge the FIFO.
                result = {"sent": 0, "pruned": 0, "total": 0, "retryable": 0}
            else:
                try:
                    result = await loop.run_in_executor(
                        None, _mobile_app_push.send_live_activity, wire_payload, owner
                    )
                except Exception as exc:
                    logger.warning("[Mobile Live Activity] relay dispatch failed: %s", exc)
                    result = {"sent": 0, "pruned": 0, "total": 1}
            _relay_last_sent_at = loop.time()
            if not is_keyframe:
                _relay_last_routine_sent_at[lane] = _relay_last_sent_at
                if len(_relay_last_routine_sent_at) > 64:
                    _relay_last_routine_sent_at.pop(next(iter(_relay_last_routine_sent_at)))

            sent = result.get("sent", 0) if isinstance(result, dict) else 0
            pruned = result.get("pruned", 0) if isinstance(result, dict) else 0
            total = result.get("total", 0) if isinstance(result, dict) else 0
            retryable = result.get("retryable") if isinstance(result, dict) else None
            failed = result.get("failed", 0) if isinstance(result, dict) else 0
            # "Delivered" means nothing is left that a retry could still help.
            # A non-retryable rejection (`failed`) is not a success, but keeping
            # the keyframe for it would wedge the FIFO forever behind a target
            # that will never accept it — so it is dropped, loudly rather than
            # silently, since that device's activity is now stranded on
            # whatever frame it last received.
            delivered = retryable == 0 if isinstance(retryable, int) else sent + pruned >= total
            if is_keyframe:
                if delivered:
                    if failed:
                        logger.warning(
                            "[Mobile Live Activity] dropping %s keyframe for prompt %s: "
                            "%d of %d target(s) rejected it non-retryably",
                            payload.get("phase"), payload.get("prompt_id"), failed, total,
                        )
                    del _relay_keyframes[index]
                else:
                    # Start, per-prompt completion, and final-end events are
                    # semantic state. Keep this lane's head until accepted
                    # so a later frame for the same owner cannot overtake it.
                    _relay_keyframes[index] = (
                        payload, loop.time() + _RELAY_RETRY_SECONDS
                    )
                _save_relay_state()
    finally:
        if _relay_task is this_task:
            _relay_task = None
        # Cover a sample queued in the narrow cancellation/exit window.
        if (_relay_keyframes or _relay_pending) and _relay_task is None:
            _relay_task = asyncio.ensure_future(_relay_send_loop())


# Upper bound on how long one client's send may hold up a broadcast. The
# broadcast sits on the completion-notification path (mobile_push awaits
# broadcast_finished before dispatching pushes), so a suspended/backgrounded
# client whose socket buffer is full must not delay everyone else's
# notification.
_SEND_TIMEOUT_S = 2.0


async def _send_one(ws, message, state=None):
    """Send to one client.

    Returns "ok", "slow" (the send did not complete inside the timeout) or
    "failed" (the socket is gone). The two failure modes deserve different
    treatment. A stalled send means the link is behind; dropping the socket
    for that forces a reconnect, which is more packets over exactly the path
    that is already struggling, so the caller slows that client down instead.
    A genuinely dead socket is still dropped.
    """
    try:
        if state is None:
            await asyncio.wait_for(ws.send_str(message), timeout=_SEND_TIMEOUT_S)
        else:
            await asyncio.wait_for(
                _send_locked(ws, state, message), timeout=_SEND_TIMEOUT_S
            )
        return "ok"
    except asyncio.TimeoutError:
        _stats["slow_sends"] += 1
        return "slow"
    except Exception:
        return "failed"


async def _send_locked(ws, state, message):
    """Serialise writes to one socket.

    aiohttp does not lock its writer, and pongs are answered on the read task
    while the watch loop may be mid-send on the same connection.
    """
    async with state.lock:
        await ws.send_str(message)


async def _close_quietly(ws):
    try:
        await asyncio.wait_for(ws.close(), timeout=_SEND_TIMEOUT_S)
    except Exception:
        pass


def _viewer_of(user):
    """Summarize the permissions relevant to progress delivery."""
    if not user:
        return dict(ANONYMOUS_VIEWER)
    # The one admin predicate this node has (user dicts carry roles, not an
    # is_admin flag), so every admin-gated surface widens together.
    admin = _viewer_scope.is_admin(user)
    try:
        foreign_ok = admin or bool(_mobile_auth.can_view_foreign_prompts(user))
    except Exception:
        foreign_ok = admin
    return {"id": user.get("id"), "admin": admin, "foreign_ok": foreign_ok}


_owner_cache = {}


def _owner_of(prompt_id):
    """The account a prompt belongs to, or None.

    Delegates to the shared history/queue walk in mobile_common (also used by
    the system routes), which memoises per prompt id — the watch loop runs
    many times a second and the answer cannot change for a given job — while
    never memoising a total miss: the instant between task_done popping a
    prompt and the history write must not permanently open that prompt's
    later frames to every viewer.
    """
    return _viewer_scope.resolve_prompt_owner(
        prompt_id, auth=_mobile_auth, cache=_owner_cache)


def _may_see(viewer, owner) -> bool:
    """Whether this socket's viewer may watch that job.

    An unowned job (no accounts, or queued before the gate existed) is visible
    to everyone: on such a server there is nobody to hide it from.

    But "unowned" and "owner could not be determined" both arrive as None, and
    only the first is safe to broadcast. `prompt_owner` returns None for an
    older auth node without the method and for any exception inside it, so on a
    gated server a single raising call would otherwise put every job's id,
    progress and running node on every socket. When the gate is on, an
    undetermined owner is therefore visible only to viewers who may watch
    foreign jobs anyway.
    """
    if owner is None:
        if not _mobile_auth.is_enabled():
            return True
        return bool(viewer.get("admin") or viewer.get("foreign_ok"))
    return bool(viewer.get("admin") or viewer.get("foreign_ok")
                or viewer.get("id") == owner)


async def _broadcast(snapshot, immediate=False):
    """Queue a snapshot for every client entitled to it, then deliver.

    On a multiuser server a broadcast is a disclosure: how far along someone
    else's job is, and the id of the prompt it belongs to. So a snapshot is
    queued only for sockets whose viewer may watch that job. With no auth node
    the owner is always None and every client is entitled, which reduces to the
    plain broadcast this channel has always done.
    """
    if not _clients:
        return
    owner = _owner_of(snapshot.get("prompt_id") if isinstance(snapshot, dict) else None)
    is_finished_event = (isinstance(snapshot, dict)
                         and snapshot.get("type") == "finished")
    foreign_active = (isinstance(snapshot, dict) and not is_finished_event
                      and snapshot.get("prompt_id") is not None)
    for state in _clients.values():
        viewer = getattr(state, "viewer", ANONYMOUS_VIEWER)
        if _may_see(viewer, owner):
            state.pending = snapshot
        elif foreign_active:
            # A job this viewer may not watch is running. They still deserve
            # to know why their own pending items are not moving, so they get
            # the sanitized busy marker instead of silence.
            state.pending = dict(_FOREIGN_BUSY_SNAPSHOT)
        elif is_finished_event:
            # The run they could not watch just ended. Without this the busy
            # marker would outlive it: the progress registry keeps the last
            # prompt id until a NEW prompt starts, so no clearing snapshot
            # would ever arrive on its own.
            state.pending = dict(_IDLE_SNAPSHOT)
    await _flush(immediate=immediate)


async def _flush(immediate=False):
    """Send each client its pending snapshot, if its cadence allows it now.

    Coalescing is last-writer-wins rather than queued: a client on a slow
    cadence drops the snapshots in between instead of accumulating a backlog,
    so what it renders is always the newest state the server has.
    """
    if not _clients:
        return
    now = _now()
    due = []
    for ws, state in list(_clients.items()):
        snapshot = state.pending
        if snapshot is None:
            continue
        # A prompt starting, changing or ending is a semantic edge, not a
        # sampler tick. Those go out at once whatever cadence is in force, so
        # a slowed-down client still resolves its UI in step with the run
        # rather than up to a full interval behind it.
        edge = snapshot.get("prompt_id") != state.last_prompt_id
        if not (immediate or edge or now - state.last_sent >= state.interval):
            continue
        if state.resolve_user is not None:
            user = state.resolve_user()
            if not user or _viewer_of(user) != state.viewer:
                _drop(ws)
                continue
        state.pending = None
        state.last_sent = now
        state.last_prompt_id = snapshot.get("prompt_id")
        due.append((ws, state, json.dumps(snapshot)))
    if not due:
        return
    # Concurrent + time-bounded: one slow client costs at most _SEND_TIMEOUT_S
    # for the whole flush instead of stacking up serially.
    results = await asyncio.gather(
        *(_send_one(ws, message, state) for ws, state, message in due),
        return_exceptions=True,
    )
    for (ws, state, _message), outcome in zip(due, results):
        if outcome == "ok":
            state.slow_sends = 0
        elif outcome == "slow":
            state.slow_sends += 1
            if state.slow_sends >= _SLOW_SENDS_BEFORE_BACKOFF:
                _back_off(ws, state)
        else:
            _drop(ws)


def _back_off(ws, state):
    """Halve a struggling client's rate and tell it why.

    This is the half of the cadence control that does not need the client to
    cooperate: an app too old to understand the advice still gets the slower
    stream, which is the part that protects the link.
    """
    state.slow_sends = 0
    if state.interval >= _BACKOFF_INTERVAL_CEILING_S:
        return
    state.forced = True
    # An un-negotiated client sits at zero, so back off from the tick floor
    # rather than doubling nothing.
    base = state.interval if state.interval > 0 else _MIN_CLIENT_INTERVAL_S
    state.interval = min(base * 2, _BACKOFF_INTERVAL_CEILING_S)
    _stats["backoffs"] += 1
    logger.info(
        "[Mobile Progress WS] client not keeping up; slowing it to %dms",
        round(state.interval * 1000),
    )
    # Fire-and-forget: this client has just proved it can stall for the full
    # send timeout, and awaiting the advice would hold up the whole flush.
    asyncio.ensure_future(_send_one(ws, json.dumps({
        "type": "rate_advice",
        "interval_ms": round(state.interval * 1000),
        "reason": "slow_send",
    }), state))


def _drop(ws):
    _clients.pop(ws, None)
    _stats["dropped"] += 1
    # A cancelled/failed write leaves the socket in an unknown state; close it
    # in the background so the client reconnects cleanly rather than sitting on
    # a half-dead connection.
    asyncio.ensure_future(_close_quietly(ws))


async def _watch_loop():
    _install_execution_cached_hook()
    last_socket_snapshot = None
    # Per recipient ("_owner" on an owner lane's frame, None otherwise).
    last_relay_snapshot = {}
    last_relay_enqueued_at = {}
    while True:
        await asyncio.sleep(_TICK_SECONDS)
        # Deliver whatever a slowed-down client is still holding, including on
        # ticks where the snapshot itself did not change — otherwise its last
        # update would sit in `pending` until something else moved.
        if _clients:
            await _flush()
        relay_available = _relay_available()
        if not _clients and not relay_available:
            continue
        try:
            snapshot = _snapshot()
        except Exception as exc:
            logger.debug("[Mobile Progress WS] snapshot failed: %s", exc)
            continue
        if _clients and snapshot != last_socket_snapshot:
            last_socket_snapshot = snapshot
            await _broadcast(snapshot)

        if relay_available:
            relay_events = _relay_snapshot(snapshot)
            for payload in relay_events:
                if payload.get("delivery") == "keyframe":
                    _queue_relay(payload)
                    continue
                now = asyncio.get_running_loop().time()
                lane = payload.get("_owner")
                heartbeat_due = (
                    now - last_relay_enqueued_at.get(lane, 0.0)
                    >= _RELAY_HEARTBEAT_SECONDS
                )
                if payload != last_relay_snapshot.get(lane) or heartbeat_due:
                    if lane not in last_relay_snapshot and len(last_relay_snapshot) > 64:
                        last_relay_snapshot.clear()
                        last_relay_enqueued_at.clear()
                    last_relay_snapshot[lane] = payload
                    last_relay_enqueued_at[lane] = now
                    _queue_relay(payload)


async def _handle_control(ws, state, data):
    """The client→server half of the socket.

    3.2.4 read this direction only to notice the socket closing. It now
    carries cadence negotiation and the app's link probe. Anything
    unrecognised is ignored rather than closed on, so an app newer than the
    node degrades to whatever this build understands.
    """
    try:
        payload = json.loads(data)
    except Exception:
        return
    if not isinstance(payload, dict):
        return
    kind = payload.get("type")

    if kind == "ping":
        # Echoed straight back from the read task, so a probe measures the
        # socket's real round trip — including any time it spends queued
        # behind a broadcast, which is exactly what a struggling link does.
        await _send_one(ws, json.dumps({
            "type": "pong",
            "seq": payload.get("seq"),
            "t": payload.get("t"),
            "server_ms": round(time.time() * 1000),
        }), state)
        return

    if kind in ("hello", "rate"):
        requested = _clamp_interval(payload.get("min_interval_ms"))
        if requested is not None:
            state.negotiated = True
            # Never let a client talk its way back up past a rate the server
            # already had to force on it — the app re-probes and asks again
            # after a good run, and that ask must not undo live evidence that
            # this link cannot take it.
            state.interval = (
                max(requested, state.interval) if state.forced else requested
            )
            state.slow_sends = 0
        await _send_one(ws, json.dumps({
            "type": "hello_ack",
            "protocol": _PROTOCOL_VERSION,
            "interval_ms": round(state.interval * 1000),
            "tick_ms": round(_TICK_SECONDS * 1000),
            "min_interval_ms": round(_MIN_CLIENT_INTERVAL_S * 1000),
            "max_interval_ms": round(_MAX_CLIENT_INTERVAL_S * 1000),
        }), state)


async def api_progress_ws(request):
    state = _ClientState()
    if _mobile_auth is not None and _mobile_auth.is_enabled():
        state.resolve_user = _mobile_auth.capture_session_viewer()
        if state.resolve_user is None or state.resolve_user() is None:
            return web.json_response({"error": "auth_required"}, status=401)
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    user = state.resolve_user() if state.resolve_user is not None else None
    if state.resolve_user is not None and user is None:
        await _close_quietly(ws)
        return ws
    state.viewer = _viewer_of(user)
    # Send the current state right away — the watch loop only broadcasts on
    # change, which would otherwise leave a client that connects mid-run
    # blank until the next tick. Subject to the same routing rule: connecting
    # mid-run must not be a way to see a job you could not otherwise watch.
    try:
        snapshot = _snapshot()
    except Exception:
        snapshot = None
    if snapshot is not None and not _may_see(
            state.viewer, _owner_of(snapshot.get("prompt_id"))):
        # The registry keeps the last prompt id after a run ends, so "may not
        # see the snapshot" does not mean "something is running". Only claim
        # busy while the queue actually holds a running entry.
        queue_now = _current_queue_entries()
        running_now = bool(queue_now and queue_now[0])
        snapshot = dict(_FOREIGN_BUSY_SNAPSHOT) if running_now else None
    if snapshot is not None:
        state.last_prompt_id = snapshot.get("prompt_id")
        state.last_sent = _now()
        await _send_one(ws, json.dumps(snapshot), state)
    _clients[ws] = state
    _stats["connections"] += 1
    try:
        async for msg in ws:
            if msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE, WSMsgType.CLOSING):
                break
            if msg.type == WSMsgType.TEXT:
                await _handle_control(ws, state, msg.data)
    finally:
        _clients.pop(ws, None)
    return ws


def stats():
    """What the socket has actually had to do, for the app's diagnostic.

    `slow_sends` is the number that matters: 3.2.4 already detected a client
    it could not keep up with and then threw that signal away. Counting it
    is what turns "my connection felt bad last night" into evidence.
    """
    return {
        "protocol": _PROTOCOL_VERSION,
        "tickMs": round(_TICK_SECONDS * 1000),
        "minIntervalMs": round(_MIN_CLIENT_INTERVAL_S * 1000),
        "maxIntervalMs": round(_MAX_CLIENT_INTERVAL_S * 1000),
        "clients": len(_clients),
        "clientIntervalsMs": sorted(
            round(state.interval * 1000) for state in _clients.values()
        ),
        "connections": _stats["connections"],
        "droppedClients": _stats["dropped"],
        "slowSends": _stats["slow_sends"],
        "backoffs": _stats["backoffs"],
    }


async def api_progress_ws_stats(request):
    return web.json_response(stats())


async def broadcast_finished(prompt_id, status=None):
    """Explicit completion signal, called from mobile_push's own history-diff
    detection loop — the same trigger that fires the push notification.

    The progress snapshot alone can't tell a client "this exact prompt just
    finished": comfy_execution.progress's registry keeps the last prompt's id
    until a NEW prompt starts, so a client watching only value/max has no
    sharp edge to react to and has to infer completion from a slower,
    independent signal (the app's own /queue poll, up to ~2s stale). Piggy-
    backing on mobile_push's detection instead means this fires from the
    exact same moment-in-time as the notification dispatch, which is the
    whole point — a client reacting to this can resolve its UI in lockstep
    with the notification landing rather than racing it on a separate clock.
    """
    if prompt_id:
        _relay_finished_phases[prompt_id] = "error" if status == "error" else "done"
        # UUID prompt ids make unbounded growth unlikely in one process, but a
        # server that renders for months should still have a hard ceiling.
        if len(_relay_finished_phases) > 256:
            oldest = next(iter(_relay_finished_phases))
            _relay_finished_phases.pop(oldest, None)
        _save_relay_state()
    # Never coalesced: this is the sharp edge the app resolves its UI on, and
    # it is deliberately timed with the push notification's dispatch.
    await _broadcast({"type": "finished", "prompt_id": prompt_id}, immediate=True)


async def on_startup(app):
    global _watch_task, _relay_task
    _restore_relay_state()
    if _relay_keyframes and _relay_available():
        _relay_task = asyncio.ensure_future(_relay_send_loop())
    _watch_task = asyncio.ensure_future(_watch_loop())


async def on_cleanup(app):
    global _watch_task, _relay_task
    if _watch_task is not None:
        _watch_task.cancel()
        try:
            await _watch_task
        except (asyncio.CancelledError, Exception):
            pass
        _watch_task = None
    # Do not restart the relay pump from its finally block during shutdown.
    _relay_pending.clear()
    _relay_keyframes.clear()
    if _relay_task is not None:
        _relay_task.cancel()
        try:
            await _relay_task
        except (asyncio.CancelledError, Exception):
            pass
        _relay_task = None
    for ws in list(_clients):
        await ws.close()
    _clients.clear()
