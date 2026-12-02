"""Any admin's workflow hides apply to everyone.

File hides already worked this way (admins share the global file-state
store). Workflow hides used to be global only for an admin pinned
to the `default` userdata tree; every other admin's went to their personal
tree. Now any admin writes the shared `default` store, non-admins keep their
own, and an admin's pre-3.5.0 personal hide lists fold into the shared store
once.
"""
import json
from types import SimpleNamespace

import pytest

import mobile_auth
import mobile_common
import mobile_file_state as file_state
import mobile_routes_workflows as file_routes
import mobile_routes_models as model_routes
import mobile_viewer_scope as scope
import mobile_workflow_hidden as workflow_hidden

SUFFIX = file_state.ACCOUNT_STORE_MIGRATED_SUFFIX
ADMIN = {"id": "1", "roles": ["admin"]}
OTHER_ADMIN = {"id": "2", "roles": ["admin"]}
USER = {"id": "7", "roles": []}


@pytest.fixture
def userdir(tmp_path, monkeypatch):
    import folder_paths

    root = tmp_path / "user"
    root.mkdir()
    monkeypatch.setattr(folder_paths, "get_user_directory",
                        lambda: str(root), raising=False)
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "can_manage_hidden", lambda user=None: True)
    monkeypatch.setattr(mobile_auth, "can_access_model", lambda rel, user=None: True)
    scope.reset_account_store_migration_cache()
    yield root
    scope.reset_account_store_migration_cache()


@pytest.fixture
def as_viewer(monkeypatch):
    def set_viewer(viewer):
        monkeypatch.setattr(mobile_auth, "current_user", lambda: viewer)
    return set_viewer


@pytest.fixture
def web_stub(monkeypatch):
    stub = SimpleNamespace(json_response=lambda body, status=200: SimpleNamespace(
        status=status, body=body))
    monkeypatch.setattr(model_routes, "web", stub)
    monkeypatch.setattr(file_routes, "web", stub)
    monkeypatch.setattr(mobile_common, "web", stub)


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def _read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def _store(userdir, tree, name):
    return userdir / tree / "mobile" / name


def _request(payload):
    async def body():
        return payload

    return SimpleNamespace(json=body)


# --- which store ------------------------------------------------------------


def test_any_admin_writes_the_shared_store(userdir):
    assert scope.hide_write_tree(ADMIN) == "default"
    assert scope.hide_write_tree({"id": "3", "roles": ["admin"],
                                  "userdata_dir": "alice"}) == "default"
    assert scope.hide_read_trees(ADMIN) == ["default"]


def test_non_admins_keep_their_own_store(userdir):
    assert scope.hide_write_tree(USER) == "u_7"
    assert scope.hide_read_trees(USER) == ["default", "u_7"]


def test_unresolved_viewers_never_reach_the_shared_store(userdir, as_viewer):
    as_viewer(None)
    assert scope.hide_write_tree() == "__unresolved__"


def test_single_user_mode_is_one_shared_tree(userdir, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    assert scope.hide_write_tree(USER) == "default"
    assert scope.hide_read_trees(USER) == ["default"]


# --- workflows --------------------------------------------------------------


@pytest.mark.asyncio
async def test_an_admins_workflow_hide_applies_to_everyone(userdir, as_viewer, web_stub):
    as_viewer(ADMIN)
    response = await file_routes.api_set_workflow_hidden(
        _request({"hidden": ["secret.json"], "base": []}))

    assert response.body == {"hidden": ["secret.json"]}
    assert _read(_store(userdir, "default", "workflow_hidden.json")) == ["secret.json"]
    assert scope.hidden_workflow_paths(["u_9/workflows/secret.json"], USER) == {
        "u_9/workflows/secret.json"}


@pytest.mark.asyncio
async def test_a_non_admins_workflow_list_stays_where_userdata_put_it(
        userdir, as_viewer, web_stub):
    _write(_store(userdir, "u_7", "workflow_hidden.json"), ["old.json"])
    as_viewer(USER)

    got = await file_routes.api_get_workflow_hidden(SimpleNamespace())
    assert got.body == {"hidden": ["old.json"]}
    await file_routes.api_set_workflow_hidden(
        _request({"hidden": ["old.json", "mine.json"], "base": ["old.json"]}))

    assert _read(_store(userdir, "u_7", "workflow_hidden.json")) == [
        "old.json", "mine.json"]
    assert not _store(userdir, "default", "workflow_hidden.json").exists()
    assert scope.hidden_workflow_paths(["u_9/workflows/mine.json"], ADMIN) == set()


@pytest.mark.asyncio
async def test_a_never_saved_list_reads_as_null(userdir, as_viewer, web_stub):
    as_viewer(ADMIN)
    got = await file_routes.api_get_workflow_hidden(SimpleNamespace())
    assert got.body == {"hidden": None}


@pytest.mark.asyncio
async def test_a_stale_admin_client_does_not_clobber_another_admins_hide(
        userdir, as_viewer, web_stub):
    _write(_store(userdir, "default", "workflow_hidden.json"), ["a.json"])
    as_viewer(ADMIN)
    # Admin 2 hid b.json after admin 1 last synced (base ["a.json"]); admin 1
    # now unhides a.json and hides c.json from that stale copy.
    workflow_hidden.apply_edit("default", ["a.json", "b.json"], ["a.json"])

    response = await file_routes.api_set_workflow_hidden(
        _request({"hidden": ["c.json"], "base": ["a.json"]}))

    assert response.body == {"hidden": ["b.json", "c.json"]}


def test_an_unknown_baseline_only_adds(userdir):
    _write(_store(userdir, "default", "workflow_hidden.json"), ["a.json"])
    assert workflow_hidden.apply_edit("default", ["b.json"], None) == [
        "a.json", "b.json"]


@pytest.mark.asyncio
async def test_unresolved_viewers_are_refused(userdir, as_viewer, web_stub):
    as_viewer(None)
    got = await file_routes.api_get_workflow_hidden(SimpleNamespace())
    put = await file_routes.api_set_workflow_hidden(
        _request({"hidden": ["x.json"], "base": None}))
    assert got.status == 403 and put.status == 403
    assert not (userdir / "__unresolved__").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    {"hidden": "x.json"},
    {"hidden": [1]},
    {"hidden": [], "base": "x"},
    [],
])
async def test_malformed_bodies_are_refused(userdir, as_viewer, web_stub, payload):
    as_viewer(ADMIN)
    response = await file_routes.api_set_workflow_hidden(_request(payload))
    assert response.status == 400


def test_traversing_workflow_marks_are_dropped(userdir):
    assert workflow_hidden.apply_edit(
        "default", ["../escape.json", "ok.json", "/ok.json"], None) == ["ok.json"]


# --- migrating an admin's personal hide lists --------------------------------


def test_an_admins_personal_hides_fold_into_the_shared_store_once(userdir):
    name = "workflow_hidden.json"
    legacy = _store(userdir, "u_1", name)
    shared = _store(userdir, "default", name)
    _write(legacy, ["mine/a", "both"])
    _write(shared, ["both", "global"])

    assert scope.hide_read_trees(ADMIN) == ["default"]

    assert _read(shared) == ["both", "global", "mine/a"]
    assert not legacy.exists()
    assert _read(legacy.with_name(name + SUFFIX)) == ["mine/a", "both"]

    # A later unhide in the shared store is never undone by a re-run.
    _write(shared, ["global"])
    scope.reset_account_store_migration_cache()
    scope.hide_write_tree(ADMIN)
    assert _read(shared) == ["global"]


def test_the_folded_hides_now_apply_to_everyone(userdir):
    _write(_store(userdir, "u_1", "workflow_hidden.json"), ["wip"])

    scope.hide_write_tree(ADMIN)

    assert scope.hidden_workflow_paths(["u_9/workflows/wip/a.json"], USER) == {
        "u_9/workflows/wip/a.json"}


def test_a_missing_shared_store_is_created_from_the_personal_one(userdir):
    _write(_store(userdir, "u_1", "workflow_hidden.json"), ["a.json"])
    scope.hide_read_trees(ADMIN)
    assert workflow_hidden.read_marks("default") == ["a.json"]


@pytest.mark.parametrize("corrupt_side", ["legacy", "shared"])
def test_an_unreadable_side_aborts_without_touching_either(userdir, corrupt_side):
    legacy = _store(userdir, "u_1", "workflow_hidden.json")
    shared = _store(userdir, "default", "workflow_hidden.json")
    _write(legacy, ["mine"])
    _write(shared, ["global"])
    target = legacy if corrupt_side == "legacy" else shared
    target.write_text('{"not": "a list"}', encoding="utf-8")
    before = {p: p.read_text(encoding="utf-8") for p in (legacy, shared)}

    scope.hide_write_tree(ADMIN)

    assert {p: p.read_text(encoding="utf-8") for p in (legacy, shared)} == before
    assert not legacy.with_name("workflow_hidden.json" + SUFFIX).exists()


def test_a_fold_that_failed_runs_again_once_the_shared_store_is_repaired(userdir, capsys):
    legacy = _store(userdir, "u_1", "workflow_hidden.json")
    shared = _store(userdir, "default", "workflow_hidden.json")
    _write(legacy, ["mine"])
    shared.parent.mkdir(parents=True, exist_ok=True)
    shared.write_text("{broken", encoding="utf-8")

    scope.hide_read_trees(ADMIN)
    assert legacy.exists()
    # Nothing changed: the next request does not try (or log) again.
    capsys.readouterr()
    scope.hide_read_trees(ADMIN)
    assert "left admin hides" not in capsys.readouterr().out

    _write(shared, ["global"])
    scope.hide_read_trees(ADMIN)
    assert _read(shared) == ["global", "mine"]
    assert not legacy.exists()


def test_every_admin_is_migrated_and_non_admins_are_not(userdir):
    _write(_store(userdir, "u_1", "workflow_hidden.json"), ["one"])
    _write(_store(userdir, "u_2", "workflow_hidden.json"), ["two"])
    _write(_store(userdir, "u_7", "workflow_hidden.json"), ["user"])

    for viewer in (ADMIN, OTHER_ADMIN, USER):
        scope.hide_read_trees(viewer)

    assert sorted(workflow_hidden.read_marks("default")) == ["one", "two"]
    assert workflow_hidden.read_marks("u_7") == ["user"]


def test_single_user_mode_never_migrates(userdir, monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    _write(_store(userdir, "u_1", "workflow_hidden.json"), ["one"])
    scope.hide_read_trees(ADMIN)
    assert _store(userdir, "u_1", "workflow_hidden.json").exists()
    assert workflow_hidden.read_marks("default") is None
