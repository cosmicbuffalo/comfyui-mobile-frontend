"""File browser routes.

List, delete, file state, move, mkdir and rename. What a
viewer may see and change is decided in `mobile_files_scope`; the workflow
and own-userdata routes are in `mobile_routes_workflows`.
"""

import asyncio
import functools
import os
import shutil

import file_utils as _file_utils
import mobile_auth as _mobile_auth
import mobile_files_scope as _scope
import mobile_file_state as _mobile_file_state
from aiohttp import web
from file_utils import is_within_dir as _is_within_dir, safe_join as _safe_join
from mobile_common import (
    ASSET_SOURCES as _ASSET_SOURCES,
    error_text,
    json_errors,
    source_base_dir as _source_base_dir,
)
from mobile_media_utils import safe_int as _safe_int
from mobile_viewer_scope import (
    hidden_file_paths,
    is_admin as _is_admin,
    set_hidden_with_override as _set_hidden_with_override,
    viewer_file_state_path as _viewer_file_state_path,
)


@json_errors
async def api_list_files(request):
    query = request.rel_url.query
    source = query.get('source', 'output')
    if source not in _ASSET_SOURCES:
        return web.json_response({"error": "source must be output/input/temp"}, status=400)
    base_dir = _source_base_dir(source)
    subpath = query.get('path', '')
    recursive = query.get('recursive', 'false').lower() == 'true'
    dirs_only = query.get('dirsOnly', 'false').lower() == 'true'
    show_hidden = query.get('showHidden', 'false').lower() == 'true'
    if not _mobile_auth.can_manage_hidden():
        show_hidden = False
    search = query.get('search', '').lower()
    prompt_search = query.get('prompt', '').lower()
    # `q` is a combined-search query that matches filename OR embedded
    # prompt JSON. Implies recursion. Used by the outputs panel's
    # "search prompts" submit flow so a single query string finds
    # results across both naming conventions and prompt content.
    combined_search = query.get('q', '').lower()
    start_date = query.get('startDate') # ms timestamp
    end_date = query.get('endDate')     # ms timestamp
    limit = _safe_int(query.get('limit'), 0)
    offset = _safe_int(query.get('offset'), 0)

    include_shared = query.get('includeShared', 'true').lower() != 'false'

    # Security check for path traversal
    target_path = _safe_join(base_dir, subpath)
    if target_path is None:
        return web.json_response({"error": "Access denied"}, status=403)

    # Resolved HERE rather than inside the listing thread: the auth node
    # reads the viewer from a ContextVar, and run_in_executor does not
    # propagate one — resolving it there yields None, which the ownership
    # filter reads as "hide everything". None here just means auth is off.
    viewer = _mobile_auth.current_user()

    if not os.path.exists(target_path):
        return web.json_response({"error": "Path not found"}, status=404)

    # All of the filesystem work below — the recursive walk in list_files,
    # the per-file PNG-metadata reads for prompt/combined search, and the
    # hidden-state pass — is synchronous and can be heavy on a large
    # outputs folder. Run it in a thread so it never blocks the aiohttp
    # event loop (which would freeze queue progress, websockets, and every
    # other client for the duration of a search/listing).
    def _build_listing():
        results = _scope.scoped_listing(
            source, base_dir, target_path, subpath, viewer,
            recursive=recursive, dirs_only=dirs_only,
            show_hidden=show_hidden, include_shared=include_shared,
            search=search, prompt_search=prompt_search,
            combined_search=combined_search,
            start_date=start_date, end_date=end_date)
        if results is None:
            return None, 0
        total = len(results)
        if limit > 0:
            results = results[offset:offset+limit]
        return results, total

    loop = asyncio.get_event_loop()
    results, total = await loop.run_in_executor(None, _build_listing)
    if results is None:
        return web.json_response({"error": "not_found"}, status=404)

    return web.json_response({
        "files": results,
        "total": total,
        "offset": offset,
        "limit": limit
    })


@json_errors
async def api_delete_file(request):
    data = await request.json()
    filepath = data.get('path')
    source = data.get('source', 'output')
    if not filepath:
        return web.json_response({"error": "No path provided"}, status=400)
    if source not in _ASSET_SOURCES:
        return web.json_response({"error": "source must be output/input/temp"}, status=400)
    
    base_dir = _source_base_dir(source)
    target_path = _safe_join(base_dir, filepath)

    if target_path is None:
        return web.json_response({"error": "Access denied"}, status=403)
    
    # Refuse to delete the source root itself ({"path": "."} resolves
    # to the base dir and would rmtree the whole output/input tree).
    if os.path.realpath(target_path) == os.path.realpath(base_dir):
        return web.json_response({"error": "Access denied"}, status=403)

    # Ownership, not just path traversal: without this any signed-in
    # account could delete another user's outputs through this endpoint.
    #
    # Not owning it is not the end of the story, though. "Delete" on a file
    # someone shared with you should do what you asked from *your* point of
    # view — it leaves your listings and never comes back — without
    # destroying somebody else's bytes. That is a virtual delete, and it is
    # the difference between a working Delete button and one that 403s on
    # half the gallery.
    _delete_viewer = _mobile_auth.current_user()
    # Resolve the store HERE, on the loop: the executor below has no
    # auth ContextVar, so resolving it there silently yields the
    # global (admin) store and this user's delete would edit somebody
    # else's marks.
    _delete_state_path = _viewer_file_state_path(_delete_viewer)
    loop = asyncio.get_event_loop()

    verdict = await loop.run_in_executor(
        None, _scope.delete_verdict, target_path, _delete_viewer)
    if verdict == "virtual":
        # Hidden for this viewer; the file itself is untouched.
        return web.json_response({"success": True, "virtual": True})
    if verdict == "denied":
        return web.json_response({"error": "Access denied"}, status=403)

    def _delete_target():
        # Recursive folder deletes are O(files) of disk work; run off
        # the event loop so they don't freeze every other request
        # (including generation progress websockets).
        if not os.path.exists(target_path):
            return False
        if data.get('fileOnly') and os.path.isdir(target_path):
            return None
        removal_plan = _mobile_file_state.plan_remove_path(
            _delete_state_path,
            source,
            base_dir,
            filepath,
        )
        # Sweep soft-delete tombstones while the bytes are still readable
        # for hashing — a future byte-identical file starts clean instead
        # of being born already-hidden for whoever hid the old one.
        # Identities while the bytes are still there, for the auth node
        # to release each file's ownership once it is gone. Hashed only
        # when the node will take them.
        release = _mobile_auth.releases_deleted_files()
        identities = {}

        def _note_identity(path):
            if not release:
                return
            try:
                identities[path] = _mobile_file_state.content_id(path)
            except (OSError, ValueError):
                pass

        if os.path.isdir(target_path):
            for _dirpath, _, _names in os.walk(target_path):
                for _name in _names:
                    _mobile_auth.clear_virtual_deletes(
                        os.path.join(_dirpath, _name))
                    _note_identity(os.path.join(_dirpath, _name))
            shutil.rmtree(target_path)
            _mobile_auth.folder_deleted(_scope.tree_rel(target_path, base_dir), tree=source)
        else:
            _mobile_auth.clear_virtual_deletes(target_path)
            _note_identity(target_path)
            os.remove(target_path)
        for _path, _identity in identities.items():
            _mobile_auth.file_deleted(_path, _identity)
        # Remove only identities verified at this path before deletion.
        # A moved original whose old name was reused keeps its state.
        _mobile_file_state.remove_path(
            _delete_state_path,
            source,
            filepath,
            removal_plan,
        )
        return True

    deleted = await loop.run_in_executor(None, _delete_target)
    if deleted is None:
        return web.json_response({"error": "This is a folder"}, status=409)
    if deleted:
        return web.json_response({"success": True})
    return web.json_response({"error": "File not found"}, status=404)


@json_errors
async def api_get_file_state(request):
    source = request.rel_url.query.get('source', 'output')
    if source not in _ASSET_SOURCES:
        return web.json_response({"error": "source must be output/input/temp"}, status=400)
    base_dir = _source_base_dir(source)
    viewer = _mobile_auth.current_user()
    loop = asyncio.get_event_loop()
    state = await loop.run_in_executor(
        None,
        _mobile_file_state.get_all,
        _viewer_file_state_path(viewer),
        source,
        base_dir,
    )
    if _mobile_auth.is_enabled():
        state = await loop.run_in_executor(
            None, _scope.visible_states, state, base_dir, viewer)
    if not _mobile_auth.can_manage_hidden(viewer):
        state.pop('hidden', None)
        state.pop('unhidden', None)
        paths = [os.path.join(base_dir, path) for entries in state.values() for path in entries]
        forbidden = await loop.run_in_executor(None, hidden_file_paths, paths, viewer)
        state = {key: [path for path in entries if os.path.join(base_dir, path) not in forbidden]
                 for key, entries in state.items()}
    return web.json_response(state)


@json_errors
async def api_set_file_state(request):
    data = await request.json()
    path = data.get('path')
    source = data.get('source', 'output')
    state = data.get('state')
    value = data.get('value')
    if state in ('hidden', 'unhidden') and not _mobile_auth.can_manage_hidden():
        return web.json_response({"error": "hidden_controls_forbidden"}, status=403)
    if not path:
        return web.json_response({"error": "No path provided"}, status=400)
    if state not in _mobile_file_state.STATES:
        return web.json_response({"error": "state must be one of favorite/reject/hidden"}, status=400)
    if not isinstance(value, bool):
        return web.json_response({"error": "value must be a boolean"}, status=400)
    if source not in _ASSET_SOURCES:
        return web.json_response({"error": "source must be output/input/temp"}, status=400)
    base_dir = _source_base_dir(source)
    target_path = _safe_join(base_dir, path)
    if target_path is None:
        return web.json_response({"error": "Access denied"}, status=403)
    viewer = _mobile_auth.current_user()
    loop = asyncio.get_event_loop()
    if not await loop.run_in_executor(None, _scope.may_mark, target_path, viewer):
        return web.json_response({"error": "Access denied"}, status=403)
    setter = (_set_hidden_with_override if state == 'hidden'
              else _mobile_file_state.set_state)
    applied = await loop.run_in_executor(
        None,
        setter,
        _viewer_file_state_path(viewer),
        source,
        state,
        base_dir,
        path,
        value,
    )
    if not applied:
        if state == 'reject' and os.path.isdir(target_path):
            return web.json_response({"error": "Directories cannot be rejected"}, status=400)
        if not os.path.lexists(target_path):
            return web.json_response({"error": "File not found"}, status=404)
        return web.json_response(
            {"error": "File is not ready or changed while being read; retry"},
            status=409,
        )
    return web.json_response({"ok": True})


@json_errors
async def api_move_files(request):
    data = await request.json()
    sources = data.get('sources')
    destination = data.get('destination', '')
    source = data.get('source', 'output')
    resolutions = data.get('resolutions')
    if not isinstance(resolutions, dict):
        resolutions = {}
    if not sources or not isinstance(sources, list):
        return web.json_response({"error": "No sources provided"}, status=400)

    base_dir = _source_base_dir(source)
    dest_path = _safe_join(base_dir, destination)
    if dest_path is None:
        return web.json_response({"error": "Access denied"}, status=403)
    move_viewer = _mobile_auth.current_user()
    loop = asyncio.get_running_loop()
    if not os.path.exists(dest_path) or not await loop.run_in_executor(
            None, _scope.may_name_asset, dest_path, source, base_dir, move_viewer):
        return web.json_response({"error": "Destination not found"}, status=404)
    if not os.path.isdir(dest_path):
        return web.json_response({"error": "Destination must be a folder"}, status=400)

    # Validate every path on the loop; do the disk work in an executor —
    # a move can degrade to a full copy+delete across mounts and would
    # otherwise block every other request for its duration.
    asset_source = source
    move_specs = []
    for rel in sources:
        src_path = _safe_join(base_dir, rel)
        if src_path is None:
            return web.json_response({"error": "Access denied"}, status=403)
        move_specs.append((rel, src_path))

    def _first_unmovable():
        # Off the loop: deciding ownership hashes every named file (and
        # walks named folders), so a bulk move of a hundred items would
        # otherwise stall every other request for the whole scan.
        # Moving into a folder writes to it: not into another account's.
        if (_mobile_auth.is_enabled()
                and not _mobile_auth.can_modify_file(dest_path, user=move_viewer)):
            return destination
        for _rel, _src_path in move_specs:
            if (not _scope.may_modify(_src_path, move_viewer)
                    or (os.path.exists(_src_path) and not _scope.may_name_asset(
                        _src_path, asset_source, base_dir, move_viewer))):
                return _rel
            target = os.path.join(dest_path, os.path.basename(_src_path))
            if _mobile_auth.is_enabled() and _file_utils._replaces_destination_file(
                    dest_path, os.path.basename(_src_path), _src_path):
                if not _scope.may_name_asset(target, asset_source, base_dir, move_viewer):
                    return _rel
        return None

    denied = await loop.run_in_executor(None, _first_unmovable)
    if denied is not None:
        return web.json_response({"error": "Access denied"}, status=403)

    # Resolve the store on the loop — the executor has no auth
    # ContextVar, so resolving it inside _move_all would rewrite the
    # global (admin) store instead of this viewer's.
    _move_state_path = _viewer_file_state_path(move_viewer)

    # One planning pass decides every final name; the move pass just
    # executes it. Keeping the "what would collide" and "what actually
    # lands where" answers in one function is what stops the two from
    # ever drifting apart.
    def _plan():
        # Only a file's owner replaces it: a name taken by a file that is not
        # the viewer's (another account's, or nobody's; an admin included)
        # is never a conflict to ask about, the moved file takes a new name.
        chosen = dict(resolutions)
        for rel, src_path in move_specs:
            target = os.path.join(dest_path, os.path.basename(src_path))
            if (_file_utils._replaces_destination_file(dest_path, os.path.basename(src_path), src_path)
                    and not _mobile_auth.owns_file(target, user=move_viewer)):
                chosen[rel] = 'rename'
        plan, conflicts = _file_utils.plan_moves(move_specs, dest_path, chosen)
        for rel, src_path, basename in plan:
            if chosen.get(rel) != 'overwrite':
                continue
            target = os.path.join(dest_path, basename)
            if not _file_utils._replaces_destination_file(dest_path, basename, src_path):
                continue
            if not _scope.may_name_asset(target, asset_source, base_dir, move_viewer):
                return "denied", None, None, None
            if os.path.isdir(target) or os.path.isdir(src_path):
                # shutil.move would put the source INSIDE the folder, where
                # a file of the same name is replaced.
                return "folder", None, None, None
        sources = dict(move_specs)
        for conflict in conflicts:
            src_path = sources[conflict["source"]]
            target = os.path.join(dest_path, conflict["name"])
            if not _scope.may_name_asset(target, asset_source, base_dir, move_viewer):
                return "denied", None, None, None
            if os.path.isdir(target) or os.path.isdir(src_path):
                conflict["canOverwrite"] = False
        return None, plan, conflicts, chosen

    verdict, plan, conflicts, chosen = await loop.run_in_executor(None, _plan)
    if verdict == "folder":
        return web.json_response({"error": "Only a file can replace a file"}, status=400)
    if verdict == "denied":
        return web.json_response({"error": "Access denied"}, status=403)
    if conflicts:
        # Nothing has been moved yet. The client collects a resolution
        # per conflicting path and resubmits the whole request.
        return web.json_response({"error": "conflict", "conflicts": conflicts}, status=409)

    # (target, identity before the move) for every file a move replaced,
    # filled as it goes so a failure part way still accounts for the ones
    # already done.
    replaced = []
    releases = _mobile_auth.releases_deleted_files()

    def _move_all():
        for rel, src_path, basename in plan:
            if not os.path.exists(src_path):
                continue
            target = os.path.join(dest_path, basename)
            identity = None
            replacing = _file_utils._replaces_destination_file(dest_path, basename, src_path)
            if replacing:
                if not _scope.may_name_asset(target, asset_source, base_dir, move_viewer):
                    raise PermissionError("Access denied")
                # Checked again just before the write: the file may have
                # changed since the plan was made.
                if (chosen.get(rel) != 'overwrite' or os.path.isdir(target) or os.path.isdir(src_path)
                        or not _mobile_auth.owns_file(target, user=move_viewer)):
                    raise FileExistsError
                if releases:
                    try:
                        identity = _mobile_file_state.content_id(target)
                    except (OSError, ValueError):
                        identity = None
            moved_folder = os.path.isdir(src_path)
            _file_utils.move_path(src_path, target, replacing=replacing)
            if replacing:
                replaced.append((target, identity))
            if moved_folder:
                _mobile_auth.folder_moved(_scope.tree_rel(src_path, base_dir), _scope.tree_rel(target, base_dir), tree=asset_source)
            # Keep hidden state attached to the item across the move.
            new_rel = os.path.relpath(target, os.path.abspath(base_dir))
            _mobile_file_state.rename_path(
                _move_state_path,
                asset_source,
                rel,
                new_rel,
                base_dir,
            )

    def _account_for_replaced():
        # Release the old bytes' ownership (unless a copy of them remains
        # elsewhere).
        for target, identity in replaced:
            if identity:
                _mobile_auth.file_deleted(target, identity)

    try:
        await loop.run_in_executor(None, _move_all)
    except PermissionError:
        # Refused at the write (the file changed since it was planned,
        # or is no longer the viewer's): the same answer as at planning.
        return web.json_response({"error": "Access denied"}, status=403)
    except FileExistsError:
        return web.json_response({"error": "Destination changed; retry the move"}, status=409)
    finally:
        if replaced:
            await loop.run_in_executor(None, _account_for_replaced)

    return web.json_response({"success": True})


async def api_mkdir(request):
    try:
        data = await request.json()
        path = data.get('path')
        source = data.get('source', 'output')
        if not path:
            return web.json_response({"error": "No path provided"}, status=400)

        if source not in _ASSET_SOURCES:
            return web.json_response({"error": "source must be output/input/temp"}, status=400)
        base_dir = os.path.abspath(_source_base_dir(source))
        target_path = _safe_join(base_dir, path)
        if target_path is None:
            return web.json_response({"error": "Access denied"}, status=403)
        guarded = _mobile_auth.is_enabled()
        viewer = _mobile_auth.current_user() if guarded else None
        loop = asyncio.get_running_loop()

        async def existing_path():
            if not await loop.run_in_executor(None, _scope.may_name_asset, target_path, source, base_dir, viewer):
                return web.json_response({"error": "Access denied"}, status=403)
            if not os.path.isdir(target_path):
                return web.json_response({"error": "A file with that name already exists"}, status=409)
            return web.json_response({"success": True})

        if os.path.lexists(target_path):
            return await existing_path()
        if target_path == base_dir:
            if guarded and not _is_admin(viewer):
                return web.json_response({"error": "Access denied"}, status=403)
            os.makedirs(base_dir, exist_ok=True)
            return web.json_response({"success": True})

        # The first level that does not exist yet is the folder being made; a
        # nested path makes its parents too, and they all fall under it.
        missing = [target_path]
        while os.path.dirname(missing[-1]) != base_dir and not os.path.lexists(os.path.dirname(missing[-1])):
            missing.append(os.path.dirname(missing[-1]))
        new_rel = _scope.tree_rel(missing[-1], base_dir)
        parent = os.path.dirname(missing[-1])
        if guarded:
            if not _is_admin(viewer):
                if not await loop.run_in_executor(
                        None, _scope.may_name_asset, parent, source, base_dir, viewer):
                    return web.json_response({"error": "Access denied"}, status=403)
            if not _mobile_auth.can_create_folder(new_rel, tree=source, user=viewer):
                return web.json_response({"error": "Access denied"}, status=403)
        created = []
        assigned = False
        try:
            if parent == base_dir:
                # Stock can leave a content tree absent until the first write.
                os.makedirs(base_dir, exist_ok=True)
            for directory in reversed(missing):
                os.mkdir(directory)
                created.append(directory)
            # Only claim a directory this request created.
            assigned = not guarded or _mobile_auth.assign_new_folder(new_rel, tree=source, user=viewer)
            if not assigned:
                return web.json_response({"error": "Could not record the folder's owner"}, status=500)
            return web.json_response({"success": True})
        except FileExistsError:
            if os.path.lexists(target_path):
                return await existing_path()
            return web.json_response({"error": "Could not create folder; retry"}, status=409)
        finally:
            if not assigned:
                for directory in reversed(created):
                    try:
                        os.rmdir(directory)
                    except OSError:
                        pass  # Keep any files another writer added.
    except OSError:
        return web.json_response({"error": "Could not create folder"}, status=500)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


def _same_file(a, b):
    try:
        return os.path.samefile(a, b)
    except OSError:
        return False


def _rename_no_replace(src_path, dst_path):
    """Rename a file without replacing one that appeared at the new name.

    POSIX `os.rename` replaces an existing file, so a name check before it
    leaves a window. A hard link fails when the name is taken. Folders,
    symlinks and filesystems without hard links are renamed as before
    (renaming a folder onto a file or a non-empty folder fails by itself).
    """
    if os.name != 'nt' and not os.path.isdir(src_path) and not os.path.islink(src_path):
        try:
            os.link(src_path, dst_path)
        except FileExistsError:
            raise
        except OSError:
            pass
        else:
            os.unlink(src_path)
            return
    os.rename(src_path, dst_path)


@json_errors
async def api_rename_file(request):
    data = await request.json()
    path = data.get('path')
    new_name = (data.get('newName') or '').strip()
    source = data.get('source', 'output')

    if not path:
        return web.json_response({"error": "No path provided"}, status=400)
    if not new_name:
        return web.json_response({"error": "No new name provided"}, status=400)
    if '/' in new_name or '\\' in new_name or new_name in ('.', '..'):
        return web.json_response({"error": "Invalid name"}, status=400)

    base_dir = _source_base_dir(source)
    src_path = _safe_join(base_dir, path)
    if src_path is None:
        return web.json_response({"error": "Access denied"}, status=403)
    _rename_viewer = _mobile_auth.current_user()
    loop = asyncio.get_running_loop()
    if not os.path.exists(src_path) or not await loop.run_in_executor(
            None, _scope.may_name_asset, src_path, source, base_dir, _rename_viewer):
        return web.json_response({"error": "Source not found"}, status=404)
    # Ownership guard, off the loop: deciding it hashes file contents.
    if not await loop.run_in_executor(
            None, _scope.may_modify, src_path, _rename_viewer):
        return web.json_response({"error": "Access denied"}, status=403)

    dst_path = os.path.abspath(os.path.join(os.path.dirname(src_path), new_name))
    if not _is_within_dir(base_dir, dst_path):
        return web.json_response({"error": "Access denied"}, status=403)
    # A case-only rename (photo.png -> Photo.png) on a volume that folds
    # case finds its own file at the new name. That is not a clash.
    case_only = (os.path.basename(src_path) != new_name
                 and os.path.basename(src_path).casefold() == new_name.casefold()
                 and os.path.exists(dst_path) and _same_file(src_path, dst_path))
    async def name_conflict():
        if not await loop.run_in_executor(None, _scope.may_name_asset, dst_path, source, base_dir, _rename_viewer):
            return web.json_response({"error": "Access denied"}, status=403)
        return web.json_response({"error": "A file or folder with that name already exists"}, status=409)

    if os.path.exists(dst_path) and not case_only:
        return await name_conflict()

    _rename_state_path = _viewer_file_state_path(_rename_viewer)
    def _rename():
        if case_only:
            os.rename(src_path, dst_path)
        else:
            _rename_no_replace(src_path, dst_path)
        if os.path.isdir(dst_path):
            _mobile_auth.folder_moved(_scope.tree_rel(src_path, base_dir), _scope.tree_rel(dst_path, base_dir), tree=source)
        # Keep hidden state attached to the item across the rename.
        new_rel = os.path.relpath(dst_path, os.path.abspath(base_dir))
        _mobile_file_state.rename_path(
            _rename_state_path,
            source,
            path,
            new_rel,
            base_dir,
        )
    try:
        await loop.run_in_executor(None, _rename)
    except FileExistsError:
        return await name_conflict()
    return web.json_response({"success": True})


def _then_forget_folder_rows(handler):
    """Drop every memoized folder row once a write route answers.

    A folder's own mtime catches a file landing directly in it, not one deeper
    down, a hide, or a soft delete; the TTL catches those eventually, and a
    write made here should not wait for it.
    """
    @functools.wraps(handler)
    async def wrapped(request):
        try:
            return await handler(request)
        finally:
            _scope.VIEWER_FOLDER_STATS.clear()
    return wrapped


def register_routes(mobile_app):
    """Register the file browser/mutation routes on the mobile sub-app."""
    mobile_app.router.add_get('/api/files', api_list_files)
    mobile_app.router.add_delete('/api/files', _then_forget_folder_rows(api_delete_file))
    mobile_app.router.add_get('/api/files/state', api_get_file_state)
    mobile_app.router.add_post('/api/files/state', _then_forget_folder_rows(api_set_file_state))
    mobile_app.router.add_post('/api/files/move', _then_forget_folder_rows(api_move_files))
    mobile_app.router.add_post('/api/files/mkdir', _then_forget_folder_rows(api_mkdir))
    mobile_app.router.add_post('/api/files/rename', _then_forget_folder_rows(api_rename_file))
