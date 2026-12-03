"""Hidden files stay off stock ComfyUI's surfaces until Show Hidden is on.

The stock frontend lists inputs from `/internal/files` and in node dropdowns
from `/object_info`, outputs from `/jobs` and `/history`, and fetches both
through `/view`. None of those know about hidden marks, so the main-app middleware withholds hidden files from them
unless the request carries the Show Hidden cookie.
"""
import asyncio
import json
import sys
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common as common
import mobile_file_state as state
import mobile_stock_hidden as stock
import mobile_viewer_scope as scope


@pytest.fixture
def trees(tmp_path, monkeypatch):
    dirs = {source: tmp_path / source for source in common.ASSET_SOURCES}
    for source, path in dirs.items():
        path.mkdir()
        (path / "open.png").write_bytes(b"open " + source.encode())
        (path / "secret.png").write_bytes(b"secret " + source.encode())
    monkeypatch.setattr(stock, "source_base_dir", lambda source: str(dirs[source]))
    monkeypatch.setattr(common, "source_base_dir", lambda source: str(dirs[source]))
    store = str(tmp_path / "file_state.json")
    monkeypatch.setattr(common, "FILE_STATE_CACHE_PATH", store)
    monkeypatch.setattr(scope, "viewer_file_state_path", lambda viewer=None: store)
    scope.reset_hidden_view_cache()
    monkeypatch.setattr(stock, "web", SimpleNamespace(
        Response=lambda status: SimpleNamespace(status=status)))
    for source in ("input", "output"):
        assert state.set_state(store, source, "hidden", str(dirs[source]), "secret.png", True)
    return dirs


def _request(path, method="GET", cookie=None, referer=None, **query):
    headers = {"Referer": referer} if referer else {}
    cookies = {stock.SHOW_HIDDEN_COOKIE: cookie} if cookie else {}
    return SimpleNamespace(method=method, path=path, query=query,
                           headers=headers, cookies=cookies)


def _call(request, payload=None):
    async def handler(_request):
        if payload is None:
            return SimpleNamespace(status=200, body=b"FILE")
        return SimpleNamespace(status=200, body=json.dumps(payload).encode())

    response = asyncio.run(stock.stock_hidden_middleware(request, handler))
    if payload is None:
        return response.status
    return json.loads(response.body)


def _image(name, source="output"):
    return {"filename": name, "subfolder": "", "type": source}


def test_view_refuses_a_hidden_file_and_serves_the_rest(trees):
    assert _call(_request("/view", filename="secret.png", type="input")) == 404
    assert _call(_request("/api/view", filename="secret.png")) == 404
    assert _call(_request("/view", filename="open.png", type="input")) == 200


def test_view_refuses_a_hidden_file_under_the_other_spellings_core_accepts(trees):
    # Core reads the folder from a suffix on the name, ahead of `type`.
    assert _call(_request("/view", filename="secret.png [input]")) == 404
    assert _call(_request("/view", filename="secret.png [input]", type="temp")) == 404
    assert _call(_request("/view", filename="secret.png [temp]", type="input")) == 200
    # Core keeps only the last part of the name.
    assert _call(_request("/view", filename="nowhere/secret.png", type="input")) == 404
    assert _call(_request("/view", filename="nowhere/open.png", type="input")) == 200
    # A route that reads the name as written is still covered.
    (trees["input"] / "sub").mkdir()
    (trees["input"] / "sub" / "open.png").write_bytes(b"secret input")
    assert state.set_state(common.FILE_STATE_CACHE_PATH, "input", "hidden",
                           str(trees["input"]), "sub/open.png", True)
    scope.reset_hidden_view_cache()
    assert _call(_request("/mtb/view", filename="sub/open.png", type="input")) == 404


def test_the_cookie_shows_hidden_files(trees):
    assert _call(_request("/view", cookie="1", filename="secret.png")) == 200
    listing = ["secret.png [input]", "open.png [input]"]
    assert _call(_request("/internal/files/input", cookie="1"), listing) == listing


def test_the_cookie_counts_only_for_a_viewer_who_may_manage_hidden(trees, monkeypatch):
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: False)
    assert _call(_request("/view", cookie="1", filename="secret.png")) == 404


def test_the_app_own_requests_are_left_alone(trees):
    referer = "http://host:8188/mobile/"
    assert _call(_request("/view", referer=referer, filename="secret.png")) == 200
    history = {"p": {"outputs": {"9": {"images": [_image("secret.png")]}}}}
    assert _call(_request("/api/history", referer=referer), history) == history


def test_input_listing_drops_hidden_names(trees):
    listing = ["secret.png [input]", "open.png [input]"]
    assert _call(_request("/internal/files/input"), listing) == ["open.png [input]"]
    # The mark is on the input copy; the temp file of the same name is not hidden.
    temp = ["secret.png [temp]"]
    assert _call(_request("/internal/files/temp"), temp) == temp


def test_history_drops_hidden_outputs(trees):
    history = {"p": {
        "prompt": [0, "p", {}, {}, []],
        "outputs": {"9": {"images": [_image("secret.png"), _image("open.png")]}},
    }}
    filtered = _call(_request("/history"), history)
    assert filtered["p"]["outputs"] == {"9": {"images": [_image("open.png")]}}
    assert filtered["p"]["prompt"] == history["p"]["prompt"]


def test_a_job_with_a_hidden_output_is_rebuilt_from_what_is_left(trees, monkeypatch):
    import server

    outputs = {"9": {"images": [_image("secret.png"), _image("open.png")]}}
    monkeypatch.setattr(server.PromptServer, "instance", SimpleNamespace(
        prompt_queue=SimpleNamespace(
            get_history=lambda prompt_id=None: {prompt_id: {"outputs": outputs}})),
        raising=False)

    def normalize_history_item(prompt_id, item, include_outputs=False):
        items = [image for node in item["outputs"].values() for image in node["images"]]
        return {"id": prompt_id, "outputs_count": len(items), "preview_output": items[0]}

    monkeypatch.setitem(sys.modules, "comfy_execution", SimpleNamespace())
    monkeypatch.setitem(sys.modules, "comfy_execution.jobs",
                        SimpleNamespace(normalize_history_item=normalize_history_item))

    jobs = {"jobs": [
        {"id": "a", "outputs_count": 2, "preview_output": _image("secret.png")},
        {"id": "b", "outputs_count": 1, "preview_output": _image("open.png")},
    ]}
    filtered = _call(_request("/api/jobs"), jobs)
    assert filtered["jobs"] == [
        {"id": "a", "outputs_count": 1, "preview_output": _image("open.png")},
        {"id": "b", "outputs_count": 1, "preview_output": _image("open.png")},
    ]


def test_view_urls_handed_out_by_another_node_are_dropped(trees):
    listing = {"result": {
        "secret.png": "/mtb/view?filename=secret.png&width=512&type=input&subfolder=",
        "open.png": "/mtb/view?filename=open.png&width=512&type=input&subfolder=",
    }}
    filtered = _call(_request("/mtb/actions", method="POST"), listing)
    assert list(filtered["result"]) == ["open.png"]
    assert _call(_request("/mtb/view", filename="secret.png", type="input")) == 404


def test_other_routes_are_not_touched(trees):
    body = {"images": [_image("secret.png")]}
    assert _call(_request("/prompt", method="POST"), body) == body
    assert _call(_request("/models"), body) == body


def _defs(*options):
    return {
        "LoadImage": {"input": {"required": {"image": [list(options), {"image_upload": True}]}}},
        "Picker": {"input": {
            "required": {"count": ["INT", {"default": 1}]},
            "optional": {"file": ["COMBO", {"options": list(options)}]},
        }},
    }


def test_node_dropdowns_leave_out_hidden_files(trees):
    (trees["input"] / "sub").mkdir()
    (trees["input"] / "sub" / "kept.png").write_bytes(b"kept")
    options = ["open.png", "secret.png", "secret.png [input]", "./secret.png", "sub/kept.png",
               "secret.png [output]", "secret.png [temp]", "not a file", 3]
    kept = ["open.png", "sub/kept.png", "secret.png [temp]", "not a file", 3]
    assert _call(_request("/object_info"), _defs(*options)) == _defs(*kept)
    assert _call(_request("/api/object_info/LoadImage"), _defs(*options)) == _defs(*kept)


def test_node_dropdowns_show_hidden_files_with_the_cookie(trees):
    defs = _defs("open.png", "secret.png")
    assert _call(_request("/object_info", cookie="1"), defs) == defs


def test_the_app_gets_every_option_with_the_hidden_ones_named(trees):
    referer = "http://host:8188/mobile/"
    defs = {
        "LoadImage": {"input": {"required": {"image": [["open.png", "secret.png"], {"image_upload": True}]}}},
        "Bare": {"input": {"required": {"file": [["secret.png", "open.png"]], "mode": [["a", "b"]]}}},
    }
    for cookie in (None, "1"):
        marked = _call(_request("/object_info", referer=referer, cookie=cookie), defs)
        assert marked["LoadImage"]["input"]["required"]["image"] == [
            ["open.png", "secret.png"], {"image_upload": True, "mobile_hidden_options": ["secret.png"]}]
        assert marked["Bare"]["input"]["required"] == {
            "file": [["secret.png", "open.png"], {"mobile_hidden_options": ["secret.png"]}],
            "mode": [["a", "b"]],
        }
