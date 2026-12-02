import functools
import json
import logging
import os
import threading
from typing import Any

from json_cache_io import atomic_write_json, now_ms as _now_ms


# Per account: every owner keeps its newest MAX_ENTRIES, so one account's runs
# never evict another's labels and diffs. Entries without an owner (a server
# with no accounts, or jobs from before the gate) share one bucket of the same
# size, which on a single-user server is the whole store, exactly as before.
MAX_ENTRIES = 500

_LOG = logging.getLogger(__name__)

# Serializes the read-modify-write cycles below. Without it, two concurrent
# upserts/remaps both load the cache, mutate their own copy, and the second
# save clobbers the first writer's entry. The atomic os.replace in save_cache
# only prevents a torn file, not a lost update.
_LOCK = threading.RLock()


def _empty_cache() -> dict[str, Any]:
    return {
        "version": 1,
        "updatedAt": _now_ms(),
        "prompts": {},
    }


def _normalize_prompt_id(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    prompt_id = value.strip()
    return prompt_id or None


def _entry_updated_at(entry: Any) -> int:
    if not isinstance(entry, dict):
        return 0
    value = entry.get("updatedAt") or entry.get("createdAt") or 0
    return value if isinstance(value, int) else 0


def load_cache(cache_path: str) -> dict[str, Any]:
    try:
        with open(cache_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return _empty_cache()

    prompts = data.get("prompts")
    if not isinstance(prompts, dict):
        return _empty_cache()
    return {
        "version": 1,
        "updatedAt": data.get("updatedAt") if isinstance(data.get("updatedAt"), int) else _now_ms(),
        "prompts": prompts,
    }


def save_cache(cache_path: str, cache: dict[str, Any]) -> None:
    atomic_write_json(cache_path, cache, prefix=".queue_metadata.")


def _entry_owner(entry: Any):
    return entry.get("ownerId") if isinstance(entry, dict) else None


def _trim_prompts(prompts: dict[str, Any], max_entries: int = MAX_ENTRIES) -> dict[str, Any]:
    """Keep each owner's newest `max_entries` entries, by `updatedAt`."""
    if len(prompts) <= max_entries:
        return prompts
    by_owner: dict[Any, list[str]] = {}
    for key, entry in prompts.items():
        by_owner.setdefault(_entry_owner(entry), []).append(key)
    keep = set()
    for keys in by_owner.values():
        keys.sort(key=lambda key: _entry_updated_at(prompts[key]))
        keep.update(keys[-max_entries:])
    if len(keep) == len(prompts):
        return prompts
    return {key: value for key, value in prompts.items() if key in keep}


def sanitize_entry(prompt_id: str, entry: dict[str, Any], previous: dict[str, Any] | None = None) -> dict[str, Any]:
    now = _now_ms()
    previous = previous if isinstance(previous, dict) else {}
    result: dict[str, Any] = {
        "promptId": prompt_id,
        "createdAt": previous.get("createdAt") if isinstance(previous.get("createdAt"), int) else now,
        "updatedAt": now,
    }

    workflow_label = entry.get("workflowLabel")
    if isinstance(workflow_label, str):
        trimmed = workflow_label.strip()
        if trimmed:
            result["workflowLabel"] = trimmed[:240]

    workflow_source = entry.get("workflowSource")
    if isinstance(workflow_source, dict):
        source: dict[str, Any] = {}
        for key in ("type", "filename", "templateName", "moduleName"):
            value = workflow_source.get(key)
            if isinstance(value, str):
                source[key] = value[:500]
        if source:
            result["workflowSource"] = source

    session_id = entry.get("sessionId")
    if isinstance(session_id, str) and session_id:
        result["sessionId"] = session_id[:120]

    client_id = entry.get("clientId")
    if isinstance(client_id, str) and client_id:
        result["clientId"] = client_id[:160]

    workflow_diff = entry.get("workflowDiff")
    if isinstance(workflow_diff, dict):
        result["workflowDiff"] = workflow_diff

    return result


def upsert_prompt_metadata(cache_path: str, prompt_id: str, entry: dict[str, Any], *, owner_id=None) -> dict[str, Any]:
    with _LOCK:
        cache = load_cache(cache_path)
        prompts = cache["prompts"]
        previous = prompts.get(prompt_id)
        next_entry = sanitize_entry(prompt_id, entry, previous)
        # No owner this time (the auth node could not say) keeps the stored
        # one, as remap does; it never clears it.
        owner = owner_id if owner_id is not None else (
            previous.get("ownerId") if isinstance(previous, dict) else None)
        if owner is not None:
            next_entry["ownerId"] = owner
        prompts[prompt_id] = next_entry
        cache["prompts"] = _trim_prompts(prompts)
        cache["updatedAt"] = _now_ms()
        save_cache(cache_path, cache)
        return next_entry


def remap_prompt_metadata(cache_path: str, old_prompt_id: str, new_prompt_id: str, *,
                          owner_id=None) -> dict[str, Any] | None:
    """Move an entry onto a new prompt id. `owner_id`, when given, is the new
    prompt's owner; otherwise the entry keeps the owner it had."""
    with _LOCK:
        cache = load_cache(cache_path)
        prompts = cache["prompts"]
        previous = prompts.get(old_prompt_id)
        if not isinstance(previous, dict):
            return None
        prompts.pop(old_prompt_id, None)
        prompts[new_prompt_id] = sanitize_entry(
            new_prompt_id,
            {
                **previous,
                "promptId": new_prompt_id,
            },
            previous,
        )
        owner = owner_id if owner_id is not None else previous.get("ownerId")
        if owner is not None:
            prompts[new_prompt_id]["ownerId"] = owner
        cache["prompts"] = _trim_prompts(prompts)
        cache["updatedAt"] = _now_ms()
        save_cache(cache_path, cache)
        return prompts[new_prompt_id]


def get_prompt_metadata(cache_path: str, prompt_ids: list[str] | None = None) -> dict[str, Any]:
    cache = load_cache(cache_path)
    prompts = cache["prompts"]
    if prompt_ids is None:
        return prompts
    wanted = set(filter(None, (_normalize_prompt_id(value) for value in prompt_ids)))
    return {prompt_id: prompts[prompt_id] for prompt_id in wanted if prompt_id in prompts}


def forget_prompts(cache_path: str, prompt_ids) -> int:
    """Drop these prompts' entries. Returns how many were dropped."""
    wanted = set(filter(None, (_normalize_prompt_id(value) for value in prompt_ids or ())))
    if not wanted:
        return 0
    with _LOCK:
        cache = load_cache(cache_path)
        prompts = cache["prompts"]
        dropped = [key for key in wanted if key in prompts]
        if not dropped:
            return 0
        for key in dropped:
            prompts.pop(key, None)
        cache["updatedAt"] = _now_ms()
        save_cache(cache_path, cache)
        return len(dropped)


def keep_only_prompts(cache_path: str, prompt_ids) -> int:
    """Drop every entry except these prompts'. Returns how many were dropped."""
    keep = set(filter(None, (_normalize_prompt_id(value) for value in prompt_ids or ())))
    with _LOCK:
        cache = load_cache(cache_path)
        prompts = cache["prompts"]
        dropped = [key for key in prompts if key not in keep]
        if not dropped:
            return 0
        cache["prompts"] = {key: value for key, value in prompts.items() if key in keep}
        cache["updatedAt"] = _now_ms()
        save_cache(cache_path, cache)
        return len(dropped)


class HistoryDeleteFollower:
    """Drops an entry when its history item is deleted, however it was deleted.

    Wraps the prompt queue's `delete_history_item` and `wipe_history`, the two
    calls stock's POST /history makes, so a delete from the desktop editor counts as much as one
    from this app. The stock handler deletes one id at a time on the event
    loop, so the store is not rewritten per id there: ids collect and one
    write on a worker thread drops them all. A wipe keeps only the running
    and pending jobs' entries, since their history items do not exist yet.
    """

    FLUSH_DELAY_SECONDS = 0.05

    def __init__(self, queue, cache_path):
        self.queue = queue
        self.cache_path = cache_path
        self._lock = threading.Lock()
        self._pending: set[str] = set()
        self._wiped = False
        self._kept: set[str] = set()
        self._timer = None

    def install(self):
        for name in ("delete_history_item", "wipe_history"):
            original = getattr(self.queue, name, None)
            if original is not None:
                setattr(self.queue, name, self._wrap(name, original))
        self.queue._mobile_queue_metadata_follower = self

    def _wrap(self, name, original):
        @functools.wraps(original)
        def wrapped(*args, **kwargs):
            result = original(*args, **kwargs)
            if name == "wipe_history":
                # Sampled now, not at the flush: a job that finishes in between
                # has a history item the wipe did not take.
                self._note(wiped=True, live=self._live_prompt_ids())
            else:
                key = args[0] if args else kwargs.get("id_to_delete")
                self._note(prompt_id=key)
            return result
        return wrapped

    def _note(self, prompt_id=None, wiped=False, live=()):
        with self._lock:
            if wiped:
                self._wiped = True
                self._kept = set(live)
            elif isinstance(prompt_id, str):
                self._pending.add(prompt_id)
            if self._timer is None:
                self._timer = threading.Timer(self.FLUSH_DELAY_SECONDS, self.flush)
                self._timer.daemon = True
                self._timer.start()

    def _live_prompt_ids(self):
        running, pending = self.queue.get_current_queue_volatile()
        return {item[1] for item in list(running) + list(pending)
                if isinstance(item, (list, tuple)) and len(item) > 1}

    def flush(self):
        with self._lock:
            pending, wiped, kept = self._pending, self._wiped, self._kept
            self._pending, self._wiped, self._kept, self._timer = set(), False, set(), None
        try:
            if wiped:
                keep_only_prompts(self.cache_path, kept | self._live_prompt_ids())
            if pending:
                forget_prompts(self.cache_path, pending)
        except Exception:
            # Housekeeping: a failure leaves an entry that the per-account cap
            # will age out, never a failed history delete.
            _LOG.exception("[Mobile Frontend] Dropping deleted runs' queue metadata failed")


def follow_history_deletes(queue, cache_path):
    """Install the follower once per queue; returns it."""
    existing = getattr(queue, "_mobile_queue_metadata_follower", None)
    if existing is not None:
        return existing
    follower = HistoryDeleteFollower(queue, cache_path)
    follower.install()
    return follower
