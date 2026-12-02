import asyncio
from types import SimpleNamespace

import pytest

import mobile_static


class _Redirect(Exception):
    def __init__(self, location):
        self.location = location


@pytest.fixture(autouse=True)
def web(monkeypatch):
    monkeypatch.setattr(mobile_static, '_mobile_telemetry', None)
    monkeypatch.setattr(mobile_static, 'web', SimpleNamespace(
        Response=lambda status=200, text='': SimpleNamespace(status=status, page=False),
        FileResponse=lambda path: SimpleNamespace(status=200, page=True, headers={}),
        HTTPTemporaryRedirect=_Redirect,
    ))


def serve(path, query='', *, raw_query=None):
    request = SimpleNamespace(
        path=path, query_string=query, headers={},
        rel_url=SimpleNamespace(raw_path=path, raw_query_string=query if raw_query is None else raw_query),
    )
    return asyncio.run(mobile_static.serve_index(request))


def test_a_file_a_pack_script_names_relative_to_the_page_goes_to_the_root():
    with pytest.raises(_Redirect) as redirect:
        serve('/mobile/pack_async/lib.min.js', 'v=2')
    assert redirect.value.location == '/pack_async/lib.min.js?v=2'


@pytest.mark.parametrize(('path', 'location'), [
    ('/mobile/lib/x.js', '/lib/x.js'),
    ('/mobile//host/x.js', '/host/x.js'),
    (r'/mobile/\/lib/x.js', '/lib/x.js'),
])
def test_asset_fallback_redirect_is_root_relative(path, location):
    with pytest.raises(_Redirect) as redirect:
        serve(path)
    assert redirect.value.location == location


def test_asset_fallback_redirect_keeps_the_encoded_query():
    with pytest.raises(_Redirect) as redirect:
        serve('/mobile/lib/x.js', 'v=one#two&v=three', raw_query='v=one%23two&v=three')
    assert redirect.value.location == '/lib/x.js?v=one%23two&v=three'


@pytest.mark.parametrize('path', ['/mobile/', '/mobile/queue', '/mobile/index.html', '/mobile/multiuser/files/a.b/notes.txt'])
def test_app_pages_still_get_the_app(path):
    assert serve(path).page


def test_an_unknown_api_path_is_still_not_found():
    assert serve('/mobile/api/nope.json').status == 404


@pytest.mark.parametrize(('path', 'location'), [
    ('/mobile/view', '/view?filename=a.png&type=output'),
    ('/mobile/api/view', '/api/view?filename=a.png&type=output'),
])
def test_a_page_relative_stock_media_url_goes_to_the_stock_route(path, location):
    with pytest.raises(_Redirect) as redirect:
        serve(path, 'filename=a.png&type=output')
    assert redirect.value.location == location


def test_other_extensionless_paths_are_not_redirected_as_media():
    assert serve('/mobile/viewer').page
    assert serve('/mobile/api/viewer').status == 404
