"""Model-route gating on multiuser servers.

The list endpoint filters models through can_access_model, but the preview
endpoint served any preview under any model root — a gated viewer could
browse the pictures of every model they cannot see. And fetch-all-civitai
fires server-wide outbound requests, which is an operator action, not a
public one. Standalone servers keep the old behavior for both.
"""
import asyncio
from types import SimpleNamespace

import pytest

import folder_paths
import mobile_auth
import mobile_routes_models as routes

VIEWER = {"id": "u1", "roles": ["public"]}


class _FakeResponse:
    def __init__(self, body=None, status=200, content_type=None, text=None,
                 headers=None):
        self.status = status
        self.body = body
        self.headers = dict(headers or {})


@pytest.fixture
def fake_web(monkeypatch):
    web = SimpleNamespace(
        Response=lambda **kw: _FakeResponse(**kw),
        FileResponse=lambda path: _FakeResponse(status=200),
        json_response=lambda body, status=200: SimpleNamespace(
            status=status, body=body),
    )
    monkeypatch.setattr(routes, "web", web)
    return web


@pytest.fixture
def model_root(tmp_path, monkeypatch, fake_web):
    root = tmp_path / "loras"
    root.mkdir()
    (root / "allowed.safetensors").write_bytes(b"weights")
    (root / "allowed.preview.png").write_bytes(b"png")
    (root / "gated.safetensors").write_bytes(b"weights")
    (root / "gated.png").write_bytes(b"png")
    # A preview-shaped file with no model beside it: nothing to clear it by.
    (root / "orphan.png").write_bytes(b"png")

    def fake_roots(key):
        return [str(root)] if key == "loras" else []

    monkeypatch.setattr(folder_paths, "get_folder_paths", fake_roots)
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "current_user", lambda: VIEWER)

    def access(rel, user=None):
        assert user == VIEWER  # threaded explicitly, never via the ContextVar
        return rel == "loras/allowed.safetensors"

    monkeypatch.setattr(mobile_auth, "can_access_model", access)
    return root


def _preview_request(path):
    return SimpleNamespace(query={"path": path})


def test_a_visible_models_preview_is_served(model_root):
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(model_root / "allowed.preview.png"))))
    assert response.status == 200


def test_a_gated_models_preview_is_denied_as_missing(model_root):
    # 404, not 403: the refusal must not confirm the model exists.
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(model_root / "gated.png"))))
    assert response.status == 404


def test_an_unmappable_preview_is_denied_when_gated(model_root):
    # Same rule as the listing: a file we cannot map to a model is one we
    # cannot clear, so it is hidden rather than served.
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(model_root / "orphan.png"))))
    assert response.status == 404


def test_standalone_servers_serve_previews_unchanged(model_root, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    monkeypatch.setattr(
        mobile_auth, "can_access_model",
        lambda rel, user=None: pytest.fail("no gate consulted when auth is off"))
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(model_root / "gated.png"))))
    assert response.status == 200


def test_preview_maps_back_through_the_double_extension(model_root):
    # `allowed.preview.png` must strip to `allowed`, not `allowed.preview` —
    # otherwise the rel path never matches a model and every double-extension
    # preview would 404 for everyone.
    rel = routes._preview_model_rel_path(str(model_root / "allowed.preview.png"))
    assert rel == "loras/allowed.safetensors"


def test_gated_previews_are_never_kept_by_a_shared_or_next_account_cache(
        model_root):
    """Access depends on who is asking: `public, max-age` let the browser
    hand the next account signed in on the device the last one's previews."""
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(model_root / "allowed.preview.png"))))
    assert response.status == 200
    assert response.headers["Cache-Control"] == "private, no-cache"


def test_standalone_previews_keep_the_day_long_cache(model_root, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(model_root / "allowed.preview.png"))))
    assert response.headers["Cache-Control"] == "public, max-age=86400"


@pytest.fixture
def hidden_allowed(model_root, monkeypatch):
    """A cleared model kept in a dot-prefixed folder, which hides it."""
    folder = model_root / ".wip"
    folder.mkdir()
    (folder / "kept.safetensors").write_bytes(b"weights")
    (folder / "kept.preview.png").write_bytes(b"png")
    monkeypatch.setattr(mobile_auth, "can_access_model",
                        lambda rel, user=None: True)
    return folder


def test_a_hidden_models_preview_is_refused_to_public_accounts(
        hidden_allowed, monkeypatch):
    """The listing and /object_info leave a hidden model out for a viewer
    who cannot manage hidden content; its preview bytes must not still be a
    direct request away."""
    monkeypatch.setattr(mobile_auth, "can_manage_hidden",
                        lambda user=None: False)
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(hidden_allowed / "kept.preview.png"))))
    assert response.status == 404


def test_managers_still_get_hidden_models_previews(hidden_allowed, monkeypatch):
    # They can list hidden models (showHidden), so the explorer needs these.
    monkeypatch.setattr(mobile_auth, "can_manage_hidden",
                        lambda user=None: True)
    response = asyncio.run(routes.api_models_preview(
        _preview_request(str(hidden_allowed / "kept.preview.png"))))
    assert response.status == 200


# --- fetch-all-civitai ------------------------------------------------------

def _fetch_request():
    return SimpleNamespace(match_info={"prefix": "loras"}, can_read_body=False)


def test_public_accounts_cannot_trigger_a_server_wide_fetch(
        model_root, monkeypatch):
    monkeypatch.setattr(mobile_auth, "can_manage_hidden",
                        lambda user=None: False)
    monkeypatch.setattr(
        routes._model_metadata, "mark_running",
        lambda prefix: pytest.fail("a refused caller must not start a pass"))
    response = asyncio.run(routes.api_models_fetch_all(_fetch_request()))
    assert response.status == 403


def test_managers_still_trigger_the_fetch(model_root, monkeypatch):
    monkeypatch.setattr(mobile_auth, "can_manage_hidden",
                        lambda user=None: True)
    # Short-circuit at the dedupe check so no background task launches.
    monkeypatch.setattr(
        routes._model_metadata, "get_fetch_status",
        lambda prefix: {"running": True, "total": 0, "processed": 0,
                        "updated": 0})
    response = asyncio.run(routes.api_models_fetch_all(_fetch_request()))
    assert response.status == 200


def test_a_managers_fetch_covers_only_the_models_it_may_see(model_root, monkeypatch):
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: True)
    monkeypatch.setattr(routes._model_metadata, "civitai_enabled", lambda: True)
    monkeypatch.setattr(routes._model_metadata, "get_fetch_status",
                        lambda prefix: {"running": False})
    monkeypatch.setattr(routes._model_metadata, "mark_running", lambda prefix: None)
    started = {}

    async def fake_fetch_all(prefix, force=False, may_include=None):
        started.update(prefix=prefix, may_include=may_include)

    monkeypatch.setattr(routes._model_metadata, "fetch_all_civitai", fake_fetch_all)

    async def run():
        response = await routes.api_models_fetch_all(_fetch_request())
        await asyncio.sleep(0)
        return response

    assert asyncio.run(run()).status == 200
    include = started["may_include"]
    assert include(str(model_root / "allowed.safetensors")) is True
    assert include(str(model_root / "gated.safetensors")) is False


# --- the auto-hide rule reaches the picker too -------------------------------


def _list_request(show_hidden=False):
    return SimpleNamespace(
        match_info={"prefix": "loras"},
        query={"showHidden": "true" if show_hidden else "false"},
    )


@pytest.fixture
def listing(model_root, monkeypatch):
    """Both models clear access; one wears a role whose rule auto-hides."""
    monkeypatch.setattr(mobile_auth, "can_access_model",
                        lambda rel, user=None: True)
    monkeypatch.setattr(mobile_auth, "model_role_tags", lambda rels: {
        "loras/gated.safetensors": {
            "roles": ["nsfw"], "restricted": True, "hidden": True},
    })
    monkeypatch.setattr(routes._model_metadata, "list_models",
                        lambda prefix, page, size: {"items": [
                            {"file_path": str(model_root / "allowed.safetensors")},
                            {"file_path": str(model_root / "gated.safetensors")},
                        ]})
    return model_root


def _listed(request):
    body = asyncio.run(routes.api_models_list(request)).body
    import os
    return sorted(os.path.basename(item["file_path"]) for item in body["items"])


def test_the_picker_withholds_an_auto_hidden_model(listing, monkeypatch):
    """The picker is where a hidden model would otherwise be offered for use,
    which is the opposite of hidden."""
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: True)

    assert _listed(_list_request()) == ["allowed.safetensors"]
    assert _listed(_list_request(show_hidden=True)) == [
        "allowed.safetensors", "gated.safetensors"]


def test_a_holder_who_cannot_reveal_still_gets_the_model(listing, monkeypatch):
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: False)

    assert _listed(_list_request()) == [
        "allowed.safetensors", "gated.safetensors"]


def test_the_picker_asks_for_role_tags_only_when_they_can_change_anything(
        listing, monkeypatch):
    calls = []
    monkeypatch.setattr(mobile_auth, "model_role_tags",
                        lambda rels: calls.append(list(rels)) or {})
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: True)

    _listed(_list_request(show_hidden=True))   # already revealing everything
    assert calls == []
    _listed(_list_request())
    assert len(calls) == 1


# --- fetch-missing (automatic lookups, from 3.3.6) ------------------------------

class _MissingRequest:
    match_info = {"prefix": "loras"}

    def __init__(self, values):
        self._body = {"values": values}

    async def json(self):
        return self._body


@pytest.fixture
def lookups(model_root, monkeypatch):
    import model_metadata
    monkeypatch.setattr(model_metadata, "civitai_enabled", lambda: True)
    monkeypatch.setattr(model_metadata, "_folder_roots",
                        lambda prefix: [(str(model_root), "lora")])
    asked = []

    async def fake_fetch_missing(prefix, values):
        asked.append(list(values))
        return {"queued": len(values), "pending": len(values)}

    monkeypatch.setattr(model_metadata, "fetch_missing", fake_fetch_missing)
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: True)
    return asked


def test_lookups_only_cover_models_the_account_may_see(lookups):
    response = asyncio.run(routes.api_models_fetch_missing(_MissingRequest(
        ["allowed.safetensors", "gated.safetensors", "absent.safetensors"])))
    assert response.status == 202
    # The gated model is neither looked up nor counted, so the answer cannot
    # confirm it exists.
    assert lookups == [["allowed.safetensors"]]
    assert response.body["queued"] == 1


def test_public_accounts_cannot_start_lookups(lookups, monkeypatch):
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: False)
    response = asyncio.run(routes.api_models_fetch_missing(
        _MissingRequest(["allowed.safetensors"])))
    assert response.status == 403
    assert lookups == []


def test_standalone_servers_look_up_every_named_model(lookups, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    monkeypatch.setattr(
        mobile_auth, "can_access_model",
        lambda rel, user=None: pytest.fail("no gate consulted when auth is off"))
    response = asyncio.run(routes.api_models_fetch_missing(_MissingRequest(
        ["allowed.safetensors", "gated.safetensors"])))
    assert response.status == 202
    assert lookups == [["allowed.safetensors", "gated.safetensors"]]
