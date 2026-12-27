"""System/status routes.

Restart, CPU stats, history count, queue metadata, and followed feedback
issues. Split out of
``__init__.py`` — handler bodies are unchanged.
"""

import asyncio
import hashlib
import os
import time

import server
import mobile_auth as _mobile_auth
import mobile_feedback_follows as _mobile_feedback_follows
import mobile_history_search as _history_search
import mobile_queue_metadata as _mobile_queue_metadata
from aiohttp import web
from file_utils import safe_join
from mobile_common import QUEUE_METADATA_CACHE_PATH, error_text, source_base_dir
from mobile_viewer_scope import hidden_file_paths, is_admin as _is_admin, resolve_prompt_owners
from restart_utils import build_restart_exec_args

def _prompt_output_files(prompt_id) -> list:
    """Absolute output-file paths recorded for one prompt id.

    Reads ComfyUI history only; queue items still running have no outputs and
    simply contribute nothing.
    """
    from file_utils import safe_join as _safe_join
    from mobile_common import source_base_dir as _source_base_dir

    inst = getattr(server.PromptServer, "instance", None)
    queue = getattr(inst, "prompt_queue", None)
    history = getattr(queue, "history", None)
    if not isinstance(history, dict):
        return []
    entry = history.get(prompt_id)
    if not isinstance(entry, dict):
        return []
    outputs = entry.get("outputs")
    if not isinstance(outputs, dict):
        return []
    files = []
    for node_output in outputs.values():
        if not isinstance(node_output, dict):
            continue
        for key in ("images", "gifs", "videos"):
            items = node_output.get(key)
            if not isinstance(items, list):
                continue
            for image in items:
                if not isinstance(image, dict):
                    continue
                try:
                    base = _source_base_dir(image.get("type", "output"))
                except ValueError:
                    continue
                resolved = _safe_join(
                    base, image.get("subfolder", ""),
                    image.get("filename", ""))
                if resolved is not None:
                    files.append(resolved)
    return files


# Attribution memo. Each miss costs badge_for_file (which content-hashes
# up to 2 MiB per output file), so recomputing every poll for every listed
# id is the expensive path. Ownership never changes once a job is queued,
# and a publish persona is written at publish time, so a cached entry only
# goes stale when a card is published *after* it was first attributed. The
# publish happens in the auth node, which tells this module nothing, so each
# entry lives _ATTRIBUTION_TTL_SECONDS and a late persona shows within that.
# The memo is also cleared when oversized (same pattern as mobile_progress_ws's
# _owner_cache). It feeds display badges only; read/write authorization (the
# queue-metadata scoping) never consults it.
_ATTRIBUTION_CACHE_MAX = 512
_ATTRIBUTION_TTL_SECONDS = 30.0
_attribution_cache = {}
_clock = time.monotonic  # replaced in tests


def _viewer_cache_id(viewer):
    """The identity half of an attribution memo key.

    One value per distinct viewer, and a single shared key when there is no
    viewer to tell apart (auth off, or an unresolvable one — which gets its own
    bucket rather than joining everybody else's).
    """
    if not isinstance(viewer, dict):
        return None
    return viewer.get("id")


def _prompt_attribution(prompt_id, owners, viewer=None) -> dict:
    """Owner + publish persona for one prompt, for queue-item badges.

    `publishedAsUserId` is the attribution on a published output when it
    differs from the generation owner — an admin publishing as their persona.
    Unpublished prompts report the owner with no persona. `owners` is the
    request's one `resolve_prompt_owners` map.

    Runs on an executor thread, so the viewer must be passed explicitly —
    badge_for_file falls back to the request ContextVar, which does not
    survive the executor hop and would read as "not a request" there.
    """
    # Keyed by viewer as well as prompt: the answer is computed with
    # `user=viewer`, so it is only viewer-independent for as long as
    # badge_for_file's answer is. It is today (a `globe` persona is published,
    # i.e. public), but the auth node deciding to answer per-viewer for hidden
    # paths would otherwise silently hand one account's persona to another
    # through this memo. Cheap to key correctly now, ugly to debug later.
    cache_key = (_viewer_cache_id(viewer), prompt_id)
    cached = _attribution_cache.get(cache_key)
    if cached is not None and _clock() - cached[0] < _ATTRIBUTION_TTL_SECONDS:
        return dict(cached[1])
    owner = owners.get(prompt_id)
    published_as = None
    for path in _prompt_output_files(prompt_id):
        badge = _mobile_auth.badge_for_file(path, user=viewer)
        if not isinstance(badge, dict) or not badge.get("globe"):
            continue
        who = badge.get("avatarUserId")
        if who and who != owner:
            published_as = who
            break
    result = {"ownerId": owner, "publishedAsUserId": published_as}
    # Name the owner (and persona) when it is someone else: the avatar alone
    # leaves an admin unable to tell whose job a card is. The auth node only
    # answers this to an admin or the account itself, and only admins are
    # attributed foreign prompts at all (see the queue-metadata scoping).
    viewer_id = viewer.get("id") if isinstance(viewer, dict) else None
    if owner and owner != viewer_id:
        label = _mobile_auth.account_label(owner, user=viewer)
        if label:
            result["ownerName"] = label["username"]
            result["ownerIsAdmin"] = label["isAdmin"]
    if published_as:
        persona = _mobile_auth.account_label(published_as, user=viewer)
        if persona:
            result["publishedAsName"] = persona["username"]
    # Never memoize a total miss (in neither history nor the queue): during
    # the running→history handoff an id can briefly resolve to nobody, and a
    # memoized miss would pin that card unattributed until the next clear.
    if prompt_id in owners:
        if len(_attribution_cache) >= _ATTRIBUTION_CACHE_MAX:
            _attribution_cache.clear()
        _attribution_cache[cache_key] = (_clock(), result)
    return dict(result)


async def _may_write_prompts(prompt_ids, viewer, owners=None) -> bool:
    """Whether this viewer may create/move these prompts' metadata entries.

    New ids must already be attributable: the client learns a prompt id from
    /prompt, which registers the job first, so an id that resolves to nobody
    is a forgery or a race worth refusing rather than recording. The owner
    lookup runs off the event loop — this fires on every enqueue.
    """
    if not _mobile_auth.is_enabled() or _is_admin(viewer):
        return True
    vid = viewer.get("id") if isinstance(viewer, dict) else None
    if vid is None:
        return False
    if owners is None:
        owners = await asyncio.get_running_loop().run_in_executor(
            None, resolve_prompt_owners, prompt_ids, _mobile_auth)
    return all(owners.get(pid) == vid for pid in prompt_ids)


async def api_restart_server(request):
    """Restart the server (requires `confirm=true` — an accident guard, not auth).

    Threat model: deliberately unauthenticated in the single-user case, the
    same trust as every other endpoint here — a client that reaches it can
    already queue prompts, read outputs, and delete files. Operators exposing
    ComfyUI to untrusted clients should authenticate at the proxy layer
    (CUEFORGE_PRIVACY.md makes the same rule for push pairings). With the
    multiuser node enabled this is an admin-only path behind its gate, so the
    proxy rule does not apply.
    """
    try:
        data = await request.json()
        confirm = data.get('confirm', False)

        if not confirm:
            return web.json_response({"error": "Restart requires confirm=true"}, status=400)

        response = web.json_response({
            "success": True,
            "message": "ComfyUI is restarting",
        })

        async def delayed_restart():
            await asyncio.sleep(0.5)
            executable, argv = build_restart_exec_args()
            os.execv(executable, argv)

        asyncio.create_task(delayed_restart())
        return response
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_cpu_stats(request):
    try:
        import psutil
        cpu_percent = psutil.cpu_percent(interval=None)
        return web.json_response({"cpu_percent": cpu_percent})
    except ImportError:
        return web.json_response({"cpu_percent": None})
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

# Runs queued from a workflow the user has hidden carry this marker in the
# prompt's extra_data (see HIDDEN_WORKFLOW_EXTRA_DATA_KEY in the frontend).
HIDDEN_WORKFLOW_EXTRA_DATA_KEY = 'mobile_hidden_workflow'


def _count_hidden_history_entries(entries):
    # extra_data is element 3 of ComfyUI's history prompt tuple
    # (number, prompt_id, prompt, extra_data, outputs_to_execute).
    hidden = 0
    for entry in entries:
        try:
            extra_data = entry['prompt'][3]
        except (TypeError, KeyError, IndexError):
            continue
        if isinstance(extra_data, dict) and extra_data.get(HIDDEN_WORKFLOW_EXTRA_DATA_KEY) is True:
            hidden += 1
    return hidden


async def api_history_count(request):
    # The total number of runs in ComfyUI's in-memory history, plus how many of
    # them came from a hidden workflow. The frontend pages /history with
    # max_items, so it only knows the loaded count; this returns the real total
    # cheaply (no payload serialization), and the hidden tally lets the header
    # count match the list the user is actually looking at while hidden files
    # are hidden — otherwise it counts runs that aren't on screen.
    try:
        prompt_queue = server.PromptServer.instance.prompt_queue
        history = getattr(prompt_queue, 'history', None)
        if history is None:
            return web.json_response({"count": None, "hidden_count": None})
        mutex = getattr(prompt_queue, 'mutex', None)
        # Snapshot under the lock, tally outside it: the scan touches every
        # entry and the queue's mutex also gates execution.
        if mutex is not None:
            with mutex:
                entries = list(history.values())
        else:
            entries = list(history.values())
        if _mobile_auth.is_enabled():
            # Resolve the viewer HERE, on the event loop: the auth ContextVar
            # does not survive the executor hop below.
            viewer = _mobile_auth.current_user()
            if not _is_admin(viewer):
                # Scope the tally the way the auth node scopes /history
                # itself: a non-admin's list holds only their own runs
                # (unowned pre-gate entries are admin-only there too), so a
                # server-wide total would advertise runs the panel never
                # shows. Same admin predicate as everywhere else — widen it
                # centrally if a foreign-visibility role ever appears.
                vid = viewer.get("id") if isinstance(viewer, dict) else None

                def _own_entries():
                    # Off the event loop, like the queue-metadata twin below
                    # and for the same reason: this asks the auth node who owns
                    # EVERY entry, the frontend polls it, and the history it
                    # walks can hold thousands. On the loop that is a stall
                    # every client pays for, including the websockets carrying
                    # generation progress.
                    if vid is None:
                        return []
                    return [
                        entry for entry in entries
                        if _mobile_auth.prompt_owner(
                            entry.get("prompt") if isinstance(entry, dict)
                            else None) == vid
                    ]

                loop = asyncio.get_event_loop()
                entries = await loop.run_in_executor(None, _own_entries)
            if not _mobile_auth.can_manage_hidden(viewer):
                loop = asyncio.get_event_loop()
                allowed = await loop.run_in_executor(
                    None, _restrict_history_items, list(enumerate(entries)), viewer)
                entries = [entry for _, entry in allowed]
        return web.json_response({
            "count": len(entries),
            "hidden_count": _count_hidden_history_entries(entries),
        })
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


HISTORY_PAGE_MAX_ITEMS = 200


async def api_history_page(request):
    # The runs completed just before the oldest one the client holds. Core's
    # /history offset counts from the oldest entry, and the auth node filters
    # its answer after slicing, so a client cannot compute the next offset
    # itself. Here the cursor is resolved to that offset server-side: `before`
    # names the client's oldest few runs and the earliest one still present
    # anchors the page, so a run deleted since the last page never makes the
    # page skip or repeat entries.
    try:
        max_items = int(request.query.get('max_items', '10'))
    except (TypeError, ValueError):
        return web.json_response({"error": "max_items must be an integer"}, status=400)
    max_items = max(1, min(HISTORY_PAGE_MAX_ITEMS, max_items))
    cursor_ids = {pid for pid in request.query.getall('before', []) if pid}
    try:
        prompt_queue = server.PromptServer.instance.prompt_queue
        if getattr(prompt_queue, 'history', None) is None:
            return web.json_response({"error": "history unavailable"}, status=503)
        viewer = scoped_viewer = None
        restrict_media = False
        if _mobile_auth.is_enabled():
            viewer = _mobile_auth.current_user()
            restrict_media = not _mobile_auth.can_manage_hidden(viewer)
            if not _is_admin(viewer):
                # Same rule the auth node applies to /history: a non-admin sees
                # only runs they own; unowned entries are admin-only.
                scoped_viewer = viewer.get("id") if isinstance(viewer, dict) else None
                if scoped_viewer is None:
                    return web.json_response({"history": {}, "has_more": False, "cursor_found": True})
        with prompt_queue.mutex:
            if scoped_viewer is None and not restrict_media:
                keys = list(prompt_queue.history)
                end = len(keys)
                if cursor_ids:
                    end = next((i for i, key in enumerate(keys) if key in cursor_ids), None)
                    if end is None:
                        return web.json_response({"history": {}, "has_more": True, "cursor_found": False})
                start = max(0, end - max_items)
                page = (prompt_queue.get_history(max_items=end - start, offset=start)
                        if end > start else {})
                has_more, cursor_found = start > 0, True
            else:
                entries = list(prompt_queue.history.items())

        def _own_page():
            def owns(entry):
                if scoped_viewer is None:
                    return True
                prompt = entry.get("prompt") if isinstance(entry, dict) else None
                return _mobile_auth.prompt_owner(prompt) == scoped_viewer

            scoped = entries
            revision = None
            if restrict_media:
                own = [(key, entry) for key, entry in entries if owns(entry)]
                scoped = _restrict_history_items(own, viewer)
                visible = {key for key, _ in scoped}
                denied = "\0".join(sorted(key for key, _ in own if key not in visible))
                revision = hashlib.blake2s(denied.encode(), digest_size=12).hexdigest()

            end = len(scoped)
            if cursor_ids:
                end = next((i for i, (key, entry) in enumerate(scoped)
                            if key in cursor_ids and (restrict_media or owns(entry))), None)
                if end is None:
                    return {}, True, False, revision
            picked = []
            for index in range(end - 1, -1, -1):
                key, entry = scoped[index]
                if not restrict_media and not owns(entry):
                    continue
                if len(picked) == max_items:
                    return dict(reversed(picked)), True, True, revision
                picked.append((key, entry))
            return dict(reversed(picked)), False, True, revision

        loop = asyncio.get_event_loop()
        revision = None
        if scoped_viewer is not None or restrict_media:
            page, has_more, cursor_found, revision = await loop.run_in_executor(None, _own_page)
        if page and not restrict_media:
            page = await loop.run_in_executor(None, _history_page_with_hidden_outputs, page, viewer)
        response = {"history": page, "has_more": has_more, "cursor_found": cursor_found}
        if revision is not None:
            response["visibility_revision"] = revision
        return web.json_response(response)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


async def api_history_item(request):
    prompt_id = request.match_info["prompt_id"]
    try:
        prompt_queue = server.PromptServer.instance.prompt_queue
        if getattr(prompt_queue, "history", None) is None:
            return web.json_response({"error": "history unavailable"}, status=503)
        with prompt_queue.mutex:
            entry = prompt_queue.history.get(prompt_id)
        if entry is None:
            return web.json_response({})

        gated = _mobile_auth.is_enabled()
        viewer = _mobile_auth.current_user() if gated else None

        def _visible_item():
            if gated and not _is_admin(viewer):
                owner = viewer.get("id") if isinstance(viewer, dict) else None
                prompt = entry.get("prompt") if isinstance(entry, dict) else None
                if owner is None or _mobile_auth.prompt_owner(prompt) != owner:
                    return {}
            if gated and not _mobile_auth.can_manage_hidden(viewer):
                return dict(_restrict_history_items([(prompt_id, entry)], viewer))
            return _history_page_with_hidden_outputs({prompt_id: entry}, viewer)

        loop = asyncio.get_event_loop()
        return web.json_response(await loop.run_in_executor(None, _visible_item))
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


def _expired_temp_file(path):
    try:
        os.stat(path)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        # An unreadable path still needs an authorization verdict.
        pass
    return False


def _history_runs_with_hidden_outputs(outputs_by_run, viewer, *, restrict_media=False, expired=None):
    by_tree = {}
    roots = {}
    hidden = set()
    temp_expiry = {}
    for prompt_id, outputs in outputs_by_run:
        for tree, folder, name in outputs:
            if not restrict_media and tree != "output":
                continue
            if tree not in ("output", "input", "temp"):
                hidden.add(prompt_id)
                continue
            if tree not in roots:
                roots[tree] = source_base_dir(tree)
            path = safe_join(roots[tree], folder, name)
            if path is None:
                if restrict_media:
                    hidden.add(prompt_id)
                continue
            if restrict_media and tree == "temp":
                if path not in temp_expiry:
                    temp_expiry[path] = _expired_temp_file(path)
                if temp_expiry[path]:
                    if expired is not None:
                        expired.setdefault(prompt_id, set()).add((tree, folder, name))
                    continue
            by_tree.setdefault(tree, {}).setdefault(path, set()).add(prompt_id)
    for tree, runs_by_path in by_tree.items():
        denied = set(hidden_file_paths(runs_by_path, viewer))
        if restrict_media:
            readable = _mobile_auth.filter_asset_files(runs_by_path, tree, user=viewer)
            denied.update(runs_by_path.keys() - set(readable))
        for path in denied:
            hidden.update(runs_by_path.get(path, ()))
    return hidden


def _without_expired_previews(entry, expired):
    outputs = entry.get("outputs")
    if not isinstance(outputs, dict) or not expired:
        return entry

    def keep(item):
        if not isinstance(item, dict) or item.get("type") != "temp":
            return True
        folder, name = item.get("subfolder", ""), item.get("filename")
        return not (isinstance(folder, str) and isinstance(name, str)
                    and ("temp", folder, name) in expired)

    return {**entry, "outputs": {
        node_id: {
            key: [item for item in value if keep(item)] if isinstance(value, list) else value
            for key, value in node_outputs.items()
        } if isinstance(node_outputs, dict) else node_outputs
        for node_id, node_outputs in outputs.items()
    }}


def _restrict_history_items(items, viewer):
    outputs_by_run = ((pid, _history_search.media_outputs(entry.get("outputs")))
                      for pid, entry in items if isinstance(entry, dict))
    expired = {}
    hidden = _history_runs_with_hidden_outputs(
        outputs_by_run, viewer, restrict_media=True, expired=expired)
    return [(pid, _without_expired_previews(entry, expired.get(pid))) for pid, entry in items
            if isinstance(entry, dict) and pid not in hidden
            and not _count_hidden_history_entries([entry])]


def _history_page_with_hidden_outputs(page, viewer):
    outputs_by_run = ((pid, _history_search.media_outputs(entry.get("outputs")))
                      for pid, entry in page.items() if isinstance(entry, dict))
    hidden = _history_runs_with_hidden_outputs(
        ((pid, paths) for pid, paths in outputs_by_run if paths), viewer)
    return {pid: ({**entry, "mobile_hidden_output": True} if pid in hidden else entry)
            for pid, entry in page.items()}


async def api_queue_metadata_get(request):
    try:
        prompt_ids = request.query.getall('prompt_id', [])
        if not prompt_ids:
            ids_param = request.query.get('ids', '')
            prompt_ids = [item for item in ids_param.split(',') if item]
        metadata = _mobile_queue_metadata.get_prompt_metadata(
            QUEUE_METADATA_CACHE_PATH,
            prompt_ids if prompt_ids else None,
        )
        body = {"prompts": metadata}
        if _mobile_auth.is_enabled():
            # Resolve the viewer HERE, on the event loop: the auth ContextVar
            # does not survive the run_in_executor hop below.
            viewer = _mobile_auth.current_user()
            viewer_is_admin = _is_admin(viewer)

            def _scope_and_attribute():
                # Off the event loop on purpose: the owner pass reads the
                # queue, and every unmemoized attribution costs badge_for_file
                # content-hashing of that prompt's output files — the
                # files-route listing twin runs in an executor for exactly
                # this reason. One owner pass for the whole request: a per-id
                # walk made the no-ids form (every stored id) hold the queue
                # mutex for minutes.
                owners = resolve_prompt_owners(metadata, auth=_mobile_auth)
                scoped = metadata
                if not viewer_is_admin:
                    vid = viewer.get("id") if isinstance(viewer, dict) else None
                    scoped = {pid: entry for pid, entry in metadata.items()
                              if vid is not None and owners.get(pid) == vid}
                # Attribution follows the metadata scoping rather than
                # widening past it. The decided queue contract is that a
                # non-admin never sees a foreign queue item at all — the auth
                # node's queue and history filters drop them — so there is no
                # foreign card here to mark, and answering "who owns this
                # id?" for ids the viewer cannot otherwise see would only
                # turn a leaked prompt id into an identity. Admins skip the
                # filter above and so are attributed everything, which is
                # exactly who the mark is for.
                #
                # If a role that may see other users' prompts is ever added,
                # widen the scoping above by the same predicate the queue
                # filter uses (the auth node's optional
                # `can_view_foreign_prompts`) and this follows automatically.
                attribution = {pid: _prompt_attribution(pid, owners, viewer)
                               for pid in scoped}
                return scoped, attribution

            loop = asyncio.get_event_loop()
            scoped, attribution = await loop.run_in_executor(
                None, _scope_and_attribute)
            body = {"prompts": scoped, "attribution": attribution}
        return web.json_response(body)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_queue_metadata_post(request):
    try:
        data = await request.json()
        prompt_id = data.get('promptId')
        if not isinstance(prompt_id, str) or not prompt_id.strip():
            return web.json_response({"error": "promptId is required"}, status=400)
        owners = (await asyncio.get_running_loop().run_in_executor(
            None, resolve_prompt_owners, [prompt_id.strip()], _mobile_auth)
            if _mobile_auth.is_enabled() else {})
        if not await _may_write_prompts(
                [prompt_id.strip()], _mobile_auth.current_user(), owners):
            return web.json_response({"error": "not_your_prompt"}, status=403)
        if _mobile_auth.is_enabled() and prompt_id.strip() not in owners:
            # A prompt the server never accepted (a Run that failed or was
            # never sent). Stored, it would be nobody's: no account's history
            # shows it, nothing ever deletes it, and it takes a slot.
            return web.json_response({"error": "unknown_prompt"}, status=404)
        entry = _mobile_queue_metadata.upsert_prompt_metadata(
            QUEUE_METADATA_CACHE_PATH,
            prompt_id.strip(),
            data,
            owner_id=owners.get(prompt_id.strip()),
        )
        return web.json_response({"prompt": entry})
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_queue_metadata_remap(request):
    try:
        data = await request.json()
        old_prompt_id = data.get('oldPromptId')
        new_prompt_id = data.get('newPromptId')
        if not isinstance(old_prompt_id, str) or not old_prompt_id.strip():
            return web.json_response({"error": "oldPromptId is required"}, status=400)
        if not isinstance(new_prompt_id, str) or not new_prompt_id.strip():
            return web.json_response({"error": "newPromptId is required"}, status=400)
        # Both ends, not just the source: a remap *writes* the destination,
        # overwriting whatever entry already sits there. Authorizing only the
        # id being moved from lets a viewer drop their own metadata onto
        # someone else's prompt. The legitimate caller re-queues a lost job
        # and moves its metadata onto the id /prompt just handed back, so the
        # destination is its own prompt and passes the same check.
        viewer = _mobile_auth.current_user()
        old_id, new_id = old_prompt_id.strip(), new_prompt_id.strip()
        source_allowed = True
        if _mobile_auth.is_enabled() and not _is_admin(viewer):
            stored = await asyncio.get_running_loop().run_in_executor(
                None, _mobile_queue_metadata.get_prompt_metadata, QUEUE_METADATA_CACHE_PATH, [old_id])
            vid = viewer.get("id") if isinstance(viewer, dict) else None
            source_allowed = vid is not None and stored.get(old_id, {}).get("ownerId") == vid
            if not source_allowed:
                source_allowed = await _may_write_prompts([old_id], viewer)
        new_owners = (await asyncio.get_running_loop().run_in_executor(
            None, resolve_prompt_owners, [new_id], _mobile_auth)
            if _mobile_auth.is_enabled() else {})
        if not source_allowed or not await _may_write_prompts([new_id], viewer, new_owners):
            return web.json_response({"error": "not_your_prompt"}, status=403)
        if _mobile_auth.is_enabled() and new_id not in new_owners:
            return web.json_response({"error": "unknown_prompt"}, status=404)
        entry = _mobile_queue_metadata.remap_prompt_metadata(
            QUEUE_METADATA_CACHE_PATH,
            old_prompt_id.strip(),
            new_prompt_id.strip(),
            owner_id=new_owners.get(new_id),
        )
        return web.json_response({"prompt": entry})
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

def _feedback_user_key():
    """Whose follows this request reads: the signed-in user's, or the one shared
    list when auth is off. None when auth is on and cannot say who is asking,
    which includes a user without an id: that must not raise past the
    handler, nor share one `None` list between every such request."""
    if not _mobile_auth.is_enabled():
        return "default"
    if _mobile_auth.viewer_unresolved():
        return None
    return str(_mobile_auth.current_user()["id"])

async def _feedback_list(user_key):
    follows = await asyncio.to_thread(_mobile_feedback_follows.list_follows, user_key)
    return web.json_response({"follows": follows})

async def api_feedback_follows_get(request):
    user_key = _feedback_user_key()
    if user_key is None:
        return web.json_response({"error": "Access denied"}, status=403)
    try:
        return await _feedback_list(user_key)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_feedback_follows_reply(request):
    user_key = _feedback_user_key()
    if user_key is None:
        return web.json_response({"error": "Access denied"}, status=403)
    try:
        data = await request.json()
        body = data.get("body") if isinstance(data, dict) else None
        if not isinstance(body, str) or not isinstance(data.get("website", ""), str):
            return web.json_response({"error": "invalid_fields"}, status=400)
        body = body.strip()
        # The worker and the textarea count UTF-16 code units.
        if not 10 <= len(body.encode("utf-16-le", "surrogatepass")) // 2 <= 8000:
            return web.json_response({"error": "invalid_fields"}, status=400)
        number = int(request.match_info["number"])
        token = await asyncio.to_thread(_mobile_feedback_follows.get_reply_token, user_key, number)
        if not token:
            return web.json_response({"error": "not_found"}, status=404)
        status, result = await _mobile_feedback_follows.post_to_service(
            number, token, body=body, website=data.get("website"))
        return web.json_response(result, status=status)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_feedback_follows_add(request):
    user_key = _feedback_user_key()
    if user_key is None:
        return web.json_response({"error": "Access denied"}, status=403)
    try:
        data = await request.json()
        if not isinstance(data, dict) or not await asyncio.to_thread(
                _mobile_feedback_follows.add_follow, user_key, data.get('number'), data.get('title'), data.get('replyToken'), data.get('canReply')):
            return web.json_response({"error": "invalid_follow"}, status=400)
        return await _feedback_list(user_key)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_feedback_follows_seen(request):
    user_key = _feedback_user_key()
    if user_key is None:
        return web.json_response({"error": "Access denied"}, status=403)
    try:
        data = await request.json()
        number = int(request.match_info['number'])
        seen_at = data.get('seenAt') if isinstance(data, dict) else None
        if not await asyncio.to_thread(_mobile_feedback_follows.mark_seen, user_key, number, seen_at):
            return web.json_response({"error": "not_found"}, status=404)
        return await _feedback_list(user_key)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_feedback_follows_delete(request):
    user_key = _feedback_user_key()
    if user_key is None:
        return web.json_response({"error": "Access denied"}, status=403)
    try:
        number = int(request.match_info["number"])
        token = await asyncio.to_thread(_mobile_feedback_follows.get_reply_token, user_key, number)
        if not token:
            # Already removed on another device, or damaged: nothing to revoke.
            await asyncio.to_thread(_mobile_feedback_follows.remove_follow, user_key, number)
            return await _feedback_list(user_key)
        status, result = await _mobile_feedback_follows.post_to_service(number, token)
        if status != 200 and (status, result.get("error")) != (403, "not_following"):
            return web.json_response(result, status=status)
        await asyncio.to_thread(_mobile_feedback_follows.remove_follow, user_key, number, expected_token=token)
        return await _feedback_list(user_key)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


def register_routes(mobile_app):
    """Register the system/status routes on the mobile sub-app."""
    mobile_app.router.add_get('/api/cpu-stats', api_cpu_stats)
    mobile_app.router.add_get('/api/history-count', api_history_count)
    mobile_app.router.add_get('/api/history-page', api_history_page)
    mobile_app.router.add_get('/api/history-item/{prompt_id}', api_history_item)
    mobile_app.router.add_get('/api/queue-metadata', api_queue_metadata_get)
    mobile_app.router.add_post('/api/queue-metadata', api_queue_metadata_post)
    mobile_app.router.add_post('/api/queue-metadata/remap', api_queue_metadata_remap)
    mobile_app.router.add_post('/api/restart', api_restart_server)
    mobile_app.router.add_get('/api/feedback/follows', api_feedback_follows_get)
    mobile_app.router.add_post(r'/api/feedback/follows/{number:\d+}/reply', api_feedback_follows_reply)
    mobile_app.router.add_post('/api/feedback/follows', api_feedback_follows_add)
    mobile_app.router.add_post(r'/api/feedback/follows/{number:\d+}/seen', api_feedback_follows_seen)
    mobile_app.router.add_delete(r'/api/feedback/follows/{number:\d+}', api_feedback_follows_delete)
