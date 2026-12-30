"""A file deleted through the app is reported to the auth node as gone.

comfyui-multiuser keys ownership by content, so removing the bytes left the
file's ownership row (and any published tag) behind for good: an account
deleted later was still handed files that no longer existed. The node is told,
through a capability-checked call, once the delete has happened, with each
file's identity taken while its bytes were still readable.
"""
import asyncio
import os
import sys
import types
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_file_state
import mobile_routes_files as routes


class FakeWeb:
    @staticmethod
    def json_response(data, status=200):
        return SimpleNamespace(status=status, data=data)


class FakeNode:
    def __init__(self, with_release=True, raises=False):
        self.enabled = True
        self.released = []
        self.raises = raises
        if with_release:
            self.file_deleted = self._file_deleted

    def is_enabled(self):
        return self.enabled

    def current_user(self):
        return {'id': 'u1', 'roles': ['user']}

    def can_read_file(self, path, user=None):
        return True

    def can_modify_file(self, path, user=None):
        return True

    def clear_virtual_deletes(self, path):
        pass

    def folder_deleted(self, path, tree='output'):
        pass

    def _file_deleted(self, path, content_id):
        if self.raises:
            raise RuntimeError('node failed')
        self.released.append((path, content_id, os.path.exists(path)))


@pytest.fixture
def output(tmp_path, monkeypatch):
    base = tmp_path / 'output'
    (base / 'batch' / 'deep').mkdir(parents=True)
    (base / 'one.png').write_bytes(b'one')
    (base / 'batch' / 'a.png').write_bytes(b'aaa')
    (base / 'batch' / 'deep' / 'b.png').write_bytes(b'bbb')
    monkeypatch.setattr(routes, 'web', FakeWeb)
    monkeypatch.setattr('mobile_common.web', FakeWeb)
    monkeypatch.setattr(routes, '_source_base_dir', lambda source: str(base))
    monkeypatch.setattr(routes, '_viewer_file_state_path',
                        lambda viewer=None: str(tmp_path / 'state.json'))
    return base


def install(monkeypatch, node):
    api = types.ModuleType('comfyui_multiuser.api')
    for name in dir(node):
        if not name.startswith('_'):
            setattr(api, name, getattr(node, name))
    package = types.ModuleType('comfyui_multiuser')
    package.api = api
    monkeypatch.setitem(sys.modules, 'comfyui_multiuser', package)
    monkeypatch.setitem(sys.modules, 'comfyui_multiuser.api', api)
    mobile_auth.reset_cache()
    monkeypatch.setattr(mobile_auth, '_resolve', lambda: api)


def delete(path, **options):
    async def body():
        return {'path': path, 'source': 'output', **options}
    return asyncio.run(routes.api_delete_file(SimpleNamespace(json=body))).status


def test_a_deleted_file_is_released_after_it_is_gone(output, monkeypatch):
    node = FakeNode()
    install(monkeypatch, node)
    identity = mobile_file_state.content_id(str(output / 'one.png'))
    assert delete('one.png') == 200
    assert node.released == [(str(output / 'one.png'), identity, False)]


def test_every_file_in_a_deleted_folder_is_released(output, monkeypatch):
    node = FakeNode()
    install(monkeypatch, node)
    expected = {
        str(output / 'batch' / 'a.png'): mobile_file_state.content_id(str(output / 'batch' / 'a.png')),
        str(output / 'batch' / 'deep' / 'b.png'):
            mobile_file_state.content_id(str(output / 'batch' / 'deep' / 'b.png')),
    }
    assert delete('batch') == 200
    assert {path: identity for path, identity, _ in node.released} == expected
    assert not any(still_there for *_, still_there in node.released)


def test_a_node_without_the_call_costs_no_hashing(output, monkeypatch):
    node = FakeNode(with_release=False)
    install(monkeypatch, node)
    hashed = []
    monkeypatch.setattr(mobile_file_state, 'content_id', lambda path: hashed.append(path))
    assert delete('batch') == 200
    assert hashed == []
    assert not (output / 'batch').exists()


def test_a_failing_release_does_not_fail_the_delete(output, monkeypatch):
    install(monkeypatch, FakeNode(raises=True))
    assert delete('one.png') == 200
    assert not (output / 'one.png').exists()


def test_nothing_is_released_when_the_delete_fails(output, monkeypatch):
    node = FakeNode()
    install(monkeypatch, node)

    def refuse(path):
        raise PermissionError('read-only')
    monkeypatch.setattr(routes.os, 'remove', refuse)
    assert delete('one.png') == 500
    assert node.released == []


def test_a_disabled_gate_releases_nothing(output, monkeypatch):
    node = FakeNode()
    node.enabled = False
    install(monkeypatch, node)
    assert delete('one.png') == 200
    assert node.released == []


def test_a_folder_is_refused_when_only_a_file_was_confirmed(output, monkeypatch):
    node = FakeNode()
    install(monkeypatch, node)
    assert delete('batch', fileOnly=True) == 409
    assert (output / 'batch' / 'deep' / 'b.png').exists()
    assert node.released == []
    assert delete('one.png', fileOnly=True) == 200
