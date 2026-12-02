"""Hidden-file enforcement on media-serving routes.

Listings already withhold hidden files from public viewers; these endpoints
serve the same files' bytes and embedded workflows by name (or by prompt
id), so each one must deny hidden files the same way.
"""
import json
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common as common
import mobile_viewer_scope as scope
import mobile_file_state as state
import mobile_routes_media as media


@pytest.fixture
def pub_media(tmp_path, monkeypatch):
    import folder_paths
    import server

    out_dir = tmp_path / "output"
    in_dir = tmp_path / "input"
    temp_dir = tmp_path / "temp"
    out_dir.mkdir()
    in_dir.mkdir()
    temp_dir.mkdir()
    # The preview route caches its WebP under the temp directory; left to the
    # folder_paths stub it lands in a folder named after the mock in the cwd.
    monkeypatch.setattr(folder_paths, "get_temp_directory",
                        lambda: str(temp_dir), raising=False)
    monkeypatch.setattr(folder_paths, "get_output_directory",
                        lambda: str(out_dir), raising=False)
    monkeypatch.setattr(folder_paths, "get_input_directory",
                        lambda: str(in_dir), raising=False)
    monkeypatch.setattr(common, "source_base_dir",
                        lambda source: str(out_dir if source == "output" else in_dir))
    monkeypatch.setattr(media, "_source_base_dir",
                        lambda source: str(out_dir if source == "output" else in_dir))
    global_store = str(tmp_path / "file_state.json")
    monkeypatch.setattr(common, "FILE_STATE_CACHE_PATH", global_store)
    monkeypatch.setattr(scope, "viewer_file_state_path",
                        lambda viewer=None: global_store)
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: False)
    monkeypatch.setattr(mobile_auth, "current_user",
                        lambda: {"id": "public", "roles": ["public"]})
    monkeypatch.setattr(
        media, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode()),
            Response=lambda *a, **k: SimpleNamespace(
                status=k.get("status", 200), body=k.get("body", b"")),
            FileResponse=lambda path, headers=None: SimpleNamespace(
                status=200, body=b"FILE:" + str(path).encode()),
        ))
    prompt_queue = SimpleNamespace(history={})
    monkeypatch.setattr(server.PromptServer, "instance",
                        SimpleNamespace(prompt_queue=prompt_queue),
                        raising=False)
    return out_dir, in_dir, global_store, prompt_queue


def _png(path, workflow=True):
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo

    img = Image.new("RGB", (8, 8), "red")
    info = PngInfo()
    if workflow:
        info.add_text("workflow", '{"nodes": []}')
    img.save(str(path), pnginfo=info)


def _hide(global_store, root, name):
    assert state.set_state(global_store, "output", "hidden", str(root), name, True)


def _query(**kwargs):
    return SimpleNamespace(query=kwargs)


@pytest.mark.asyncio
async def test_file_metadata_of_hidden_file_is_not_found(pub_media):
    out_dir, _, global_store, _ = pub_media
    target = out_dir / "secret.png"
    _png(target)
    _hide(global_store, out_dir, target.name)
    response = await media.api_file_metadata(_query(path=target.name, source="output"))
    assert response.status == 404
    assert json.loads(response.body) == {"error": "No workflow metadata found"}


@pytest.mark.asyncio
async def test_visible_file_metadata_still_served(pub_media):
    out_dir, _, _, _ = pub_media
    target = out_dir / "open.png"
    _png(target)
    response = await media.api_file_metadata(_query(path=target.name, source="output"))
    assert response.status == 200
    assert json.loads(response.body)["workflow"] == {"nodes": []}


@pytest.mark.asyncio
async def test_workflow_availability_is_false_for_hidden_files(pub_media):
    out_dir, _, global_store, _ = pub_media
    target = out_dir / "secret.png"
    _png(target)
    _hide(global_store, out_dir, target.name)
    response = await media.api_workflow_availability(
        _query(path=target.name, source="output"))
    assert response.status == 200
    assert json.loads(response.body) == {"available": False}


@pytest.mark.asyncio
async def test_image_metadata_of_hidden_file_is_not_found(pub_media):
    out_dir, _, global_store, _ = pub_media
    target = out_dir / "secret.png"
    _png(target)
    _hide(global_store, out_dir, target.name)
    response = await media.api_image_metadata(_query(path=target.name, source="output"))
    assert response.status == 404


@pytest.mark.asyncio
async def test_thumbnail_by_filename_of_hidden_file_is_not_found(pub_media):
    out_dir, _, global_store, _ = pub_media
    target = out_dir / "secret.png"
    _png(target)
    _hide(global_store, out_dir, target.name)
    response = await media.api_get_thumbnail(
        _query(filename=target.name, subfolder="", source="output"))
    assert response.status == 404


@pytest.mark.asyncio
async def test_thumbnail_by_prompt_id_of_hidden_file_is_not_found(pub_media):
    out_dir, _, global_store, prompt_queue = pub_media
    target = out_dir / "secret.png"
    _png(target)
    _hide(global_store, out_dir, target.name)
    prompt_queue.history["p1"] = {"outputs": {"7": {"images": [
        {"filename": target.name, "subfolder": "", "type": "output"}]}}}
    response = await media.api_get_thumbnail(_query(prompt_id="p1"))
    assert response.status == 404


@pytest.mark.asyncio
async def test_preview_of_hidden_file_is_not_found(pub_media):
    out_dir, _, global_store, _ = pub_media
    target = out_dir / "secret.png"
    _png(target)
    _hide(global_store, out_dir, target.name)
    response = await media.api_get_preview(
        _query(filename=target.name, subfolder="", type="output"))
    assert response.status == 404


@pytest.mark.asyncio
async def test_playable_video_of_hidden_file_is_not_found(pub_media):
    out_dir, _, global_store, _ = pub_media
    target = out_dir / "secret.mp4"
    target.write_bytes(b"\x00\x00\x00\x18ftypmp42")
    _hide(global_store, out_dir, target.name)
    response = await media.api_get_playable_video(
        _query(filename=target.name, subfolder="", type="output"))
    assert response.status == 404


@pytest.mark.asyncio
async def test_dimension_and_duration_batches_omit_hidden_files(pub_media):
    out_dir, _, global_store, _ = pub_media
    open_file = out_dir / "open.png"
    hidden_file = out_dir / "secret.png"
    _png(open_file)
    _png(hidden_file)
    _hide(global_store, out_dir, hidden_file.name)

    async def body():
        return {"source": "output", "paths": [open_file.name, hidden_file.name]}

    response = await media.api_file_dimensions(SimpleNamespace(json=body))
    assert response.status == 200
    dims = json.loads(response.body)["dimensions"]
    assert open_file.name in dims and hidden_file.name not in dims

    async def durations_body():
        return {"source": "output", "paths": [open_file.name, hidden_file.name]}

    response = await media.api_video_durations(SimpleNamespace(json=durations_body))
    assert response.status == 200
    assert hidden_file.name not in json.loads(response.body)["durations"]


def test_hidden_paths_skip_other_drives(pub_media, monkeypatch):
    monkeypatch.setattr(scope.os.path, 'commonpath', lambda paths: (_ for _ in ()).throw(ValueError('drives')))
    assert scope.hidden_file_paths(['/other/item.png'], {'id': 'viewer'}) == set()


@pytest.mark.asyncio
@pytest.mark.parametrize('route', ['api_get_thumbnail', 'api_get_preview'])
async def test_gated_media_is_private(pub_media, monkeypatch, route):
    out_dir, _, _, _ = pub_media
    _png(out_dir / 'open.png')
    monkeypatch.setattr(mobile_auth, 'is_enabled', lambda: True)
    monkeypatch.setattr(media, 'web', SimpleNamespace(
        Response=lambda *a, **k: SimpleNamespace(status=k.get('status', 200), headers=k.get('headers', {})),
        FileResponse=lambda path, headers=None: SimpleNamespace(status=200, headers=headers or {})))
    response = await getattr(media, route)(_query(filename='open.png', path='open.png', source='output', cb='1'))
    assert response.status == 200
    assert response.headers['Cache-Control'] == 'private, no-store'
