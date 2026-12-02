"""A copy-to-input replaces only a file the viewer owns; anything else gets a new name.

Only a file's owner may replace it, an admin included. Copying onto an input
file that belongs to another account, or to nobody, lands beside it under a
free name and answers with that name, which the app puts on the widget. The
node says who owns the target through `mobile_auth.owns_file`, which forwards
to `api.owns_file`. With no node the route is as it was.
"""
import json
import sys
import types
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common as common
import mobile_viewer_scope as scope
import mobile_routes_aliases as aliases


ADMIN = {"id": "admin-1", "roles": ["admin"]}
MEMBER = {"id": "member-1", "roles": []}


@pytest.fixture(autouse=True)
def _clear_cache():
    mobile_auth.reset_cache()
    yield
    sys.modules.pop("comfyui_multiuser.api", None)
    sys.modules.pop("comfyui_multiuser", None)
    mobile_auth.reset_cache()


def _install_node(**overrides):
    package = types.ModuleType("comfyui_multiuser")
    api = types.ModuleType("comfyui_multiuser.api")
    defaults = {
        "is_enabled": lambda: True,
        "current_user": lambda: ADMIN,
        "can_read_file": lambda path, user=None: True,
        "can_modify_file": lambda path, user=None: True,
        "can_manage_hidden": lambda user=None: True,
        "badge_for_file": lambda path, user=None: {"owned": True},
    }
    defaults.update(overrides)
    for name, value in defaults.items():
        setattr(api, name, value)
    package.api = api
    sys.modules["comfyui_multiuser"] = package
    sys.modules["comfyui_multiuser.api"] = api
    return api


# --- mobile_auth.owns_file --------------------------------------------------


def test_no_auth_node_means_every_file_may_be_replaced():
    assert mobile_auth.owns_file("/x/in.png") is True


def test_a_disabled_node_is_not_asked():
    calls = []
    _install_node(is_enabled=lambda: False,
                  owns_file=lambda *a, **k: calls.append(a) or False)
    assert mobile_auth.owns_file("/x/in.png") is True
    assert calls == []


def test_the_helper_is_forwarded_the_destination_and_viewer():
    seen = []
    _install_node(owns_file=lambda destination, user=None: seen.append((destination, user)) or False)
    assert mobile_auth.owns_file("/x/in.png", user=ADMIN) is False
    assert seen == [("/x/in.png", ADMIN)]


def test_a_helper_that_raises_keeps_the_file():
    def helper(*args, **kwargs):
        raise RuntimeError("boom")

    _install_node(owns_file=helper)
    assert mobile_auth.owns_file("/x/in.png") is False


# --- the route ---------------------------------------------------------------


@pytest.fixture
def copy_env(tmp_path, monkeypatch):
    import folder_paths

    out_dir = tmp_path / "output"
    in_dir = tmp_path / "input"
    tmp_dir = tmp_path / "temp"
    for d in (out_dir, in_dir, tmp_dir):
        d.mkdir()
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    monkeypatch.setattr(folder_paths, "get_input_directory",
                        lambda: str(in_dir), raising=False)
    monkeypatch.setattr(folder_paths, "get_temp_directory",
                        lambda: str(tmp_dir), raising=False)
    global_store = str(tmp_path / "file_state.json")
    monkeypatch.setattr(common, "FILE_STATE_CACHE_PATH", global_store)
    monkeypatch.setattr(scope, "viewer_file_state_path",
                        lambda viewer=None: global_store)
    monkeypatch.setattr(
        aliases, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))
    return out_dir, in_dir


def _request(**body):
    async def _json():
        return body
    return SimpleNamespace(json=_json, headers={}, query={})


def _request(**body):
    async def _json():
        return body
    return SimpleNamespace(json=_json, headers={}, query={})


@pytest.mark.asyncio
@pytest.mark.parametrize("viewer", [ADMIN, MEMBER])
async def test_a_copy_onto_a_file_that_is_not_the_viewers_takes_a_new_name(copy_env, viewer):
    out_dir, in_dir = copy_env
    (out_dir / "same-name.png").write_bytes(b"new")
    (in_dir / "same-name.png").write_bytes(b"theirs")
    _install_node(current_user=lambda: viewer, owns_file=lambda path, user=None: False)
    response = await aliases.api_copy_file_to_input(_request(path="same-name.png"))
    assert response.status == 200
    assert json.loads(response.body)["name"] == "same-name_1.png"
    assert (in_dir / "same-name.png").read_bytes() == b"theirs"
    assert (in_dir / "same-name_1.png").read_bytes() == b"new"


@pytest.mark.asyncio
async def test_a_copy_onto_the_viewers_own_file_replaces_it(copy_env):
    out_dir, in_dir = copy_env
    (out_dir / "same-name.png").write_bytes(b"new")
    (in_dir / "same-name.png").write_bytes(b"mine")
    _install_node(owns_file=lambda path, user=None: True)
    response = await aliases.api_copy_file_to_input(_request(path="same-name.png"))
    assert response.status == 200
    assert json.loads(response.body)["name"] == "same-name.png"
    assert (in_dir / "same-name.png").read_bytes() == b"new"


@pytest.mark.asyncio
async def test_no_node_replaces_as_before(copy_env):
    out_dir, in_dir = copy_env
    (out_dir / "same-name.png").write_bytes(b"new")
    (in_dir / "same-name.png").write_bytes(b"old")
    response = await aliases.api_copy_file_to_input(_request(path="same-name.png"))
    assert response.status == 200
    assert (in_dir / "same-name.png").read_bytes() == b"new"


@pytest.mark.asyncio
async def test_a_failing_owner_check_keeps_the_file(copy_env):
    out_dir, in_dir = copy_env
    (out_dir / "same-name.png").write_bytes(b"new")
    (in_dir / "same-name.png").write_bytes(b"old")

    def helper(*args, **kwargs):
        raise RuntimeError("boom")

    _install_node(owns_file=helper)
    response = await aliases.api_copy_file_to_input(_request(path="same-name.png"))
    assert json.loads(response.body)["name"] == "same-name_1.png"
    assert (in_dir / "same-name.png").read_bytes() == b"old"


@pytest.mark.asyncio
async def test_overwrite_false_keeps_its_conflict_answer(copy_env):
    out_dir, in_dir = copy_env
    (out_dir / "same-name.png").write_bytes(b"new")
    (in_dir / "same-name.png").write_bytes(b"old")
    _install_node()
    response = await aliases.api_copy_file_to_input(
        _request(path="same-name.png", overwrite=False))
    assert response.status == 409
    assert json.loads(response.body) == {"error": "Destination already exists"}
