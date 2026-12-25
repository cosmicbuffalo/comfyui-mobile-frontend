"""Shared constants and helpers for the mobile-frontend route modules.

Extracted from the extension's ``__init__.py`` — one home for the cache-path
constants and the small source/directory helpers several route domains use,
so the route modules neither duplicate them nor import each other for it.
"""

import functools
import logging
import os

import folder_paths
from aiohttp import web
from mobile_file_state import DamagedStore

logger = logging.getLogger(__name__)


EXTENSION_DIR = os.path.dirname(os.path.abspath(__file__))
DIST_DIR = os.path.join(EXTENSION_DIR, "dist")
# Regenerable, machine-local runtime caches live under a single .cache/ dir
# (gitignored) rather than scattered at the extension root.
CACHE_DIR = os.path.join(EXTENSION_DIR, ".cache")
QUEUE_METADATA_CACHE_PATH = os.path.join(CACHE_DIR, "queue_metadata_cache.json")

# Hidden marks and alias mappings are durable user state, not regenerable caches:
# e.g. the file-prefix map is the only record of a workflow's real output prefix
# behind its `mp-…` alias, so wiping .cache/ on a custom-node update would lose
# it. Keep them in ComfyUI's user-data area and migrate any legacy copies once.
_MOBILE_USERDATA_DIR = os.path.join(folder_paths.get_user_directory(), "default", "mobile")
HIDDEN_ITEMS_CACHE_PATH = os.path.join(_MOBILE_USERDATA_DIR, "hidden_items.json")
FILE_FAVORITES_CACHE_PATH = os.path.join(_MOBILE_USERDATA_DIR, "file_favorites.json")
# Unified favorite/reject/hidden state (content-hash identity). The two paths
# above are left in place after migration for rollback safety (not deleted).
FILE_STATE_CACHE_PATH = os.path.join(_MOBILE_USERDATA_DIR, "file_state.json")
# Dead-end store for requests on an auth-enabled server whose viewer cannot be
# resolved (a wedged or erroring auth layer). Nothing routes reads of it except
# those same unresolvable requests, so a write here can never become a global
# mark — the alternative (falling back to FILE_STATE_CACHE_PATH) let a broken
# auth node route an anonymous "hide" into the store that applies to everyone.
UNRESOLVED_FILE_STATE_PATH = os.path.join(
    _MOBILE_USERDATA_DIR, "file_state.__unresolved__.json")
INPUT_ALIASES_CACHE_PATH = os.path.join(_MOBILE_USERDATA_DIR, "input_aliases.json")
FILE_PREFIX_ALIASES_CACHE_PATH = os.path.join(_MOBILE_USERDATA_DIR, "file_prefix_aliases.json")
LEGACY_HIDDEN_ITEMS_CACHE_PATHS = [
    os.path.join(EXTENSION_DIR, "hidden_items_cache.json"),
    os.path.join(CACHE_DIR, "hidden_items_cache.json"),
]
LEGACY_INPUT_ALIASES_CACHE_PATHS = [
    os.path.join(EXTENSION_DIR, "input_aliases_cache.json"),
    os.path.join(CACHE_DIR, "input_aliases_cache.json"),
]
LEGACY_FILE_PREFIX_ALIASES_CACHE_PATHS = [
    os.path.join(EXTENSION_DIR, "file_prefix_aliases_cache.json"),
    os.path.join(CACHE_DIR, "file_prefix_aliases_cache.json"),
]

ASSET_SOURCES = ('output', 'input', 'temp')


def source_base_dir(source):
    """Resolve the base directory for an asset ``source``.

    Anything that isn't input or temp resolves to the output directory, so an
    unrecognised source can never escape it.
    """
    if source == 'input':
        return folder_paths.get_input_directory()
    if source == 'temp':
        return folder_paths.get_temp_directory()
    return folder_paths.get_output_directory()


# The frontend words this itself (src/api/client/errorMessage.ts).
INTERNAL_ERROR = "internal_error"


def error_text(exc):
    """What a client is told about an unexpected exception.

    Exception text can carry local paths (every OSError names its file), so it
    goes to the server log and the client gets a fixed code. DamagedStore
    words its message for the client.
    """
    if isinstance(exc, DamagedStore):
        return str(exc)
    logger.error("Mobile route failed", exc_info=exc)
    return INTERNAL_ERROR


def json_errors(handler):
    """Answer an exception escaping a route handler as `{"error": ...}` with a 500."""
    @functools.wraps(handler)
    async def wrapped(request):
        try:
            return await handler(request)
        except Exception as e:
            return web.json_response({"error": error_text(e)}, status=500)
    return wrapped
