"""Hidden-workflow and hidden-model providers for the multiuser contract.

Without a multiuser installation the register calls are a no-op False and the
providers answer from the local userdata stores. Key forms mirror the
multiuser side: workflows arrive as `<tree>/workflows/<rel>` rules-namespace
paths, models as `<category>/<filename>`.
"""
import json

import pytest

import mobile_auth
import mobile_viewer_scope as scope


@pytest.fixture
def userdir(tmp_path, monkeypatch):
    import folder_paths

    root = tmp_path / "user"
    root.mkdir()
    monkeypatch.setattr(folder_paths, "get_user_directory",
                        lambda: str(root), raising=False)
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    return root


def _write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding="utf-8")


def test_register_calls_are_no_op_without_the_auth_node():
    assert mobile_auth.register_hidden_workflow_provider(
        lambda paths, user: []) is False
    assert mobile_auth.register_hidden_model_provider(
        lambda paths, user: []) is False


def test_global_workflow_hides_apply_to_every_viewer(userdir):
    _write(userdir / "default" / "mobile" / "workflow_hidden.json",
           ["secret.json", "sub"])
    viewer = {"id": "v1", "roles": ["public"]}
    hidden = scope.hidden_workflow_paths(
        ["u_x/workflows/secret.json", "u_x/workflows/sub/a.json",
         "u_x/workflows/open.json"],
        viewer)
    assert hidden == {"u_x/workflows/secret.json", "u_x/workflows/sub/a.json"}


def test_viewer_own_workflow_hides_do_not_leak_across_viewers(userdir):
    _write(userdir / "u_v1" / "mobile" / "workflow_hidden.json", ["mine.json"])
    v1 = {"id": "v1", "roles": ["public"]}
    v2 = {"id": "v2", "roles": ["public"]}
    assert scope.hidden_workflow_paths(["u_x/workflows/mine.json"], v1) == {
        "u_x/workflows/mine.json"}
    assert scope.hidden_workflow_paths(["u_x/workflows/mine.json"], v2) == set()


def test_dot_prefixed_workflow_segments_are_hidden_by_convention(userdir):
    viewer = {"id": "v1", "roles": ["public"]}
    assert scope.hidden_workflow_paths(
        ["u_x/workflows/.drafts/a.json"], viewer) == {
        "u_x/workflows/.drafts/a.json"}
    assert scope.hidden_workflow_paths(
        ["u_x/workflows/open.json"], viewer) == set()


def test_malformed_workflow_rule_paths_are_denied(userdir):
    viewer = {"id": "v1", "roles": ["public"]}
    assert scope.hidden_workflow_paths(
        ["../evil/workflows/x.json"], viewer) == {"../evil/workflows/x.json"}
    assert scope.hidden_workflow_paths(["not-a-rule-path"], viewer) == {
        "not-a-rule-path"}


def test_corrupt_workflow_hidden_store_fails_closed(userdir):
    path = userdir / "default" / "mobile" / "workflow_hidden.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{broken", encoding="utf-8")
    with pytest.raises(ValueError):
        scope.hidden_workflow_paths(["u_x/workflows/a.json"],
                                     {"id": "v1", "roles": ["public"]})


def test_pinned_userdata_dir_is_honoured(userdir):
    _write(userdir / "default" / "mobile" / "workflow_hidden.json", [])
    _write(userdir / "custom" / "mobile" / "workflow_hidden.json", ["p.json"])
    viewer = {"id": "v1", "roles": ["public"], "userdata_dir": "custom"}
    assert scope.hidden_workflow_paths(["u_x/workflows/p.json"], viewer) == {
        "u_x/workflows/p.json"}


def test_hidden_models_use_the_dot_convention(userdir):
    viewer = {"id": "v1", "roles": ["public"]}
    assert scope.hidden_model_paths(["loras/.wip/x.safetensors"], viewer) == {
        "loras/.wip/x.safetensors"}
    assert scope.hidden_model_paths(["loras/open.safetensors"], viewer) == set()


@pytest.mark.parametrize("spelling", ["sub//secret.json", "sub/./secret.json", "./sub/secret.json"])
def test_a_marked_workflow_stays_hidden_in_any_spelling(userdir, spelling):
    _write(userdir / "default" / "mobile" / "workflow_hidden.json", ["sub/secret.json"])
    path = f"u_x/workflows/{spelling}"
    assert scope.hidden_workflow_paths([path], {"id": "v1", "roles": ["public"]}) == {path}
