"""The file listing and the write paths must answer to ownership.

`/mobile/api/files` walks the tree off disk, so without these checks it hands
every signed-in account the whole thing -- names, sizes and folder structure --
while the endpoints serving the bytes refuse them. And the write paths validated
only path traversal, so one account could delete or move another's outputs.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import mobile_auth
import mobile_files_scope as _scope
import mobile_routes_files as routes


class FakeAuth:
    """Stands in for the auth node: `mine/` is the viewer's, `theirs/` is not."""

    def __init__(self, enabled=True):
        self.enabled = enabled

    def is_enabled(self):
        return self.enabled

    def _owned(self, path):
        return '/theirs' not in path.replace(os.sep, '/')

    def filter_files(self, paths, user=None):
        return [p for p in paths if self._owned(p)]

    def filter_asset_files(self, paths, tree, user=None):
        return self.filter_files(paths, user=user)

    def can_modify_file(self, path, user=None):
        return self._owned(path)

    def can_read_file(self, path, user=None):
        return self._owned(path)

    def badge_for_file(self, path, user=None):
        return {'owned': self._owned(path), 'globe': False, 'avatarUserId': None}

    def virtually_deleted_paths(self, paths, user=None):
        return []

    def folder_badges(self, paths, tree='output', user=None):
        return {
            p: {'visible': not p.startswith('theirs'), 'owned': not p.startswith('theirs'),
                'globe': False, 'avatarUserId': None}
            for p in paths
        }

    def current_user(self):
        return {'id': 'viewer', 'roles': ['user']}


@pytest.fixture
def fake_auth(monkeypatch):
    _scope.VIEWER_FOLDER_STATS.clear()
    auth = FakeAuth()
    for name in ('is_enabled', 'filter_files', 'filter_asset_files', 'can_modify_file', 'can_read_file',
                 'badge_for_file', 'virtually_deleted_paths', 'folder_badges',
                 'current_user'):
        monkeypatch.setattr(mobile_auth, name, getattr(auth, name))
    return auth


def _listing():
    return [
        {'path': 'mine/a.png', 'type': 'file'},
        {'path': 'theirs/b.png', 'type': 'file'},
        {'path': 'mine', 'type': 'dir'},
        {'path': 'theirs', 'type': 'dir'},
    ]


def test_listing_drops_foreign_files_and_folders(fake_auth):
    kept = _scope._filter_by_ownership(_listing(), 'output', '/out', None, True)
    assert [r['path'] for r in kept] == ['mine/a.png', 'mine']


def test_listing_untouched_when_auth_is_absent(fake_auth):
    fake_auth.enabled = False
    kept = _scope._filter_by_ownership(_listing(), 'output', '/out', None, True)
    assert len(kept) == 4, 'a single-user install must list exactly what it did before'


def test_kept_files_carry_their_badge(fake_auth):
    kept = _scope._filter_by_ownership(_listing(), 'output', '/out', None, True)
    mine = next(r for r in kept if r['path'] == 'mine/a.png')
    assert mine['ownership']['owned'] is True


def test_write_check_follows_ownership(fake_auth, tmp_path):
    mine = tmp_path / 'mine.png'
    mine.write_bytes(b'x')
    theirs = tmp_path / 'theirs.png'
    theirs.write_bytes(b'x')
    assert _scope.may_modify(str(mine)) is True
    assert _scope.may_modify(str(theirs)) is False


def test_a_folder_is_writable_only_if_all_of_it_is(fake_auth, tmp_path):
    folder = tmp_path / 'batch'
    folder.mkdir()
    (folder / 'mine.png').write_bytes(b'x')
    assert _scope.may_modify(str(folder)) is True
    # One foreign file is enough to refuse the whole delete rather than
    # half-apply it.
    (folder / 'theirs.png').write_bytes(b'x')
    assert _scope.may_modify(str(folder)) is False


def test_write_check_is_a_no_op_without_the_auth_node(fake_auth, tmp_path):
    fake_auth.enabled = False
    theirs = tmp_path / 'theirs.png'
    theirs.write_bytes(b'x')
    assert _scope.may_modify(str(theirs)) is True


def test_unassigned_folders_pass_through_for_an_ordinary_account(fake_auth, tmp_path, monkeypatch):
    adhoc = tmp_path / 'ad-hoc'
    adhoc.mkdir()
    (adhoc / 'mine.png').write_bytes(b'x')
    (tmp_path / 'their-runs').mkdir()
    (tmp_path / 'their-runs' / 'theirs.png').write_bytes(b'x')
    monkeypatch.setattr(mobile_auth, 'folder_badges', lambda paths, tree='output', user=None: {})
    listing = [{'path': 'ad-hoc', 'type': 'dir'}, {'path': 'their-runs', 'type': 'dir'}]
    kept = _scope._filter_by_ownership(listing, 'output', str(tmp_path),
                                       {'id': 'v', 'roles': ['user']}, True)
    assert [r['path'] for r in kept] == ['ad-hoc'], (
        'an ordinary account keeps ad-hoc folders navigable, but not one holding '
        'only files it is refused')


def test_an_isolated_account_loses_folders_holding_nothing_it_may_see(fake_auth, tmp_path, monkeypatch):
    theirs = tmp_path / 'theirs-folder'
    theirs.mkdir()
    (theirs / 'theirs.png').write_bytes(b'x')
    mine = tmp_path / 'mine-folder'
    mine.mkdir()
    (mine / 'mine.png').write_bytes(b'x')
    monkeypatch.setattr(mobile_auth, 'folder_badges', lambda paths, tree='output', user=None: {})
    listing = [{'path': 'theirs-folder', 'type': 'dir'}, {'path': 'mine-folder', 'type': 'dir'}]
    kept = _scope._filter_by_ownership(listing, 'output', str(tmp_path),
                                       {'id': 'v', 'roles': ['isolated']}, True)
    assert [r['path'] for r in kept] == ['mine-folder'], (
        'isolated means the name of a folder it can see nothing in stays hidden')


@pytest.mark.parametrize('source', ['input', 'temp'])
def test_ownership_badges_do_not_grant_visibility(fake_auth, monkeypatch, source):
    monkeypatch.setattr(mobile_auth, 'badge_for_file', lambda *a, **kw: None)
    listing = [{'path': 'mine.png', 'type': 'file'}, {'path': 'theirs.png', 'type': 'file'}]
    kept = _scope._filter_by_ownership(listing, source, '/files',
                                        {'id': 'v', 'roles': ['user']}, True)
    assert [r['path'] for r in kept] == ['mine.png']


def test_a_newly_made_empty_folder_does_not_vanish_from_its_creator(fake_auth, tmp_path, monkeypatch):
    # Making a folder assigns it to its maker, so its badge -- not "holds
    # nothing I can see" -- decides, and it does not vanish the instant it is
    # made. An empty folder nobody owns is listed only where unowned content
    # is visible, which for outputs is admins.
    (tmp_path / 'Picks').mkdir()
    (tmp_path / 'Stray').mkdir()
    monkeypatch.setattr(mobile_auth, 'folder_badges', lambda paths, tree='output', user=None: {
        p: {'visible': True, 'owned': True, 'globe': False, 'avatarUserId': None}
        for p in paths if p == 'Picks'})
    listing = [{'path': 'Picks', 'type': 'dir'}, {'path': 'Stray', 'type': 'dir'}]
    kept = _scope._filter_by_ownership(listing, 'output', str(tmp_path),
                                       {'id': 'v', 'roles': ['isolated']}, True)
    assert [r['path'] for r in kept] == ['Picks']


def test_admins_get_the_unowned_legacy_badge_so_claiming_stays_reachable(
        fake_auth, monkeypatch):
    """multiuser's badge_for_file answers a truthy no-mark dict
    ({globe: False, owned: False, avatarUserId: None}) for unowned legacy
    files, and the listing attaches any truthy badge — this is the entry
    point for the admin publish-claims-the-catalogue flow, so pin it."""
    unowned = {'globe': False, 'owned': False, 'avatarUserId': None}
    monkeypatch.setattr(mobile_auth, 'badge_for_file',
                        lambda path, user=None: dict(unowned))
    monkeypatch.setattr(mobile_auth, 'filter_files',
                        lambda paths, user=None: list(paths))
    admin = {'id': 'root', 'roles': ['admin']}
    kept = _scope._filter_by_ownership(
        [{'path': 'legacy/old.png', 'type': 'file'}],
        'output', '/out', admin, True)
    assert kept[0]['ownership'] == unowned


@pytest.mark.asyncio
@pytest.mark.parametrize('readable', [False, True])
async def test_move_never_replaces_a_foreign_destination(fake_auth, tmp_path, monkeypatch, readable):
    import json
    from types import SimpleNamespace
    monkeypatch.setattr(routes, 'web', SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=json.dumps(body).encode())))
    (tmp_path / 'mine').mkdir()
    (tmp_path / 'mine/item.png').write_bytes(b'mine')
    victim = tmp_path / 'item.png'
    victim.write_bytes(b'foreign')
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(tmp_path))
    monkeypatch.setattr(routes, '_viewer_file_state_path', lambda viewer: str(tmp_path / 'state.json'))
    monkeypatch.setattr(mobile_auth, 'can_modify_file', lambda path, user=None: path != str(victim))
    monkeypatch.setattr(mobile_auth, 'owns_file', lambda path, user=None: path != str(victim))
    monkeypatch.setattr(mobile_auth, 'can_read_file', lambda path, user=None: readable or path != str(victim))
    async def body():
        return {'sources': ['mine/item.png'], 'destination': '',
                'resolutions': {'mine/item.png': 'overwrite'}}
    response = await routes.api_move_files(SimpleNamespace(json=body))
    assert victim.read_bytes() == b'foreign'
    if readable:
        # Only the owner replaces a file: the moved file takes a new name.
        assert response.status == 200
        assert (tmp_path / 'item_1.png').read_bytes() == b'mine'
        assert not (tmp_path / 'mine/item.png').exists()
    else:
        assert response.status == 403
        assert json.loads(response.body) == {'error': 'Access denied'}
        assert (tmp_path / 'mine/item.png').read_bytes() == b'mine'
        assert list(tmp_path.glob('item*.png')) == [victim]


@pytest.mark.asyncio
async def test_rename_disk_work_runs_off_loop(fake_auth, tmp_path, monkeypatch):
    import threading
    from types import SimpleNamespace
    (tmp_path / 'mine.png').write_bytes(b'mine')
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(tmp_path))
    monkeypatch.setattr(routes, '_viewer_file_state_path', lambda viewer: str(tmp_path / 'state.json'))
    seen = []
    original = routes._rename_no_replace
    def rename(*args):
        seen.append(threading.current_thread())
        return original(*args)
    monkeypatch.setattr(routes, '_rename_no_replace', rename)
    async def body():
        return {'path': 'mine.png', 'newName': 'renamed.png'}
    await routes.api_rename_file(SimpleNamespace(json=body))
    assert seen and threading.current_thread() not in seen
    assert (tmp_path / 'renamed.png').read_bytes() == b'mine'
    assert not (tmp_path / 'mine.png').exists()


@pytest.mark.asyncio
async def test_rename_keeps_a_file_that_appears_at_the_new_name(fake_auth, tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    monkeypatch.setattr(routes, 'web', SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=json.dumps(body).encode())))
    (tmp_path / 'mine.png').write_bytes(b'mine')
    late = tmp_path / 'renamed.png'
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(tmp_path))
    monkeypatch.setattr(routes, '_viewer_file_state_path', lambda viewer: str(tmp_path / 'state.json'))
    original = routes._rename_no_replace
    def rename(*args):
        late.write_bytes(b'late')
        return original(*args)
    monkeypatch.setattr(routes, '_rename_no_replace', rename)
    async def body():
        return {'path': 'mine.png', 'newName': 'renamed.png'}
    response = await routes.api_rename_file(SimpleNamespace(json=body))
    assert response.status == 409
    assert late.read_bytes() == b'late'
    assert (tmp_path / 'mine.png').read_bytes() == b'mine'


def test_rename_no_replace_renames_a_folder(tmp_path):
    (tmp_path / 'a').mkdir()
    (tmp_path / 'a/x.png').write_bytes(b'x')
    routes._rename_no_replace(str(tmp_path / 'a'), str(tmp_path / 'b'))
    assert (tmp_path / 'b/x.png').read_bytes() == b'x'


@pytest.mark.asyncio
async def test_a_case_only_rename_is_not_a_clash_with_itself(fake_auth, tmp_path, monkeypatch):
    """On a volume that folds case (Windows, default macOS) photo.png "exists"
    when renaming Photo.png to it, because it is the same file."""
    import json
    from types import SimpleNamespace
    monkeypatch.setattr(routes, 'web', SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=json.dumps(body).encode())))
    (tmp_path / 'Photo.png').write_bytes(b'mine')
    folds_case = (tmp_path / 'photo.png').exists()
    if not folds_case:
        # Same file under the other spelling, as a case-folding volume sees it.
        os.link(tmp_path / 'Photo.png', tmp_path / 'photo.png')
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(tmp_path))
    monkeypatch.setattr(routes, '_viewer_file_state_path', lambda viewer: str(tmp_path / 'state.json'))
    renamed = []
    real_rename = os.rename
    monkeypatch.setattr(routes.os, 'rename', lambda a, b: renamed.append((a, b)) or real_rename(a, b))

    async def body():
        return {'path': 'Photo.png', 'newName': 'photo.png'}
    response = await routes.api_rename_file(SimpleNamespace(json=body))

    assert response.status == 200
    assert renamed == [(str(tmp_path / 'Photo.png'), str(tmp_path / 'photo.png'))]
    if folds_case:
        assert 'photo.png' in os.listdir(tmp_path)


@pytest.mark.asyncio
async def test_a_different_file_at_a_case_variant_name_is_still_a_clash(fake_auth, tmp_path, monkeypatch):
    import json
    from types import SimpleNamespace
    monkeypatch.setattr(routes, 'web', SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=json.dumps(body).encode())))
    (tmp_path / 'Photo.png').write_bytes(b'mine')
    if (tmp_path / 'photo.png').exists():
        pytest.skip('this volume folds case; a second file cannot exist')
    (tmp_path / 'photo.png').write_bytes(b'other')
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(tmp_path))

    async def body():
        return {'path': 'Photo.png', 'newName': 'photo.png'}
    response = await routes.api_rename_file(SimpleNamespace(json=body))

    assert response.status == 409
    assert (tmp_path / 'photo.png').read_bytes() == b'other'
