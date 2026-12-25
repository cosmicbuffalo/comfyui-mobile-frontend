"""Model-metadata provider routes (Lora Manager-compatible shapes).

``/api/models/health|list|preview|fetch`` for the mobile UI. Split out of
``__init__.py`` — handler bodies are unchanged.
"""

import asyncio
import os

import folder_paths
import mobile_auth as _mobile_auth
import mobile_models_tree as _mobile_models_tree
import mobile_viewer_scope as _mobile_viewer_scope
import model_metadata as _model_metadata
import mobile_video_thumbs as _mobile_video_thumbs
from aiohttp import web
from mobile_common import error_text
from mobile_media_utils import render_preview_thumbnail as _render_preview_thumbnail, safe_int as _safe_int
# --- Standalone model-metadata provider (Lora Manager-compatible) -------- #
# These power the rich model picker for users without Lora Manager. The
# frontend prefers LM's own /api/lm endpoints when present and only falls
# back to these. Responses match LM's shape so the same client code works.

async def api_models_health(request):
    # Always available — we're built into the mobile frontend.
    return web.json_response({"status": "ok", "standalone": True})

def _model_rel_path(prefix, abs_path):
    """Category-relative path (e.g. loras/x.safetensors) for rule checks."""
    try:
        for key, _sub in _model_metadata.PREFIX_FOLDER_KEYS.get(prefix, []):
            for root in folder_paths.get_folder_paths(key):
                root_abs = os.path.abspath(root)
                candidate = os.path.abspath(abs_path)
                if candidate.startswith(root_abs + os.sep):
                    rel = os.path.relpath(candidate, root_abs)
                    return f"{key}/{rel.replace(os.sep, '/')}"
    except Exception:
        pass
    return None


def _with_relative_paths(prefix, result):
    """Give each listed model the path ComfyUI's dropdowns name it by. Where
    the model folders are on this server's disk stays here."""
    for item in result['items']:
        path = item['file_path']
        rel = _model_rel_path(prefix, path)
        item['file_path'] = rel.split('/', 1)[1] if rel else os.path.basename(path)
    return result


async def api_models_list(request):
    try:
        prefix = request.match_info.get('prefix', '')
        page = _safe_int(request.query.get('page'), 1)
        page_size = _safe_int(request.query.get('page_size'), 500)
        # Resolve the viewer HERE: the listing runs on an executor thread,
        # where the auth ContextVar does not propagate and an unresolved
        # viewer would silently skip model-rule filtering.
        viewer = _mobile_auth.current_user()
        auth_on = _mobile_auth.is_enabled()
        # Same convention the file listing uses: only a viewer who may manage
        # hidden content can ask to see it.
        show_hidden = request.query.get('showHidden', 'false').lower() == 'true'
        manages_hidden = _mobile_auth.can_manage_hidden(viewer)
        if not manages_hidden:
            show_hidden = False

        def _build():
            result = _model_metadata.list_models(prefix, page, page_size)
            if not auth_on:
                return _with_relative_paths(prefix, result)
            items = result.get('items', [])
            rels = {id(item): _model_rel_path(prefix, item.get('file_path', ''))
                    for item in items}
            # A model whose role carries the auto-hide rule is hidden content
            # here too, not only in the explorer: the picker is where it would
            # otherwise be offered for use, which is the opposite of hidden.
            # One batched call, and only when it can change the answer.
            role_hidden = set()
            if auth_on and not show_hidden and manages_hidden:
                tags = _mobile_auth.model_role_tags(
                    [rel for rel in rels.values() if rel])
                role_hidden = {rel for rel, tag in tags.items()
                               if isinstance(tag, dict) and tag.get('hidden')}
            kept = []
            for item in items:
                rel = rels.get(id(item))
                if auth_on:
                    # Unmappable paths are hidden rather than shown: a model we
                    # cannot locate under a known root is one we cannot clear.
                    # Only under the gate, as before — on a server with no auth
                    # node an unmappable path is a listing quirk, not a viewer
                    # who might not be allowed to see it.
                    if not rel or not _mobile_auth.can_access_model(rel, user=viewer):
                        continue
                if rel in role_hidden:
                    continue
                kept.append(item)
            # Totals stay as scanned; a filtered page may run short, which the
            # browser's pagination already tolerates.
            result['items'] = kept
            return _with_relative_paths(prefix, result)

        # The first scan walks every model root + reads a sidecar per file;
        # keep it off the event loop (cached for subsequent pages).
        loop = asyncio.get_event_loop()
        result = await loop.run_in_executor(None, _build)
        return web.json_response(result)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

def _preview_model_rel_path(preview_path):
    """`<key>/<rel>` of the model file this preview belongs to, or None.

    Inverts model_metadata._find_preview: a preview is the model's stem plus
    one of PREVIEW_EXTENSIONS, sitting beside it. Longest extension first so
    `x.preview.png` strips to `x`, not `x.preview`.
    """
    resolved = os.path.realpath(preview_path)
    lower = resolved.lower()
    stem = None
    for ext in sorted(_model_metadata.PREVIEW_EXTENSIONS, key=len,
                      reverse=True):
        if lower.endswith(ext):
            stem = resolved[: -len(ext)]
            break
    if stem is None:
        return None
    try:
        for key in _preview_category_keys():
            for root in _mobile_models_tree.category_roots(key):
                root_abs = os.path.realpath(root)
                if not stem.startswith(root_abs + os.sep):
                    continue
                for model_ext in _model_metadata.MODEL_EXTENSIONS:
                    if os.path.isfile(stem + model_ext):
                        rel = os.path.relpath(stem + model_ext, root_abs)
                        return f"{key}/{rel.replace(os.sep, '/')}"
    except Exception:
        pass
    return None


def _preview_category_keys():
    """The picker's folder keys first, then every other model category the
    browser lists: a lookup can give a vae or a text encoder a preview too."""
    keys = [key for prefix in _model_metadata.PREFIX_FOLDER_KEYS
            for key, _sub in _model_metadata.PREFIX_FOLDER_KEYS[prefix]]
    try:
        extra = _mobile_models_tree._model_categories()
    except Exception:
        extra = []
    return keys + [key for key in extra if key not in keys]


def _preview_disk_path(path, root_index):
    """The file a preview URL names, or None. Our own listing names it
    `<category>/<path in that category's folder>`, with the folder's index when
    the category has several. Lora Manager's preview URLs, which the picker
    sends here for thumbnails, carry the full path. Either way the caller
    still checks the result with `_preview_is_servable`."""
    if os.path.isabs(path):
        return path
    key, _, rel = path.partition('/')
    if not rel or key not in _preview_category_keys():
        return None
    roots = _mobile_models_tree.category_roots(key)
    if not 0 <= root_index < len(roots):
        return None
    return os.path.join(roots[root_index], *rel.split('/'))


def _preview_is_servable(path):
    """Under one of the picker's roots (as before), or beside a model file in
    any other model category. Outside the picker's roots a preview-shaped
    file must belong to a model, so this does not open up every image that
    happens to sit somewhere under the models directory."""
    if _model_metadata.is_within_model_roots(path):
        return True
    return _preview_model_rel_path(path) is not None


async def api_models_preview(request):
    try:
        path = request.query.get('path', '')
        if not path:
            return web.Response(status=400)
        path = _preview_disk_path(path, _safe_int(request.query.get('root'), 0))
        if path is None:
            return web.Response(status=404)
        if not _preview_is_servable(path):
            return web.Response(status=403)
        # Only serve image/video preview files — never arbitrary files (e.g.
        # model weights or config sidecars) that happen to live under a model root.
        if not any(path.lower().endswith(ext) for ext in _model_metadata.PREVIEW_EXTENSIONS):
            return web.Response(status=403)
        if not os.path.isfile(path):
            return web.Response(status=404)
        # A day in any cache on a single-user server. Behind the auth gate the
        # answer depends on who is asking, so no shared cache may keep it and
        # the browser must come back to be re-authorized (a 304 for an
        # unchanged original) — otherwise the next account signed in on the
        # same device is served the last one's previews from cache.
        cache_control = 'public, max-age=86400'
        if _mobile_auth.is_enabled():
            cache_control = 'private, no-cache'
            # The list endpoint filters models through can_access_model; the
            # preview bytes must clear the same gate, or a gated viewer can
            # browse the previews of every model they cannot see. 404, not
            # 403: a refused viewer learns nothing about what exists — the
            # same answer a truly absent preview gives. A preview we cannot
            # map back to a model file is refused for the same reason the
            # listing hides unmappable models: what we cannot locate we
            # cannot clear.
            viewer = _mobile_auth.current_user()
            rel = _preview_model_rel_path(path)
            if rel is None or not _mobile_auth.can_access_model(
                    rel, user=viewer):
                return web.Response(status=404)
            # A viewer who cannot manage hidden content never sees a hidden
            # model in any listing (they cannot ask to), so its preview is
            # refused by the same answer the auth node gets for /object_info.
            if (not _mobile_auth.can_manage_hidden(viewer)
                    and _mobile_viewer_scope.hidden_model_paths([rel], viewer)):
                return web.Response(status=404)
        # Optional ?w= thumbnail for model-picker rows. Still images are
        # downscaled directly; videos return a cached extracted frame so a
        # picker with many animated previews doesn't create many simultaneous
        # range requests and decoders. Invalid widths fall through to the
        # original. The day-long client cache avoids repeat rendering.
        width = _safe_int(request.query.get('w'), 0)
        is_video = path.lower().endswith(('.mp4', '.webm', '.mov', '.mkv'))
        if width > 0 and is_video:
            loop = asyncio.get_event_loop()
            rendered = await loop.run_in_executor(
                None, _mobile_video_thumbs.get_or_render_thumbnail, path
            )
            if rendered is not None:
                thumb = web.Response(body=rendered, content_type='image/jpeg')
                thumb.headers['Cache-Control'] = cache_control
                return thumb
            # Never fall through and return the original video to an <img>
            # thumbnail request. Besides failing to decode as an image, a
            # non-faststart MP4 could make the browser fetch the entire file.
            return web.Response(
                status=400,
                text='Unable to render video thumbnail',
                headers={'Cache-Control': 'no-store'},
            )
        elif width > 0:
            try:
                loop = asyncio.get_event_loop()
                body, content_type = await loop.run_in_executor(
                    None, _render_preview_thumbnail, path, min(width, 512)
                )
                thumb = web.Response(body=body, content_type=content_type)
                thumb.headers['Cache-Control'] = cache_control
                return thumb
            except Exception:
                pass
        response = web.FileResponse(path)
        response.headers['Cache-Control'] = cache_control
        return response
    except Exception:
        return web.Response(status=500)

async def api_models_scan(request):
    """Rescan local files without hashing them or contacting CivitAI."""
    try:
        prefix = request.match_info.get('prefix', '')
        if prefix not in _model_metadata.PREFIX_FOLDER_KEYS:
            return web.json_response({"error": "unknown prefix"}, status=400)
        loop = asyncio.get_event_loop()
        total = await loop.run_in_executor(None, _model_metadata.rescan_models, prefix)
        return web.json_response({"status": "success", "total": total})
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


async def api_models_fetch_all(request):
    try:
        # Server-wide side effect: this walks every model in the category and
        # fires Civitai requests from the server. That is an operator action,
        # so it requires an authenticated non-public account
        # (`can_manage_hidden` is the established proxy) — a public/demo
        # login must not be able to trigger server-wide network fetches.
        # Standalone servers pass unchanged: the helper is True with no auth
        # node. The read-only fetch-status twin stays open.
        if not _mobile_auth.can_manage_hidden(_mobile_auth.current_user()):
            return web.json_response({"error": "forbidden"}, status=403)
        prefix = request.match_info.get('prefix', '')
        if prefix not in _model_metadata.PREFIX_FOLDER_KEYS:
            return web.json_response({"error": "unknown prefix"}, status=400)
        force = False
        if request.can_read_body:
            try:
                body = await request.json()
                force = bool(body.get('force', False))
            except Exception:
                force = False
        # If a pass is already running, just report it. Otherwise mark it
        # running synchronously (dedupe), launch in the background, and return
        # immediately so the client can poll fetch-status for progress.
        if not _model_metadata.civitai_enabled():
            return web.json_response({"error": "disabled"}, status=403)
        status = _model_metadata.get_fetch_status(prefix)
        if status['running']:
            return web.json_response(status)
        may_include = None
        if _mobile_auth.is_enabled():
            # Only what this account may see, by the list route's rule: a pass
            # over models its roles keep from it would hash and look them up
            # for it, and its progress counts would say how many there are.
            viewer = _mobile_auth.current_user()

            def may_include(path):
                rel = _model_rel_path(prefix, path)
                return bool(rel) and _mobile_auth.can_access_model(rel, user=viewer)
        _model_metadata.mark_running(prefix)
        asyncio.create_task(
            _model_metadata.fetch_all_civitai(prefix, force=force, may_include=may_include)
        )
        return web.json_response(
            {"running": True, "total": 0, "processed": 0, "updated": 0}
        )
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

def _may_look_up(prefix, value, viewer):
    resolved = _model_metadata.resolve_model_value(prefix, value)
    rel = _model_rel_path(prefix, resolved[0]) if resolved else None
    return bool(rel) and _mobile_auth.can_access_model(rel, user=viewer)


async def api_models_fetch_missing(request):
    """Queue CivitAI lookups for the given widget values' models that have no
    metadata yet. Returns at once (202); poll GET on the same path until
    nothing is pending, since hashing a large checkpoint can take minutes."""
    try:
        # Same rule as fetch-all-civitai: lookups are outbound requests made by
        # the server, so a public/demo account may not start them. Standalone
        # servers pass unchanged (the helper is True with no auth node).
        viewer = _mobile_auth.current_user()
        if not _mobile_auth.can_manage_hidden(viewer):
            return web.json_response({"error": "forbidden"}, status=403)
        prefix = request.match_info.get('prefix', '')
        if prefix not in _model_metadata.PREFIX_FOLDER_KEYS:
            return web.json_response({"error": "unknown prefix"}, status=400)
        if not _model_metadata.civitai_enabled():
            return web.json_response({"error": "disabled"}, status=403)
        try:
            body = await request.json()
        except Exception:
            body = None
        values = body.get('values') if isinstance(body, dict) else None
        if not isinstance(values, list):
            return web.json_response({"error": "values must be a list"}, status=400)
        # A workflow names a handful of models; cap it so a request can't queue
        # a hash of the whole library.
        values = [v for v in values if isinstance(v, str)][:50]
        if _mobile_auth.is_enabled():
            # Only models this account may see, by the list route's rule: a
            # model it cannot see is one it must not learn exists (the queued
            # count would say so) or make the server hash and look up.
            values = [v for v in values if _may_look_up(prefix, v, viewer)]
        result = await _model_metadata.fetch_missing(prefix, values)
        if result.get('error') == 'disabled':
            return web.json_response(result, status=403)
        return web.json_response(result, status=202)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_models_fetch_missing_status(request):
    """How many queued automatic lookups for this prefix are still pending."""
    try:
        prefix = request.match_info.get('prefix', '')
        if prefix not in _model_metadata.PREFIX_FOLDER_KEYS:
            return web.json_response({"error": "unknown prefix"}, status=400)
        return web.json_response(_model_metadata.missing_status(prefix))
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_models_civitai_status(request):
    """Whether CivitAI lookups are on, whether the environment decided,
    whether this user is barred from changing it (multiuser, not an admin),
    and whether this user may start lookups at all (the fetch routes' rule)."""
    try:
        return web.json_response({
            **_model_metadata.civitai_status(),
            "adminOnly": not _mobile_auth.may_change_server_settings(),
            "mayLookUp": bool(_mobile_auth.can_manage_hidden(_mobile_auth.current_user())),
        })
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_models_fetch_status(request):
    try:
        prefix = request.match_info.get('prefix', '')
        return web.json_response(_model_metadata.get_fetch_status(prefix))
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


def register_routes(mobile_app):
    """Register the model-metadata routes on the mobile sub-app."""
    mobile_app.router.add_get('/api/models/health-check', api_models_health)
    mobile_app.router.add_get('/api/models/previews', api_models_preview)
    mobile_app.router.add_get('/api/models/{prefix}/list', api_models_list)
    mobile_app.router.add_post('/api/models/{prefix}/scan', api_models_scan)
    mobile_app.router.add_post('/api/models/{prefix}/fetch-all-civitai', api_models_fetch_all)
    mobile_app.router.add_post('/api/models/{prefix}/fetch-missing', api_models_fetch_missing)
    mobile_app.router.add_get('/api/models/{prefix}/fetch-missing', api_models_fetch_missing_status)
    mobile_app.router.add_get('/api/models/civitai', api_models_civitai_status)
    mobile_app.router.add_get('/api/models/{prefix}/fetch-status', api_models_fetch_status)
