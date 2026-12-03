"""Keep hidden files off the stock frontend until Show Hidden is on.

Hidden marks live in this node, and the app's own routes honour them. Stock
ComfyUI's file surfaces know nothing about them, so a file hidden here was
still listed and served there. This middleware, installed on the main app,
withholds hidden files from those surfaces.

The app's Show Hidden switch is a browser preference, so it reaches the server
as a cookie: a cookie is the one signal that also rides on `<img>` requests and
on another node's own fetches. With comfyui-multiuser installed the cookie only
counts for a viewer who may manage hidden content.

Requests the app itself makes are left alone. It filters by its own switch
without refetching, and it checks `/view` to tell a missing file from a present
one, so a server-side filter there would change what it means. Its node
definitions keep every dropdown option and name the hidden ones, so a new
node does not start on a hidden file.
"""

import asyncio
import json
import os
from urllib.parse import parse_qs, urlsplit

import server
from aiohttp import web

import mobile_auth as _mobile_auth
from mobile_common import ASSET_SOURCES, source_base_dir
from mobile_viewer_scope import hidden_file_paths

SHOW_HIDDEN_COOKIE = 'mobile_show_hidden'

_VIEW_PATHS = frozenset({'/view', '/mtb/view'})


def _surface(method, path):
    """Which filter a request needs, or None when it names no files."""
    while path.startswith('/api/'):
        path = path[4:]
    if method == 'GET':
        if path in _VIEW_PATHS:
            return 'view'
        if path.startswith('/internal/files/'):
            return 'files'
        if path == '/history' or path.startswith('/history/'):
            return 'refs'
        if path == '/jobs' or path.startswith('/jobs/'):
            return 'jobs'
        if path == '/object_info' or path.startswith('/object_info/'):
            return 'defs'
    elif method == 'POST' and path == '/mtb/actions':
        return 'refs'
    return None


def _from_app(request):
    return urlsplit(request.headers.get('Referer', '')).path.startswith('/mobile')


def _file_ref(value):
    """(filename, subfolder, source) when `value` names a file, else None.

    Two spellings: the `{filename, subfolder, type}` dict stock uses for an
    output, and a view URL carrying the same three as its query.
    """
    if isinstance(value, dict):
        filename, source = value.get('filename'), value.get('type')
        if isinstance(filename, str) and filename and source in ASSET_SOURCES:
            subfolder = value.get('subfolder')
            return filename, subfolder if isinstance(subfolder, str) else '', source
    elif isinstance(value, str) and value.startswith('/') and 'view?' in value:
        query = parse_qs(urlsplit(value).query)
        filename = query.get('filename', [''])[0]
        source = query.get('type', ['output'])[0]
        if filename and source in ASSET_SOURCES:
            return filename, query.get('subfolder', [''])[0], source
    return None


def _view_refs(query):
    """The files a view request may be served: the one its query names as
    written, and the one core's `/view` makes of it. Core takes the folder from
    a `[source]` suffix on the name ahead of `type`, and keeps only the last
    part of the name.
    """
    filename = query.get('filename') or ''
    subfolder = query.get('subfolder') or ''
    source = query.get('type', 'output')
    refs = {_file_ref({'filename': filename, 'subfolder': subfolder, 'type': source})}
    for candidate in ASSET_SOURCES:
        if filename.endswith(f'[{candidate}]'):
            source, filename = candidate, filename[:-len(candidate) - 3]
            break
    refs.add(_file_ref({'filename': os.path.basename(filename), 'subfolder': subfolder, 'type': source}))
    return refs - {None}


def _collect(value, refs):
    ref = _file_ref(value)
    if ref is not None:
        refs.add(ref)
    elif isinstance(value, dict):
        for item in value.values():
            _collect(item, refs)
    elif isinstance(value, (list, tuple)):
        for item in value:
            _collect(item, refs)


def _hidden_refs(refs, viewer):
    paths = {
        os.path.join(source_base_dir(source), subfolder, filename): (filename, subfolder, source)
        for filename, subfolder, source in refs
    }
    return {paths[path] for path in hidden_file_paths(list(paths), viewer)}


def _prune(value, hidden):
    """`value` without the file references in `hidden`.

    A hidden reference leaves its list, and a view URL leaves the dict that
    maps a name to it. A dict reference held under a key becomes None, the
    shape stock already uses for a job with no preview.
    """
    if isinstance(value, (list, tuple)):
        return [_prune(item, hidden) for item in value if _file_ref(item) not in hidden]
    if isinstance(value, dict):
        pruned = {}
        for key, item in value.items():
            if _file_ref(item) in hidden:
                if isinstance(item, dict):
                    pruned[key] = None
                continue
            pruned[key] = _prune(item, hidden)
        return pruned
    return value


def _without_hidden_outputs(job, viewer):
    """The job as stock would report it had its hidden outputs never existed.

    Rebuilt from history rather than patched, so the preview falls to the next
    output and the counts beside it stay true.
    """
    from comfy_execution.jobs import normalize_history_item

    job_id = job.get('id')
    item = server.PromptServer.instance.prompt_queue.get_history(prompt_id=job_id).get(job_id)
    if item is None:
        return job
    refs = set()
    _collect(item.get('outputs'), refs)
    outputs = _prune(item.get('outputs', {}), _hidden_refs(refs, viewer))
    return normalize_history_item(job_id, {**item, 'outputs': outputs}, include_outputs='outputs' in job)


def _job(job, hidden, viewer):
    refs = set()
    _collect(job, refs)
    return _without_hidden_outputs(job, viewer) if refs & hidden else job


def _dropdowns(payload):
    """(input spec, its list of options) for every dropdown in a node
    definitions response."""
    dropdowns = []
    for node in payload.values():
        inputs = node.get('input') if isinstance(node, dict) else None
        for section in inputs.values() if isinstance(inputs, dict) else ():
            for spec in section.values() if isinstance(section, dict) else ():
                if not isinstance(spec, list) or not spec:
                    continue
                if isinstance(spec[0], list):
                    dropdowns.append((spec, spec[0]))
                elif len(spec) > 1 and isinstance(spec[1], dict) and isinstance(spec[1].get('options'), list):
                    dropdowns.append((spec, spec[1]['options']))
    return dropdowns


def _option_path(option):
    """The file a dropdown option names: one in the input folder, or in the
    folder its ` [source]` suffix gives."""
    source = 'input'
    for candidate in ASSET_SOURCES:
        if option.endswith(f' [{candidate}]'):
            source, option = candidate, option[:-len(candidate) - 3]
            break
    return os.path.join(source_base_dir(source), option)


def _hide_options(payload, viewer, mark):
    """Drops each dropdown option that names a hidden file. No flag marks a
    dropdown as a file list, so every option is matched by name.

    With `mark` the options stay and the hidden ones are named in the input's
    `mobile_hidden_options`, for the app to apply its own switch to.
    """
    dropdowns = _dropdowns(payload)
    paths = {}
    for option in {option for _spec, options in dropdowns for option in options if isinstance(option, str)}:
        path = _option_path(option)
        if os.path.isfile(path):
            paths.setdefault(path, []).append(option)
    hidden = {option for path in hidden_file_paths(list(paths), viewer) for option in paths[path]}
    if not hidden:
        return False
    for spec, options in dropdowns:
        named = [option for option in options if isinstance(option, str) and option in hidden]
        if not named:
            continue
        if not mark:
            options[:] = [option for option in options if not isinstance(option, str) or option not in hidden]
        elif len(spec) > 1 and isinstance(spec[1], dict):
            spec[1]['mobile_hidden_options'] = named
        elif len(spec) == 1:
            spec.append({'mobile_hidden_options': named})
    return True


def _filter_body(kind, body, source, viewer, mark=False):
    """The response body without hidden files, or None when it names none."""
    payload = json.loads(body)
    if kind == 'defs':
        if not isinstance(payload, dict) or not _hide_options(payload, viewer, mark):
            return None
        return json.dumps(payload).encode('utf-8')
    if kind == 'files':
        if not isinstance(payload, list):
            return None
        suffix = f' [{source}]'
        base_dir = source_base_dir(source)
        paths = {
            os.path.join(base_dir, entry[:-len(suffix)]): entry
            for entry in payload
            if isinstance(entry, str) and entry.endswith(suffix)
        }
        hidden = {paths[path] for path in hidden_file_paths(list(paths), viewer)}
        if not hidden:
            return None
        return json.dumps([entry for entry in payload if entry not in hidden]).encode('utf-8')

    refs = set()
    _collect(payload, refs)
    hidden = _hidden_refs(refs, viewer)
    if not hidden:
        return None
    if kind == 'jobs' and isinstance(payload, dict):
        if isinstance(payload.get('jobs'), list):
            payload['jobs'] = [_job(job, hidden, viewer) for job in payload['jobs']]
        else:
            payload = _job(payload, hidden, viewer)
    return json.dumps(_prune(payload, hidden)).encode('utf-8')


async def stock_hidden_middleware(request, handler):
    kind = _surface(request.method, request.path)
    # The app gets every dropdown option, with the hidden ones marked.
    mark = kind == 'defs' and _from_app(request)
    if kind is None or (_from_app(request) and not mark):
        return await handler(request)
    # Resolved here, in the request: the lookups below run on an executor
    # thread, where the auth node's request-scoped viewer is not propagated.
    viewer = _mobile_auth.current_user()
    if (not mark and request.cookies.get(SHOW_HIDDEN_COOKIE) == '1'
            and _mobile_auth.can_manage_hidden(viewer)):
        return await handler(request)

    loop = asyncio.get_running_loop()
    if kind == 'view':
        refs = _view_refs(request.query)
        if refs and await loop.run_in_executor(None, _hidden_refs, refs, viewer):
            return web.Response(status=404)
        return await handler(request)

    response = await handler(request)
    body = getattr(response, 'body', None)
    if getattr(response, 'status', 0) != 200 or not isinstance(body, (bytes, bytearray)):
        return response
    filtered = await loop.run_in_executor(
        None, _filter_body, kind, bytes(body), request.path.rsplit('/', 1)[-1], viewer, mark)
    if filtered is not None:
        response.body = filtered
    return response
