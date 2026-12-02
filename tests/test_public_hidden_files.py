"""Public hidden-file policy without a multiuser installation."""
import json
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common as common
import mobile_viewer_scope as scope
import mobile_file_state as state
import mobile_routes_files as routes


@pytest.fixture
def public_files(tmp_path, monkeypatch):
    monkeypatch.setattr(routes, 'web', SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=json.dumps(body).encode())))
    monkeypatch.setattr('mobile_common.web', routes.web)
    roots = {}
    for source in ('input', 'output', 'temp'):
        root = tmp_path / source
        root.mkdir()
        roots[source] = root
    global_store = str(tmp_path / 'file_state.json')
    own_store = str(tmp_path / 'own.json')
    monkeypatch.setattr(common, 'FILE_STATE_CACHE_PATH', global_store)
    monkeypatch.setattr(common, 'source_base_dir', lambda source: str(roots[source]))
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(roots[source]))
    monkeypatch.setattr(scope, 'viewer_file_state_path', lambda viewer=None: own_store)
    monkeypatch.setattr(routes, '_viewer_file_state_path', lambda viewer=None: own_store)
    monkeypatch.setattr(mobile_auth, 'can_manage_hidden', lambda user=None: False)
    monkeypatch.setattr(mobile_auth, 'current_user', lambda: {'id': 'public', 'roles': ['public']})
    return roots, global_store, own_store


def test_public_cannot_override_global_hidden_files(public_files):
    roots, global_store, own_store = public_files
    path = roots['output'] / 'private.png'
    path.write_bytes(b'private')
    assert state.set_state(global_store, 'output', 'hidden', str(roots['output']), path.name, True)
    assert state.set_state(own_store, 'output', 'unhidden', str(roots['output']), path.name, True)
    verified, _, _, overrides = scope.combined_hidden_view('output', str(roots['output']))
    assert path.name in verified
    assert not overrides
    assert scope.hidden_file_paths([str(path)], {}) == {str(path)}


@pytest.mark.parametrize('source', ['input', 'output', 'temp'])
def test_hidden_content_survives_external_move(public_files, source):
    roots, global_store, _ = public_files
    root = roots[source]
    path = root / 'private.png'
    path.write_bytes(b'private')
    assert state.set_state(global_store, source, 'hidden', str(root), path.name, True)
    moved = root / 'renamed.png'
    path.rename(moved)
    assert scope.hidden_file_paths([str(moved)], {}) == {str(moved)}


def test_hidden_folder_symlink_does_not_expose_contents(public_files):
    roots, global_store, _ = public_files
    root = roots['output']
    private = root / 'private'
    private.mkdir()
    path = private / 'file.png'
    path.write_bytes(b'private')
    assert state.set_state(global_store, 'output', 'hidden', str(root), 'private', True)
    alias = root / 'alias'
    alias.symlink_to(private, target_is_directory=True)
    requested = str(alias / path.name)
    assert scope.hidden_file_paths([requested], {}) == {requested}


def test_corrupt_hidden_state_does_not_become_an_empty_policy(public_files):
    roots, global_store, _ = public_files
    from pathlib import Path

    path = roots['output'] / 'private.png'
    path.write_bytes(b'private')
    Path(global_store).write_text('{broken')
    with pytest.raises(ValueError):
        scope.hidden_file_paths([str(path)], {})


@pytest.mark.asyncio
@pytest.mark.parametrize('content', ['{', '{"states": []}'])
async def test_a_damaged_hide_store_refuses_the_listing_with_a_plain_message(public_files, content):
    """Fail closed (a damaged store never reads as "nothing hidden"), but say
    which file to repair rather than echo a parser error or the store path."""
    from pathlib import Path

    roots, global_store, _ = public_files
    scope.reset_hidden_view_cache()
    (roots['output'] / 'a.png').write_bytes(b'x')
    Path(global_store).write_text(content)
    response = await routes.api_list_files(SimpleNamespace(rel_url=SimpleNamespace(query={
        'source': 'output', 'path': ''})))
    assert response.status == 500
    message = json.loads(response.body)['error']
    assert 'file_state.json' in message and 'repair' in message
    assert str(Path(global_store).parent) not in message
    assert 'Expecting' not in message


@pytest.mark.asyncio
@pytest.mark.parametrize('state_name', ['hidden', 'unhidden'])
async def test_public_cannot_mutate_hidden_state(public_files, state_name):
    async def body():
        return {'path': 'test.png', 'source': 'output', 'state': state_name, 'value': True}

    request = SimpleNamespace(json=body)
    assert (await routes.api_set_file_state(request)).status == 403


@pytest.mark.asyncio
async def test_explicit_hidden_directory_request_returns_404(public_files):
    roots, global_store, _ = public_files
    root = roots['output']
    (root / 'private').mkdir()
    assert state.set_state(global_store, 'output', 'hidden', str(root), 'private', True)
    request = SimpleNamespace(rel_url=SimpleNamespace(query={
        'source': 'output', 'path': 'private', 'showHidden': 'true',
    }))
    assert (await routes.api_list_files(request)).status == 404


@pytest.mark.asyncio
async def test_public_file_state_does_not_disclose_hidden_names(public_files):
    roots, _, own_store = public_files
    root = roots['output']
    (root / 'private.png').write_bytes(b'private')
    for name in ('hidden', 'favorite'):
        assert state.set_state(own_store, 'output', name, str(root), 'private.png', True)
    request = SimpleNamespace(rel_url=SimpleNamespace(query={'source': 'output'}))
    response = await routes.api_get_file_state(request)
    assert response.status == 200
    body = json.loads(response.body)
    assert 'hidden' not in body and 'unhidden' not in body
    assert not body['favorite']


def test_repeated_media_checks_reuse_one_parse(public_files, monkeypatch):
    """A 200-tile scroll is 200 hidden verifications. The stores are parsed
    and their hidden entries verified once, then answered from the short-TTL
    view until a store changes."""
    roots, global_store, _ = public_files
    scope.reset_hidden_view_cache()
    path = roots['output'] / 'secret.png'
    path.write_bytes(b'secret')
    other = roots['output'] / 'plain.png'
    other.write_bytes(b'plain')
    assert state.set_state(global_store, 'output', 'hidden', str(roots['output']), 'secret.png', True)

    parses = []
    real = state.get_hidden_listing_view

    def counting(*args, **kwargs):
        parses.append(args)
        return real(*args, **kwargs)

    monkeypatch.setattr(state, 'get_hidden_listing_view', counting)
    assert scope.hidden_file_paths([str(path)], {}) == {str(path)}
    first = len(parses)
    assert first > 0
    # The next tiles: same stores, no re-parse.
    assert scope.hidden_file_paths([str(path)], {}) == {str(path)}
    assert scope.hidden_file_paths([str(other)], {}) == set()
    assert len(parses) == first


def test_a_store_write_invalidates_the_cached_view(public_files, monkeypatch):
    """The memo is keyed to the store file's identity, so a hide or unhide is
    seen on the very next request rather than after the TTL."""
    roots, global_store, _ = public_files
    scope.reset_hidden_view_cache()
    path = roots['output'] / 'secret.png'
    path.write_bytes(b'secret')
    assert scope.hidden_file_paths([str(path)], {}) == set()
    assert state.set_state(global_store, 'output', 'hidden', str(roots['output']), 'secret.png', True)
    assert scope.hidden_file_paths([str(path)], {}) == {str(path)}
    assert state.set_state(global_store, 'output', 'hidden', str(roots['output']), 'secret.png', False)
    assert scope.hidden_file_paths([str(path)], {}) == set()


def test_a_hide_written_while_the_view_fills_is_seen_on_the_next_request(public_files, monkeypatch):
    """The memo is stamped with the store as it was before the fill read it,
    so a write that lands mid-fill makes the next request read again."""
    roots, global_store, _ = public_files
    scope.reset_hidden_view_cache()
    root = roots['output']
    (root / 'secret.png').write_bytes(b'secret')
    (root / 'later.png').write_bytes(b'later')
    assert state.set_state(global_store, 'output', 'hidden', str(root), 'secret.png', True)
    real = state.raw_hidden_entries
    raced = []

    def racing(*args, **kwargs):
        entries = real(*args, **kwargs)
        if args[0] == global_store and not raced:
            raced.append(True)
            assert state.set_state(global_store, 'output', 'hidden', str(root), 'later.png', True)
        return entries

    monkeypatch.setattr(state, 'raw_hidden_entries', racing)
    assert scope.hidden_file_paths([str(root / 'later.png')], {}) == set()
    assert scope.hidden_file_paths([str(root / 'later.png')], {}) == {str(root / 'later.png')}


def test_a_corrupt_store_still_raises_after_the_cache_was_warm(public_files):
    """Fail closed survives the cache: corrupting the store changes its
    identity, the refill parses strictly, and the error is never memoised."""
    from pathlib import Path

    roots, global_store, _ = public_files
    scope.reset_hidden_view_cache()
    path = roots['output'] / 'secret.png'
    path.write_bytes(b'secret')
    assert state.set_state(global_store, 'output', 'hidden', str(roots['output']), 'secret.png', True)
    assert scope.hidden_file_paths([str(path)], {}) == {str(path)}
    Path(global_store).write_text('{broken')
    with pytest.raises(Exception):
        scope.hidden_file_paths([str(path)], {})
    # And it keeps raising — a parse failure is never cached as a view.
    with pytest.raises(Exception):
        scope.hidden_file_paths([str(path)], {})


# --- a manager's personal unhide override -----------------------------------

@pytest.fixture
def manager_files(public_files, monkeypatch):
    monkeypatch.setattr(mobile_auth, 'can_manage_hidden', lambda user=None: True)
    scope.reset_hidden_view_cache()
    return public_files


def _unhide_for_self(own_store, root, rel):
    assert state.set_state(own_store, 'output', 'unhidden', str(root), rel, True)


def test_an_unhide_override_is_honoured_by_the_read_policy(manager_files):
    """The listing shows a globally hidden file the viewer unhid for
    themselves; the provider the media routes and the auth node ask must not
    still call it hidden."""
    roots, global_store, own_store = manager_files
    root = roots['output']
    path = root / 'item.png'
    path.write_bytes(b'item')
    other = root / 'other.png'
    other.write_bytes(b'other')
    for name in ('item.png', 'other.png'):
        assert state.set_state(global_store, 'output', 'hidden', str(root), name, True)
    _unhide_for_self(own_store, root, 'item.png')

    assert scope.hidden_file_paths([str(path), str(other)], {}) == {str(other)}


def test_an_override_beats_global_folder_inheritance(manager_files):
    roots, global_store, own_store = manager_files
    root = roots['output']
    (root / 'pub').mkdir()
    (root / 'pub' / 'a.png').write_bytes(b'a')
    (root / 'pub' / 'b.png').write_bytes(b'b')
    assert state.set_state(global_store, 'output', 'hidden', str(root), 'pub', True)
    _unhide_for_self(own_store, root, 'pub/a.png')

    a, b = str(root / 'pub' / 'a.png'), str(root / 'pub' / 'b.png')
    assert scope.hidden_file_paths([a, b], {}) == {b}


def test_an_overridden_global_folder_passes_no_inheritance_on(manager_files):
    roots, global_store, own_store = manager_files
    root = roots['output']
    (root / 'pub').mkdir()
    (root / 'pub' / 'a.png').write_bytes(b'a')
    assert state.set_state(global_store, 'output', 'hidden', str(root), 'pub', True)
    _unhide_for_self(own_store, root, 'pub')

    folder, child = str(root / 'pub'), str(root / 'pub' / 'a.png')
    assert scope.hidden_file_paths([folder, child], {}) == set()


def test_an_override_never_beats_a_dot_prefix(manager_files):
    roots, _, own_store = manager_files
    root = roots['output']
    (root / '.cache').mkdir()
    (root / '.cache' / 'x.png').write_bytes(b'x')
    _unhide_for_self(own_store, root, '.cache/x.png')

    dotted = str(root / '.cache' / 'x.png')
    assert scope.hidden_file_paths([dotted], {}) == {dotted}
