"""CueForge - extension entry point.

This file only wires things together. The route handlers live by domain in
the ``mobile_routes_*.py`` modules, each exposing ``register_routes(mobile_app)``;
the sub-application, its middlewares, the state migrations and the startup
hooks live in ``mobile_bootstrap.py`` and ``mobile_account_hooks.py``. Here
they are registered and mounted on ComfyUI's main app.
"""
print("[Mobile Frontend] Loading custom node...")

import os
import sys
from importlib import import_module as _import_module

# ComfyUI loads custom nodes by file path from an arbitrary directory; make
# sure this directory is importable so the sibling modules below resolve
# by name.
_EXTENSION_DIR = os.path.dirname(os.path.abspath(__file__))
if _EXTENSION_DIR not in sys.path:
    sys.path.insert(0, _EXTENSION_DIR)

# NOTE: the import below is kept deliberately even though this branch does
# not use it - v3.1.1 still routes its favorites through that module, and
# deleting the import here would delete it over there on the next merge
# (git keeps the side that changed).
_mobile_file_favorites = _import_module("mobile_file_favorites")

# ComfyUI always provides the 'server' module; its absence means a bare
# Python environment (e.g. pytest, where conftest.py stubs the ComfyUI-only
# modules and the tests import the domain modules directly). In that case
# there is nothing to wire up, so the entry point must stay a no-op apart
# from the node mappings below — that also keeps this file importable as a
# package __init__ without the ComfyUI runtime present.
try:
    import server
    _COMFYUI_RUNTIME = True
except ModuleNotFoundError:
    _COMFYUI_RUNTIME = False

# Required for ComfyUI to recognize this as a custom node, even if it has no logic nodes
NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}


def _bootstrap():
    global mobile_app

    import mobile_private_store
    mobile_private_store.initialize()

    import mobile_account_hooks
    import mobile_bootstrap
    import mobile_latent_shape
    import mobile_node_packs
    import mobile_object_info
    import mobile_progress_ws
    import mobile_push
    import mobile_routes_aliases
    import mobile_routes_files
    import mobile_routes_media
    import mobile_routes_models
    import mobile_routes_push
    import mobile_routes_system
    import mobile_routes_workflows
    import mobile_static
    import mobile_stock_hidden
    import mobile_telemetry
    import mobile_validate_inputs
    from aiohttp import web
    from mobile_bootstrap import redirect_to_mobile
    from mobile_common import DIST_DIR, EXTENSION_DIR

    mobile_app = mobile_bootstrap.create_mobile_app()

    def setup_mobile_route():
        mobile_bootstrap.migrate_legacy_state()
        # The auth node's hidden-state providers and account-deletion sweep.
        server.PromptServer.instance.app.on_startup.append(mobile_account_hooks.register)
        server.PromptServer.instance.app.on_startup.append(mobile_bootstrap.follow_prompt_queue)

        # Everything above runs either way: the migrations and the auth node's
        # hidden-state providers are not frontend concerns, and a missing
        # frontend must never un-hide content through the stock routes.
        if not os.path.exists(DIST_DIR):
            print(f"[\033[33mMobile Frontend\033[0m] 'dist' directory not found. Please run 'npm run build' in {EXTENSION_DIR}")
            return

        server.PromptServer.instance.app.on_startup.append(mobile_routes_workflows.install_userdata_create_buffer)
        mobile_routes_files.register_routes(mobile_app)
        mobile_routes_workflows.register_routes(mobile_app)
        mobile_routes_media.register_routes(mobile_app)
        mobile_routes_aliases.register_routes(mobile_app)
        mobile_routes_system.register_routes(mobile_app)
        mobile_node_packs.register_routes(mobile_app)
        mobile_validate_inputs.register_routes(mobile_app)
        mobile_routes_models.register_routes(mobile_app)
        mobile_routes_push.register_routes(mobile_app)

        # Live Activity progress channel: push-based, watches the same registry
        # main.py's per-prompt hook already populates and streams changes to
        # connected native-app clients over /mobile/ws/progress.
        mobile_app.router.add_get('/ws/progress', mobile_progress_ws.api_progress_ws)
        mobile_app.router.add_get('/api/progress-ws/stats', mobile_progress_ws.api_progress_ws_stats)

        # Static assets and the SPA catch-all must be registered last: the
        # catch-all route would shadow anything added after it.
        mobile_static.register_routes(mobile_app)

        server.PromptServer.instance.app.middlewares.append(
            mobile_object_info._object_info_alias_middleware
        )
        server.PromptServer.instance.app.middlewares.append(
            web.middleware(mobile_stock_hidden.stock_hidden_middleware)
        )

        server.PromptServer.instance.app.router.add_get('/mobile', redirect_to_mobile)

        # Mount the sub-application at /mobile
        server.PromptServer.instance.app.add_subapp('/mobile', mobile_app)

        # Server-side completion detection (push-notification spike). Runs on the
        # main app's event loop so it works regardless of any client being connected.
        server.PromptServer.instance.app.on_startup.append(mobile_push.on_startup)
        server.PromptServer.instance.app.on_cleanup.append(mobile_push.on_cleanup)

        server.PromptServer.instance.app.on_startup.append(mobile_progress_ws.on_startup)
        server.PromptServer.instance.app.on_cleanup.append(mobile_progress_ws.on_cleanup)

        # Operational telemetry (on by default; see mobile_telemetry.py). The
        # flush loop always runs, so switching it in Preferences needs no
        # restart; while it is off, every entry point returns immediately.
        server.PromptServer.instance.app.middlewares.append(
            mobile_telemetry.make_prompt_middleware(web)
        )
        server.PromptServer.instance.app.on_startup.append(mobile_telemetry.on_startup)
        server.PromptServer.instance.app.on_cleanup.append(mobile_telemetry.on_cleanup)

        # Latent preview shape hints. Preview frames reach the client as a flat run
        # of N images whether they are a batch of N results or N frames of one
        # animation; this reads the tensor before anything flattens it and says
        # which, so the client can tile the first and animate the second.
        mobile_latent_shape.install()

        print(f"[\033[34mMobile Frontend\033[0m] Mobile UI enabled at: \033[34m/mobile\033[0m")


    # Execute the setup
    setup_mobile_route()


if _COMFYUI_RUNTIME:
    _bootstrap()
