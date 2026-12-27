"""What __init__.py wires up when the frontend build is unavailable.

A clone install whose dist could not be fetched serves no /mobile routes, but
the auth node must still be handed this node's hidden state: without the
providers, comfyui-multiuser treats nothing as hidden, and admin-hidden
outputs and workflows reach public accounts through the stock routes.
Model marks are not handed over: this release has no screen to clear one.
"""
import asyncio
import importlib.util
import os
import sys
from types import SimpleNamespace

import mobile_auth
import mobile_file_prefix_aliases
import mobile_file_state
import mobile_hidden_items
import mobile_input_aliases

_ENTRY = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "__init__.py")


def _load_entry_point(monkeypatch, dist_ok):
    app = SimpleNamespace(
        on_startup=[], on_cleanup=[], middlewares=[],
        router=SimpleNamespace(add_get=lambda *a, **k: None),
        add_subapp=lambda *a, **k: None)
    fake_server = SimpleNamespace(
        PromptServer=SimpleNamespace(instance=SimpleNamespace(app=app)))
    monkeypatch.setitem(sys.modules, "server", fake_server)
    if not dist_ok:
        real_exists = os.path.exists
        monkeypatch.setattr(
            os.path, "exists",
            lambda path: False if os.fspath(path).endswith(os.sep + "dist")
            else real_exists(path))
    # The migrations read and write the real state stores; not a test's job.
    for module, name in ((mobile_hidden_items, "migrate_legacy_cache"),
                         (mobile_input_aliases, "migrate_legacy_cache"),
                         (mobile_file_prefix_aliases, "migrate_legacy_cache"),
                         (mobile_file_state, "migrate_legacy")):
        monkeypatch.setattr(module, name, lambda *a, **k: None)
    spec = importlib.util.spec_from_file_location(
        "mobile_frontend_entry_under_test", _ENTRY)
    spec.loader.exec_module(importlib.util.module_from_spec(spec))
    return app


def test_hidden_providers_are_registered_without_a_frontend_build(monkeypatch):
    registered = []
    for kind in ("file", "workflow", "model"):
        monkeypatch.setattr(
            mobile_auth, f"register_hidden_{kind}_provider",
            lambda provider, kind=kind: registered.append(kind) or True)
    monkeypatch.setattr(mobile_auth, "register_user_deleted_hook",
                        lambda hook: registered.append("deleted") or True)

    app = _load_entry_point(monkeypatch, dist_ok=False)

    async def run_startup():
        for hook in app.on_startup:
            await hook(app)

    asyncio.run(run_startup())
    assert sorted(registered) == ["deleted", "file", "workflow"]
    # And the frontend-only wiring stayed off: nothing mounted, no middleware.
    assert app.middlewares == []


def test_deleting_an_account_sweeps_its_follows_and_push_prefs(monkeypatch):
    import mobile_app_push
    import mobile_feedback_follows
    import mobile_push_prefs
    import mobile_web_push

    hooks = []
    for kind in ("file", "workflow", "model"):
        monkeypatch.setattr(mobile_auth, f"register_hidden_{kind}_provider",
                            lambda provider: True)
    monkeypatch.setattr(mobile_auth, "register_user_deleted_hook",
                        lambda hook: hooks.append(hook) or True)
    swept = []
    for module, name in ((mobile_web_push, "remove_owned_subscriptions"),
                         (mobile_app_push, "remove_owned_targets"),
                         (mobile_push_prefs, "remove_user"),
                         (mobile_feedback_follows, "remove_user")):
        monkeypatch.setattr(module, name,
                            lambda uid, label=module.__name__: swept.append((label, uid)))

    app = _load_entry_point(monkeypatch, dist_ok=False)

    async def run_startup():
        for hook in app.on_startup:
            await hook(app)

    asyncio.run(run_startup())
    [hook] = hooks
    hook("u9")
    assert sorted(swept) == sorted([
        ("mobile_web_push", "u9"), ("mobile_app_push", "u9"),
        ("mobile_push_prefs", "u9"), ("mobile_feedback_follows", "u9"),
    ])


def test_private_migration_runs_even_without_dist(monkeypatch, tmp_path):
    import folder_paths
    import mobile_common

    monkeypatch.setattr(folder_paths, "get_user_directory", lambda: str(tmp_path))
    monkeypatch.setattr(mobile_common, "CACHE_DIR", str(tmp_path / "cache"))
    old = tmp_path / "default" / "mobile" / "feedback_follows.json"
    old.parent.mkdir(parents=True)
    old.write_text("{}")
    _load_entry_point(monkeypatch, dist_ok=False)
    assert not old.exists()
    assert (tmp_path / "__mobile" / old.name).read_text() == "{}"
