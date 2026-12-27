"""Server-side generation-completion detection (push-notification spike).

The frontend currently only learns a prompt finished via the websocket
`executing(node=null)` message — which means nothing fires if no browser/app is
connected. For push notifications we need detection that runs inside the ComfyUI
process regardless of any client.

This module runs a small background task that watches ComfyUI's in-memory
history (`PromptServer.instance.prompt_queue.history`). An entry only lands there
*after* a prompt completes, so a new key == a finished generation. For now it
just logs each completion; wiring it to the push relay is the next step.

We poll-and-diff rather than hooking ComfyUI's execution internals on purpose:
it's resilient to ComfyUI version churn and needs no patching of core code.
"""
import asyncio
import functools

import server

try:
    import mobile_web_push as _mobile_web_push
except Exception:  # pragma: no cover - module should always be importable
    _mobile_web_push = None

try:
    import mobile_app_push as _mobile_app_push
except Exception:  # pragma: no cover - module should always be importable
    _mobile_app_push = None

try:
    import mobile_push_prefs as _mobile_push_prefs
except Exception:  # pragma: no cover - module should always be importable
    _mobile_push_prefs = None

try:
    import mobile_auth as _mobile_auth
except Exception:  # pragma: no cover - module should always be importable
    _mobile_auth = None

try:
    import mobile_progress_ws as _mobile_progress_ws
except Exception:  # pragma: no cover - module should always be importable
    _mobile_progress_ws = None
try:
    import mobile_telemetry as _mobile_telemetry
except Exception:  # pragma: no cover - module should always be importable
    _mobile_telemetry = None

from urllib.parse import urlencode

# How often to scan history. 1s is plenty for "your render is done" — the cost
# is a dict-keys snapshot and a set diff.
_POLL_INTERVAL_SECONDS = 1.0

_LOG_PREFIX = "[\033[34mMobile Push\033[0m]"


def _get_history():
    """Return ComfyUI's history dict, or None if the server isn't ready yet."""
    inst = getattr(server.PromptServer, "instance", None)
    if inst is None:
        return None
    prompt_queue = getattr(inst, "prompt_queue", None)
    if prompt_queue is None:
        return None
    return getattr(prompt_queue, "history", None)


def _extract_status(entry):
    """Best-effort 'success' / 'error' / 'unknown' from a history entry."""
    if not isinstance(entry, dict):
        return "unknown"
    status = entry.get("status")
    if isinstance(status, dict):
        status_str = status.get("status_str")
        if status_str:
            return status_str
        if status.get("completed") is True:
            return "success"
    return "unknown"


# History output nodes carry media under these keys; count the items, not the
# nodes (a workflow can have several preview/save/text nodes for one result).
_MEDIA_KEYS = ("images", "gifs", "videos", "video", "audio")


def _count_outputs(entry):
    """Count produced media items across all output nodes — NOT the number of
    output-producing nodes, which over-counts (e.g. 7 nodes for 1 saved image)."""
    if not isinstance(entry, dict):
        return 0
    outputs = entry.get("outputs")
    if not isinstance(outputs, dict):
        return 0
    count = 0
    for node_output in outputs.values():
        if not isinstance(node_output, dict):
            continue
        for key in _MEDIA_KEYS:
            value = node_output.get(key)
            if isinstance(value, list):
                count += len(value)
    return count


def find_first_output_image(entry):
    """Return {filename, subfolder, source} for the first output image in a
    history entry, or None.

    History output images are {filename, subfolder, type}; source == the
    image 'type'. Shared by _completion_image_url (existence check) and
    __init__.py's api_get_thumbnail (prompt_id -> file resolution), so the
    two stay in lockstep instead of drifting.
    """
    if not isinstance(entry, dict):
        return None
    outputs = entry.get("outputs")
    if not isinstance(outputs, dict):
        return None
    for node_output in outputs.values():
        images = node_output.get("images") if isinstance(node_output, dict) else None
        if not images:
            continue
        first = images[0]
        if not isinstance(first, dict) or not first.get("filename"):
            continue
        image_type = first.get("type", "output")
        source = image_type if image_type in ("output", "input", "temp") else "output"
        return {
            "filename": first.get("filename"),
            "subfolder": first.get("subfolder", ""),
            "source": source,
        }
    return None


def _completion_image_url(prompt_id, entry):
    """Thumbnail URL for a completion notification, keyed by prompt_id.

    Deliberately opaque: the push payload (which transits the relay and
    APNs, see CUEFORGE_PRIVACY.md) must never carry a content-derived
    string like a filename. prompt_id is already a UUID and already part
    of the payload for the click-through deep link, so it doubles as the
    thumbnail lookup key here — the endpoint resolves it back to a file
    server-side instead of trusting a client-supplied filename/subfolder.
    """
    if find_first_output_image(entry) is None:
        return None
    query = urlencode({"prompt_id": prompt_id})
    return f"/mobile/api/thumbnail?{query}"


async def _handle_completion(prompt_id, entry):
    """A generation just finished: log it, then fan out a web-push notification.

    pywebpush is blocking, so the actual send runs in the default executor to keep
    the event loop responsive.
    """
    status = _extract_status(entry)
    outputs = _count_outputs(entry)
    print(
        f"{_LOG_PREFIX} completion detected "
        f"prompt_id={prompt_id} status={status} outputs={outputs}",
        flush=True,
    )

    # Before the notify-on toggles return early: a run finishing is worth
    # counting whether or not anyone is notified about it.
    if _mobile_telemetry is not None:
        _mobile_telemetry.record_prompt_finished(entry, prompt_id=prompt_id)

    # Fire before the push sends below (which hop through a blocking
    # executor + a relay round-trip) so a connected app client can resolve
    # its Live Activity in lockstep with the notification dispatch rather
    # than trailing behind it.
    if _mobile_progress_ws is not None:
        try:
            await _mobile_progress_ws.broadcast_finished(prompt_id, status=status)
        except Exception as exc:
            print(f"{_LOG_PREFIX} progress-ws finished broadcast error: {exc}", flush=True)

    # Who this job belongs to, so the notification reaches them and not every
    # phone on a shared server. None on a server without accounts, where it
    # means "everyone", which is what it has always meant here.
    owner = None
    if _mobile_auth is not None and isinstance(entry, dict):
        owner = _mobile_auth.prompt_owner_or_unknown(entry.get("prompt"))
        # None here means genuinely unowned — a server without accounts, where
        # it keeps notifying broadly (the long-standing behaviour), or a job
        # from before the gate existed, handled below. OWNER_UNKNOWN is the
        # case that must not: downstream, None addresses EVERY paired device, so an auth
        # node that is gating but cannot say whose job this is would push one
        # account's completion -- deep link, and the thumbnail when enabled --
        # to everybody. Send nothing rather than send it to the wrong phone.
        if owner is _mobile_auth.OWNER_UNKNOWN:
            if _mobile_auth.is_enabled():
                print(f"{_LOG_PREFIX} skipping notification: accounts are on but "
                      f"the job's owner could not be determined", flush=True)
                return
            owner = None
        # A job nobody owns on a server WITH accounts (queued before the gate
        # was switched on, or by a path that does not stamp an owner) belongs
        # to no account either, and None downstream means every paired device.
        # Same rule as the Live Activity relay (`_accounts_enabled` in
        # mobile_progress_ws): with accounts on, no owner means no recipient.
        elif owner is None and _mobile_auth.is_enabled():
            print(f"{_LOG_PREFIX} skipping notification: accounts are on and "
                  f"the job has no owner", flush=True)
            return

    # The OWNER's preferences gate their notification — prefs are per account
    # now, and the person who queued the job is the one the push targets.
    # Unowned prompts and gate-off servers read the legacy global store,
    # which is the pre-multiuser behavior unchanged.
    try:
        prefs = (_mobile_push_prefs.prefs_for_owner(owner)
                 if _mobile_push_prefs is not None else {})
    except OSError as exc:
        # They may have turned this off, so don't guess.
        print(f"{_LOG_PREFIX} skipping notification: preferences unreadable "
              f"({type(exc).__name__})", flush=True)
        return
    is_error = status == "error"
    # Respect the user's notify-on toggles before doing any work.
    if is_error and not prefs.get("notifyOnError", True):
        return
    if not is_error and not prefs.get("notifyOnComplete", True):
        return

    image_url = None
    # Deep-link target: web push uses this for the service-worker's
    # notification-click handler; app push forwards it in the payload so the
    # iOS WebView reload lands on the matching queue item.
    click_url = f"/mobile/?prompt_id={prompt_id}"
    if prefs.get("includeThumbnail", False):
        image_url = _completion_image_url(prompt_id, entry)

    loop = asyncio.get_event_loop()

    # Web push (self-hosted, free tier) and app push (relay, native app) are
    # independent sinks — fire both; either may have zero recipients.
    if _mobile_web_push is not None and _mobile_web_push.is_available():
        try:
            result = await loop.run_in_executor(
                None, functools.partial(
                    _mobile_web_push.send_completion,
                    prompt_id, status, outputs, image_url, click_url,
                    owner=owner,
                ),
            )
            if _mobile_telemetry is not None:
                _mobile_telemetry.record_push_result("web", result)
            if result.get("sent") or result.get("pruned"):
                print(
                    f"{_LOG_PREFIX} web push sent={result['sent']} "
                    f"pruned={result['pruned']} total={result['total']}",
                    flush=True,
                )
        except Exception as exc:
            print(f"{_LOG_PREFIX} web push dispatch error: {exc}", flush=True)

    if _mobile_app_push is not None and _mobile_app_push.is_available():
        try:
            result = await loop.run_in_executor(
                None, functools.partial(
                    _mobile_app_push.send_completion,
                    prompt_id, status, outputs, image_url, click_url,
                    owner=owner,
                ),
            )
            if _mobile_telemetry is not None:
                _mobile_telemetry.record_push_result("app", result)
            if result.get("sent") or result.get("pruned"):
                print(
                    f"{_LOG_PREFIX} app push sent={result['sent']} "
                    f"pruned={result['pruned']} total={result['total']}",
                    flush=True,
                )
        except Exception as exc:
            print(f"{_LOG_PREFIX} app push dispatch error: {exc}", flush=True)


async def _poll_loop():
    # Seed `seen` with whatever's already in history on first pass so we don't
    # fire for completions that happened before the server came up.
    seen = set()
    seeded = False
    while True:
        try:
            history = _get_history()
            if history is not None:
                # Snapshot keys: history is mutated from the execution thread.
                keys = list(history.keys())
                if not seeded:
                    seen = set(keys)
                    seeded = True
                    print(
                        f"{_LOG_PREFIX} detection spike active; "
                        f"seeded {len(seen)} prior history entries "
                        f"(polling every {_POLL_INTERVAL_SECONDS}s)",
                        flush=True,
                    )
                else:
                    for prompt_id in keys:
                        if prompt_id not in seen:
                            asyncio.create_task(
                                _handle_completion(prompt_id, history.get(prompt_id))
                            )
                    # Drop ids no longer retained (history is size-capped) so the
                    # set can't grow without bound. prompt_ids are unique, so an
                    # evicted id never legitimately reappears.
                    seen = set(keys)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # never let the spike take down the server
            print(f"{_LOG_PREFIX} poll error: {exc}", flush=True)
        await asyncio.sleep(_POLL_INTERVAL_SECONDS)


async def on_startup(app):
    """aiohttp on_startup hook — launch the poller on the running event loop."""
    if app.get("mobile_push_task") is not None:
        return
    app["mobile_push_task"] = asyncio.create_task(_poll_loop())


async def on_cleanup(app):
    task = app.get("mobile_push_task")
    if task is not None:
        task.cancel()
