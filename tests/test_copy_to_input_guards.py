"""Authorization on copy-to-input.

The endpoint materializes an output/temp file into the shared input root
under its bare name. Without guards it is a laundering step: name a file you
may not see (someone else's unpublished output, a globally hidden file), link
it into input where hidden marks do not follow, and read it from there. It
must clear the same bars as reading the source and writing the destination
directly would.
"""
import json
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common as common
import mobile_viewer_scope as scope
import mobile_file_state as state
import mobile_routes_aliases as aliases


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
    monkeypatch.setattr(common, "source_base_dir", lambda source: str(
        {"output": out_dir, "input": in_dir, "temp": tmp_dir}[source]))
    monkeypatch.setattr(
        aliases, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))
    return out_dir, in_dir, global_store


def _request(**body):
    async def _json():
        return body
    return SimpleNamespace(json=_json)


@pytest.mark.asyncio
async def test_a_visible_owned_file_still_copies(copy_env):
    out_dir, in_dir, _ = copy_env
    (out_dir / "mine.png").write_bytes(b"mine")
    response = await aliases.api_copy_file_to_input(_request(path="mine.png"))
    assert response.status == 200
    assert (in_dir / "mine.png").read_bytes() == b"mine"


@pytest.mark.asyncio
async def test_a_hidden_source_is_not_found_for_a_restricted_viewer(
        copy_env, monkeypatch):
    out_dir, in_dir, global_store = copy_env
    target = out_dir / "secret.png"
    target.write_bytes(b"secret")
    assert state.set_state(global_store, "output", "hidden",
                           str(out_dir), target.name, True)
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: False)
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "public", "roles": ["public"]})

    response = await aliases.api_copy_file_to_input(_request(path="secret.png"))
    # The media routes' answer: a 404 that does not confirm existence.
    assert response.status == 404
    assert not (in_dir / "secret.png").exists()


@pytest.mark.asyncio
async def test_a_source_the_viewer_may_not_read_is_denied(copy_env, monkeypatch):
    out_dir, in_dir, _ = copy_env
    (out_dir / "theirs.png").write_bytes(b"theirs")
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "u2", "roles": []})
    monkeypatch.setattr(mobile_auth, "can_read_file",
                        lambda path, user=None: False)

    response = await aliases.api_copy_file_to_input(_request(path="theirs.png"))
    assert response.status == 403
    assert not (in_dir / "theirs.png").exists()


@pytest.mark.asyncio
async def test_overwrite_cannot_clobber_another_accounts_input(
        copy_env, monkeypatch):
    out_dir, in_dir, _ = copy_env
    (out_dir / "shared-name.png").write_bytes(b"new bytes")
    existing = in_dir / "shared-name.png"
    existing.write_bytes(b"someone else's")
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "u2", "roles": []})
    monkeypatch.setattr(mobile_auth, "owns_file",
                        lambda path, user=None: False)

    response = await aliases.api_copy_file_to_input(
        _request(path="shared-name.png", overwrite=True))
    assert response.status == 200
    assert json.loads(response.body)["name"] == "shared-name_1.png"
    assert existing.read_bytes() == b"someone else's"
    assert (in_dir / "shared-name_1.png").read_bytes() == b"new bytes"


@pytest.mark.asyncio
async def test_your_own_earlier_copy_is_kept_beside_the_new_one(copy_env, monkeypatch):
    out_dir, in_dir, _ = copy_env
    (out_dir / "again.png").write_bytes(b"v2")
    (in_dir / "again.png").write_bytes(b"v1")
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "u1", "roles": []})
    monkeypatch.setattr(mobile_auth, "can_modify_file",
                        lambda path, user=None: True)

    response = await aliases.api_copy_file_to_input(
        _request(path="again.png", overwrite=True))
    assert response.status == 200
    assert json.loads(response.body)["name"] == "again_1.png"
    assert (in_dir / "again.png").read_bytes() == b"v1"
    assert (in_dir / "again_1.png").read_bytes() == b"v2"


@pytest.mark.asyncio
async def test_a_hidden_temp_source_is_covered_too(copy_env, monkeypatch):
    import folder_paths

    _, in_dir, global_store = copy_env
    tmp_dir = folder_paths.get_temp_directory()
    target_name = "frame.png"
    import os
    with open(os.path.join(tmp_dir, target_name), "wb") as f:
        f.write(b"frame")
    assert state.set_state(global_store, "temp", "hidden",
                           tmp_dir, target_name, True)
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: False)
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "public", "roles": ["public"]})

    response = await aliases.api_copy_file_to_input(
        _request(path=target_name, source="temp"))
    assert response.status == 404
    assert not (in_dir / target_name).exists()
