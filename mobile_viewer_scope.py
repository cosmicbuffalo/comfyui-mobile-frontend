"""Per-viewer scoping policy: whose store, whose view, whose prompt.

Every decision about what one account may see or touch lives here — the
per-viewer (and quarantine) store routing, the combined/verified hidden
views and their short-TTL cache, the hidden-content provider callbacks the
multiuser node consults, prompt ownership, and the one admin predicate.
Route modules import policy from here; constants and layout facts stay in
mobile_common, read attr-style so tests can patch them in one place.
"""

import json
import os
import threading
import time

import folder_paths

import mobile_auth as _mobile_auth
import mobile_common as _common
import mobile_file_state as _mobile_file_state
from json_cache_io import atomic_write_json, normalize_rel_path


def is_admin(user) -> bool:
    """One admin predicate for every route in this node.

    Viewer dicts come from mobile_auth.current_user(). Centralized so the
    admin-only surfaces (scoped counts, attribution, prefs stores) all widen
    together if a future role is ever granted foreign visibility.
    """
    if not isinstance(user, dict):
        return False
    roles = {r.casefold() for r in (user.get("roles") or [])
             if isinstance(r, str)}
    return "admin" in roles or user.get("role") == "admin"


_AUTH_DEFAULT = object()


def _history_prompt(entry):
    return entry.get("prompt") if isinstance(entry, dict) else None


def resolve_prompt_owners(prompt_ids, auth=_AUTH_DEFAULT):
    """Owners for many prompt ids in one pass: {prompt_id: owner}.

    History is consulted first, then the running and pending queue (a job is
    attributed the moment it is queued, not only once it runs). An id found
    in neither is absent from the answer; an id found but unowned maps to
    None.

    Cheap under the prompt-queue mutex on purpose: history is read per id
    through `map_function`, which hands back the stored prompt tuple instead
    of a deep copy of the whole entry, and the queue is read once through
    `get_current_queue_volatile`, a shallow copy. `get_current_queue`
    deep-copies every pending prompt while holding the mutex, which stalls
    the worker and stock /queue and /prompt — never call it here.

    `auth` is the caller's mobile_auth module (the websocket module holds a
    patchable reference of its own, which may itself be None — no auth layer,
    where every job is nobody's in particular). Omitted, it is this module's
    mobile_auth.
    """
    if auth is _AUTH_DEFAULT:
        auth = _mobile_auth
    wanted = [pid for pid in dict.fromkeys(prompt_ids) if pid]
    if not wanted or auth is None:
        return {}
    owners = {}
    try:
        import server

        inst = getattr(server.PromptServer, "instance", None)
        queue = getattr(inst, "prompt_queue", None)
        if queue is None:
            return {}
        missing = []
        for pid in wanted:
            prompt = queue.get_history(
                prompt_id=pid, map_function=_history_prompt).get(pid)
            if prompt is None:
                missing.append(pid)
            else:
                owners[pid] = auth.prompt_owner(prompt)
        if missing:
            running, pending = queue.get_current_queue_volatile()
            queued = {item[1]: item for item in [*running, *pending]
                      if isinstance(item, (list, tuple)) and len(item) > 1}
            for pid in missing:
                if pid in queued:
                    owners[pid] = auth.prompt_owner(queued[pid])
    except Exception:
        return {}
    return owners


def resolve_prompt_owner(prompt_id, auth=_AUTH_DEFAULT, cache=None):
    """The account one prompt belongs to, or None.

    Used by the progress websocket's `_owner_of`; the lookup itself is
    `resolve_prompt_owners`.

    `cache` is the caller's memo dict: an owner, once found, cannot change
    for a given job, so it is remembered — bounded by clearing when it
    outgrows a handful of ids. A prompt found in NEITHER history nor the
    queue is never memoised: that is most likely the instant between
    task_done popping it and the history write, and memoising None there
    would permanently misattribute the prompt's later events.
    """
    if auth is _AUTH_DEFAULT:
        auth = _mobile_auth
    if not prompt_id or auth is None:
        return None
    if cache is not None and prompt_id in cache:
        return cache[prompt_id]
    owners = resolve_prompt_owners([prompt_id], auth=auth)
    if prompt_id not in owners:
        return None
    owner = owners[prompt_id]
    if cache is not None:
        if len(cache) > 64:
            cache.clear()
        cache[prompt_id] = owner
    return owner


# --- per-viewer file state ---------------------------------------------------
#
# Favorites, rejects and hides are personal marks, so on a multiuser server they
# cannot all live in one file. They route here rather than in each handler so
# there is a single answer to "whose store is this request touching".


def viewer_file_state_path(viewer=None):
    """Which file-state store this request reads/writes.

    Single-user (auth off): the legacy global file, unchanged. Multi-user:
    admins keep the legacy file — the locked decision routes the pre-auth
    back catalogue of marks to them, and it doubles as the GLOBAL store whose
    hidden entries apply to everyone. Regular users get their own sibling
    file, so favorites/rejects/hides are theirs alone. An admin's 3.4.0
    per-tree store (`<user dir>/<tree>/mobile/file_state.json`) is folded
    into the global one once, exactly as a regular user's is into theirs.

    Enabled but unresolvable (the auth node is installed yet cannot say who
    this is — deny mode): the quarantine store, never the global one. Routing
    such a request to the admin/global file would let a wedged auth layer
    turn an anonymous write into a mark that applies to everyone.
    """
    if not _mobile_auth.is_enabled():
        return _common.FILE_STATE_CACHE_PATH
    user = viewer or _mobile_auth.current_user()
    # A viewer with no usable id is as unresolved as no viewer at all: without
    # it the path below interpolates to file_state.u_None.json, a store every
    # such request would then share. `is_admin` rather than a second copy of
    # the role test -- the copy here dropped its isinstance(r, str) guard, so a
    # non-string role would raise on casefold and take the request down.
    if not isinstance(user, dict) or user.get("id") is None:
        return _common.UNRESOLVED_FILE_STATE_PATH
    if is_admin(user):
        # An admin's 3.4.0 per-tree marks fold into the global store once:
        # admins' hides are global now, and their favorites/rejects already
        # live in this store, so leaving the old tree unread would make those
        # marks silently vanish.
        _migrate_account_store_once(_common.FILE_STATE_CACHE_PATH, user)
        return _common.FILE_STATE_CACHE_PATH
    path = os.path.join(_common._MOBILE_USERDATA_DIR, f"file_state.u_{user['id']}.json")
    _migrate_account_store_once(path, user)
    return path


# Stores already checked for a 3.4.0 predecessor this process. Every request
# resolves its store here, so the filesystem is consulted once per account,
# not once per request.
_ACCOUNT_STORES_CHECKED: set = set()
_LOG_PREFIX = "[\033[34mMobile\033[0m]"
_ACCOUNT_STORES_LOCK = threading.Lock()


def legacy_account_file_state_path(viewer) -> str | None:
    """Where 3.4.0 kept this account's marks, or None if it never had its own.

    3.4.0 resolved the store like /userdata (`get_request_user_filepath`):
    `<user dir>/<tree>/mobile/file_state.json`. The `default` tree is the
    global store itself, and the quarantine tree never belonged to anyone.
    """
    tree = viewer_userdata_dir(viewer)
    if tree in ('default', '__unresolved__'):
        return None
    user_root = os.path.dirname(os.path.dirname(_common._MOBILE_USERDATA_DIR))
    legacy = os.path.join(user_root, tree, 'mobile', 'file_state.json')
    if os.path.abspath(legacy) == os.path.abspath(_common.FILE_STATE_CACHE_PATH):
        return None
    return legacy


def _migrate_account_store_once(path, viewer) -> None:
    # Keyed by the legacy file, not the destination: every admin shares the
    # global store, and keying on it would let the first admin's check stand
    # in for every other admin's tree.
    legacy = legacy_account_file_state_path(viewer)
    key = (path, legacy)
    # Held across the migration: a request arriving while another is still
    # folding the legacy marks in must wait for them, not read the store empty.
    with _ACCOUNT_STORES_LOCK:
        if key in _ACCOUNT_STORES_CHECKED:
            return
        _ACCOUNT_STORES_CHECKED.add(key)
        if legacy is None:
            return
        try:
            if _mobile_file_state.migrate_account_store(path, legacy):
                print(f"{_LOG_PREFIX} moved 3.4.0 file marks {legacy} -> {path}", flush=True)
        except OSError as exc:
            # Leave the legacy file where it is; the next restart tries again.
            print(f"{_LOG_PREFIX} could not migrate 3.4.0 file marks {legacy}: {exc}", flush=True)


def reset_account_store_migration_cache() -> None:
    """Forget which stores were checked (tests)."""
    with _ACCOUNT_STORES_LOCK:
        _ACCOUNT_STORES_CHECKED.clear()
        _ADMIN_HIDE_TREES_CHECKED.clear()


def combined_hidden_view(source, base_dir, viewer=None):
    """Merge the viewer's hides with global ones, minus the viewer's overrides.

    Returns (verified_hidden, hidden_set, global_marks, unhide_overrides):
    the first two feed the listing walk exactly as before; `global_marks` are
    globally-hidden paths that must display as hidden even though they come
    from the admin store rather than the viewer's own; `unhide_overrides` are
    paths this viewer explicitly unhid for themselves — their view diverges
    from the publisher's hidden state there, in both the walk and the flags.

    An admin hiding an item hides it for everyone (their store IS the global
    one); a user's own hides stay their own.
    """
    own_path = viewer_file_state_path(viewer)
    verified, hidden_set = _mobile_file_state.get_hidden_listing_view(
        own_path, source, base_dir
    )
    if own_path == _common.FILE_STATE_CACHE_PATH:
        return verified, hidden_set, set(), set()
    overrides = set(_mobile_file_state.get_paths(
        own_path, source, 'unhidden', base_dir)) if _mobile_auth.can_manage_hidden(viewer) else set()
    global_verified, global_hidden = _mobile_file_state.get_hidden_listing_view(
        _common.FILE_STATE_CACHE_PATH, source, base_dir
    )
    global_marks = {p for p in global_verified if p not in overrides}
    return (
        list(verified) + sorted(global_marks),
        set(hidden_set) | ({p for p in global_hidden if p not in overrides}),
        global_marks,
        overrides,
    )


# --- verified-hidden view cache ---------------------------------------------
#
# The media routes verify hidden state per request (a thumbnail, a preview, a
# metadata read each), and every verification used to re-parse both file-state
# stores and stat every hidden entry. A 200-tile scroll is 200 requests, so the
# parse products are memoised for a few seconds, keyed by store identity and
# invalidated the moment the store file changes — a fresh hide/unhide is seen
# on the very next request. Corrupt stores are never cached: the strict parse
# raises out of every request (deny, not disclose). Before 3.5.0 a damaged
# store read as empty, so every hide was forgotten; on a server with accounts
# that would show files to the people they are hidden from.
_HIDDEN_VIEW_TTL_SECONDS = 3.0
_hidden_view_lock = threading.Lock()
_hidden_view_cache = {}


def reset_hidden_view_cache():
    """Test seam: forget every memoised hidden view."""
    with _hidden_view_lock:
        _hidden_view_cache.clear()


def _store_stamp(store_path):
    """Identity of the store file's current contents, or None when absent.

    The store is only ever replaced atomically (temp file + rename), so a new
    write always means a new inode; mtime and size guard the theoretical
    in-place edit too.
    """
    try:
        stat = os.stat(store_path)
    except OSError:
        return None
    return (stat.st_mtime_ns, stat.st_size, stat.st_ino)


def _verified_hidden_view(store, source, base_dir):
    """One store's hidden state, parsed + verified, memoised briefly.

    Returns (dir_paths, by_path, by_size): the verified hidden directory set
    (for folder inheritance) and the hidden entries indexed the way
    mobile_file_state's own matcher consumes them. Verification (which stats
    every hidden entry and writes identity upgrades back) happens at fill
    time, so a burst of media requests costs one parse instead of one each.
    """
    key = (store, source, os.path.abspath(base_dir))
    stamp = _store_stamp(store)
    now = time.monotonic()
    with _hidden_view_lock:
        cached = _hidden_view_cache.get(key)
        if (cached is not None and cached['stamp'] == stamp
                and now - cached['at'] < _HIDDEN_VIEW_TTL_SECONDS):
            return cached['view']
    # Strict: a corrupt store raises out of the request — and is never cached.
    _, directories = _mobile_file_state.get_hidden_listing_view(
        store, source, base_dir, strict=True)
    # Re-read the raw entries AFTER verification so any identity upgrades it
    # wrote back are what gets indexed.
    entries = _mobile_file_state.raw_hidden_entries(store, source, strict=True)
    by_path = {entry.get("path"): entry for entry in entries}
    by_size = {}
    for entry in entries:
        if entry.get("kind") == "dir":
            continue
        size = entry.get("size")
        if isinstance(size, int):
            by_size.setdefault(size, []).append(entry)
    view = (set(directories), by_path, by_size)
    with _hidden_view_lock:
        if len(_hidden_view_cache) > 64:
            _hidden_view_cache.clear()
        # The stamp from before the parse, not a fresh one: a write landing
        # mid-fill must make the next request read again. A fill that wrote
        # identity upgrades back costs one extra parse next time, no more.
        _hidden_view_cache[key] = {
            'stamp': stamp, 'at': time.monotonic(), 'view': view,
        }
    return view


def hidden_file_paths(paths, viewer):
    """Multiuser's optional batch callback; never calls authorization itself.

    Check both the requested and canonical path so a symlink cannot step out
    of a hidden directory. Reuse content-aware matching for renamed files.
    A viewer's personal unhide override applies here exactly as in the
    listing (`combined_hidden_view` + the files route's override pass): it
    beats global marks and folder inheritance, never a dot-prefix or the
    viewer's own explicit hide. Public viewers cannot apply overrides.

    Per-item hidden decisions mirror annotate_listing's hidden pass exactly
    (same matcher, same folder inheritance), but against the short-TTL cached
    view above rather than a fresh parse of both stores per request. Identity
    upgrades a match discovers are not written back here — the next cache fill
    or real listing does that — which only costs a repeated hash in the rare
    renamed-hidden-file window, never a different answer.
    """
    forbidden = set()
    for source in _common.ASSET_SOURCES:
        base_dir = os.path.realpath(_common.source_base_dir(source))
        items = []
        for path in paths:
            for candidate in {os.path.abspath(path), os.path.realpath(path)}:
                try:
                    within = os.path.commonpath((base_dir, candidate)) == base_dir
                except ValueError:
                    within = False
                if not within:
                    continue
                rel = os.path.relpath(candidate, base_dir).replace(os.sep, '/')
                items.append({'path': rel, '_original': path,
                              'type': 'dir' if os.path.isdir(candidate) else 'file',
                              'hidden': any(p.startswith('.') for p in rel.split('/') if p != '.')})
        if not items:
            continue
        own_store = viewer_file_state_path(viewer)
        overrides = set()
        if (own_store != _common.FILE_STATE_CACHE_PATH
                and _mobile_auth.can_manage_hidden(viewer)):
            overrides = set(_mobile_file_state.get_paths(
                own_store, source, 'unhidden', base_dir))
        # (dir_paths, by_path, by_size, is_own). An overridden global folder
        # passes no inheritance on, as in combined_hidden_view.
        views = []
        for store in {_common.FILE_STATE_CACHE_PATH, own_store}:
            dir_paths, by_path, by_size = _verified_hidden_view(
                store, source, base_dir)
            if store != own_store:
                dir_paths = dir_paths - overrides
            views.append((dir_paths, by_path, by_size, store == own_store))
        for item in items:
            if item['hidden']:
                continue
            rel = item['path']
            full_path = os.path.join(base_dir, rel)
            hidden = own_exact = False
            if item['type'] == 'dir':
                for dir_paths, by_path, _by_size, is_own in views:
                    entry = by_path.get(rel)
                    exact = (entry is not None
                             and entry.get('kind') in ('dir', 'unknown'))
                    if exact or _mobile_file_state.is_hidden_by_prefix(
                            rel, dir_paths):
                        hidden = True
                        own_exact = own_exact or (exact and is_own)
                        if not overrides:
                            break
            else:
                try:
                    if not os.path.isfile(full_path):
                        continue
                    stat = os.stat(full_path)
                except OSError:
                    continue
                for dir_paths, by_path, by_size, is_own in views:
                    exact = _mobile_file_state.lookup_and_match(
                        rel, full_path, stat, by_path, by_size,
                        base_dir) is not None
                    if exact or _mobile_file_state.is_hidden_by_prefix(
                            rel, dir_paths):
                        hidden = True
                        own_exact = own_exact or (exact and is_own)
                        if not overrides:
                            break
            item['hidden'] = hidden and (own_exact or rel not in overrides)
        forbidden.update(item['_original'] for item in items if item.get('hidden'))
    return forbidden


# --- hidden-workflow / hidden-model providers -------------------------------
#
# The multiuser node consults these when it serves shared workflows and model
# listings to viewers who cannot manage hidden content. Key forms mirror the
# multiuser grant rules: workflows arrive as `<tree>/workflows/<rel>`
# rules-namespace paths, models as `<category>/<filename>`. Like
# hidden_file_paths, these never call authorization themselves — the caller
# decides whose answers matter — and an unreadable store fails closed.


def viewer_userdata_dir(viewer=None) -> str:
    """Userdata tree name holding this viewer's mobile preference files.

    Mirrors multiuser's `user_dir_name` without importing it (neither node
    may require the other): the pinned `userdata_dir` wins, everyone else is
    `u_<id>`, and single-user or gate-off servers stay on `default`.

    Enabled but unresolvable routes to a quarantine tree name no real account
    can own (multiuser refuses pinned names starting with `__`), never to
    `default` — the global tree must not absorb a broken auth layer's
    reads or writes.
    """
    if not _mobile_auth.is_enabled():
        return 'default'
    user = viewer if isinstance(viewer, dict) else _mobile_auth.current_user()
    if not isinstance(user, dict):
        return '__unresolved__'
    pinned = user.get('userdata_dir')
    if isinstance(pinned, str) and pinned and not pinned.startswith('__'):
        return pinned
    uid = user.get('id')
    return f"u_{uid}" if uid is not None else '__unresolved__'


# --- model / workflow hide stores --------------------------------------------
#
# Model and workflow hides follow the rule file hides already follow: ANY
# admin's hide applies to everyone, so an admin writes the shared `default`
# tree's store; everyone else writes (and narrows only) their own. Before
# 3.5.0 only an admin pinned to `default` reached the shared store, so other
# admins' past hides sit in their personal tree; those are folded into the
# shared store once, the first time that admin's hide store is resolved.

_HIDE_STORE_NAMES = ('workflow_hidden.json',)
# tree -> None once folded (or nothing to fold), else the stamps of the files
# that made the fold fail: it runs again when one of them changes.
_ADMIN_HIDE_TREES_CHECKED: dict = {}


def _resolve_viewer(viewer):
    return viewer if isinstance(viewer, dict) else _mobile_auth.current_user()


def _is_admin_tree(viewer, tree) -> bool:
    """An admin on a gated server whose own tree is not the shared one."""
    return (tree not in ('default', '__unresolved__')
            and _mobile_auth.is_enabled()
            and is_admin(viewer))


def hide_write_tree(viewer=None) -> str:
    """Userdata tree a model/workflow hide by this viewer is written to.

    `default` for any admin (and for single-user / gate-off servers, where
    the viewer's tree is `default` anyway); the viewer's own tree otherwise.
    An unresolved viewer gets the quarantine tree name, never `default`.
    """
    user = _resolve_viewer(viewer)
    tree = viewer_userdata_dir(user)
    if _is_admin_tree(user, tree):
        _migrate_admin_hide_stores_once(tree)
        return 'default'
    return tree


def hide_read_trees(viewer=None) -> list:
    """Trees whose model/workflow hide stores apply to this viewer.

    The shared `default` tree always; a non-admin's own tree as well. An
    admin's own tree is not read: their hides live in the shared store, and
    any from before 3.5.0 are folded into it here first.
    """
    user = _resolve_viewer(viewer)
    tree = viewer_userdata_dir(user)
    if _is_admin_tree(user, tree):
        _migrate_admin_hide_stores_once(tree)
        return ['default']
    return ['default'] if tree == 'default' else ['default', tree]


def _hide_store_lock(name):
    # Imported lazily: the writer imports folder_paths, and the scope module
    # is imported by modules the writer's callers also import.
    import mobile_workflow_hidden as _writer
    return _writer.write_lock


def migrate_hide_store(legacy_path: str, target_path: str, lock) -> bool:
    """Fold one personal hide list into the shared one, then retire it.

    Union, shared marks first; the legacy file is renamed to
    `<name>.migrated-3.5.0` (never deleted), so the fold runs once. Either
    side unreadable aborts without touching anything. Returns whether the
    legacy file was consumed.
    """
    if os.path.abspath(legacy_path) == os.path.abspath(target_path):
        return False
    with lock:
        if not os.path.isfile(legacy_path):
            return False
        try:
            legacy = _read_path_list(legacy_path)
            target = _read_path_list(target_path)
        except (OSError, ValueError):
            return False
        merged = target + [mark for mark in legacy if mark not in target]
        if merged != target or not os.path.exists(target_path):
            atomic_write_json(target_path, merged,
                              prefix=os.path.basename(target_path) + '.')
        os.replace(legacy_path, _mobile_file_state.migrated_name(legacy_path))
        return True


def _migrate_admin_hide_stores_once(tree) -> None:
    userdir = folder_paths.get_user_directory()
    pairs = [(os.path.join(userdir, tree, 'mobile', name),
              os.path.join(userdir, 'default', 'mobile', name), name)
             for name in _HIDE_STORE_NAMES]
    with _ACCOUNT_STORES_LOCK:
        if tree in _ADMIN_HIDE_TREES_CHECKED:
            failed = _ADMIN_HIDE_TREES_CHECKED[tree]
            if failed is None or failed == _fold_stamps(pairs):
                return
        # Claimed before the fold so concurrent requests do not repeat it.
        _ADMIN_HIDE_TREES_CHECKED[tree] = _fold_stamps(pairs)
    left = False
    for legacy, target, name in pairs:
        try:
            if migrate_hide_store(legacy, target, _hide_store_lock(name)):
                print(f"{_LOG_PREFIX} moved admin hides {legacy} -> {target}",
                      flush=True)
            elif os.path.isfile(legacy):
                left = True
                print(f"{_LOG_PREFIX} left admin hides {legacy} in place: "
                      f"it or {target} is unreadable", flush=True)
        except OSError as exc:
            left = True
            print(f"{_LOG_PREFIX} could not migrate admin hides {legacy}: {exc}",
                  flush=True)
    with _ACCOUNT_STORES_LOCK:
        # A failed fold is tried again once either side is rewritten (a
        # repaired store), not on every request and not only after a restart.
        _ADMIN_HIDE_TREES_CHECKED[tree] = _fold_stamps(pairs) if left else None


def _fold_stamps(pairs):
    return tuple(_store_stamp(path) for legacy, target, _name in pairs for path in (legacy, target))


def _read_path_list(store_path: str) -> list:
    """Strict string-array read for a `mobile/*.json` preference file.

    Missing files mean "nothing marked" (no writer exists yet on a fresh
    server); anything else malformed raises, so corruption denies rather
    than silently becoming an empty policy.
    """
    try:
        with open(store_path, 'r', encoding='utf-8') as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return []
    if not isinstance(data, list) or any(not isinstance(v, str) for v in data):
        raise ValueError(f"Invalid hidden-marks store: {os.path.basename(store_path)}")
    cleaned = []
    for value in data:
        normalized = value.replace('\\', '/').strip('/')
        if normalized and '..' not in normalized.split('/') and normalized not in cleaned:
            cleaned.append(normalized)
    return cleaned


def _hidden_by_marks(rel: str, marks) -> bool:
    """Exact or folder-prefix match, the same rule the workflow picker uses."""
    return any(rel == mark or rel.startswith(mark + '/') for mark in marks)


def _dot_segmented(rel: str) -> bool:
    return any(seg.startswith('.') for seg in rel.split('/') if seg not in ('', '.'))


def _split_workflow_rule_path(path):
    """('tree', 'rel') for `<tree>/workflows/<rel>`, else None.

    The tree must be a plain directory name: anything shaped to escape the
    user directory is denied rather than resolved.
    """
    if not isinstance(path, str):
        return None
    parts = path.replace('\\', '/').split('/')
    if len(parts) < 3 or parts[1] != 'workflows' or not parts[0]:
        return None
    tree = parts[0]
    if tree in ('', '.', '..') or '/' in tree or '\\' in tree:
        return None
    # Marks are stored in one spelling; `a//b` and `a/./b` reach the same file.
    rel = normalize_rel_path('/'.join(parts[2:]))
    if rel is None:
        return None
    return tree, rel


def hidden_workflow_paths(paths, viewer):
    """Multiuser's optional batch callback for shared-workflow visibility.

    A workflow is hidden for this viewer when its rel is marked in the global
    (`default`) `mobile/workflow_hidden.json` -- which every admin writes --
    or, for a non-admin, in their own; or when a rel segment is dot-prefixed
    (hidden by convention, as in the picker).
    """
    userdir = folder_paths.get_user_directory()
    marks = []
    for tree in hide_read_trees(viewer):
        marks.extend(_read_path_list(
            os.path.join(userdir, tree, 'mobile', 'workflow_hidden.json')))
    forbidden = set()
    for path in paths:
        split = _split_workflow_rule_path(path)
        if split is None:
            forbidden.add(path)
            continue
        _, rel = split
        if _dot_segmented(rel) or _hidden_by_marks(rel, marks):
            forbidden.add(path)
    return forbidden


def hidden_model_paths(paths, viewer):
    """Which model rels are hidden from this viewer.

    A model is hidden when a `<category>/<filename>` segment is dot-prefixed.
    This release has no way to mark a model hidden, so no mark store is read.
    """
    forbidden = set()
    for path in paths:
        rel = normalize_rel_path(path)
        if rel is None or _dot_segmented(rel):
            forbidden.add(path)
    return forbidden


def set_hidden_with_override(own_path, source, state, base_dir, path, value):
    """set_state('hidden'), plus per-viewer override bookkeeping. Executor-side.

    In a per-user store, "unhide" must mean "I want to SEE this file" — but
    removing the viewer's own entry does nothing when the hidden state came
    from the global (admin) store or from a hidden folder above it. In that
    case an `unhidden` override entry is recorded so this viewer's view
    diverges; hiding again withdraws it (exclusivity inside set_state).
    """
    applied = _mobile_file_state.set_state(
        own_path, source, 'hidden', base_dir, path, value)
    if not applied or value or own_path == _common.FILE_STATE_CACHE_PATH:
        return applied
    normalized = path.replace('\\', '/').strip('/')
    own_verified, own_dirs = _mobile_file_state.get_hidden_listing_view(
        own_path, source, base_dir)
    global_verified, global_dirs = _mobile_file_state.get_hidden_listing_view(
        _common.FILE_STATE_CACHE_PATH, source, base_dir)
    still_hidden = (
        normalized in global_verified
        or _mobile_file_state.is_hidden_by_prefix(
            normalized, set(global_dirs) | set(own_dirs))
    )
    # Record the override when needed; otherwise sweep any stale one so the
    # store doesn't accumulate no-op entries.
    _mobile_file_state.set_state(
        own_path, source, 'unhidden', base_dir, path, still_hidden)
    return True
