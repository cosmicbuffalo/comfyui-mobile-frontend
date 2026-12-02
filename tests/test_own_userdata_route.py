"""The app's own per-account files read without a 404 before they exist.

Stock `/userdata` answers an unwritten file with a 404, which the browser logs
as a console error; a new account has written none of the app's files, so each
boot logged one per file. This route reads the same files and says "not saved
yet" with a 204.
"""
import asyncio
import json
import os
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_routes_workflows as routes


class FakeWeb:
    @staticmethod
    def json_response(data, status=200):
        return SimpleNamespace(status=status, body=json.dumps(data).encode(), headers={})

    @staticmethod
    def Response(status=200, body=b'', content_type=None, headers=None):
        return SimpleNamespace(status=status, body=body, content_type=content_type,
                               headers=headers or {})


@pytest.fixture
def users(tmp_path, monkeypatch):
    roots = {'u1': tmp_path / 'u1', 'u2': tmp_path / 'u2'}
    for root in roots.values():
        (root / 'mobile').mkdir(parents=True)
    state = SimpleNamespace(user='u1')

    def filepath(request, file, type='userdata', create_dir=True):
        root = str(roots[state.user])
        path = os.path.abspath(os.path.join(root, file))
        return path if os.path.commonpath((root, path)) == root else None

    monkeypatch.setattr(routes, 'web', FakeWeb)
    monkeypatch.setattr(routes.server, 'PromptServer', SimpleNamespace(
        instance=SimpleNamespace(user_manager=SimpleNamespace(
            get_request_user_filepath=filepath))))
    monkeypatch.setattr(mobile_auth, 'viewer_unresolved', lambda user=None: False)
    return SimpleNamespace(roots=roots, state=state)


def read(name):
    request = SimpleNamespace(rel_url=SimpleNamespace(query={'name': name}))
    return asyncio.run(routes.api_get_own_userdata(request))


def test_a_file_not_saved_yet_is_a_204_not_a_404(users):
    response = read('workflow_favorites.json')
    assert response.status == 204
    assert response.headers.get('Cache-Control') == 'no-store'


def test_a_saved_file_comes_back_as_written(users):
    (users.roots['u1'] / 'mobile' / 'account_prefs.json').write_text('{"locale": "ja"}')
    response = read('account_prefs.json')
    assert response.status == 200
    assert json.loads(response.body) == {'locale': 'ja'}


def test_each_account_reads_its_own(users):
    (users.roots['u2'] / 'mobile' / 'workflow_lineages.json').write_text('{"v": 2}')
    assert read('workflow_lineages.json').status == 204
    users.state.user = 'u2'
    assert read('workflow_lineages.json').status == 200


def test_only_the_apps_own_files_are_served(users):
    (users.roots['u1'] / 'secrets.json').write_text('{}')
    for name in ('../secrets.json', 'secrets.json', '', 'workflows/a.json'):
        assert read(name).status == 400


def test_an_unresolved_viewer_is_refused(users, monkeypatch):
    monkeypatch.setattr(mobile_auth, 'viewer_unresolved', lambda user=None: True)
    assert read('account_prefs.json').status == 403
