"""Routes answer without the server's folder layout: no model folder paths in
the model list, and no exception text in error responses."""
import asyncio
import json
import re
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import folder_paths
import pytest

import mobile_auth
import mobile_routes_models as routes
import model_metadata

REPO = Path(__file__).resolve().parent.parent


@pytest.fixture
def two_roots(tmp_path, monkeypatch):
    """The same relative path in two lora folders, plus a file outside both."""
    roots = [tmp_path / "first", tmp_path / "second"]
    for root in roots:
        (root / "style").mkdir(parents=True)
        (root / "style" / "same.safetensors").write_bytes(b"weights")
        (root / "style" / "same.png").write_bytes(root.name.encode())
    (tmp_path / "outside.png").write_bytes(b"outside")
    monkeypatch.setattr(folder_paths, "get_folder_paths",
                        lambda key: [str(r) for r in roots] if key == "loras" else [])
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    monkeypatch.setattr(mobile_auth, "current_user", lambda: None)
    monkeypatch.setattr(routes, "web", SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=body),
        Response=lambda status=200, **kw: SimpleNamespace(status=status, headers={}),
        FileResponse=lambda path: SimpleNamespace(status=200, path=path, headers={})))
    model_metadata.invalidate_list_cache()
    return tmp_path


def _list():
    return asyncio.run(routes.api_models_list(
        SimpleNamespace(match_info={"prefix": "loras"}, query={}))).body


def _preview(**query):
    return asyncio.run(routes.api_models_preview(SimpleNamespace(query=query)))


def test_the_model_list_names_files_as_the_dropdowns_do(two_roots):
    body = _list()
    assert [item["file_path"] for item in body["items"]] == ["style/same.safetensors"] * 2
    assert str(two_roots) not in json.dumps(body)


def test_each_preview_url_serves_its_own_folders_file(two_roots):
    served = set()
    for item in _list()["items"]:
        query = {k: v[0] for k, v in parse_qs(urlsplit(item["preview_url"]).query).items()}
        assert query["path"] == "loras/style/same.png"
        response = _preview(**query)
        assert response.status == 200
        served.add(Path(response.path).read_bytes())
    assert served == {b"first", b"second"}


def test_a_full_path_from_lora_manager_is_still_served(two_roots):
    assert _preview(path=str(two_roots / "first/style/same.png")).status == 200


@pytest.mark.parametrize("query,status", [
    ({"path": "loras/../outside.png"}, 403),
    ({"path": "loras/style/same.png", "root": "9"}, 404),
    ({"path": "loras/style/same.png", "root": "-1"}, 404),
    ({"path": "custom_nodes/x.png"}, 404),
    ({"path": "loras"}, 404),
    ({"path": "loras/style/same.safetensors"}, 403),
])
def test_a_reference_reaches_only_previews_in_a_model_folder(two_roots, query, status):
    assert _preview(**query).status == status


def test_no_route_answers_500_with_exception_text():
    offenders = [
        f"{path.name}: {match.group(0)}"
        for path in REPO.glob("mobile_*.py")
        for match in re.finditer(r'"error": str\(\w+\)\}, status=500', path.read_text(encoding="utf-8"))
    ]
    assert offenders == []
