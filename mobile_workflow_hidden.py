"""Hidden marks on saved WORKFLOWS: the writer for `mobile/workflow_hidden.json`.

The list used to be written straight through ComfyUI's `/userdata` API, which
always resolves to the requesting account's own tree. That made an admin's
hides personal unless the admin happened to be pinned to the `default` tree.
Admins' hides now apply to everyone (as file hides already did), so the store
an admin writes is the shared `default` one, and only this node can route a
request there — hence this writer and its route.

Marks are paths relative to the workflows dir (`sub/foo.json`, or `sub` for a
whole folder) — the same form `mobile_viewer_scope.hidden_workflow_paths`
matches against.

The client edits the whole list, but several admins now share one store, so a
save is applied as an edit rather than an overwrite: the client sends the list
it last saw from the server (`base`) with the list it wants, and only the
difference is applied to what is on disk. Another admin's hide made in the
meantime survives instead of being clobbered by a stale copy.
"""

import json
import os
import threading

import folder_paths

from json_cache_io import atomic_write_json, normalize_rel_path_strict

STORE_NAME = "workflow_hidden.json"

# Serializes the read-modify-write in `apply_edit` and the admin-store fold in
# mobile_viewer_scope.
write_lock = threading.Lock()


def store_path(tree: str) -> str:
    return os.path.join(
        folder_paths.get_user_directory(), tree, "mobile", STORE_NAME
    )


def _dedupe(values) -> list:
    out = []
    for value in values:
        rel = normalize_rel_path_strict(value)
        if rel and rel not in out:
            out.append(rel)
    return out


def read_marks(tree: str) -> list | None:
    """Marks in one tree, or None when the store has never been written.

    Raises on a store that is not a JSON array: a writer must not silently
    replace a file it cannot read.
    """
    path = store_path(tree)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return None
    if not isinstance(data, list):
        raise ValueError(f"Invalid hidden-marks store: {tree}/mobile/{os.path.basename(path)}")
    return _dedupe(data)


def apply_edit(tree: str, hidden, base) -> list:
    """Apply the client's edit (`base` -> `hidden`) to the store; return it.

    `base` None means the client has no server copy to diff against (first
    sync, or a list carried over from before this route existed): its marks
    are added and nothing is removed, so an unknown baseline can never unhide
    someone else's mark.
    """
    wanted = _dedupe(hidden)
    with write_lock:
        current = read_marks(tree)
        existed = current is not None
        current = current or []
        if base is None:
            result = current + [p for p in wanted if p not in current]
        else:
            seen = _dedupe(base)
            removed = {p for p in seen if p not in wanted}
            added = [p for p in wanted if p not in seen]
            result = [p for p in current if p not in removed]
            result += [p for p in added if p not in result]
        if result != current or not existed:
            atomic_write_json(store_path(tree), result, prefix=STORE_NAME + ".")
    return result
