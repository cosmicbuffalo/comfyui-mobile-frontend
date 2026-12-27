"""Tests for the Live Activity progress channel.

The app's progress ring is driven entirely by what this module pushes, so the
properties that matter are: the snapshot faithfully reports the registry (and
degrades to a well-formed idle payload rather than raising), broadcasts only go
out on an actual change, and a socket that goes away is dropped instead of
accumulating. `comfy_execution.progress` is a ComfyUI-runtime import, so it's
stubbed here — mirroring how the node imports it lazily inside `_snapshot`.
"""
import asyncio
import json
import sys
import types

import folder_paths
import pytest


class _NodeState:
    Running = "running"
    Pending = "pending"
    Finished = "finished"
    Error = "error"


class _DynPrompt:
    def __init__(self, node_ids=(), graph=None):
        self._ids = set(node_ids)
        self._graph = graph or {}

    def all_node_ids(self):
        return self._ids

    def get_node(self, node_id):
        return self._graph[node_id]


class _Registry:
    def __init__(self, prompt_id=None, nodes=None, node_ids=None, graph=None):
        self.prompt_id = prompt_id
        self.nodes = nodes or {}
        # Real registries always carry one; tests that predate node counting
        # get a dynprompt covering exactly the nodes they declared.
        self.dynprompt = _DynPrompt(
            node_ids if node_ids is not None else (nodes or {}).keys(),
            graph=graph,
        )


_registry = _Registry()


def _install_comfy_stub():
    """Stand in for comfy_execution.progress, which only exists in a server."""
    package = types.ModuleType("comfy_execution")
    module = types.ModuleType("comfy_execution.progress")
    module.NodeState = _NodeState
    module.get_progress_state = lambda: _registry
    package.progress = module
    sys.modules.setdefault("comfy_execution", package)
    sys.modules["comfy_execution.progress"] = module


_install_comfy_stub()

import mobile_progress_ws as m  # noqa: E402

_REAL_RELAY_STATE_PATH = m._relay_state_path


@pytest.fixture(autouse=True)
def _isolate(monkeypatch, tmp_path):
    global _registry
    _registry = _Registry()
    sys.modules["comfy_execution.progress"].get_progress_state = lambda: _registry
    m._clients.clear()
    m._stats.update(connections=0, dropped=0, slow_sends=0, backoffs=0)
    monkeypatch.setattr(m, "_mobile_app_push", None)
    monkeypatch.setattr(
        m, "_relay_state_path", lambda: str(tmp_path / "live_activity_relay_state.json")
    )
    m._relay_task = None
    m._relay_pending.clear()
    m._relay_keyframes.clear()
    m._relay_last_sent_at = 0.0
    m._relay_last_routine_sent_at.clear()
    m._relay_owner_lanes.clear()
    m._relay_was_active = False
    m._relay_last_prompt_id = None
    m._relay_active_prompt_id = None
    m._relay_active_prompt_was_running = False
    m._relay_last_payload = None
    m._relay_finished_phases.clear()
    m._workflow_cache.clear()
    yield
    m._clients.clear()


def _register(*sockets, interval=None):
    """Connect sockets the way api_progress_ws does, with optional cadence."""
    states = []
    for ws in sockets:
        state = m._ClientState()
        if interval is not None:
            state.interval = interval
            state.negotiated = True
        m._clients[ws] = state
        states.append(state)
    return states[0] if len(states) == 1 else states


class FakeWS:
    """Enough of aiohttp's WebSocketResponse for this module's use of it."""

    def __init__(self, incoming=None, fail_on_send=False, **_kwargs):
        self.sent = []
        self.prepared = False
        self.closed = False
        self.fail_on_send = fail_on_send
        self._incoming = list(incoming or [])

    async def prepare(self, _request):
        self.prepared = True

    async def send_str(self, message):
        if self.fail_on_send:
            raise ConnectionResetError("client gone")
        self.sent.append(message)

    async def close(self):
        self.closed = True

    def __aiter__(self):
        async def gen():
            for msg in self._incoming:
                yield msg
        return gen()

    @property
    def payloads(self):
        return [json.loads(s) for s in self.sent]


def _running(prompt_id="p1", value=3, maximum=10):
    return _Registry(
        prompt_id=prompt_id,
        nodes={"1": {"state": _NodeState.Running, "value": value, "max": maximum}},
    )


def _queue_entry(prompt_id):
    return (0, prompt_id, {}, {}, [])


# --- snapshot -------------------------------------------------------------

def test_snapshot_is_idle_when_nothing_has_run():
    assert m._snapshot() == {
        "prompt_id": None, "value": 0, "max": 0, "nodes_total": 0, "nodes_done": 0,
        "node_name": None,
    }


def test_snapshot_reports_the_running_node():
    global _registry
    _registry = _running(value=4, maximum=20)
    assert m._snapshot() == {
        "prompt_id": "p1", "value": 4, "max": 20, "nodes_total": 1, "nodes_done": 0,
        "node_name": None,
    }


def test_snapshot_keeps_the_prompt_id_between_nodes():
    """The registry holds the last prompt's id until a new prompt starts, and
    no node is Running in the gap between two nodes of the same prompt. Zeroing
    the fraction while keeping the id is what lets the client tell "still this
    prompt, no tick yet" from "idle"."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"1": {"state": _NodeState.Finished, "value": 10, "max": 10}},
    )
    assert m._snapshot() == {
        "prompt_id": "p1", "value": 0, "max": 0, "nodes_total": 1, "nodes_done": 1,
        "node_name": None,
    }


def test_snapshot_tolerates_a_running_node_without_progress_fields():
    global _registry
    _registry = _Registry(prompt_id="p1", nodes={"1": {"state": _NodeState.Running}})
    assert m._snapshot() == {
        "prompt_id": "p1", "value": 0, "max": 0, "nodes_total": 1, "nodes_done": 0,
        "node_name": None,
    }


# --- remote Live Activity state ------------------------------------------

def test_live_activity_payload_uses_authoritative_pending_count(monkeypatch):
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: "Portrait Studio")
    snapshot = {
        "prompt_id": "p1", "value": 5, "max": 10,
        "nodes_total": 4, "nodes_done": 2, "node_name": "KSampler",
    }
    payload = m._live_activity_payload(
        snapshot,
        [_queue_entry("p1")],
        [_queue_entry("p2"), _queue_entry("p3")],
    )

    assert payload == {
        "phase": "generating",
        "progress": 0.625,
        "queue_position": 2,
        "prompt_id": "p1",
        "node_name": "KSampler",
        "workflow_label": "Portrait Studio",
        "node_index": 3,
        "node_count": 4,
        "node_progress": 0.5,
    }


def test_live_activity_queued_payload_uses_the_next_prompt(monkeypatch):
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    payload = m._live_activity_payload(
        {
            "prompt_id": "old", "value": 10, "max": 10,
            "nodes_total": 1, "nodes_done": 1, "node_name": None,
        },
        [],
        [_queue_entry("next"), _queue_entry("later")],
    )

    assert payload["phase"] == "queued"
    assert payload["prompt_id"] == "next"
    assert payload["queue_position"] == 2
    assert payload["progress"] == 0
    assert payload["node_name"] is None


def test_relay_emits_completion_then_end_after_active_queue_becomes_empty(monkeypatch):
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    queues = iter([
        ([_queue_entry("p1")], [_queue_entry("p2")]),
        ([], []),
        ([], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))
    snapshot = {
        "prompt_id": "p1", "value": 1, "max": 2,
        "nodes_total": 1, "nodes_done": 0, "node_name": "KSampler",
    }

    [active] = m._relay_snapshot(snapshot)
    assert active["delivery"] == "keyframe"
    assert active["activity_event"] == "update"
    assert active["progress"] == 0
    assert active["queue_position"] == 1

    asyncio.run(m.broadcast_finished("p1", status="error"))
    finished, ending = m._relay_snapshot(snapshot)
    assert finished["phase"] == "error"
    assert finished["delivery"] == "keyframe"
    assert finished["activity_event"] == "update"
    assert finished["queue_position"] == 0
    assert finished["progress"] == 1
    assert ending["phase"] == "error"
    assert ending["activity_event"] == "end"

    assert m._relay_snapshot(snapshot) == []


def test_relay_preserves_completion_and_start_when_prompt_changes(monkeypatch):
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: prompt_id)
    queues = iter([
        ([_queue_entry("p1")], [_queue_entry("p2")]),
        ([_queue_entry("p2")], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))

    [first_start] = m._relay_snapshot({
        "prompt_id": "p1", "value": 7, "max": 10,
        "nodes_total": 1, "nodes_done": 0, "node_name": "KSampler",
    })
    assert first_start["prompt_id"] == "p1"
    assert first_start["progress"] == 0

    completed, next_start = m._relay_snapshot({
        "prompt_id": "p2", "value": 4, "max": 10,
        "nodes_total": 1, "nodes_done": 0, "node_name": "KSampler",
    })
    assert (completed["prompt_id"], completed["phase"], completed["progress"]) == (
        "p1", "done", 1.0,
    )
    assert completed["activity_event"] == "update"
    assert (next_start["prompt_id"], next_start["phase"], next_start["progress"]) == (
        "p2", "generating", 0.0,
    )
    assert [completed["delivery"], next_start["delivery"]] == ["keyframe", "keyframe"]


def test_a_prompt_cancelled_before_it_ran_does_not_report_a_completion(monkeypatch):
    """Queued, then cleared before execution reached it.

    The prompt-change branch already refuses to invent a completion for a
    prompt that never started; the queue-drain path must agree, or the watch
    face is told a generation finished at 100% that never ran a node.
    """
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    queues = iter([
        ([], [_queue_entry("p1")]),
        ([], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))
    snapshot = {"prompt_id": None, "value": 0, "max": 0,
                "nodes_total": 0, "nodes_done": 0, "node_name": None}

    [queued] = m._relay_snapshot(snapshot)
    assert queued["phase"] == "queued"
    assert queued["progress"] == 0

    events = m._relay_snapshot(snapshot)

    # Exactly one event: the end. No 100% "done" frame ahead of it.
    assert [event["activity_event"] for event in events] == ["end"]
    assert events[0]["phase"] == "queued"
    assert events[0]["progress"] == 0
    assert events[0]["queue_position"] == 0


def test_a_prompt_that_ran_still_reports_its_completion_on_drain(monkeypatch):
    # The guard above must not suppress the normal case.
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    queues = iter([
        ([_queue_entry("p1")], []),
        ([], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))
    snapshot = {"prompt_id": "p1", "value": 1, "max": 2,
                "nodes_total": 1, "nodes_done": 0, "node_name": "KSampler"}

    m._relay_snapshot(snapshot)
    completion, ending = m._relay_snapshot(snapshot)

    assert completion["phase"] == "done"
    assert completion["progress"] == 1
    assert ending["activity_event"] == "end"


def test_a_queued_prompt_with_a_recorded_completion_still_reports_it(monkeypatch):
    """A history write can land while the prompt is still only *queued* from
    the watcher's point of view. A real completion record outranks the
    never-started guard."""
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    queues = iter([
        ([], [_queue_entry("p1")]),
        ([], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))
    snapshot = {"prompt_id": None, "value": 0, "max": 0,
                "nodes_total": 0, "nodes_done": 0, "node_name": None}

    m._relay_snapshot(snapshot)
    asyncio.run(m.broadcast_finished("p1", status="error"))
    completion, ending = m._relay_snapshot(snapshot)

    assert completion["phase"] == "error"
    assert completion["progress"] == 1
    assert ending["activity_event"] == "end"


def test_empty_queue_without_prior_work_does_not_end_an_activity(monkeypatch):
    monkeypatch.setattr(m, "_current_queue_entries", lambda: ([], []))
    assert m._relay_snapshot({"prompt_id": None}) == []


# --- broadcast ------------------------------------------------------------

def test_broadcast_sends_json_to_every_client():
    a, b = FakeWS(), FakeWS()
    _register(a, b)
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    assert a.payloads == [{"prompt_id": "p1", "value": 1, "max": 4}]
    assert b.payloads == a.payloads


def test_broadcast_drops_a_client_that_fails_and_still_serves_the_others():
    good, bad = FakeWS(), FakeWS(fail_on_send=True)
    _register(good, bad)
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    assert bad not in m._clients
    assert good in m._clients
    assert len(good.payloads) == 1


def test_finished_carries_the_prompt_id_and_is_distinguishable():
    """The app keys its Live Activity completion off this, so the message has
    to be tellable apart from a progress tick without guessing."""
    client = FakeWS()
    _register(client)
    asyncio.run(m.broadcast_finished("p1"))
    assert client.payloads == [{"type": "finished", "prompt_id": "p1"}]


def test_broadcast_does_not_wait_on_a_stalled_client(monkeypatch):
    """A suspended/backgrounded client whose send never completes must not
    delay the broadcast (and therefore the completion notification) for
    everyone else. Sends run concurrently and each is time-bounded.

    The stalled client is kept and slowed rather than dropped — see
    test_a_stalled_client_is_slowed_rather_than_disconnected."""
    monkeypatch.setattr(m, "_SEND_TIMEOUT_S", 0.05)

    class StalledWS(FakeWS):
        async def send_str(self, message):
            await asyncio.sleep(10)

    good, stalled = FakeWS(), StalledWS()
    _register(good, stalled)

    async def run():
        loop = asyncio.get_running_loop()
        started = loop.time()
        await m._broadcast({"prompt_id": "p1", "value": 1, "max": 4})
        # Let the background close task run.
        await asyncio.sleep(0)
        return loop.time() - started

    elapsed = asyncio.run(run())
    assert elapsed < 1.0
    assert len(good.payloads) == 1
    assert good in m._clients
    assert stalled in m._clients


def test_broadcast_with_no_clients_is_a_noop():
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))  # must not raise


# --- watch loop -----------------------------------------------------------

def _run_watch_loop_briefly(ticks=6):
    async def main():
        task = asyncio.ensure_future(m._watch_loop())
        await asyncio.sleep(m._TICK_SECONDS * ticks)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
    asyncio.run(main())


def test_watch_loop_broadcasts_once_per_change_not_per_tick(monkeypatch):
    global _registry
    monkeypatch.setattr(m, "_TICK_SECONDS", 0.01)
    _registry = _running(value=1, maximum=10)
    client = FakeWS()
    _register(client)
    _run_watch_loop_briefly()
    assert client.payloads == [{"prompt_id": "p1", "value": 1, "max": 10, "nodes_total": 1, "nodes_done": 0, "node_name": None}]


def test_watch_loop_pushes_each_new_value(monkeypatch):
    global _registry
    monkeypatch.setattr(m, "_TICK_SECONDS", 0.01)
    client = FakeWS()
    _register(client)

    async def main():
        task = asyncio.ensure_future(m._watch_loop())
        for value in (1, 2, 3):
            global _registry
            _registry = _running(value=value, maximum=10)
            await asyncio.sleep(0.05)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    asyncio.run(main())
    assert [p["value"] for p in client.payloads] == [1, 2, 3]


def test_watch_loop_skips_the_registry_read_entirely_with_no_clients(monkeypatch):
    """The loop runs for the life of the server, so the idle path has to stay
    off the registry rather than polling it ten times a second for nobody."""
    monkeypatch.setattr(m, "_TICK_SECONDS", 0.01)
    calls = []
    monkeypatch.setattr(m, "_snapshot", lambda: calls.append(1) or {"prompt_id": None, "value": 0, "max": 0})
    _run_watch_loop_briefly()
    assert calls == []


def test_watch_loop_keeps_sampling_for_relay_with_no_socket_clients(monkeypatch):
    class FakeAppPush:
        @staticmethod
        def is_available():
            return True

        @staticmethod
        def target_count():
            return 1

        @staticmethod
        def live_activity_target_count():
            return 1

    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_TICK_SECONDS", 0.01)
    monkeypatch.setattr(
        m,
        "_snapshot",
        lambda: {"prompt_id": "p1", "value": 1, "max": 10},
    )
    monkeypatch.setattr(
        m,
        "_relay_snapshot",
        lambda _snapshot: [{"phase": "generating", "prompt_id": "p1"}],
    )
    queued = []
    monkeypatch.setattr(
        m, "_queue_relay", lambda payload: queued.append(payload)
    )

    _run_watch_loop_briefly()

    assert queued == [{"phase": "generating", "prompt_id": "p1"}]


def test_non_retryable_keyframe_rejection_is_dropped_but_logged(caplog, monkeypatch):
    """A target that hard-rejects the keyframe must not wedge the FIFO.

    Retrying a 403 forever would stall every later keyframe behind it, so the
    frame is dropped — but that device's activity is now stranded, which is a
    warning, not a silent success.
    """
    class FakeAppPush:
        calls = []

        @classmethod
        def send_live_activity(cls, payload, owner=None):
            cls.calls.append(payload)
            return {"sent": 1, "pruned": 0, "total": 2, "retryable": 0, "failed": 1}

    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({
            "phase": "done", "prompt_id": "p1", "delivery": "keyframe",
            "activity_event": "end",
        })
        await m._relay_task

    with caplog.at_level("WARNING"):
        asyncio.run(run())

    # Sent once, not retried in a loop.
    assert len(FakeAppPush.calls) == 1
    assert not m._relay_keyframes
    assert "rejected it non-retryably" in caplog.text


def test_keyframe_relay_failure_is_retried_until_delivered(monkeypatch):
    class FakeAppPush:
        calls = []

        @classmethod
        def send_live_activity(cls, payload, owner=None):
            cls.calls.append(payload)
            if len(cls.calls) == 1:
                return {"sent": 0, "pruned": 0, "total": 1}
            return {"sent": 1, "pruned": 0, "total": 1}

    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_RETRY_SECONDS", 0.01)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({
            "phase": "done", "prompt_id": "p1", "delivery": "keyframe",
            "activity_event": "update",
        })
        await m._relay_task

    asyncio.run(run())

    assert FakeAppPush.calls == [
        {
            "phase": "done", "prompt_id": "p1", "delivery": "keyframe",
            "activity_event": "update",
        },
        {
            "phase": "done", "prompt_id": "p1", "delivery": "keyframe",
            "activity_event": "update",
        },
    ]


def test_keyframe_retry_delays_only_its_own_lane(monkeypatch):
    calls = []

    def send(payload, owner):
        calls.append((owner, payload["prompt_id"]))
        retry = len(calls) == 1
        return {"retryable": int(retry), "total": 1, "sent": int(not retry)}

    monkeypatch.setattr(m, "_mobile_app_push", types.SimpleNamespace(send_live_activity=send))
    monkeypatch.setattr(m, "_RELAY_RETRY_SECONDS", 0.02)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        for owner, prompt_id in (("u1", "p1"), ("u1", "p2"), ("u2", "p3")):
            m._queue_relay({"_owner": owner, "prompt_id": prompt_id, "delivery": "keyframe"})
        await m._relay_task

    asyncio.run(run())
    assert calls == [("u1", "p1"), ("u2", "p3"), ("u1", "p1"), ("u1", "p2")]


def test_keyframes_are_fifo_while_routine_progress_keeps_only_latest(monkeypatch):
    class FakeAppPush:
        calls = []

        @classmethod
        def send_live_activity(cls, payload, owner=None):
            cls.calls.append(payload)
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_COALESCE_SECONDS", 0.0)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({"prompt_id": "old-routine", "delivery": "routine"})
        m._queue_relay({"prompt_id": "p1", "phase": "done", "delivery": "keyframe"})
        m._queue_relay({"prompt_id": "p2", "progress": 0, "delivery": "keyframe"})
        m._queue_relay({"prompt_id": "p2", "progress": 0.2, "delivery": "routine"})
        m._queue_relay({"prompt_id": "p2", "progress": 0.4, "delivery": "routine"})
        await m._relay_task

    asyncio.run(run())
    assert [(p["prompt_id"], p.get("progress")) for p in FakeAppPush.calls] == [
        ("p1", None),
        ("p2", 0),
        ("p2", 0.4),
    ]


def test_restart_restores_active_lifecycle_and_durable_keyframe_outbox(monkeypatch):
    m._relay_was_active = True
    m._relay_last_prompt_id = "p1"
    m._relay_active_prompt_id = "p1"
    m._relay_active_prompt_was_running = True
    m._relay_last_payload = {
        "prompt_id": "p1",
        "workflow_label": "Portrait",
        "started_at": 1_786_000_000,
    }
    m._relay_finished_phases["p1"] = "done"
    m._relay_keyframes.append(({
        "phase": "generating",
        "prompt_id": "p1",
        "delivery": "keyframe",
        "activity_event": "update",
        "started_at": 1_786_000_000,
    }, 123.0))
    m._save_relay_state()

    m._relay_was_active = False
    m._relay_last_prompt_id = None
    m._relay_active_prompt_id = None
    m._relay_active_prompt_was_running = False
    m._relay_last_payload = None
    m._relay_finished_phases.clear()
    m._relay_keyframes.clear()
    m._restore_relay_state()

    assert m._relay_was_active is True
    assert m._relay_active_prompt_id == "p1"
    assert m._relay_keyframes[0][1] == 0.0
    assert "started_at" not in m._relay_last_payload
    assert "started_at" not in m._relay_keyframes[0][0]
    monkeypatch.setattr(m, "_current_queue_entries", lambda: ([], []))
    completion, ending = m._relay_snapshot({"prompt_id": "p1"})
    assert ending["activity_event"] == "end"


def test_delivered_keyframe_is_removed_from_the_durable_outbox(monkeypatch):
    class FakeAppPush:
        @classmethod
        def send_live_activity(cls, payload, owner=None):
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({"prompt_id": "p1", "delivery": "keyframe"})
        await m._relay_task

    asyncio.run(run())
    stored = json.loads(open(m._relay_state_path(), encoding="utf-8").read())
    assert stored["keyframes"] == []


def test_watch_loop_survives_a_snapshot_failure(monkeypatch):
    """A registry read can race a ComfyUI-side reload; one bad read must not
    kill the channel for the rest of the server's life."""
    monkeypatch.setattr(m, "_TICK_SECONDS", 0.01)
    client = FakeWS()
    _register(client)
    state = {"calls": 0}

    def flaky():
        state["calls"] += 1
        if state["calls"] == 1:
            raise RuntimeError("registry reloading")
        return {"prompt_id": "p1", "value": 2, "max": 10}

    monkeypatch.setattr(m, "_snapshot", flaky)
    _run_watch_loop_briefly()
    assert client.payloads == [{"prompt_id": "p1", "value": 2, "max": 10}]


# --- connection lifecycle -------------------------------------------------

def test_connecting_mid_run_gets_the_current_state_immediately(monkeypatch):
    """The watch loop only emits on change, so without this a client that
    connects between two ticks would show a blank ring until the next one."""
    global _registry
    _registry = _running(value=7, maximum=10)
    created = []

    def factory(**kwargs):
        ws = FakeWS(**kwargs)
        created.append(ws)
        return ws

    monkeypatch.setattr(m.web, "WebSocketResponse", factory)
    asyncio.run(m.api_progress_ws(object()))
    assert created[0].prepared
    assert created[0].payloads == [{"prompt_id": "p1", "value": 7, "max": 10, "nodes_total": 1, "nodes_done": 0, "node_name": None}]


def test_a_closed_socket_is_not_left_in_the_client_set(monkeypatch):
    monkeypatch.setattr(m.web, "WebSocketResponse", lambda **kwargs: FakeWS(**kwargs))
    asyncio.run(m.api_progress_ws(object()))
    assert m._clients == {}


def test_cleanup_closes_every_socket_and_cancels_the_watch(monkeypatch):
    client = FakeWS()
    _register(client)

    async def main():
        await m.on_startup(None)
        await m.on_cleanup(None)

    asyncio.run(main())
    assert client.closed
    assert m._clients == {}
    # The watch task is awaited to completion, not just cancelled and dropped.
    assert m._watch_task is None


# --- overall node counting -------------------------------------------------

def test_node_counts_are_finished_over_the_whole_graph():
    """The reason these fields exist: `value`/`max` restart at zero on every
    node, so a client drawing them as one bar watches the percentage fall back
    mid-generation. Counting nodes is monotonic."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={
            "1": {"state": _NodeState.Finished, "value": 10, "max": 10},
            "2": {"state": _NodeState.Running, "value": 2, "max": 20},
        },
        node_ids={"1", "2", "3", "4"},
    )
    snap = m._snapshot()
    assert (snap["nodes_done"], snap["nodes_total"]) == (1, 4)
    # The running node's own fraction is still reported, unchanged.
    assert (snap["value"], snap["max"]) == (2, 20)


def test_cached_nodes_count_as_done():
    """`execution.py` calls finish_progress for a cache hit, so a re-run with
    most of the graph cached reports most of it done immediately instead of
    crawling and then jumping at the end."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={
            "1": {"state": _NodeState.Finished, "value": 1, "max": 1},
            "2": {"state": _NodeState.Finished, "value": 1, "max": 1},
            "3": {"state": _NodeState.Running, "value": 0, "max": 20},
        },
        node_ids={"1", "2", "3"},
    )
    snap = m._snapshot()
    assert (snap["nodes_done"], snap["nodes_total"]) == (2, 3)


def test_errored_nodes_count_as_done_so_progress_cannot_stall():
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"1": {"state": _NodeState.Error, "value": 0, "max": 1}},
        node_ids={"1", "2"},
    )
    assert m._snapshot()["nodes_done"] == 1


def test_pending_nodes_are_not_counted_as_done():
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={
            "1": {"state": _NodeState.Pending, "value": 0, "max": 1},
            "2": {"state": _NodeState.Running, "value": 1, "max": 4},
        },
        node_ids={"1", "2"},
    )
    assert m._snapshot()["nodes_done"] == 0


def test_cache_skipped_nodes_count_as_done_via_execution_cached():
    """Nodes satisfied entirely from cache never enter the execution list, so
    the registry never hears about them — the desktop frontend learns of them
    from `execution_cached` and marks them done instantly. These counts must
    agree with that bar: a 15-of-18-cached re-run reads 17/18 while its third
    real node runs, not 2/18."""
    global _registry
    cached = {str(i) for i in range(4, 19)}
    _registry = _Registry(
        prompt_id="p-cached",
        nodes={
            "1": {"state": _NodeState.Finished, "value": 1, "max": 1},
            "2": {"state": _NodeState.Finished, "value": 1, "max": 1},
            "3": {"state": _NodeState.Running, "value": 14, "max": 20},
        },
        node_ids={str(i) for i in range(1, 19)},
    )
    m._remember_cached_nodes("p-cached", cached)
    try:
        snap = m._snapshot()
        assert (snap["nodes_done"], snap["nodes_total"]) == (17, 18)
    finally:
        m._cached_node_ids_by_prompt.clear()


def test_execution_cached_overlap_with_registry_is_not_double_counted():
    """A cached node that also entered the execution list gets finish_progress
    AND appears in execution_cached; union, never sum."""
    global _registry
    _registry = _Registry(
        prompt_id="p-overlap",
        nodes={
            "1": {"state": _NodeState.Finished, "value": 1, "max": 1},
        },
        node_ids={"1", "2"},
    )
    m._remember_cached_nodes("p-overlap", {"1"})
    try:
        assert m._snapshot()["nodes_done"] == 1
    finally:
        m._cached_node_ids_by_prompt.clear()


def test_cached_sets_are_scoped_to_their_prompt():
    global _registry
    _registry = _Registry(
        prompt_id="p-current",
        nodes={"1": {"state": _NodeState.Running, "value": 0, "max": 4}},
        node_ids={"1", "2"},
    )
    m._remember_cached_nodes("p-previous", {"1", "2"})
    try:
        assert m._snapshot()["nodes_done"] == 0
    finally:
        m._cached_node_ids_by_prompt.clear()


def test_remembered_cached_prompts_are_bounded():
    for i in range(10):
        m._remember_cached_nodes(f"p{i}", {"1"})
    try:
        assert len(m._cached_node_ids_by_prompt) == m._CACHED_PROMPTS_KEPT
        assert "p9" in m._cached_node_ids_by_prompt
        assert "p0" not in m._cached_node_ids_by_prompt
    finally:
        m._cached_node_ids_by_prompt.clear()


def test_done_never_exceeds_total():
    """Subgraph expansion can put nodes in the registry that all_node_ids has
    not caught up with. A client dividing the two should never see a ratio
    above 1."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={
            "1": {"state": _NodeState.Finished, "value": 1, "max": 1},
            "2": {"state": _NodeState.Finished, "value": 1, "max": 1},
        },
        node_ids={"1"},
    )
    snap = m._snapshot()
    assert snap["nodes_done"] <= snap["nodes_total"]


def test_missing_dynprompt_degrades_to_zero_rather_than_raising():
    """An older or unusual registry without a dynprompt must not break the
    socket for every client — the fields just read as unknown."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"1": {"state": _NodeState.Running, "value": 1, "max": 2}},
    )
    _registry.dynprompt = None
    snap = m._snapshot()
    assert snap["nodes_total"] == 0
    assert (snap["value"], snap["max"]) == (1, 2)


# --- executing node name ---------------------------------------------------

def test_node_name_prefers_the_user_given_title():
    """"Generating" for two minutes says nothing; the node's own title says
    where in the workflow you are."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"7": {"state": _NodeState.Running, "value": 3, "max": 20}},
        node_ids={"7"},
        graph={"7": {"class_type": "KSampler", "_meta": {"title": "Upscale pass"}}},
    )
    assert m._snapshot()["node_name"] == "Upscale pass"


def test_node_name_falls_back_to_class_type():
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"7": {"state": _NodeState.Running, "value": 3, "max": 20}},
        node_ids={"7"},
        graph={"7": {"class_type": "KSampler"}},
    )
    assert m._snapshot()["node_name"] == "KSampler"


def test_blank_title_falls_back_rather_than_showing_nothing():
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"7": {"state": _NodeState.Running, "value": 1, "max": 2}},
        node_ids={"7"},
        graph={"7": {"class_type": "KSampler", "_meta": {"title": "   "}}},
    )
    assert m._snapshot()["node_name"] == "KSampler"


def test_unknown_node_degrades_to_no_name_rather_than_raising():
    """A prompt mid-expansion can have a running id the graph has not caught up
    with. This runs on the node's event loop every 0.1s — it must not take the
    socket down for every client."""
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"missing": {"state": _NodeState.Running, "value": 1, "max": 2}},
        node_ids={"missing"},
        graph={},
    )
    snap = m._snapshot()
    assert snap["node_name"] is None
    assert (snap["value"], snap["max"]) == (1, 2)


def test_no_running_node_reports_no_name():
    global _registry
    _registry = _Registry(
        prompt_id="p1",
        nodes={"1": {"state": _NodeState.Finished, "value": 1, "max": 1}},
        node_ids={"1"},
        graph={"1": {"class_type": "KSampler"}},
    )
    assert m._snapshot()["node_name"] is None


# --- cadence negotiation ---------------------------------------------------
#
# The 10 Hz push is right on a LAN and wrong on a long-haul tunnel, where each
# message costs an ack in both directions and a link that cannot sustain the
# packet rate spends its time renegotiating its path instead of carrying data.
# These cover the two halves of the answer: what a client can ask for, and
# what the server does anyway when a client is visibly not keeping up.

class _TextMsg:
    type = m.WSMsgType.TEXT

    def __init__(self, data):
        self.data = data


def test_a_client_that_never_negotiates_keeps_the_full_rate():
    """Upgrading the node alone must not change what a shipped app receives."""
    client = FakeWS()
    state = _register(client)
    assert state.interval == 0.0

    async def main():
        for value in (1, 2, 3):
            await m._broadcast({"prompt_id": "p1", "value": value, "max": 10})

    asyncio.run(main())
    assert [p["value"] for p in client.payloads] == [1, 2, 3]


def test_a_slow_client_gets_the_newest_snapshot_not_a_backlog():
    """Coalescing is last-writer-wins. A client on a slow cadence sees fewer
    snapshots, never staler ones — the alternative is a queue that grows for
    exactly as long as the link is struggling."""
    client = FakeWS()
    state = _register(client, interval=5.0)

    async def main():
        for value in (1, 2, 3, 4):
            await m._broadcast({"prompt_id": "p1", "value": value, "max": 10})
        held = [p["value"] for p in client.payloads]
        # Pretend the interval elapsed rather than sleeping five seconds.
        state.last_sent = 0.0
        await m._flush()
        return held, [p["value"] for p in client.payloads]

    held, delivered = asyncio.run(main())
    assert held == [1]
    assert delivered == [1, 4]


def test_a_prompt_edge_is_never_coalesced():
    """A slowed-down client still resolves its UI in step with the run: the
    edges that mean something are exempt, only sampler ticks are dropped."""
    client = FakeWS()
    _register(client, interval=5.0)

    async def main():
        await m._broadcast({"prompt_id": "p1", "value": 1, "max": 10})
        await m._broadcast({"prompt_id": "p1", "value": 2, "max": 10})
        await m._broadcast({"prompt_id": "p2", "value": 0, "max": 10})
        await m.broadcast_finished("p2")

    asyncio.run(main())
    assert client.payloads == [
        {"prompt_id": "p1", "value": 1, "max": 10},
        {"prompt_id": "p2", "value": 0, "max": 10},
        {"type": "finished", "prompt_id": "p2"},
    ]


def test_hello_negotiates_a_cadence_and_is_acknowledged():
    client = FakeWS()
    state = _register(client)

    asyncio.run(m._handle_control(client, state, json.dumps({
        "type": "hello", "min_interval_ms": 500,
    })))

    assert state.interval == 0.5
    assert state.negotiated
    ack = client.payloads[-1]
    assert ack["type"] == "hello_ack"
    assert ack["protocol"] == m._PROTOCOL_VERSION
    assert ack["interval_ms"] == 500


def test_a_client_cannot_ask_to_be_served_faster_than_the_watcher_samples():
    client = FakeWS()
    state = _register(client)

    asyncio.run(m._handle_control(client, state, json.dumps({
        "type": "hello", "min_interval_ms": 1,
    })))

    assert state.interval == m._MIN_CLIENT_INTERVAL_S


def test_a_re_probe_cannot_talk_past_a_rate_the_server_forced():
    """The app re-measures after a good run and asks again. That ask must not
    undo live evidence that this particular link cannot take the faster rate."""
    client = FakeWS()
    state = _register(client)

    async def main():
        m._back_off(client, state)
        forced = state.interval
        await m._handle_control(client, state, json.dumps({
            "type": "hello", "min_interval_ms": 100,
        }))
        return forced

    forced = asyncio.run(main())
    assert forced == pytest.approx(m._MIN_CLIENT_INTERVAL_S * 2)
    assert state.interval == forced


def test_ping_is_answered_with_the_sequence_and_stamp_it_carried():
    """The app's probe measures loss and jitter, so a pong has to be
    attributable to the ping that caused it."""
    client = FakeWS()
    state = _register(client)

    asyncio.run(m._handle_control(client, state, json.dumps({
        "type": "ping", "seq": 7, "t": 1234,
    })))

    pong = client.payloads[-1]
    assert pong["type"] == "pong"
    assert pong["seq"] == 7
    assert pong["t"] == 1234


def test_a_stalled_client_is_slowed_rather_than_disconnected(monkeypatch):
    """Dropping a socket that cannot keep up forces a reconnect, which costs
    more packets over exactly the link that was already struggling. 3.2.4
    detected this condition and then discarded the signal."""
    monkeypatch.setattr(m, "_SEND_TIMEOUT_S", 0.01)

    class StalledWS(FakeWS):
        async def send_str(self, message):
            await asyncio.sleep(10)

    stalled = StalledWS()
    state = _register(stalled)

    async def main():
        for _ in range(m._SLOW_SENDS_BEFORE_BACKOFF):
            await m._broadcast({"prompt_id": "p1", "value": 1, "max": 10})

    asyncio.run(main())
    assert stalled in m._clients
    assert state.forced
    assert state.interval == pytest.approx(m._MIN_CLIENT_INTERVAL_S * 2)
    assert m._stats["slow_sends"] >= m._SLOW_SENDS_BEFORE_BACKOFF
    assert m._stats["backoffs"] == 1


def test_backoff_stops_at_the_ceiling():
    client = FakeWS()
    state = _register(client)

    async def main():
        for _ in range(20):
            m._back_off(client, state)

    asyncio.run(main())
    assert state.interval == m._BACKOFF_INTERVAL_CEILING_S


def test_an_unrecognised_control_message_is_ignored_rather_than_fatal():
    """An app newer than the node degrades to what this build understands."""
    client = FakeWS()
    state = _register(client)

    async def main():
        await m._handle_control(client, state, "not json at all")
        await m._handle_control(client, state, json.dumps([1, 2]))
        await m._handle_control(client, state, json.dumps({"type": "from_a_newer_app"}))

    asyncio.run(main())
    assert client.sent == []
    assert state.interval == 0.0


def test_the_cadence_is_negotiated_over_the_progress_socket_itself(monkeypatch):
    """3.2.4 read this direction only to notice a close. Reusing it means no
    second endpoint to authenticate, reach, or keep in step."""
    created = []

    def factory(**kwargs):
        ws = FakeWS(
            incoming=[_TextMsg(json.dumps({"type": "hello", "min_interval_ms": 750}))],
            **kwargs
        )
        created.append(ws)
        return ws

    monkeypatch.setattr(m.web, "WebSocketResponse", factory)
    asyncio.run(m.api_progress_ws(object()))

    ack = created[0].payloads[-1]
    assert ack["type"] == "hello_ack"
    assert ack["interval_ms"] == 750


def test_stats_expose_the_backpressure_the_server_saw():
    """The counter that turns "it felt bad last night" into evidence."""
    client = FakeWS()
    _register(client, interval=0.5)
    reported = m.stats()
    assert reported["protocol"] == m._PROTOCOL_VERSION
    assert reported["clients"] == 1
    assert reported["clientIntervalsMs"] == [500]
    assert reported["slowSends"] == 0


# --- per-account routing --------------------------------------------------
#
# With accounts on the server, a broadcast is a disclosure: how far along
# someone else's job is, and the id of the prompt it belongs to. Snapshots
# are queued only for sockets whose viewer may watch the job.


def _viewer(user_id=None, admin=False):
    return {"id": user_id, "admin": admin}


def _register_as(ws, viewer):
    state = _register(ws)
    state.viewer = viewer
    return state


def test_progress_reaches_the_job_owner_while_others_get_only_busy(monkeypatch):
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    mine, theirs = FakeWS(), FakeWS()
    _register_as(mine, _viewer("u1"))
    _register_as(theirs, _viewer("u2"))
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    assert len(mine.sent) == 1
    assert json.loads(mine.sent[0])["prompt_id"] == "p1"
    # The other viewer learns only that the server is occupied: no prompt id,
    # no progress, no node name -- the queue panel uses this to explain why
    # their own pending items are waiting.
    assert len(theirs.sent) == 1
    sanitized = json.loads(theirs.sent[0])
    assert sanitized["foreign_busy"] is True
    assert sanitized["prompt_id"] is None
    assert sanitized["value"] == 0 and sanitized["max"] == 0
    assert sanitized["node_name"] is None


def test_an_administrator_can_watch_any_job(monkeypatch):
    """Mirrors how the auth node already routes ComfyUI's own websocket events
    — owner plus admins — so the two channels do not disagree about who may
    see a running job."""
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    admin = FakeWS()
    _register_as(admin, _viewer("root", admin=True))
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    assert len(admin.sent) == 1


def test_revoked_progress_viewer_is_dropped_before_delivery(monkeypatch):
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    ws = FakeWS()
    state = _register_as(ws, m._viewer_of({"id": "u1", "roles": []}))
    state.resolve_user = lambda: None

    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))

    assert ws not in m._clients
    assert not ws.sent


def test_an_unowned_job_is_visible_to_everyone(monkeypatch):
    """No accounts, or a job queued before the gate existed: there is nobody
    to hide it from, and this is the behaviour the channel has always had."""
    monkeypatch.setattr(m, "_owner_cache", {"p1": None})
    a, b = FakeWS(), FakeWS()
    _register_as(a, dict(m.ANONYMOUS_VIEWER))
    _register_as(b, _viewer("u2"))
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    assert len(a.sent) == 1
    assert len(b.sent) == 1


def test_a_viewer_who_may_not_watch_still_stays_connected(monkeypatch):
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    theirs = FakeWS()
    _register_as(theirs, _viewer("u2"))
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    # They receive the sanitized busy marker, nothing of the job itself.
    assert [json.loads(msg).get("foreign_busy") for msg in theirs.sent] == [True]
    assert theirs in m._clients


def test_a_foreign_finished_event_clears_the_busy_marker(monkeypatch):
    """The registry keeps the last prompt id until a NEW prompt starts, so no
    clearing snapshot would arrive on its own -- the finished edge is what
    takes the busy marker down."""
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    theirs = FakeWS()
    _register_as(theirs, _viewer("u2"))
    asyncio.run(m._broadcast(
        {"type": "finished", "prompt_id": "p1"}, immediate=True))
    assert len(theirs.sent) == 1
    cleared = json.loads(theirs.sent[0])
    assert "foreign_busy" not in cleared
    assert cleared["prompt_id"] is None
    assert "type" not in cleared


def test_a_future_role_can_unlock_foreign_visibility(monkeypatch):
    """The contract is admin-only today, but the predicate is a viewer flag
    the auth node can widen with a role later -- not a hard-coded admin
    check scattered through the routing."""
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    watcher = FakeWS()
    _register_as(watcher, {"id": "u2", "admin": False, "foreign_ok": True})
    asyncio.run(m._broadcast({"prompt_id": "p1", "value": 1, "max": 4}))
    assert len(watcher.sent) == 1
    assert json.loads(watcher.sent[0])["prompt_id"] == "p1"


def test_the_connect_snapshot_respects_the_same_rule(monkeypatch):
    """Connecting mid-run must not be a way to watch a job you otherwise
    could not: the catch-up snapshot is gated exactly like a broadcast."""
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    assert m._may_see(_viewer("u2"), "u1") is False
    assert m._may_see(_viewer("u1"), "u1") is True
    assert m._may_see(_viewer("root", admin=True), "u1") is True
    assert m._may_see(dict(m.ANONYMOUS_VIEWER), None) is True


def test_the_owner_lookup_is_memoised_per_prompt(monkeypatch):
    """The watch loop runs many times a second and the answer cannot change
    for a given job."""
    calls = []

    class _Auth:
        @staticmethod
        def prompt_owner(prompt_tuple):
            calls.append(prompt_tuple)
            return "u1"

        @staticmethod
        def current_user():
            return None

    queue = types.SimpleNamespace(
        get_history=lambda prompt_id=None, map_function=None: {
            prompt_id: map_function({"prompt": ("n", prompt_id, {}, {}, [])})},
    )
    fake_server = types.ModuleType("server")
    fake_server.PromptServer = types.SimpleNamespace(
        instance=types.SimpleNamespace(prompt_queue=queue))
    monkeypatch.setitem(sys.modules, "server", fake_server)
    monkeypatch.setattr(m, "_mobile_auth", _Auth)
    monkeypatch.setattr(m, "_owner_cache", {})

    assert m._owner_of("p9") == "u1"
    assert m._owner_of("p9") == "u1"
    assert len(calls) == 1


def test_relay_frames_are_scoped_to_the_prompt_owner(monkeypatch):
    """A Live Activity frame names the workflow and shows its progress, so it
    is routed like the completion push: resolved to the prompt's owner at
    queue time, with the private routing key stripped before the wire."""
    calls = []

    class FakeAppPush:
        @staticmethod
        def send_live_activity(payload, owner=None):
            calls.append((payload, owner))
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_auth", types.SimpleNamespace())
    monkeypatch.setattr(m, "_owner_cache", {"p1": "u1"})
    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({"phase": "generating", "prompt_id": "p1",
                        "delivery": "keyframe"})
        await m._relay_task

    asyncio.run(run())
    assert calls == [({"phase": "generating", "prompt_id": "p1",
                       "delivery": "keyframe"}, "u1")]


def test_an_unowned_relay_frame_keeps_the_broadcast(monkeypatch):
    """No accounts, or a prompt from before the gate: there is nobody to hide
    the frame from, and every paired device keeps its Live Activity."""
    calls = []

    class FakeAppPush:
        @staticmethod
        def send_live_activity(payload, owner=None):
            calls.append((payload, owner))
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_auth", None)
    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({"phase": "done", "prompt_id": "p1",
                        "delivery": "keyframe"})
        await m._relay_task

    asyncio.run(run())
    assert calls == [({"phase": "done", "prompt_id": "p1",
                       "delivery": "keyframe"}, None)]


def test_a_relay_frame_with_no_known_owner_goes_to_nobody_when_accounts_are_on(monkeypatch):
    """With accounts on, None from the owner lookup can mean "could not be
    determined" (the auth node raised, or the prompt was in neither the queue
    nor history at that instant). Broadcasting that frame would show one
    account's workflow name and progress on every other account's phone."""
    calls = []

    class FakeAppPush:
        @staticmethod
        def send_live_activity(payload, owner=None):
            calls.append((payload, owner))
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_auth", types.SimpleNamespace(is_enabled=lambda: True))
    monkeypatch.setattr(m, "_owner_of", lambda prompt_id: None)
    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({"phase": "generating", "prompt_id": "p1",
                        "delivery": "keyframe"})
        await m._relay_task

    asyncio.run(run())
    assert calls == []
    # Dropped, not kept: an owner that never resolves must not wedge the FIFO.
    assert not m._relay_keyframes


def test_a_relay_frame_stamped_without_an_owner_is_looked_up_again_when_sent(monkeypatch):
    """The stamp is taken at queue time; a miss then may have passed by the
    time the frame is sent. The second answer routes the frame."""
    calls = []
    answers = iter([None, "u1"])

    class FakeAppPush:
        @staticmethod
        def send_live_activity(payload, owner=None):
            calls.append((payload, owner))
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_auth", types.SimpleNamespace(is_enabled=lambda: True))
    monkeypatch.setattr(m, "_owner_of", lambda prompt_id: next(answers))
    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)

    async def run():
        m._queue_relay({"phase": "generating", "prompt_id": "p1",
                        "delivery": "keyframe"})
        await m._relay_task

    asyncio.run(run())
    assert calls == [({"phase": "generating", "prompt_id": "p1",
                       "delivery": "keyframe"}, "u1")]


def test_the_owner_lookup_does_not_memoise_a_miss(monkeypatch):
    """A lookup can land in the instant between the queue popping a finished
    prompt and the history write, finding it in neither. Memoising that None
    would permanently open the prompt's later frames to every viewer."""
    class _Auth:
        @staticmethod
        def prompt_owner(prompt_tuple):
            return "u1"

    queue = types.SimpleNamespace(
        get_history=lambda prompt_id=None, map_function=None: {},
        get_current_queue_volatile=lambda: ([], []),
    )
    fake_server = types.ModuleType("server")
    fake_server.PromptServer = types.SimpleNamespace(
        instance=types.SimpleNamespace(prompt_queue=queue))
    monkeypatch.setitem(sys.modules, "server", fake_server)
    monkeypatch.setattr(m, "_mobile_auth", _Auth)
    monkeypatch.setattr(m, "_owner_cache", {})

    assert m._owner_of("p9") is None
    assert "p9" not in m._owner_cache

    # Once the history write lands, the real owner is found and memoised.
    queue.get_history = lambda prompt_id=None, map_function=None: {
        prompt_id: map_function({"prompt": ("n", prompt_id, {}, {}, [])})}
    assert m._owner_of("p9") == "u1"
    assert m._owner_cache["p9"] == "u1"


def test_the_owner_lookup_walks_the_pending_queue_too(monkeypatch):
    """A job is somebody's from the moment it is queued, not only once it
    runs: the shared resolver checks pending items as well, so a queued-not-
    yet-running prompt's frames are routed to their owner."""
    class _Auth:
        @staticmethod
        def prompt_owner(prompt_tuple):
            return prompt_tuple[3].get("owner")

    queue = types.SimpleNamespace(
        get_history=lambda prompt_id=None, map_function=None: {},
        get_current_queue_volatile=lambda: (
            [], [(2, "p9", {}, {"owner": "u1"}, [])]),
    )
    fake_server = types.ModuleType("server")
    fake_server.PromptServer = types.SimpleNamespace(
        instance=types.SimpleNamespace(prompt_queue=queue))
    monkeypatch.setitem(sys.modules, "server", fake_server)
    monkeypatch.setattr(m, "_mobile_auth", _Auth)
    monkeypatch.setattr(m, "_owner_cache", {})

    assert m._owner_of("p9") == "u1"
    assert m._owner_cache["p9"] == "u1"


def test_both_owner_walks_share_one_implementation():
    """The websocket and the system routes used to hand-roll the same
    history/queue walk; both must now delegate to mobile_viewer_scope's."""
    import mobile_viewer_scope
    import mobile_routes_system

    assert m._owner_of.__module__ == "mobile_progress_ws"
    # Both are thin wrappers over the shared resolver.
    import inspect

    assert "resolve_prompt_owner" in inspect.getsource(m._owner_of)
    assert "resolve_prompt_owners" in inspect.getsource(
        mobile_routes_system._may_write_prompts)
    assert callable(mobile_viewer_scope.resolve_prompt_owner)


# --- one Live Activity per account ----------------------------------------

def _owned_entry(prompt_id, owner):
    return (0, prompt_id, {}, {"owner": owner}, [])


def _accounts_on(monkeypatch):
    unknown = object()

    def lookup(entry):
        owner = entry[3].get("owner")
        return unknown if owner == "?" else owner

    monkeypatch.setattr(m, "_mobile_auth", types.SimpleNamespace(
        is_enabled=lambda: True,
        prompt_owner_or_unknown=lookup,
        OWNER_UNKNOWN=unknown,
    ))
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)


def _running_snapshot(prompt_id):
    return {"prompt_id": prompt_id, "value": 1, "max": 2,
            "nodes_total": 1, "nodes_done": 0, "node_name": "KSampler"}


def _by_owner(events):
    return [(e["_owner"], e["prompt_id"], e["phase"], e["activity_event"])
            for e in events]


def test_an_owners_activity_ends_when_another_accounts_job_runs_next(monkeypatch):
    """u1's job finishes and u2's starts. u1's phone gets its completion and
    its `end`; it must not be left on u1's last frame while u2 runs."""
    _accounts_on(monkeypatch)
    queues = iter([
        ([_owned_entry("a", "u1")], [_owned_entry("b", "u2")]),
        ([_owned_entry("b", "u2")], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))

    first = m._relay_snapshot(_running_snapshot("a"))
    assert ("u1", "a", "generating", "update") in _by_owner(first)

    events = m._relay_snapshot(_running_snapshot("b"))
    assert _by_owner(events) == [
        ("u1", "a", "done", "update"),
        ("u1", "a", "done", "end"),
        ("u2", "b", "generating", "update"),
    ]
    assert events[2]["progress"] == 0.0
    assert set(m._relay_owner_lanes) == {"u2"}


def test_an_owner_waiting_behind_another_accounts_job_sees_their_own_queue(monkeypatch):
    """queue_position counts the owner's own jobs only, and each owner with
    queued work gets their own `queued` frame, not just the owner of the next
    entry."""
    _accounts_on(monkeypatch)
    queue = (
        [_owned_entry("a", "u1")],
        [_owned_entry("b", "u2"), _owned_entry("c", "u1"),
         _owned_entry("d", "u2"), _owned_entry("e", "u2")],
    )
    monkeypatch.setattr(m, "_current_queue_entries", lambda: queue)

    events = {e["_owner"]: e for e in m._relay_snapshot(_running_snapshot("a"))}

    assert events["u1"]["prompt_id"] == "a"
    assert events["u1"]["phase"] == "generating"
    assert events["u1"]["queue_position"] == 1  # c, not b, d, e as well
    assert events["u2"]["prompt_id"] == "b"
    assert events["u2"]["phase"] == "queued"
    assert events["u2"]["queue_position"] == 3
    assert events["u2"]["node_name"] is None  # nothing of u1's job leaks


def test_queued_frames_reach_every_owner_when_nothing_is_running(monkeypatch):
    _accounts_on(monkeypatch)
    queue = ([], [_owned_entry("a", "u1"), _owned_entry("b", "u2")])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: queue)

    events = m._relay_snapshot(_running_snapshot(None))

    assert sorted(_by_owner(events)) == [
        ("u1", "a", "queued", "update"),
        ("u2", "b", "queued", "update"),
    ]
    assert all(e["queue_position"] == 1 for e in events)


def test_an_unowned_job_has_no_activity_when_accounts_are_on(monkeypatch):
    _accounts_on(monkeypatch)
    monkeypatch.setattr(m, "_current_queue_entries",
                        lambda: ([_owned_entry("a", None)], []))
    assert m._relay_snapshot(_running_snapshot("a")) == []


def test_an_undeterminable_owner_holds_every_activity_where_it_is(monkeypatch):
    """"Cannot say whose" is not "gone": ending u1's activity on that
    observation could close it while u1's job is still in the queue."""
    _accounts_on(monkeypatch)
    queues = iter([
        ([_owned_entry("a", "u1")], []),
        ([_owned_entry("a", "?")], []),
    ])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))
    m._relay_snapshot(_running_snapshot("a"))

    assert m._relay_snapshot(_running_snapshot("a")) == []
    assert m._relay_owner_lanes["u1"]["was_active"] is True


def test_owner_lanes_survive_a_restart(monkeypatch):
    _accounts_on(monkeypatch)
    monkeypatch.setattr(m, "_current_queue_entries",
                        lambda: ([_owned_entry("a", "u1")], []))
    m._relay_snapshot(_running_snapshot("a"))
    m._save_relay_state()
    m._relay_owner_lanes.clear()

    m._restore_relay_state()

    monkeypatch.setattr(m, "_current_queue_entries", lambda: ([], []))
    assert _by_owner(m._relay_snapshot(_running_snapshot("a"))) == [
        ("u1", "a", "done", "update"),
        ("u1", "a", "done", "end"),
    ]


def test_routine_frames_coalesce_per_owner(monkeypatch):
    """One account's sampler tick must not replace another account's pending
    routine frame: both owners' latest states are delivered."""
    calls = []

    class FakeAppPush:
        @staticmethod
        def send_live_activity(payload, owner=None):
            calls.append((owner, payload["progress"]))
            return {"sent": 1, "pruned": 0, "total": 1, "retryable": 0}

    monkeypatch.setattr(m, "_mobile_app_push", FakeAppPush)
    monkeypatch.setattr(m, "_mobile_auth", types.SimpleNamespace(is_enabled=lambda: True))
    monkeypatch.setattr(m, "_RELAY_COALESCE_SECONDS", 0.0)
    monkeypatch.setattr(m, "_RELAY_MIN_SEND_GAP_SECONDS", 0.0)
    monkeypatch.setattr(m, "_RELAY_PUMP_TICK_SECONDS", 0.001)

    async def run():
        m._queue_relay({"prompt_id": "a", "progress": 0.1, "delivery": "routine", "_owner": "u1"})
        m._queue_relay({"prompt_id": "b", "progress": 0.0, "delivery": "routine", "_owner": "u2"})
        m._queue_relay({"prompt_id": "a", "progress": 0.2, "delivery": "routine", "_owner": "u1"})
        await m._relay_task

    asyncio.run(run())
    assert sorted(calls) == [("u1", 0.2), ("u2", 0.0)]


def _install_history(monkeypatch, history):
    queue = types.SimpleNamespace(history=history)
    fake = types.ModuleType("server")
    fake.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(prompt_queue=queue))
    monkeypatch.setitem(sys.modules, "server", fake)


def _running_then_idle(monkeypatch):
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    queues = iter([([_queue_entry("p1")], []), ([], []), ([], []), ([], [])])
    monkeypatch.setattr(m, "_current_queue_entries", lambda: next(queues))
    return {"prompt_id": "p1", "value": 1, "max": 2,
            "nodes_total": 1, "nodes_done": 0, "node_name": "KSampler"}


def test_a_failed_run_that_left_the_queue_first_ends_as_an_error(monkeypatch):
    """The queue is watched faster than completion is announced; history is
    the authority on how the prompt ended."""
    _install_history(monkeypatch, {"p1": {"status": {"status_str": "error"}}})
    snapshot = _running_then_idle(monkeypatch)

    m._relay_snapshot(snapshot)
    completion, ending = m._relay_snapshot(snapshot)

    assert completion["phase"] == "error"
    assert ending["activity_event"] == "end"


def test_a_run_missing_from_history_is_reported_done_at_once(monkeypatch):
    """History is written as the prompt leaves the running list, so a prompt
    it lacks was cleared: the lane must not wait and miss the next run."""
    _install_history(monkeypatch, {})
    snapshot = _running_then_idle(monkeypatch)

    m._relay_snapshot(snapshot)
    completion, ending = m._relay_snapshot(snapshot)

    assert completion["phase"] == "done"
    assert ending["activity_event"] == "end"


def test_a_hand_off_reports_the_old_run_and_starts_the_next_in_one_step(monkeypatch):
    _install_history(monkeypatch, {})
    monkeypatch.setattr(m, "_workflow_label", lambda prompt_id: None)
    lane = m._new_relay_lane()
    m._relay_lane_step(lane, {}, [_queue_entry("p1")], [])
    events = m._relay_lane_step(lane, {}, [_queue_entry("p2")], [])

    assert [(e["prompt_id"], e["phase"]) for e in events][0] == ("p1", "done")
    assert any(e["prompt_id"] == "p2" for e in events)


def _use_real_state_path(monkeypatch, tmp_path):
    push = tmp_path / "__mobile" / "push"
    cache = tmp_path / "cache"
    cache.mkdir()
    monkeypatch.setattr(folder_paths, "get_user_directory", lambda: str(tmp_path))
    monkeypatch.setattr(m._mobile_common, "CACHE_DIR", str(cache))
    monkeypatch.setattr(m, "_relay_state_path", _REAL_RELAY_STATE_PATH)
    return push, cache


def test_relay_state_lives_in_the_push_directory(monkeypatch, tmp_path):
    push, cache = _use_real_state_path(monkeypatch, tmp_path)
    m._relay_keyframes.append(({"prompt_id": "p1", "delivery": "keyframe"}, 1.0))
    m._save_relay_state()
    assert (push / "live_activity_relay_state.json").exists()
    assert not (cache / "live_activity_relay_state.json").exists()


def test_relay_state_recovers_an_outbox_left_in_the_cache_directory(monkeypatch, tmp_path):
    push, cache = _use_real_state_path(monkeypatch, tmp_path)
    (cache / "live_activity_relay_state.json").write_text(json.dumps({
        "version": m._RELAY_STATE_VERSION,
        "was_active": True,
        "active_prompt_id": "p1",
        "keyframes": [{"prompt_id": "p1", "delivery": "keyframe"}],
    }), encoding="utf-8")
    m._restore_relay_state()
    assert m._relay_active_prompt_id == "p1"
    assert [p["prompt_id"] for p, _ in m._relay_keyframes] == ["p1"]
    assert (push / "live_activity_relay_state.json").exists()
    # Other user folders share the cache, so the copy there stays.
    assert (cache / "live_activity_relay_state.json").exists()


def test_relay_state_prefers_the_push_directory_copy(monkeypatch, tmp_path):
    push, cache = _use_real_state_path(monkeypatch, tmp_path)
    push.mkdir(parents=True)
    for folder, prompt in ((push, "new"), (cache, "old")):
        (folder / "live_activity_relay_state.json").write_text(json.dumps({
            "version": m._RELAY_STATE_VERSION,
            "was_active": True,
            "active_prompt_id": prompt,
        }), encoding="utf-8")
    m._restore_relay_state()
    assert m._relay_active_prompt_id == "new"


def test_relay_state_restore_with_no_file_anywhere_is_a_noop(monkeypatch, tmp_path):
    _use_real_state_path(monkeypatch, tmp_path)
    m._restore_relay_state()
    assert m._relay_active_prompt_id is None


