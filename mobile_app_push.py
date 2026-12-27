"""App push targets — notifications delivered to the native app via the relay.

This is the paid/native path, parallel to the self-hosted web push in
mobile_web_push.py. Instead of sending directly to a browser, the node POSTs a
completion event to the push relay (a service the app maker controls), which
holds the APNs key and fans out to the paired devices.

A "target" is one server entry in one device's app: {relay_url, pairing_code,
server_id, label}. The node stores a list, so one server can notify several
devices, and the same device can be paired with several servers (each server
keeps its own list). One device can also hold several targets here: the app
lets a server be added more than once, signed in as a different account each
time, and `server_id` is what keeps those entries' notifications apart.

Pairing is automatic: when the user adds this server in the app, the app calls
POST /mobile/api/push/app-targets with its relay URL + pairing code — no typing.

Sending is blocking (requests), so callers on the event loop must invoke
send_completion / send_test via run_in_executor.
"""
import json
import math
import os
import threading
import time
from urllib.parse import urlsplit

import mobile_push_prefs as _mobile_push_prefs
from json_cache_io import atomic_write_json

_LOG_PREFIX = "[\033[34mMobile Push\033[0m]"

try:
    import requests  # pulled in by pywebpush; also used widely by ComfyUI
    _REQUESTS_AVAILABLE = True
except Exception:  # pragma: no cover
    _REQUESTS_AVAILABLE = False

_lock = threading.Lock()
_targets = None  # cached list of {relay_url, pairing_code, label, added}
_last_live_routine_sent = {}

# App builds use this relay. Self-hosted/development relays must be opted in by
# the ComfyUI administrator as a comma-separated list of HTTPS origins; a web
# client cannot turn this completion-event POST endpoint into arbitrary SSRF.
_OFFICIAL_RELAY_ORIGIN = "https://comfyui-mobile-frontend-push.cosmicbuffalo.workers.dev"
_EXTRA_RELAYS_ENV = "COMFYUI_MOBILE_APP_PUSH_RELAYS"
_PAIRING_ENV = "COMFYUI_MOBILE_APP_PUSH"

# Ceiling on paired devices. See add_target for why this exists.
MAX_TARGETS = 16

_TRUTHY = ("1", "true", "yes", "on")
_FALSEY = ("0", "false", "no", "off")


def pairing_enabled() -> bool:
    """Whether the pairing endpoints accept writes.

    On by default: the relay allowlist means a paired client can only direct
    completion events at an origin the administrator already trusts, so there
    is no reason to require an env var before notifications work.
    Administrators who want it off set the var to a false value — unset and
    blank both mean "never touched it", i.e. the default.

    Threat model (explicit): ComfyUI has no accounts, so any client that can
    reach these endpoints can already queue prompts, read every output via
    /view, and delete files. Registering a pairing lets such a client receive
    completion events (prompt id, status, output count) it could already
    observe directly — nothing more. That is why pairing does not add its own
    user-confirmation step; operators exposing ComfyUI to untrusted clients
    should authenticate at the proxy layer or set the var to 0. Documented in
    CUEFORGE_PRIVACY.md under "Turning it off".
    """
    raw = os.environ.get(_PAIRING_ENV)
    if raw is None:
        return True
    raw = raw.strip().lower()
    if raw in _FALSEY:
        return False
    if raw in _TRUTHY:
        return True
    # Unparseable (including blank) is not a decision — don't read it as one.
    return True


def is_available():
    return _REQUESTS_AVAILABLE


def _targets_path():
    return _mobile_push_prefs._push_path("app_targets.json")


_TARGETS_RETRY_SECONDS = 30
_targets_retry_at = 0.0


def _load_targets():
    global _targets, _targets_retry_at
    if _targets is not None:
        return _targets
    # Only a missing file means nobody is paired: any other read error is
    # raised, or the next save would unpair every device. The relay asks on
    # every tick from the event loop, so a failing disk is not asked each time.
    if time.monotonic() < _targets_retry_at:
        raise OSError("App targets unreadable")
    try:
        with open(_targets_path(), "r", encoding="utf-8") as f:
            loaded = json.load(f)
    except FileNotFoundError:
        loaded = []
    except OSError:
        _targets_retry_at = time.monotonic() + _TARGETS_RETRY_SECONDS
        raise
    except (ValueError, RecursionError) as exc:
        print(f"{_LOG_PREFIX} failed to read app targets, starting empty: {exc}", flush=True)
        loaded = []
    _targets = loaded if isinstance(loaded, list) else []
    return _targets


def _save_targets():
    # Atomic: a crash or full disk mid-write would otherwise leave truncated
    # JSON that every later load rejects, silently unpairing every device.
    atomic_write_json(_targets_path(), _targets, prefix=".app_targets.")


def _https_origin(url) -> str | None:
    """Return a canonical HTTPS origin, rejecting credentials and URL paths."""
    if not isinstance(url, str) or not url or url != url.strip() or len(url) >= 2048:
        return None
    try:
        parsed = urlsplit(url)
        if (
            parsed.scheme.lower() != "https"
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path not in ("", "/")
            or parsed.query
            or parsed.fragment
        ):
            return None
        port = parsed.port
    except ValueError:
        return None
    host = parsed.hostname.lower()
    # urlsplit strips IPv6 brackets from hostname; restore them in the origin.
    if ":" in host:
        host = f"[{host}]"
    return f"https://{host}{f':{port}' if port not in (None, 443) else ''}"


def _allowed_relay_origins() -> set[str]:
    allowed = {_OFFICIAL_RELAY_ORIGIN}
    for configured in os.environ.get(_EXTRA_RELAYS_ENV, "").split(","):
        origin = _https_origin(configured.strip())
        if origin:
            allowed.add(origin)
    return allowed


def allowed_relay_origins() -> list[str]:
    """Relay origins accepted by this server, for the app capability probe."""
    return sorted(_allowed_relay_origins())


def _normalize_relay_url(url) -> str | None:
    origin = _https_origin(url)
    if origin is None or origin not in _allowed_relay_origins():
        return None
    return origin


def _owned_by(targets, owner):
    """The subset of `targets` belonging to `owner`.

    `owner` is None on a server with no accounts, where "everyone's devices"
    and "this person's devices" are the same set — that is the single-user
    behaviour this node has always had, and it stays exactly as it was.

    With an owner, a pairing registered before this file knew about owners has
    no `user_id` and belongs to nobody, so it is excluded. That silences
    notifications for a device paired on an older build until it re-pairs,
    which is the right way round: the alternative is broadcasting one person's
    completions to whoever happened to pair first.
    """
    if owner is None:
        return list(targets)
    return [t for t in targets if t.get("user_id") == owner]


def list_targets(owner=None):
    """Return a sanitized view (no full pairing code) for display in the UI."""
    with _lock:
        targets = _owned_by(_load_targets(), owner)
        return [
            {
                "label": t.get("label") or "Device",
                "relay_url": t.get("relay_url"),
                # Only the tail of the code, enough to distinguish devices.
                "code_hint": (t.get("pairing_code") or "")[-4:],
                # Which app entry this is, for a phone holding two of them.
                "server_id": t.get("server_id"),
                "added": t.get("added"),
            }
            for t in targets
            if t.get("notifications", True) is not False
        ]


def target_count(owner=None) -> int:
    """How many devices list_targets would show — the two must agree.

    Live-Activity-only targets (notifications switched off) are excluded
    exactly as the listing excludes them; counting them here let the
    add-response report more devices than the settings screen lists.
    """
    with _lock:
        return sum(
            1 for t in _owned_by(_load_targets(), owner)
            if t.get("notifications", True) is not False
        )


def live_activity_target_count() -> int:
    """Targets that opted into server-driven ActivityKit state."""
    with _lock:
        return sum(1 for target in _load_targets() if target.get("live_activity") is True)


def _verify_pairing(relay_url: str, pairing_code: str,
                    live_activity: bool = False) -> bool:
    """Best-effort check that `pairing_code` is a real, known pairing on
    `relay_url` before this server starts sending it events.

    Without this, any non-empty string would be accepted: a typo or garbage
    code self-heals after one wasted POST (the relay's 404 prunes it via
    `_send`), but a code an attacker actually controls — paired with their
    own device via the relay's own /pair flow — would sit there
    indefinitely, and this server would notify them of every completion
    forever. Notification targets reuse /event with a test payload (which also
    confirms the pairing on-device); live-only targets use the side-effect-free
    /live-activity/verify endpoint.

    Fails OPEN on anything other than a definitive rejection — a relay
    hiccup during verification shouldn't block a legitimate pairing the way
    it would if this call itself became a new point of failure. Both 404
    (unknown_pairing) and 400 (invalid_pairing_code — the relay rejects a
    pairing code that doesn't even match its expected shape) are definitive:
    verified live against the production relay, a malformed code comes back
    400, not 404, and both mean this code will never work no matter how
    long it sits in the target list. Calls `requests.post` directly rather
    than going through `_post_event` so it can tell those apart instead of
    collapsing everything non-200 into the same "error" bucket that
    function's regular send-path callers want.
    """
    if not _REQUESTS_AVAILABLE:
        return True
    url = relay_url + ("/live-activity/verify" if live_activity else "/event")
    body = {"pairing_code": pairing_code}
    if not live_activity:
        body.update({
            "status": "test",
            "title": "CueForge paired",
            "body": "This device will be notified when a generation finishes.",
        })
    try:
        resp = requests.post(url, json=body, timeout=10)
    except Exception as exc:
        print(f"{_LOG_PREFIX} pairing verification request failed, allowing: {exc}", flush=True)
        return True
    if resp.status_code in (400, 404):
        return False
    if resp.status_code != 200:
        print(
            f"{_LOG_PREFIX} pairing verification got {resp.status_code} from "
            f"the relay, allowing (not a definitive rejection)",
            flush=True,
        )
    return True


def _same_entry(stored, relay_url, pairing_code, server_id, owner) -> bool:
    """Whether `stored` is the pairing a new registration replaces.

    The app identifies each of its server entries by `server_id`, and one phone
    can hold two entries for this server, signed in as different accounts.
    Keying on the device alone made the second pairing overwrite the first, so
    only one entry ever heard anything. With both ids present they decide.

    A stored target without a `server_id` predates the app sending one. It is
    this device's earlier registration, so the new one upgrades it in place, but
    only within the same account: another account's legacy pairing is that
    entry's to replace when it next pairs. A registration without a `server_id`
    is an app that predates it, and keeps the old one-per-device rule.
    """
    if (
        _normalize_relay_url(stored.get("relay_url")) != relay_url
        or stored.get("pairing_code") != pairing_code
    ):
        return False
    stored_server_id = stored.get("server_id")
    if not server_id:
        return True
    if stored_server_id:
        return stored_server_id == server_id
    return _mine(stored, owner)


def _without_target(targets, relay_url, pairing_code, server_id=None, owner=None):
    """Drop the existing entry this registration replaces, so re-pairing a
    known app entry updates it in place instead of growing the list."""
    return [
        t for t in targets
        if not _same_entry(t, relay_url, pairing_code, server_id, owner)
    ]


def _delivery_key(target):
    """One target's identity when sending: a relay verdict (410 removed, 409
    muted) is about one server entry, never about the device's others."""
    return (target.get("relay_url"), target.get("pairing_code"),
            target.get("server_id"))


def _refuse_if_full(deduped_targets) -> bool:
    """Cap check on an already-deduped list (so re-pairing a stored device is
    never at capacity). Entries whose relay no longer satisfies the allowlist
    are never POSTed to (_post_event treats them as gone) — they're ghosts
    awaiting pruning, so counting them would let a narrowed allowlist refuse
    every new pairing until some completion happens to prune the old entries."""
    live = sum(
        1 for t in deduped_targets
        if _normalize_relay_url(t.get("relay_url")) is not None
    )
    if live < MAX_TARGETS:
        return False
    print(
        f"{_LOG_PREFIX} refusing to add target: already at the "
        f"{MAX_TARGETS}-device limit",
        flush=True,
    )
    return True


def add_target(relay_url, pairing_code, label=None, added=None,
               server_id=None, live_activity=False, server_label=None,
               frequent_updates=None, relevance_score=None, owner=None) -> bool:
    relay_url = _normalize_relay_url(relay_url)
    if relay_url is None:
        return False
    if not isinstance(pairing_code, str) or not pairing_code.strip():
        return False
    pairing_code = pairing_code.strip()
    if not isinstance(server_id, str) or not server_id:
        server_id = None

    # Check the cap BEFORE verifying, not after. Every completion POSTs once
    # per target, so an unbounded list turns this server into a relay-hammering
    # amplifier and drags out every finished generation — but _verify_pairing
    # is itself an outbound relay request that delivers a real push to the
    # paired device. Verifying first would leave that traffic uncapped: anyone
    # who can reach this endpoint could spend a relay round-trip (and buzz
    # someone's phone, if they know their code) on every call, even when the
    # add is certain to be refused. Reject rather than evict: silently dropping
    # a working device to make room for a new one is worse than refusing.
    with _lock:
        if _refuse_if_full(_without_target(
                _load_targets(), relay_url, pairing_code, server_id, owner)):
            return False

    live_activity = live_activity is True
    if not _verify_pairing(relay_url, pairing_code, live_activity=live_activity):
        print(
            f"{_LOG_PREFIX} refusing to add target: relay reports unknown pairing code",
            flush=True,
        )
        return False

    with _lock:
        # Re-check under the lock — the list can have changed while the
        # verification request was in flight.
        current = _load_targets()
        existing = next((
            target for target in current
            if _same_entry(target, relay_url, pairing_code, server_id, owner)
        ), None)
        targets = _without_target(current, relay_url, pairing_code, server_id, owner)
        if _refuse_if_full(targets):
            return False
        entry = {
            "relay_url": relay_url,
            "pairing_code": pairing_code,
            "label": (label or "Device") if isinstance(label, str) else "Device",
            "added": added,
        }
        # Legacy entries omitted `notifications` and therefore mean true.
        # A Live-Activity-only target stays hidden from notification settings
        # and never receives ordinary completion events.
        existing_notifications = (
            existing.get("notifications", True) is not False
            if isinstance(existing, dict) else False
        )
        entry["notifications"] = True if not live_activity else existing_notifications
        if live_activity or (
            isinstance(existing, dict) and existing.get("live_activity") is True
        ):
            entry["live_activity"] = True
        # Who this device belongs to, so completions reach the person whose
        # job finished rather than every phone on the server. Absent on a
        # server with no accounts, which is what "nobody in particular" means
        # everywhere else in this file. Preserved on re-pair with auth off so
        # briefly disabling accounts does not orphan every pairing.
        if isinstance(owner, str) and owner:
            entry["user_id"] = owner
        elif isinstance(existing, dict) and existing.get("user_id"):
            entry["user_id"] = existing["user_id"]
        # Carried through to the relay's /event POST so the iOS app can route
        # a notification tap to the right server when several are paired.
        if server_id:
            entry["server_id"] = server_id
        elif isinstance(existing, dict) and existing.get("server_id"):
            entry["server_id"] = existing["server_id"]
        if isinstance(server_label, str) and server_label.strip():
            entry["server_label"] = server_label.strip()[:200]
        elif isinstance(existing, dict) and existing.get("server_label"):
            entry["server_label"] = existing["server_label"]
        if isinstance(frequent_updates, bool):
            entry["frequent_updates"] = frequent_updates
        elif isinstance(existing, dict) and isinstance(existing.get("frequent_updates"), bool):
            entry["frequent_updates"] = existing["frequent_updates"]
        if (
            isinstance(relevance_score, (int, float))
            and not isinstance(relevance_score, bool)
            and math.isfinite(relevance_score)
        ):
            entry["relevance_score"] = min(max(float(relevance_score), 0.0), 10000.0)
        elif isinstance(existing, dict) and isinstance(existing.get("relevance_score"), (int, float)):
            entry["relevance_score"] = existing["relevance_score"]
        targets.append(entry)
        _targets[:] = targets
        _save_targets()
    return True


def _relay_match_keys(value):
    """Comparison keys for unpairing. Deliberately allowlist-independent: an
    administrator can narrow COMFYUI_MOBILE_APP_PUSH_RELAYS after devices have
    paired, and unpairing only ever removes a push destination, so a relay
    falling off the allowlist must not strand its entries as unremovable.

    Two keys, either may match:
    - the canonical HTTPS origin when the URL parses as one (handles trailing
      slash, case, an explicit :443 — on whichever side has them)
    - the trimmed, case-folded raw spelling, for legacy stored values that
      don't parse as a bare origin (e.g. a path-bearing relay written by a
      release that predates the origin rule)
    The keys are type-tagged so an origin can never equal a raw spelling."""
    keys = set()
    if isinstance(value, str):
        origin = _https_origin(value.strip())
        if origin:
            keys.add(("origin", origin))
        raw = value.strip().rstrip("/").casefold()
        if raw:
            keys.add(("raw", raw))
    return keys


def _mine(stored, owner) -> bool:
    # Unpairing somebody else's phone is not a thing one account may do to
    # another. With no accounts on the server, every pairing is "mine".
    return owner is None or stored.get("user_id") == owner


def _this_entry(stored, server_id) -> bool:
    # Turning notifications off for one app entry must leave the same phone's
    # other entry for this server paired. An app that sends no server_id
    # predates per-entry targets and removes as before; a stored target with
    # none predates them too, and is this device's to remove.
    if not isinstance(server_id, str) or not server_id:
        return True
    return stored.get("server_id") in (None, server_id)


def remove_target(pairing_code, relay_url=None, notifications_only=False,
                  owner=None, server_id=None) -> int:
    if not isinstance(pairing_code, str) or not pairing_code:
        return 0
    if relay_url is None:
        request_keys = None  # no relay given: match the code on any relay
    else:
        request_keys = _relay_match_keys(relay_url)
        if not request_keys:
            # A relay WAS given but is unusable (empty string, junk). Matching
            # nothing here is load-bearing: falling through to match-any would
            # turn a malformed request into "unpair this code everywhere".
            return 0

    def matches_relay(stored) -> bool:
        if request_keys is None:
            return True
        return bool(request_keys & _relay_match_keys(stored.get("relay_url")))

    with _lock:
        targets = _load_targets()
        affected = 0
        remaining = []
        for target in targets:
            matches = (
                target.get("pairing_code") == pairing_code
                and matches_relay(target)
                and _mine(target, owner)
                and _this_entry(target, server_id)
            )
            if not matches:
                remaining.append(target)
            elif notifications_only is True and target.get("live_activity") is True:
                affected += 1
                remaining.append({**target, "notifications": False})
            else:
                affected += 1
        changed = remaining != targets
        if changed:
            _targets[:] = remaining
            _save_targets()
    return affected


def remove_owned_targets(owner) -> int:
    """Drop every target registered under `owner`; the count removed.

    The account-deletion sweep: pairings for a deleted account would still
    be delivered to if the relay outlived the account, and they anchor no
    one — so on deletion they are purged here rather than left dormant.
    Owner-scoped only: an unowned legacy target has nothing tying it to
    this account, so it stays (same rule as the web-push store).
    """
    if not isinstance(owner, str) or not owner:
        return 0
    with _lock:
        targets = _load_targets()
        remaining = []
        for target in targets:
            if isinstance(target, dict) and target.get("user_id") == owner:
                continue
            remaining.append(target)
        # Count BEFORE the in-place replace below: `_load_targets` hands back
        # the live cache, so `targets` and `_targets` are the same object and
        # a length diff taken afterwards would always read zero.
        removed = len(targets) - len(remaining)
        if removed:
            _targets[:] = remaining
            _save_targets()
        return removed


def remove_live_activity_target(pairing_code, relay_url=None, owner=None,
                                server_id=None) -> int:
    """Remove only the Live Activity role from a native-app target.

    A pairing may carry ordinary completion notifications, Live Activity
    events, or both. The app's per-server Live Activity switch must therefore
    preserve a notification-enabled target while removing a live-only target
    entirely.
    """
    if not isinstance(pairing_code, str) or not pairing_code:
        return 0
    if relay_url is None:
        request_keys = None
    else:
        request_keys = _relay_match_keys(relay_url)
        if not request_keys:
            return 0

    def matches_relay(stored) -> bool:
        if request_keys is None:
            return True
        return bool(request_keys & _relay_match_keys(stored.get("relay_url")))

    with _lock:
        targets = _load_targets()
        affected = 0
        remaining = []
        for target in targets:
            matches = (
                target.get("pairing_code") == pairing_code
                and matches_relay(target)
                and target.get("live_activity") is True
                and _mine(target, owner)
                and _this_entry(target, server_id)
            )
            if not matches:
                remaining.append(target)
                continue

            affected += 1
            if target.get("notifications", True) is not False:
                notification_target = dict(target)
                notification_target.pop("live_activity", None)
                notification_target.pop("server_label", None)
                notification_target.pop("frequent_updates", None)
                notification_target.pop("relevance_score", None)
                remaining.append(notification_target)

        if remaining != targets:
            _targets[:] = remaining
            _save_targets()
    return affected


def _post_event(target, payload, path="/event") -> str:
    """POST one event to a target's relay. Returns 'ok', 'gone', or 'error'."""
    relay_url = _normalize_relay_url(target.get("relay_url"))
    if relay_url is None:
        # Prune targets written by older releases if they no longer satisfy the
        # relay allowlist. Most importantly, never POST to them.
        return "gone"
    # `path` is selected only by this module's two public send functions. Keep
    # it closed over the relay API surface rather than accepting an arbitrary
    # caller-provided URL suffix.
    if path not in ("/event", "/live-activity/event"):
        return "error"
    url = relay_url + path
    body = dict(payload)
    body["pairing_code"] = target.get("pairing_code")
    # Forward the server_id (if registered) so the relay can include it in the
    # push payload and the app can route the tap.
    server_id = target.get("server_id")
    if server_id:
        body["server_id"] = server_id
    server_label = target.get("server_label")
    if server_label:
        body["server_label"] = server_label
    relevance_score = target.get("relevance_score")
    if isinstance(relevance_score, (int, float)) and not isinstance(relevance_score, bool):
        body["relevance_score"] = relevance_score
    try:
        resp = requests.post(url, json=body, timeout=10)
        if resp.status_code == 200:
            return "ok"
        # Relay reports an unknown/empty pairing — the device unpaired or the
        # pairing expired; safe to forget this target.
        if resp.status_code == 404:
            return "gone"
        # The phone removed this server without ever reaching us for cleanup
        # (it was unreachable at the time). The relay refuses our events for
        # it from now on, so this target is a dead letter: delete it. This is
        # the self-cleaning half of removal — the phone's goodbye, delivered
        # by the relay the first time we try to speak.
        if resp.status_code == 410:
            print(f"{_LOG_PREFIX} relay reports this server was removed from the "
                  f"paired device; pruning its target", flush=True)
            return "gone"
        # The phone switched notifications off while we were unreachable, and
        # the relay is enforcing it. Correct our own flag — never delete: the
        # target's Live Activity role (and a future re-enable) must survive.
        if resp.status_code == 409 and path == "/event":
            print(f"{_LOG_PREFIX} relay reports notifications muted for this "
                  f"device; correcting local flag", flush=True)
            return "muted"
        print(f"{_LOG_PREFIX} app push relay returned {resp.status_code} for {url}", flush=True)
        if path == "/live-activity/event" and (
            resp.status_code in (408, 429) or resp.status_code >= 500
        ):
            return "retry"
        return "error"
    except Exception as exc:
        print(f"{_LOG_PREFIX} app push request failed: {exc}", flush=True)
        return "retry" if path == "/live-activity/event" else "error"


_warned_unowned = False


def _warn_unowned_once(skipped: int) -> None:
    global _warned_unowned
    if _warned_unowned:
        return
    _warned_unowned = True
    print(
        f"{_LOG_PREFIX} {skipped} paired device(s) are not attached to an "
        f"account and were skipped. Re-pair them from the app to receive "
        f"notifications on this server.",
        flush=True,
    )


def _send(payload, path="/event", owner=None) -> dict:
    if not _REQUESTS_AVAILABLE:
        return {"sent": 0, "pruned": 0, "total": 0}
    with _lock:
        stored = list(_load_targets())
    targets = _owned_by(stored, owner)
    skipped = len(stored) - len(targets)
    if skipped:
        # Worth saying out loud once: "my phone stopped buzzing after we turned
        # on accounts" is otherwise an unexplainable silence.
        _warn_unowned_once(skipped)
    if path == "/live-activity/event":
        targets = [t for t in targets if t.get("live_activity") is True]
        if payload.get("delivery") == "routine":
            now = time.monotonic()
            selected = []
            for target in targets:
                key = _delivery_key(target)
                # iOS reports whether the user/system granted frequent Live
                # Activity updates. Keep the smooth two-second stream when it
                # did; otherwise reduce only replaceable routine snapshots.
                if target.get("frequent_updates") is False:
                    if now - _last_live_routine_sent.get(key, 0.0) < 10.0:
                        continue
                    _last_live_routine_sent[key] = now
                selected.append(target)
            targets = selected
    else:
        targets = [t for t in targets if t.get("notifications", True) is not False]
    if not targets:
        return {"sent": 0, "pruned": 0, "total": 0}

    sent = 0
    retryable = 0
    failed = 0
    dead = []
    muted = []
    for target in targets:
        result = _post_event(target, payload, path=path)
        if result == "ok":
            sent += 1
        elif result == "gone":
            dead.append(_delivery_key(target))
        elif result == "muted":
            muted.append(_delivery_key(target))
        elif result == "retry":
            retryable += 1
        else:
            # "error": a non-retryable rejection (400/401/403/422 ...). Retrying
            # cannot fix it, but it is NOT a delivery either, and counting it
            # nowhere made a partial failure read as a clean success upstream.
            failed += 1

    if dead:
        with _lock:
            current = _load_targets()
            remaining = [
                t for t in current
                if _delivery_key(t) not in dead
            ]
            _targets[:] = remaining
            _save_targets()

    if muted:
        with _lock:
            current = _load_targets()
            for t in current:
                if _delivery_key(t) in muted:
                    t["notifications"] = False
            _targets[:] = current
            _save_targets()

    result = {"sent": sent, "pruned": len(dead), "total": len(targets)}
    if path == "/live-activity/event":
        result["retryable"] = retryable
        result["failed"] = failed
    return result


def send_completion(prompt_id: str, status: str, outputs: int,
                    image_url: str = None, click_url: str = None,
                    owner=None) -> dict:
    # The relay formats the notification copy from status/prompt_id, so the node
    # only forwards the facts. image_url is passed through for a future iOS
    # Notification Service Extension (rich media); text-only until then.
    payload = {"prompt_id": prompt_id, "status": status, "outputs": outputs}
    if image_url:
        payload["image"] = image_url
    if click_url:
        payload["url"] = click_url
    return _send(payload, owner=owner)


def send_live_activity(payload: dict, owner=None) -> dict:
    """Send one coalesced ActivityKit state snapshot to the owner's devices.

    The caller runs this blocking relay request in an executor. Unlike the
    ordinary completion-notification path, a non-200 result matters most for a
    terminal state: mobile_progress_ws uses the returned counts to retain and
    retry that `done`/`error` snapshot until APNs accepts it.

    `owner` scopes delivery exactly like the completion push: on a multiuser
    server a Live Activity frame names the workflow and shows its progress, so
    it goes only to the devices of the account the prompt belongs to. None
    (no accounts, or an unowned prompt) keeps the historical broadcast.
    """
    return _send(payload, path="/live-activity/event", owner=owner)


def send_test(owner=None) -> dict:
    return _send({
        "status": "test",
        "title": "Test notification",
        "body": "Push notifications are working \U0001f389",
    }, owner=owner)
