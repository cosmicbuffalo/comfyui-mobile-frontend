"""A copy-to-input never replaces an existing input file.

Another workflow may load the file already there, so the copy lands beside it
under a free name and answers with that name, which the app puts on the widget.
A file with the same bytes is reused when it is the viewer's own;
`mobile_auth.owns_file` says whose it is, forwarding to `api.owns_file`.
"""
import json
import os
import sys
import types
from concurrent.futures import ThreadPoolExecutor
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
@pytest.mark.parametrize("node", [True, False])
async def test_a_copy_never_replaces_an_input_even_the_viewers_own(copy_env, node):
    out_dir, in_dir = copy_env
    (out_dir / "same-name.png").write_bytes(b"new")
    (in_dir / "same-name.png").write_bytes(b"mine")
    if node:
        _install_node(owns_file=lambda path, user=None: True)
    for _ in range(2):  # the second copy reuses the first
        response = await aliases.api_copy_file_to_input(_request(path="same-name.png"))
        assert response.status == 200
        assert json.loads(response.body)["name"] == "same-name_1.png"
    assert (in_dir / "same-name.png").read_bytes() == b"mine"
    assert (in_dir / "same-name_1.png").read_bytes() == b"new"
    assert sorted(p.name for p in in_dir.iterdir()) == ["same-name.png", "same-name_1.png"]


@pytest.mark.asyncio
@pytest.mark.parametrize("links", [True, False])
async def test_the_same_bytes_are_reused_and_nothing_is_left_behind(copy_env, monkeypatch, links):
    out_dir, in_dir = copy_env
    if not links:
        def no_links(*args, **kwargs):
            raise OSError("not supported")

        monkeypatch.setattr(os, "link", no_links)
    (out_dir / "again.png").write_bytes(b"same")
    for _ in range(2):
        response = await aliases.api_copy_file_to_input(_request(path="again.png"))
        assert json.loads(response.body)["name"] == "again.png"
    assert [p.name for p in in_dir.iterdir()] == ["again.png"]
    assert (in_dir / "again.png").read_bytes() == b"same"
    assert (out_dir / "again.png").read_bytes() == b"same"


@pytest.mark.asyncio
async def test_a_new_file_with_the_old_size_and_time_is_not_taken_for_the_old_one(copy_env):
    out_dir, in_dir = copy_env
    for n, data in enumerate((b"one", b"two")):
        fresh = out_dir / "fresh.part"
        fresh.write_bytes(data)
        os.utime(fresh, (1000, 1000))
        fresh.replace(out_dir / "ref.png")
        if n == 0:
            (in_dir / "ref.png").write_bytes(data)
            os.utime(in_dir / "ref.png", (1000, 1000))
        response = await aliases.api_copy_file_to_input(_request(path="ref.png"))
        assert (in_dir / json.loads(response.body)["name"]).read_bytes() == data


@pytest.mark.parametrize("links", [True, False])
def test_copies_racing_for_one_name_all_survive(tmp_path, monkeypatch, links):
    if not links:
        def no_links(*args, **kwargs):
            raise OSError("not supported")

        monkeypatch.setattr(os, "link", no_links)
    in_dir = tmp_path / "input"
    in_dir.mkdir()
    sources = []
    for n in range(8):
        source = tmp_path / f"{n}.png"
        source.write_bytes(bytes([n]) * 2000)
        sources.append(source)
    with ThreadPoolExecutor(8) as pool:
        names = list(pool.map(lambda source: aliases._publish_without_replacing(
            str(source), str(in_dir), "ref.png", lambda target: False, True), sources))
    assert len(set(names)) == 8
    for source, name in zip(sources, names):
        assert (in_dir / name).read_bytes() == source.read_bytes()
    assert sorted(p.name for p in in_dir.iterdir()) == sorted(names)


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
