"""A move replaces only a file the viewer owns; anything else gets a new name.

`POST /mobile/api/files/move` never asks about, and never replaces, a target
the viewer does not own (another account's, or nobody's; an admin included):
the moved file lands beside it under a free name, whatever resolution the
client sent. Only the viewer's own target is a conflict to ask about, and
"overwrite" replaces it and releases the old bytes' ownership through
`api.file_deleted` with the identity taken before the move. The node says who
owns a target through `api.owns_file`; with no node the route is as it was.
"""
import json
import sys
import types
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_file_state
import mobile_routes_files as routes


ADMIN = {"id": "admin-1", "roles": ["admin"]}
MEMBER = {"id": "member-1", "roles": []}


@pytest.fixture(autouse=True)
def _clear_cache():
    mobile_auth.reset_cache()
    yield
    sys.modules.pop("comfyui_multiuser.api", None)
    sys.modules.pop("comfyui_multiuser", None)
    mobile_auth.reset_cache()


class Node:
    """The auth node: files listed in `foreign` are not the viewer's."""

    def __init__(self, viewer=ADMIN, foreign=()):
        self.viewer = viewer
        self.foreign = set(foreign)
        self.released = []

    def install(self, **overrides):
        package = types.ModuleType("comfyui_multiuser")
        api = types.ModuleType("comfyui_multiuser.api")
        node = self
        members = {
            "is_enabled": lambda: True,
            "current_user": lambda: node.viewer,
            "can_read_file": lambda path, user=None: True,
            "can_modify_file": lambda path, user=None: (
                "admin" in (user or {}).get("roles", []) or path not in node.foreign),
            "can_manage_hidden": lambda user=None: True,
            "folder_badges": lambda paths, tree, user: {
                path: {"visible": True, "owned": True} for path in paths if path == "to"},
            "badge_for_file": lambda path, user=None: {"owned": path not in node.foreign},
            "folder_moved": lambda *a, **k: None,
            "file_deleted": lambda path, content_id: node.released.append((path, content_id)),
        }
        members["owns_file"] = lambda destination, user=None: destination not in node.foreign
        members.update(overrides)
        for name, value in members.items():
            setattr(api, name, value)
        package.api = api
        sys.modules["comfyui_multiuser"] = package
        sys.modules["comfyui_multiuser.api"] = api
        return api


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, "web", SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(
            status=status, body=json.dumps(body).encode())))
    monkeypatch.setattr("mobile_common.web", routes.web)
    monkeypatch.setattr(routes, "_source_base_dir", lambda source: str(tmp_path))
    monkeypatch.setattr(routes, "_viewer_file_state_path",
                        lambda viewer=None: str(tmp_path / "state.json"))
    (tmp_path / "from").mkdir()
    (tmp_path / "to").mkdir()
    return tmp_path


def _move(*sources, resolutions=None):
    body = {"sources": list(sources), "destination": "to", "source": "output"}
    if resolutions is not None:
        body["resolutions"] = resolutions

    async def _json():
        return body

    return routes.api_move_files(SimpleNamespace(json=_json, path="/mobile/api/files/move",
                                                 headers={}, query={}, cookies={}))


def _scene(env, names=("a.png",)):
    for name in names:
        (env / "from" / name).write_bytes(b"new " + name.encode())
        (env / "to" / name).write_bytes(b"old " + name.encode())
    return [str(env / "to" / name) for name in names]


@pytest.mark.asyncio
@pytest.mark.parametrize("viewer", [ADMIN, MEMBER])
@pytest.mark.parametrize("resolutions", [None, {"from/a.png": "overwrite"}])
async def test_a_move_onto_a_file_that_is_not_the_viewers_takes_a_new_name(env, viewer, resolutions):
    [target] = _scene(env)
    node = Node(viewer=viewer, foreign={target})
    node.install()
    response = await _move("from/a.png", resolutions=resolutions)
    assert response.status == 200
    assert open(target, "rb").read() == b"old a.png"
    assert (env / "to" / "a_1.png").read_bytes() == b"new a.png"
    assert node.released == []


@pytest.mark.asyncio
async def test_the_viewers_own_target_is_a_conflict_and_overwrite_replaces_and_releases(env):
    [target] = _scene(env)
    node = Node()
    node.install()
    identity = mobile_file_state.content_id(target)
    response = await _move("from/a.png")
    assert response.status == 409
    [conflict] = json.loads(response.body)["conflicts"]
    assert conflict == {"source": "from/a.png", "name": "a.png"}
    response = await _move("from/a.png", resolutions={"from/a.png": "overwrite"})
    assert response.status == 200
    assert open(target, "rb").read() == b"new a.png"
    assert node.released == [(target, identity)]


@pytest.mark.asyncio
async def test_no_node_replaces_as_before(env):
    [target] = _scene(env)
    response = await _move("from/a.png")
    [conflict] = json.loads(response.body)["conflicts"]
    assert conflict == {"source": "from/a.png", "name": "a.png"}
    response = await _move("from/a.png", resolutions={"from/a.png": "overwrite"})
    assert response.status == 200
    assert open(target, "rb").read() == b"new a.png"


@pytest.mark.asyncio
async def test_an_owner_check_that_raises_keeps_the_file(env):
    [target] = _scene(env)

    def broken(*args, **kwargs):
        raise RuntimeError("boom")

    Node().install(owns_file=broken)
    response = await _move("from/a.png", resolutions={"from/a.png": "overwrite"})
    assert response.status == 200
    assert open(target, "rb").read() == b"old a.png"
    assert (env / "to" / "a_1.png").read_bytes() == b"new a.png"


@pytest.mark.asyncio
async def test_a_file_that_stops_being_the_viewers_after_the_plan_is_not_replaced(env, monkeypatch):
    [target] = _scene(env)
    node = Node()
    node.install()
    original = mobile_auth.releases_deleted_files

    def change_between_plan_and_move():
        node.foreign.add(target)
        return original()

    monkeypatch.setattr(mobile_auth, "releases_deleted_files", change_between_plan_and_move)
    response = await _move("from/a.png", resolutions={"from/a.png": "overwrite"})
    assert response.status == 409
    assert json.loads(response.body) == {"error": "Destination changed; retry the move"}
    assert open(target, "rb").read() == b"old a.png"
    assert node.released == []


@pytest.mark.asyncio
async def test_a_failure_part_way_still_releases_the_files_already_replaced(env, monkeypatch):
    targets = _scene(env, ("a.png", "b.png"))
    node = Node()
    node.install()
    first = mobile_file_state.content_id(targets[0])
    original = routes.shutil.move

    def move(src, dst):
        if dst.endswith("b.png"):
            raise OSError("disk full")
        return original(src, dst)

    monkeypatch.setattr(routes.shutil, "move", move)
    response = await _move(
        "from/a.png", "from/b.png",
        resolutions={"from/a.png": "overwrite", "from/b.png": "overwrite"})
    assert response.status == 500
    assert node.released == [(targets[0], first)]


@pytest.mark.asyncio
@pytest.mark.parametrize("folder_side", ["source", "target"])
async def test_a_folder_is_never_offered_or_taken_as_an_overwrite(env, folder_side):
    # shutil.move onto an existing folder moves the source INTO it, where a file
    # of the same name would be replaced without anyone being asked.
    if folder_side == "source":
        (env / "from" / "a.png").mkdir()
        (env / "from" / "a.png" / "inner.png").write_bytes(b"inner")
        (env / "to" / "a.png").write_bytes(b"old")
    else:
        (env / "from" / "a.png").write_bytes(b"new")
        (env / "to" / "a.png").mkdir()
        (env / "to" / "a.png" / "a.png").write_bytes(b"someone's")
    response = await _move("from/a.png")
    [conflict] = json.loads(response.body)["conflicts"]
    assert conflict["canOverwrite"] is False
    response = await _move("from/a.png", resolutions={"from/a.png": "overwrite"})
    assert response.status == 400
    if folder_side == "target":
        assert (env / "to" / "a.png" / "a.png").read_bytes() == b"someone's"
    else:
        assert (env / "to" / "a.png").read_bytes() == b"old"
