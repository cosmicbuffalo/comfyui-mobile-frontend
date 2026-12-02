"""3.4.0 -> 3.5.0: each account's marks move from its own ComfyUI user tree
(`<user dir>/u_<id>/mobile/file_state.json`) to `default/mobile/
file_state.u_<id>.json`, once, without losing either side."""
import importlib
import json
import os
import sys
import threading
import types

import pytest

mobile_common = importlib.import_module("mobile_common")
scope = importlib.import_module("mobile_viewer_scope")
file_state = importlib.import_module("mobile_file_state")

SUFFIX = file_state.ACCOUNT_STORE_MIGRATED_SUFFIX


@pytest.fixture(autouse=True)
def _fresh(tmp_path, monkeypatch):
    import mobile_auth

    mobile_auth.reset_cache()
    scope.reset_account_store_migration_cache()
    mobile_dir = tmp_path / "user" / "default" / "mobile"
    mobile_dir.mkdir(parents=True)
    monkeypatch.setattr(mobile_common, "_MOBILE_USERDATA_DIR", str(mobile_dir))
    monkeypatch.setattr(mobile_common, "FILE_STATE_CACHE_PATH", str(mobile_dir / "file_state.json"))
    yield
    sys.modules.pop("comfyui_multiuser.api", None)
    sys.modules.pop("comfyui_multiuser", None)
    mobile_auth.reset_cache()
    scope.reset_account_store_migration_cache()


def _install_auth(user):
    package = types.ModuleType("comfyui_multiuser")
    api = types.ModuleType("comfyui_multiuser.api")
    api.is_enabled = lambda: True
    api.current_user = lambda: user
    package.api = api
    sys.modules["comfyui_multiuser"] = package
    sys.modules["comfyui_multiuser.api"] = api


def _store(states, activity=None):
    return {"version": 3, "updatedAt": 1, "states": states, "activity": activity or {}}


def _file(path, cid):
    return {"path": path, "kind": "file", "contentId": cid, "size": 10, "mtimeNs": 5}


def _write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(data, handle)


def _read(path):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


def _legacy_path(tmp_path, tree="u_7"):
    return str(tmp_path / "user" / tree / "mobile" / "file_state.json")


def _new_path(tmp_path, uid="7"):
    return str(tmp_path / "user" / "default" / "mobile" / f"file_state.u_{uid}.json")


def test_first_read_moves_the_old_marks_and_keeps_the_old_file(tmp_path):
    legacy = _legacy_path(tmp_path)
    _write(legacy, _store({"output": {
        "favorite": [_file("a.png", "c-a")],
        "hidden": [{"path": "secret", "kind": "dir"}],
    }}))
    _install_auth({"id": "7", "roles": []})

    path = scope.viewer_file_state_path()

    assert path == _new_path(tmp_path)
    moved = _read(path)["states"]["output"]
    assert [e["path"] for e in moved["favorite"]] == ["a.png"]
    assert moved["hidden"] == [{"path": "secret", "kind": "dir"}]
    assert not os.path.exists(legacy)
    # Renamed, never deleted.
    assert _read(legacy + SUFFIX)["states"]["output"]["favorite"][0]["contentId"] == "c-a"


def test_merge_is_a_union_where_the_new_store_wins(tmp_path):
    legacy = _legacy_path(tmp_path)
    _write(legacy, _store(
        {"output": {
            "favorite": [_file("a.png", "c-a"), _file("b.png", "c-b")],
            "hidden": [_file("x.png", "c-x")],
        }, "input": {"reject": [_file("in.png", "c-in")]}},
        activity={"output": {"a.png": {"modifiedAt": 1}, "old.png": {"modifiedAt": 2}}},
    ))
    _write(_new_path(tmp_path), _store(
        {"output": {
            # b.png was rejected since the upgrade: the new mark wins.
            "reject": [_file("b.png", "c-b")],
            # x.png was unhidden since: it stays visible.
            "unhidden": [_file("x.png", "c-x")],
            "favorite": [_file("renamed-a.png", "c-a"), _file("n.png", "c-n")],
        }},
        activity={"output": {"a.png": {"modifiedAt": 99}}},
    ))
    _install_auth({"id": "7", "roles": []})

    merged = _read(scope.viewer_file_state_path())

    out = merged["states"]["output"]
    # c-a is already a favorite (at its new path); not duplicated at the old one.
    assert sorted(e["path"] for e in out["favorite"]) == ["n.png", "renamed-a.png"]
    assert [e["path"] for e in out["reject"]] == ["b.png"]
    assert "hidden" not in out
    assert [e["path"] for e in out["unhidden"]] == ["x.png"]
    assert [e["path"] for e in merged["states"]["input"]["reject"]] == ["in.png"]
    assert merged["activity"]["output"] == {
        "a.png": {"modifiedAt": 99}, "old.png": {"modifiedAt": 2},
    }


def test_runs_once_and_a_rerun_changes_nothing(tmp_path):
    legacy = _legacy_path(tmp_path)
    _write(legacy, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))
    new = _new_path(tmp_path)

    assert file_state.migrate_account_store(new, legacy) is True
    first = _read(new)
    assert file_state.migrate_account_store(new, legacy) is False
    assert _read(new) == first

    # A crash after the save but before the rename re-merges into a store that
    # already holds everything: same marks, no duplicates.
    os.replace(legacy + SUFFIX, legacy)
    assert file_state.migrate_account_store(new, legacy) is True
    assert _read(new)["states"] == first["states"]
    # The earlier rename target is kept, not overwritten.
    assert os.path.exists(legacy + SUFFIX)


def test_a_mark_set_after_the_migration_is_never_undone(tmp_path):
    legacy = _legacy_path(tmp_path)
    _write(legacy, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))
    _install_auth({"id": "7", "roles": []})
    path = scope.viewer_file_state_path()

    # The user unfavorites a.png; later requests must not bring it back.
    data = _read(path)
    data["states"] = {}
    _write(path, data)
    scope.viewer_file_state_path()
    scope.reset_account_store_migration_cache()  # as after a restart
    scope.viewer_file_state_path()
    assert _read(path)["states"] == {}


def test_corrupt_legacy_store_is_left_alone(tmp_path):
    legacy = _legacy_path(tmp_path)
    os.makedirs(os.path.dirname(legacy))
    with open(legacy, "w", encoding="utf-8") as handle:
        handle.write("{not json")
    new = _new_path(tmp_path)
    _write(new, _store({"output": {"favorite": [_file("n.png", "c-n")]}}))
    before = _read(new)

    assert file_state.migrate_account_store(new, legacy) is False
    assert os.path.exists(legacy)
    assert _read(new) == before


def test_corrupt_new_store_is_never_overwritten(tmp_path):
    legacy = _legacy_path(tmp_path)
    _write(legacy, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))
    new = _new_path(tmp_path)
    with open(new, "w", encoding="utf-8") as handle:
        handle.write("{broken")

    assert file_state.migrate_account_store(new, legacy) is False
    assert os.path.exists(legacy)
    with open(new, encoding="utf-8") as handle:
        assert handle.read() == "{broken"


def test_a_pinned_userdata_tree_is_found(tmp_path):
    legacy = _legacy_path(tmp_path, tree="alice")
    _write(legacy, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))
    _install_auth({"id": "9", "roles": [], "userdata_dir": "alice"})

    path = scope.viewer_file_state_path()

    assert path == _new_path(tmp_path, uid="9")
    assert _read(path)["states"]["output"]["favorite"][0]["path"] == "a.png"
    assert os.path.exists(legacy + SUFFIX)


def test_an_account_pinned_to_default_never_consumes_the_global_store(tmp_path):
    global_store = mobile_common.FILE_STATE_CACHE_PATH
    _write(global_store, _store({"output": {"hidden": [_file("g.png", "c-g")]}}))
    _install_auth({"id": "3", "roles": [], "userdata_dir": "default"})

    scope.viewer_file_state_path()

    assert os.path.exists(global_store)
    assert not os.path.exists(global_store + SUFFIX)
    assert not os.path.exists(_new_path(tmp_path, uid="3"))


def test_single_user_mode_is_untouched(tmp_path):
    legacy = _legacy_path(tmp_path, tree="u_1")
    _write(legacy, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))

    assert scope.viewer_file_state_path() == mobile_common.FILE_STATE_CACHE_PATH
    assert os.path.exists(legacy)
    assert not os.path.exists(mobile_common.FILE_STATE_CACHE_PATH)


def test_an_admins_old_marks_fold_into_the_global_store(tmp_path):
    """Admins' hides are global, and their favorites already live in the
    global store, so an admin's 3.4.0 per-tree marks are merged into it once
    -- union, the 3.5.0 store winning -- instead of being left unread."""
    legacy = _legacy_path(tmp_path, tree="u_1")
    _write(legacy, _store({"output": {
        "favorite": [_file("a.png", "c-a"), _file("b.png", "c-b")],
        "hidden": [{"path": "private", "kind": "dir"}],
    }}))
    global_store = mobile_common.FILE_STATE_CACHE_PATH
    _write(global_store, _store({"output": {
        "reject": [_file("b.png", "c-b")],
        "hidden": [_file("g.png", "c-g")],
    }}))
    _install_auth({"id": "1", "roles": ["admin"]})

    assert scope.viewer_file_state_path() == global_store

    out = _read(global_store)["states"]["output"]
    assert [e["path"] for e in out["favorite"]] == ["a.png"]
    assert [e["path"] for e in out["reject"]] == ["b.png"]
    assert sorted(e["path"] for e in out["hidden"]) == ["g.png", "private"]
    assert not os.path.exists(legacy)
    assert os.path.exists(legacy + SUFFIX)
    # Idempotent: the renamed file is never read again.
    scope.reset_account_store_migration_cache()
    data = _read(global_store)
    data["states"]["output"].pop("favorite")
    _write(global_store, data)
    scope.viewer_file_state_path()
    assert "favorite" not in _read(global_store)["states"]["output"]


def test_every_admin_migrates_not_just_the_first(tmp_path):
    # Admins share one destination; the once-per-process check must be per
    # account, or the first admin's check would stand in for the rest.
    first = _legacy_path(tmp_path, tree="u_1")
    second = _legacy_path(tmp_path, tree="u_2")
    _write(first, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))
    _write(second, _store({"output": {"favorite": [_file("b.png", "c-b")]}}))
    user = {"id": "1", "roles": ["admin"]}
    _install_auth(user)

    scope.viewer_file_state_path()
    user.update(id="2")
    scope.viewer_file_state_path()

    out = _read(mobile_common.FILE_STATE_CACHE_PATH)["states"]["output"]
    assert sorted(e["path"] for e in out["favorite"]) == ["a.png", "b.png"]
    assert os.path.exists(first + SUFFIX) and os.path.exists(second + SUFFIX)


def test_a_corrupt_admin_legacy_store_leaves_the_global_store_alone(tmp_path):
    legacy = _legacy_path(tmp_path, tree="u_1")
    os.makedirs(os.path.dirname(legacy))
    with open(legacy, "w", encoding="utf-8") as handle:
        handle.write("{not json")
    global_store = mobile_common.FILE_STATE_CACHE_PATH
    _write(global_store, _store({"output": {"hidden": [_file("g.png", "c-g")]}}))
    before = _read(global_store)
    _install_auth({"id": "1", "roles": ["admin"]})

    assert scope.viewer_file_state_path() == global_store
    assert _read(global_store) == before
    assert os.path.exists(legacy)


def test_concurrent_first_reads_migrate_exactly_once(tmp_path, monkeypatch):
    legacy = _legacy_path(tmp_path)
    _write(legacy, _store({"output": {"favorite": [_file("a.png", "c-a")]}}))
    new = _new_path(tmp_path)
    results = []
    barrier = threading.Barrier(8)

    def run():
        barrier.wait()
        results.append(file_state.migrate_account_store(new, legacy))

    threads = [threading.Thread(target=run) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert results.count(True) == 1
    assert len(_read(new)["states"]["output"]["favorite"]) == 1
    assert os.path.exists(legacy + SUFFIX)
    assert not os.path.exists(legacy + SUFFIX + ".1")

