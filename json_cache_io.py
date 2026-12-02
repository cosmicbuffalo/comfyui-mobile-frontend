"""Shared low-level IO for the small JSON sidecar caches (hidden items, input
aliases, file-prefix aliases, queue metadata).

Each cache module owns its own schema, validation, and lock; this module only
provides the common timestamp, atomic-write, JSON-read, relative-path and
legacy-migration primitives that were previously copy-pasted into every one of
them, so that behavior stays identical across all of them and the
security/correctness-sensitive write path lives in one place.
"""

import json
import os
import tempfile
import time
from collections.abc import Callable
from typing import Any


def now_ms() -> int:
    return int(time.time() * 1000)


def atomic_write_json(cache_path: str, value: Any, *, prefix: str) -> None:
    """Atomically write ``value`` as compact JSON to ``cache_path``.

    Writes to a temp file in the same directory then ``os.replace()``s it into
    place, so a concurrent reader never observes a half-written file. ``prefix``
    names the temp file (for easier debugging). The temp file is removed if the
    write fails.
    """
    directory = os.path.dirname(cache_path)
    # `directory or "."` so a bare relative cache path (no dir component) doesn't
    # raise — os.path.dirname returns "" there and os.makedirs("") errors.
    os.makedirs(directory or ".", exist_ok=True)
    fd, temp_path = tempfile.mkstemp(prefix=prefix, suffix=".json", dir=directory, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(value, handle, separators=(",", ":"), ensure_ascii=False)
        os.replace(temp_path, cache_path)
    except Exception:
        try:
            os.unlink(temp_path)
        except OSError:
            pass
        raise


def read_json_dict(cache_path: str) -> dict | None:
    """The JSON object stored at ``cache_path``, or None.

    None covers every "treat this as an empty cache" case: the file is missing,
    unreadable, not valid JSON (or not valid UTF-8), or holds something other
    than an object.
    """
    try:
        with open(cache_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def normalize_rel_path(value: Any) -> str | None:
    """A relative path as forward slashes with no leading/trailing slash.

    Empty and ``.`` segments are dropped (``a//b`` and ``a/./b`` become
    ``a/b``). Anything containing a ``..`` segment, or that is empty after
    cleaning, is rejected so a stored entry can never point outside its root.
    """
    if not isinstance(value, str):
        return None
    cleaned = value.replace("\\", "/").strip("/")
    parts = [part for part in cleaned.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        return None
    return "/".join(parts) or None


def normalize_rel_path_strict(value: Any) -> str | None:
    """Like :func:`normalize_rel_path`, but rejects instead of repairing.

    Only leading/trailing slashes and backslashes are folded. An empty, ``.`` or
    ``..`` segment anywhere (``a//b``, ``a/./b``) rejects the whole path, so a
    mark is only ever stored in the one spelling its readers match on.
    """
    if not isinstance(value, str):
        return None
    normalized = value.replace("\\", "/").strip("/")
    if not normalized:
        return None
    if any(seg in ("", ".", "..") for seg in normalized.split("/")):
        return None
    return normalized


def migrate_legacy_cache(
    cache_path: str,
    legacy_paths: list[str],
    *,
    lock: Any,
    load: Callable[[str], dict[str, Any]],
    save: Callable[[str, dict[str, Any]], None],
) -> bool:
    """Seed the durable cache from the first legacy file that exists.

    Runs only while the destination is absent so a later edit can't be clobbered
    by a stale legacy copy on the next startup. ``lock`` is the owning module's
    lock; ``load``/``save`` are its own cache reader and writer.
    """
    with lock:
        if os.path.exists(cache_path):
            return False
        for legacy_path in legacy_paths:
            if not legacy_path or os.path.abspath(legacy_path) == os.path.abspath(cache_path):
                continue
            if os.path.isfile(legacy_path):
                save(cache_path, load(legacy_path))
                return True
        return False
