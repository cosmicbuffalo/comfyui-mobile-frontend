"""The parts of start-up that are not route registration: the mobile
sub-application and its middlewares, the one-time state migrations, and the
hooks that follow ComfyUI's prompt queue. `__init__.py` calls these and mounts
the result.
"""
import folder_paths
from aiohttp import web

import mobile_file_prefix_aliases
import mobile_file_state
import mobile_hidden_items
import mobile_input_aliases
import mobile_queue_metadata
import mobile_telemetry
from mobile_common import (
    FILE_FAVORITES_CACHE_PATH,
    FILE_PREFIX_ALIASES_CACHE_PATH,
    FILE_STATE_CACHE_PATH,
    HIDDEN_ITEMS_CACHE_PATH,
    INPUT_ALIASES_CACHE_PATH,
    LEGACY_FILE_PREFIX_ALIASES_CACHE_PATHS,
    LEGACY_HIDDEN_ITEMS_CACHE_PATHS,
    LEGACY_INPUT_ALIASES_CACHE_PATHS,
    QUEUE_METADATA_CACHE_PATH,
)


# Compress sizable JSON API responses on the fly. Model listings in particular
# can be multiple MB of metadata (checkpoints/loras), and shipping that
# uncompressed to a phone is the single biggest transfer cost in the app; gzip
# cuts it ~5x. Static assets are served pre-compressed by serve_asset as
# FileResponses (not web.Response), so they never reach this branch, and any
# response that already declares a Content-Encoding is left untouched to avoid
# double-compression. Small bodies are skipped: the CPU isn't worth it.
@web.middleware
async def _compress_json_responses(request, handler):
    response = await handler(request)
    try:
        if (
            isinstance(response, web.Response)
            and response.body is not None
            and 'Content-Encoding' not in response.headers
            and (response.content_type or '').startswith('application/json')
            and len(response.body) > 1024
        ):
            response.enable_compression()
    except Exception:
        # Compression is a best-effort optimization; never fail a request for it.
        pass
    return response


# Reject malformed JSON request bodies with a clean 400 up front. Every write
# handler does `await request.json()` inside a broad `except Exception -> 500`,
# so a truncated/garbage body would otherwise surface as a 500 (wrong status,
# and noise that hides real server errors). aiohttp caches the raw body bytes,
# not the parsed result, so the handler's own request.json() parses again:
# cheap for these small payloads, but not free. Only touches POST/PUT/PATCH
# requests that declare a JSON content-type.
@web.middleware
async def _reject_malformed_json(request, handler):
    if (
        request.method in ('POST', 'PUT', 'PATCH')
        and 'application/json' in request.headers.get('Content-Type', '')
        and request.can_read_body
    ):
        try:
            parsed = await request.json()
        except Exception:
            return web.json_response({"error": "Invalid JSON body"}, status=400)
        # Every write endpoint reads the body as an object (data.get(...)); a
        # top-level array/scalar would otherwise blow up on .get() as a 500.
        if not isinstance(parsed, dict):
            return web.json_response(
                {"error": "Request body must be a JSON object"}, status=400
            )
    return await handler(request)


def create_mobile_app():
    """The sub-application every /mobile route is registered on."""
    return web.Application(
        middlewares=[
            mobile_telemetry.make_error_middleware(web),
            _reject_malformed_json,
            _compress_json_responses,
        ]
    )


async def redirect_to_mobile(request):
    """/mobile -> /mobile/"""
    raise web.HTTPFound('/mobile/')


def migrate_legacy_state():
    """One-time migrations of durable user state from earlier installs."""
    # Hidden marks and alias maps, from old .cache/ (or root) locations.
    mobile_hidden_items.migrate_legacy_cache(
        HIDDEN_ITEMS_CACHE_PATH,
        LEGACY_HIDDEN_ITEMS_CACHE_PATHS,
    )
    mobile_input_aliases.migrate_legacy_cache(
        INPUT_ALIASES_CACHE_PATH,
        LEGACY_INPUT_ALIASES_CACHE_PATHS,
    )
    mobile_file_prefix_aliases.migrate_legacy_cache(
        FILE_PREFIX_ALIASES_CACHE_PATH,
        LEGACY_FILE_PREFIX_ALIASES_CACHE_PATHS,
    )
    # Into the unified favorite/reject/hidden state file. Runs after the
    # hidden-items migration above, so HIDDEN_ITEMS_CACHE_PATH is already
    # merged by the time this reads it. file_favorites.json and
    # hidden_items.json are left on disk afterward.
    mobile_file_state.migrate_legacy(
        FILE_STATE_CACHE_PATH,
        favorites_path=FILE_FAVORITES_CACHE_PATH,
        hidden_path=HIDDEN_ITEMS_CACHE_PATH,
        hidden_legacy_paths=tuple(LEGACY_HIDDEN_ITEMS_CACHE_PATHS),
        base_dirs={
            'output': folder_paths.get_output_directory(),
            'input': folder_paths.get_input_directory(),
            'temp': folder_paths.get_temp_directory(),
        },
    )


async def follow_prompt_queue(app):
    """Startup hook: keep this node's stores in step with ComfyUI's queue."""
    import server

    # A deleted run's label and diff go with it, from either frontend.
    try:
        mobile_queue_metadata.follow_history_deletes(
            server.PromptServer.instance.prompt_queue, QUEUE_METADATA_CACHE_PATH)
    except Exception as exc:
        print(f'[Mobile Frontend] queue metadata will not follow history '
              f'deletes: {exc}', flush=True)
