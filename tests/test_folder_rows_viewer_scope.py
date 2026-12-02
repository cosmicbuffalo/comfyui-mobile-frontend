"""A folder row describes only what its viewer may see, or is not listed.

`/mobile/api/files` filters files one by one, but its folder rows used to come
straight off disk: a folder nobody is assigned passed through with the count,
bytes and dates of every file in it, so an ordinary account was shown the name
and size of another account's ad-hoc output folder while every file in it was
refused. These tests stand a real tree up and ask the routes the client asks.
"""
import asyncio
import json
import os
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common as common
import mobile_files_scope as _scope
import mobile_routes_files as routes
import mobile_viewer_scope as scope

ALICE = {'id': 'alice', 'roles': ['user']}
BOB = {'id': 'bob', 'roles': ['user']}
ISOLATED = {'id': 'alice', 'roles': ['isolated']}
ADMIN = {'id': 'root', 'roles': ['admin']}


class Accounts:
    """A file's owner is its name's prefix: `alice-`, `bob-`, `pub-` (bob's,
    published) or anything else (unowned). Folder assignments are explicit."""

    def __init__(self):
        self.viewer = ALICE
        self.assigned = {}          # (tree, rel) -> (owner, published)
        self.filter_calls = 0

    @staticmethod
    def _owner(path):
        name = os.path.basename(path)
        for prefix, owner in (('alice-', 'alice'), ('bob-', 'bob'), ('pub-', 'bob')):
            if name.startswith(prefix):
                return owner
        return None

    def _readable(self, path, user):
        if 'admin' in (user or {}).get('roles', []):
            return True
        owner = self._owner(path)
        if owner is None:
            return False            # unowned outputs are admin-only
        if owner == (user or {}).get('id'):
            return True
        return (os.path.basename(path).startswith('pub-')
                and 'isolated' not in (user or {}).get('roles', []))

    def is_enabled(self):
        return True

    def current_user(self):
        return self.viewer

    def can_manage_hidden(self, user=None):
        return 'admin' in (user or {}).get('roles', [])

    def filter_files(self, paths, user=None):
        self.filter_calls += 1
        return [p for p in paths if self._readable(p, user)]

    def filter_asset_files(self, paths, tree, user=None):
        return self.filter_files(paths, user=user)

    def can_read_file(self, path, user=None):
        return self._readable(path, user)

    def badge_for_file(self, path, user=None):
        owner = self._owner(path)
        if owner is None:
            return None
        return {'owned': owner == (user or {}).get('id'),
                'globe': os.path.basename(path).startswith('pub-'),
                'avatarUserId': owner}

    def virtually_deleted_paths(self, paths, user=None):
        return []

    def folder_badges(self, paths, tree='output', user=None):
        out = {}
        for rel in paths:
            probe = rel
            while probe:
                row = self.assigned.get((tree, probe))
                if row:
                    owner, published = row
                    owned = owner == (user or {}).get('id')
                    out[rel] = {'visible': owned or published
                                or 'admin' in (user or {}).get('roles', []),
                                'owned': owned, 'globe': published,
                                'avatarUserId': None if owned else owner}
                    break
                probe = probe.rsplit('/', 1)[0] if '/' in probe else ''
        return out


@pytest.fixture
def tree(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, 'web', SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(
            status=status, body=json.dumps(body).encode())))
    _scope.VIEWER_FOLDER_STATS.clear()
    roots = {}
    for source in ('input', 'output', 'temp'):
        roots[source] = tmp_path / source
        roots[source].mkdir()
    monkeypatch.setattr(common, 'FILE_STATE_CACHE_PATH', str(tmp_path / 'file_state.json'))
    monkeypatch.setattr(common, 'source_base_dir', lambda source: str(roots[source]))
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(roots[source]))
    own_store = str(tmp_path / 'own.json')
    monkeypatch.setattr(scope, 'viewer_file_state_path', lambda viewer=None: own_store)
    monkeypatch.setattr(routes, '_viewer_file_state_path', lambda viewer=None: own_store)
    auth = Accounts()
    for name in ('is_enabled', 'current_user', 'can_manage_hidden', 'filter_files', 'filter_asset_files',
                 'can_read_file', 'badge_for_file', 'virtually_deleted_paths',
                 'folder_badges'):
        monkeypatch.setattr(mobile_auth, name, getattr(auth, name))

    def put(source, rel, size=1, mtime=1000):
        path = roots[source] / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'x' * size)
        os.utime(path, (mtime, mtime))

    # Another account's runs, in a folder their generation made (unassigned).
    put('output', 'runs-b/bob-1.png', size=100, mtime=9000)
    put('output', 'runs-b/deep/bob-2.png', size=200, mtime=9500)
    # A folder both accounts' runs landed in.
    put('output', 'mixed/alice-1.png', size=3, mtime=2000)
    put('output', 'mixed/bob-3.png', size=400, mtime=8000)
    put('output', 'mixed/sub/bob-4.png', size=500, mtime=8500)
    # Published work stays visible to ordinary accounts.
    put('output', 'gallery/pub-1.png', size=7, mtime=3000)
    # Unowned legacy outputs are admin-only.
    put('output', 'legacy/old.png', size=11, mtime=500)
    (roots['output'] / 'empty-unassigned').mkdir()
    (roots['output'] / 'alice-made').mkdir()
    auth.assigned[('output', 'alice-made')] = ('alice', False)
    # An unclaimed input and another account's private upload folder.
    put('input', 'pool/shared.png', size=5)
    put('input', 'bob-uploads/bob-in.png', size=50)
    (roots['input'] / 'empty-pool').mkdir()
    return SimpleNamespace(roots=roots, auth=auth, put=put)


async def listing(**query):
    query = {'source': 'output', **{k: str(v) for k, v in query.items()}}
    response = await routes.api_list_files(
        SimpleNamespace(rel_url=SimpleNamespace(query=query)))
    return response.status, json.loads(response.body)


def folders(body):
    return {entry['path']: entry for entry in body['files'] if entry['type'] == 'dir'}


async def mutate(handler, **body):
    async def json_body():
        return body

    response = await handler(SimpleNamespace(json=json_body))
    return response.status, json.loads(response.body)


@pytest.mark.asyncio
async def test_folder_mutations_conceal_another_accounts_directory(tree, monkeypatch):
    root = tree.roots['output']
    monkeypatch.setattr(mobile_auth, 'can_modify_file', lambda path, user=None: True)
    monkeypatch.setattr(mobile_auth, 'can_create_folder', lambda path, tree, user: True)
    monkeypatch.setattr(mobile_auth, 'assign_new_folder', lambda path, tree, user: True)
    (root / 'private').mkdir()
    tree.auth.assigned[('output', 'private')] = ('bob', False)
    (root / 'alice-made' / 'private').mkdir()
    tree.auth.assigned[('output', 'alice-made/private')] = ('bob', False)
    (root / 'inbox' / 'private').mkdir(parents=True)
    tree.auth.assigned[('output', 'inbox')] = ('alice', False)
    tree.auth.assigned[('output', 'inbox/private')] = ('bob', False)
    tree.put('output', 'alice-made/alice-source.png')

    assert await mutate(routes.api_mkdir, path='private') == (403, {'error': 'Access denied'})
    assert await mutate(routes.api_mkdir, path='private/child') == (403, {'error': 'Access denied'})
    assert not (root / 'private' / 'child').exists()
    assert await mutate(routes.api_mkdir, path='alice-made') == (200, {'success': True})
    assert await mutate(routes.api_rename_file, path='alice-made/alice-source.png', newName='private') == (
        403, {'error': 'Access denied'})
    assert (root / 'alice-made' / 'alice-source.png').is_file()
    assert await mutate(routes.api_rename_file, path='private', newName='new-name') == await mutate(
        routes.api_rename_file, path='missing', newName='new-name')
    assert await mutate(routes.api_move_files, sources=['alice-made/alice-source.png'], destination='private') == await mutate(
        routes.api_move_files, sources=['alice-made/alice-source.png'], destination='missing')

    (root / 'alice-made' / 'from').mkdir()
    tree.auth.assigned[('output', 'alice-made/from')] = ('alice', False)
    (root / 'alice-made' / 'from' / 'private').mkdir()
    for resolutions in ({}, {'alice-made/from/private': 'overwrite'}):
        assert await mutate(routes.api_move_files, sources=['alice-made/from/private'], destination='inbox',
                            resolutions=resolutions) == (403, {'error': 'Access denied'})
        assert (root / 'alice-made' / 'from' / 'private').is_dir()
        assert (root / 'inbox' / 'private').is_dir()

    tree.auth.viewer = BOB
    assert await mutate(routes.api_mkdir, path='private') == (200, {'success': True})
    assert await mutate(routes.api_mkdir, path='private/child') == (200, {'success': True})
    assert (root / 'private' / 'child').is_dir()


@pytest.mark.asyncio
async def test_folder_mutations_honor_hidden_state_and_visible_conflicts(tree, monkeypatch):
    monkeypatch.setattr(mobile_auth, 'can_modify_file', lambda path, user=None: True)
    root = tree.roots['output']
    hidden = root / 'alice-made' / 'hidden'
    hidden.mkdir()
    (root / 'alice-made' / 'visible').mkdir()
    tree.put('output', 'alice-made/alice-source.png')
    monkeypatch.setattr(_scope, 'hidden_file_paths', lambda paths, viewer: {
        path for path in paths if path == str(hidden) or path.startswith(str(hidden) + os.sep)})

    assert await mutate(routes.api_mkdir, path='alice-made/hidden') == (403, {'error': 'Access denied'})
    assert await mutate(routes.api_rename_file, path='alice-made/alice-source.png', newName='hidden') == (
        403, {'error': 'Access denied'})
    assert (await mutate(routes.api_rename_file, path='alice-made/alice-source.png', newName='visible'))[0] == 409
    assert (root / 'alice-made' / 'alice-source.png').is_file()

    tree.auth.viewer = ADMIN
    assert await mutate(routes.api_mkdir, path='alice-made/hidden') == (200, {'success': True})
    assert (await mutate(routes.api_rename_file, path='alice-made/alice-source.png', newName='hidden'))[0] == 409


@pytest.mark.asyncio
async def test_concurrent_create_only_assigns_a_new_folder_to_its_creator(tree, monkeypatch):
    accounts = {'alice': ALICE, 'bob': BOB}
    assignments = tree.auth.assigned
    monkeypatch.setattr(mobile_auth, 'current_user', lambda: accounts[asyncio.current_task().get_name()])
    monkeypatch.setattr(mobile_auth, 'can_create_folder', lambda path, tree, user: True)

    def assign(path, tree, user):
        key = (tree, path)
        assert key not in assignments
        assignments[key] = (user['id'], False)
        return True

    monkeypatch.setattr(mobile_auth, 'assign_new_folder', assign)
    results = await asyncio.gather(*[
        asyncio.create_task(mutate(routes.api_mkdir, path='new/nested'), name=account)
        for account in accounts
    ])
    assert sorted(status for status, _ in results) == [200, 403]
    owner = next(account for account, (status, _) in zip(accounts, results) if status == 200)
    assert assignments['output', 'new'] == (owner, False)
    assert (tree.roots['output'] / 'new/nested').is_dir()


@pytest.mark.asyncio
async def test_first_folder_can_create_an_absent_content_root(tree, monkeypatch, tmp_path):
    empty_output = tmp_path / 'fresh' / 'output'
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(empty_output))
    monkeypatch.setattr(mobile_auth, 'can_create_folder', lambda path, tree, user: True)
    assigned = []
    monkeypatch.setattr(mobile_auth, 'assign_new_folder', lambda path, tree, user: assigned.append(path) or True)

    assert await mutate(routes.api_mkdir, path='private/nested') == (200, {'success': True})
    assert (empty_output / 'private/nested').is_dir()
    assert assigned == ['private']


@pytest.mark.asyncio
async def test_another_accounts_unassigned_folder_is_not_listed(tree):
    status, body = await listing()
    assert status == 200
    assert 'runs-b' not in folders(body), (
        'a folder holding only files the viewer is refused must not name itself')
    assert 'legacy' not in folders(body), 'unowned outputs are admin-only, so is their folder'


@pytest.mark.asyncio
async def test_a_shared_folders_count_size_and_dates_are_the_viewers_own(tree):
    _, body = await listing()
    mixed = folders(body)['mixed']
    assert (mixed['count'], mixed['size']) == (1, 3)
    assert mixed['date'] == 2000 * 1000, 'the newest date is the newest file the viewer sees'
    gallery = folders(body)['gallery']
    assert (gallery['count'], gallery['size']) == (1, 7)


@pytest.mark.asyncio
async def test_opening_a_folder_the_listing_would_not_name_answers_like_a_missing_one(tree):
    status, _ = await listing(path='runs-b')
    assert status == 404
    status, _ = await listing(path='runs-b/deep')
    assert status == 404
    status, _ = await listing(path='mixed')
    assert status == 200


@pytest.mark.asyncio
async def test_the_move_pickers_folder_search_does_not_name_it(tree):
    _, body = await listing(dirsOnly='true')
    names = set(folders(body))
    assert 'runs-b' not in names and 'runs-b/deep' not in names
    assert 'mixed/sub' not in names, 'a subfolder holding only refused files'
    assert {'mixed', 'gallery', 'alice-made'} <= names


@pytest.mark.asyncio
async def test_the_owner_sees_the_folder_whole(tree):
    tree.auth.viewer = BOB
    _, body = await listing()
    runs = folders(body)['runs-b']
    assert (runs['count'], runs['size']) == (2, 300)
    mixed = folders(body)['mixed']
    assert (mixed['count'], mixed['size']) == (2, 900)


@pytest.mark.asyncio
async def test_the_sharing_opt_out_counts_only_the_viewers_own(tree):
    _, body = await listing(includeShared='false')
    assert 'gallery' not in folders(body)
    assert folders(body)['mixed']['count'] == 1


@pytest.mark.asyncio
async def test_an_admin_sees_every_folder_with_its_whole_numbers(tree):
    tree.auth.viewer = ADMIN
    _, body = await listing()
    rows = folders(body)
    assert (rows['runs-b']['count'], rows['runs-b']['size']) == (2, 300)
    assert (rows['mixed']['count'], rows['mixed']['size']) == (3, 903)
    assert 'legacy' in rows and 'empty-unassigned' in rows


@pytest.mark.asyncio
async def test_empty_folders_are_listed_where_their_files_would_be(tree):
    _, body = await listing()
    rows = folders(body)
    assert 'alice-made' in rows, 'a folder assigned to the viewer is listed even when empty'
    assert 'empty-unassigned' not in rows, (
        'an empty output folder nobody owns is as admin-only as an unowned output')
    _, body = await listing(source='input')
    assert 'empty-pool' not in folders(body)
    tree.auth.viewer = ISOLATED
    _, body = await listing(source='input')
    assert 'empty-pool' not in folders(body)


@pytest.mark.asyncio
async def test_input_folders_follow_the_same_ownership_rule_as_outputs(tree):
    _, body = await listing(source='input')
    rows = folders(body)
    assert 'pool' not in rows
    assert 'bob-uploads' not in rows, "another account's private uploads"
    status, _ = await listing(source='input', path='bob-uploads')
    assert status == 404
    tree.auth.viewer = ISOLATED
    _, body = await listing(source='input')
    assert 'pool' not in folders(body)


@pytest.mark.asyncio
async def test_a_published_folder_is_listed_even_when_its_files_are_not(tree):
    (tree.roots['output'] / 'bob-shared').mkdir()
    tree.auth.assigned[('output', 'bob-shared')] = ('bob', True)
    tree.put('output', 'bob-shared/bob-private.png', size=9)
    _, body = await listing()
    row = folders(body)['bob-shared']
    assert (row['count'], row['size']) == (0, 0)
    assert row['ownership']['globe'] is True


@pytest.mark.asyncio
async def test_a_repeat_listing_does_not_refilter_every_folder(tree):
    await listing()
    first = tree.auth.filter_calls
    await listing()
    # Only the root's own files are filtered again; every folder answers from
    # its memo until it changes.
    assert tree.auth.filter_calls - first <= 1


@pytest.mark.asyncio
async def test_a_new_file_in_a_folder_refreshes_its_row(tree):
    _, body = await listing()
    assert folders(body)['mixed']['count'] == 1
    tree.put('output', 'mixed/alice-2.png', size=4)
    os.utime(tree.roots['output'] / 'mixed', None)
    _, body = await listing()
    assert folders(body)['mixed']['count'] == 2


@pytest.mark.asyncio
async def test_without_accounts_the_listing_is_what_it_always_was(tree, monkeypatch):
    monkeypatch.setattr(mobile_auth, 'is_enabled', lambda: False)
    monkeypatch.setattr(mobile_auth, 'current_user', lambda: None)
    monkeypatch.setattr(mobile_auth, 'can_manage_hidden', lambda user=None: True)
    monkeypatch.setattr(mobile_auth, 'filter_files', lambda paths, user=None: list(paths))
    _, body = await listing()
    rows = folders(body)
    assert (rows['runs-b']['count'], rows['runs-b']['size']) == (2, 300)
    assert 'empty-unassigned' in rows and 'legacy' in rows


@pytest.mark.asyncio
async def test_a_write_route_forgets_the_memoized_rows(tree):
    handlers = {}

    def adder(method):
        return lambda path, handler: handlers.__setitem__((method, path), handler)

    routes.register_routes(SimpleNamespace(router=SimpleNamespace(
        add_get=adder('GET'), add_post=adder('POST'), add_delete=adder('DELETE'))))
    for route in (('DELETE', '/api/files'), ('POST', '/api/files/move'),
                  ('POST', '/api/files/rename'),
                  ('POST', '/api/files/state'), ('POST', '/api/files/mkdir')):
        _scope.VIEWER_FOLDER_STATS['stale'] = object()

        async def body():
            return {}
        await handlers[route](SimpleNamespace(json=body))
        assert not _scope.VIEWER_FOLDER_STATS, route


@pytest.mark.asyncio
@pytest.mark.parametrize('viewer, shared, images, videos', [
    (ADMIN, 'true', 2, 2),
    (ALICE, 'true', 1, 2),
    (ALICE, 'false', 1, 1),
    (ISOLATED, 'true', 1, 1),
])
async def test_recursive_type_counts_match_the_viewers_listing_and_cache(tree, viewer, shared, images, videos):
    tree.auth.viewer = viewer
    for rel in ('alice-photo.PNG', 'deep/alice-clip.MP4', 'deep/alice-model.glb',
                'alice-note.txt', 'deep/bob-photo.png', 'deep/pub-clip.webm',
                '.hidden/alice-hidden.jpg', '.hidden/alice-hidden.mov'):
        tree.put('output', 'types/' + rel)
    for _ in range(2):
        _, body = await listing(includeShared=shared)
        row = folders(body)['types']
        assert (row['imageCount'], row['videoCount']) == (images, videos)
        # All still counts the model and the text file, as before.
        assert row['count'] == images + videos + 2
        _, descendants = await listing(path='types', recursive='true', includeShared=shared)
        for kind, field in (('image', 'imageCount'), ('video', 'videoCount')):
            assert row[field] == sum(f['type'] == kind for f in descendants['files'])
        assert any(f['type'] == 'model' for f in descendants['files'])
