"""Workflow-folder, workflow hide-list and own-userdata routes.

Plus the middleware that keeps a create-only `/userdata` upload atomic. None
of these touch the asset trees the file browser serves.
"""

import asyncio
import os
import shutil

import server
import mobile_auth as _mobile_auth
import mobile_workflow_hidden as _mobile_workflow_hidden
from aiohttp import web
from mobile_common import json_errors
from mobile_viewer_scope import hide_write_tree as _hide_write_tree


async def buffer_userdata_create(request, handler):
    """Buffer a create-only body before stock tests whether the file exists."""
    if request.method == "POST" and request.query.get("overwrite") == "false":
        resource = request.match_info.route.resource
        if getattr(resource, "canonical", None) in ("/userdata/{file}", "/api/userdata/{file}"):
            # Stock caches request.read() and writes synchronously. Once this
            # body is buffered, its existence check and write stay together
            # on the event loop for both URL forms.
            await request.read()
    return await handler(request)


async def install_userdata_create_buffer(app):
    # Add after import-time middleware, so auth and origin checks run before
    # this consumes a request body.
    app.middlewares.append(web.middleware(buffer_userdata_create))


def _workflows_base_dir(request):
    """The requesting user's workflows dir (realpath), or None."""
    # Ask ComfyUI's user manager, as /userdata does: with multiuser that is the
    # signed-in account's own tree, not the admin's `default` one.
    workflows = server.PromptServer.instance.user_manager.get_request_user_filepath(
        request, 'workflows', create_dir=False)
    return None if workflows is None else os.path.realpath(workflows)


def _resolve_workflows_path(request, rel_path):
    """Resolve a path under the requesting user's workflows dir, guarding
    against traversal. Returns the absolute path, or None outside it."""
    base_dir = _workflows_base_dir(request)
    if base_dir is None:
        return None
    # realpath (not abspath) so a symlink inside the workflows dir can't
    # point destructive operations outside the sandbox.
    target = os.path.realpath(os.path.join(base_dir, rel_path))
    # Must stay strictly inside the workflows dir (never the dir itself).
    if target == base_dir or os.path.commonpath([base_dir, target]) != base_dir:
        return None
    return target


def _workflow_hidden_tree():
    """The tree this viewer's workflow hide list lives in, or None (refuse).

    Any admin's list is the shared `default` one, so an admin's hide applies
    to everyone; anyone else keeps their own, at the same place the stock
    `/userdata` route used to write it. A viewer the auth node cannot resolve
    is refused rather than given the quarantine tree to write into.
    """
    tree = _hide_write_tree(_mobile_auth.current_user())
    return None if tree == '__unresolved__' else tree


@json_errors
async def api_get_workflow_hidden(request):
    """This viewer's editable workflow hide list; `null` if never saved."""
    tree = _workflow_hidden_tree()
    if tree is None:
        return web.json_response({"error": "viewer_unresolved"}, status=403)
    loop = asyncio.get_event_loop()
    marks = await loop.run_in_executor(
        None, _mobile_workflow_hidden.read_marks, tree)
    return web.json_response({"hidden": marks})


@json_errors
async def api_set_workflow_hidden(request):
    """Apply an edit to this viewer's workflow hide list; return the result.

    Body: `{"hidden": [...], "base": [...] | null}` — `base` is the list the
    client last got from the server. Only the difference is applied, so a
    hide another admin made meanwhile is kept (see mobile_workflow_hidden).
    """
    tree = _workflow_hidden_tree()
    if tree is None:
        return web.json_response({"error": "viewer_unresolved"}, status=403)
    data = await request.json()
    hidden = data.get('hidden') if isinstance(data, dict) else None
    base = data.get('base') if isinstance(data, dict) else None
    if not isinstance(hidden, list) or not all(isinstance(p, str) for p in hidden):
        return web.json_response({"error": "hidden must be a list of paths"},
                                 status=400)
    if base is not None and (not isinstance(base, list)
                             or not all(isinstance(p, str) for p in base)):
        return web.json_response({"error": "base must be a list of paths or null"},
                                 status=400)
    loop = asyncio.get_event_loop()
    result = await loop.run_in_executor(
        None, _mobile_workflow_hidden.apply_edit, tree, hidden, base)
    return web.json_response({"hidden": result})


@json_errors
async def api_create_workflow_folder(request):
    data = await request.json()
    path = (data.get('path') or '').strip().strip('/')
    if not path:
        return web.json_response({"error": "No path provided"}, status=400)
    target = _resolve_workflows_path(request, path)
    if target is None:
        return web.json_response({"error": "Access denied"}, status=403)
    if os.path.exists(target):
        return web.json_response({"error": "A file or folder with that name already exists"}, status=409)
    os.makedirs(target, exist_ok=False)
    return web.json_response({"success": True})


@json_errors
async def api_delete_workflow_folder(request):
    path = (request.query.get('path') or '').strip().strip('/')
    if not path:
        return web.json_response({"error": "No path provided"}, status=400)
    target = _resolve_workflows_path(request, path)
    if target is None:
        return web.json_response({"error": "Access denied"}, status=403)
    if not os.path.isdir(target):
        return web.json_response({"error": "Folder not found"}, status=404)
    # Resolved here, on the event loop: the auth ContextVar does not
    # survive the executor hop below.
    user = _mobile_auth.current_user()
    loop = asyncio.get_event_loop()
    await loop.run_in_executor(None, shutil.rmtree, target)
    # The folder's publish and role tags go with it, or a folder saved
    # under the same name later would inherit them. Relative to the
    # workflows dir, which is what _resolve_workflows_path resolved under.
    _mobile_auth.workflow_path_deleted(
        os.path.relpath(target, _workflows_base_dir(request)).replace(os.sep, '/'),
        user=user)
    return web.json_response({"success": True})


# The app's own per-account files, which the stock /userdata route keeps under
# `mobile/` in the caller's tree. Named here rather than taken as a free path:
# this route only exists to read these.
OWN_USERDATA_FILES = frozenset({
    'account_prefs.json',
    'recent_workflows.json',
    'workflow_favorites.json',
    'workflow_lineages.json',
})


@json_errors
async def api_get_own_userdata(request):
    """One of the app's own per-account files, or 204 when none is saved yet.

    The same file stock `GET /userdata/mobile%2F<name>` serves, resolved the
    same way (`get_request_user_filepath`, which the auth node scopes to the
    signed-in account). Stock answers a file not yet written with a 404, which
    every browser logs as a console error, and a new account has not written
    any of these: each boot logged one error per file. "Not saved yet" is an
    ordinary answer here, so it is a 204.
    """
    name = request.rel_url.query.get('name', '')
    if name not in OWN_USERDATA_FILES:
        return web.json_response({"error": "unknown_file"}, status=400)
    if _mobile_auth.viewer_unresolved():
        return web.json_response({"error": "viewer_unresolved"}, status=403)
    path = server.PromptServer.instance.user_manager.get_request_user_filepath(
        request, 'mobile/' + name, create_dir=False)
    if not path:
        return web.json_response({"error": "Access denied"}, status=403)

    def _read():
        try:
            with open(path, 'rb') as handle:
                return handle.read()
        except FileNotFoundError:
            return None

    body = await asyncio.get_event_loop().run_in_executor(None, _read)
    if body is None:
        return web.Response(status=204, headers={'Cache-Control': 'no-store'})
    return web.Response(body=body, content_type='application/json',
                        headers={'Cache-Control': 'no-store'})


def register_routes(mobile_app):
    """Register the workflow and own-userdata routes on the mobile sub-app."""
    mobile_app.router.add_get('/api/userdata/own', api_get_own_userdata)
    mobile_app.router.add_get('/api/workflows/hidden', api_get_workflow_hidden)
    mobile_app.router.add_post('/api/workflows/hidden', api_set_workflow_hidden)
    mobile_app.router.add_post('/api/workflows/folder', api_create_workflow_folder)
    mobile_app.router.add_delete('/api/workflows/folder', api_delete_workflow_folder)
