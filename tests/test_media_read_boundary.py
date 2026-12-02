"""The media routes must guard the file they actually open, for ownership too.

Two holes lived here. The metadata routes asked only whether a file was
*hidden* — a visibility mark that short-circuits to "nothing is hidden" for
anyone who may manage hidden content — and never whether the viewer may read
it, so one account could pull another's `prompt`/`workflow` JSON for a file
whose bytes the preview route already refused. And the routes that redirect a
video to its same-named sidecar image checked the path the caller *named*
rather than the one they went on to open, so hiding the frame that carries the
workflow was undone by asking for the clip beside it.
"""

import os

import pytest

import mobile_routes_media as media


@pytest.fixture
def files(tmp_path):
    """A video and its sidecar image, as VHS_VideoCombine writes them."""
    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"\x00video")
    sidecar = tmp_path / "clip.png"
    sidecar.write_bytes(b"\x89PNG sidecar")
    return {"clip": str(clip), "sidecar": str(sidecar), "dir": str(tmp_path)}


@pytest.fixture
def guard(monkeypatch):
    """Control `can_read_file` and the hidden set independently."""
    state = {"unreadable": set(), "hidden": set(), "can_manage_hidden": False}

    monkeypatch.setattr(
        media._mobile_auth, "can_read_file",
        lambda path, user=None: path not in state["unreadable"])
    monkeypatch.setattr(
        media._mobile_auth, "can_manage_hidden",
        lambda viewer=None: state["can_manage_hidden"])
    monkeypatch.setattr(
        media, "hidden_file_paths",
        lambda paths, viewer: [p for p in paths if p in state["hidden"]])
    return state


def _denied(paths, viewer=None):
    return media._read_denied(list(paths), viewer)


# --- ownership, the question that was never asked ---------------------------

def test_an_unreadable_file_is_denied_even_when_nothing_is_hidden(files, guard):
    guard["unreadable"] = {files["sidecar"]}
    # The whole finding: hidden says "fine", ownership says no, and only
    # hidden was ever consulted.
    assert _denied([files["sidecar"]]) is True


def test_a_readable_unhidden_file_is_allowed(files, guard):
    assert _denied([files["sidecar"]]) is False


def test_hidden_still_denies_on_its_own(files, guard):
    guard["hidden"] = {files["sidecar"]}
    assert _denied([files["sidecar"]]) is True


def test_a_manager_is_not_stopped_by_a_hidden_mark(files, guard):
    guard["hidden"] = {files["sidecar"]}
    guard["can_manage_hidden"] = True
    assert _denied([files["sidecar"]]) is False


def test_a_manager_is_still_stopped_by_ownership(files, guard):
    """Managing hidden content is not permission to read another account's
    files — the two checks answer different questions."""
    guard["can_manage_hidden"] = True
    guard["unreadable"] = {files["sidecar"]}
    assert _denied([files["sidecar"]]) is True


# --- the sidecar redirect ---------------------------------------------------

def test_a_hidden_sidecar_is_not_reachable_through_the_video(files, guard):
    # The clip itself is perfectly visible; only the frame carrying the
    # workflow was hidden. Asking about both is what closes it.
    guard["hidden"] = {files["sidecar"]}
    assert _denied([files["clip"]]) is False
    assert _denied({files["clip"], files["sidecar"]}) is True


def test_an_unreadable_sidecar_is_not_reachable_through_the_video(files, guard):
    guard["unreadable"] = {files["sidecar"]}
    assert _denied({files["clip"], files["sidecar"]}) is True


def test_a_hidden_video_is_denied_even_with_a_visible_sidecar(files, guard):
    guard["hidden"] = {files["clip"]}
    assert _denied({files["clip"], files["sidecar"]}) is True


# --- shape ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_no_paths_is_not_a_denial(guard):
    # An empty set must not read as "deny everything" and 404 a real file.
    assert await media._read_denied_async([], None) is False
    assert await media._read_denied_async([None], None) is False


@pytest.mark.asyncio
async def test_the_async_wrapper_agrees_with_the_sync_check(files, guard):
    guard["unreadable"] = {files["sidecar"]}
    assert await media._read_denied_async([files["sidecar"]], None) is True
    assert await media._read_denied_async([files["clip"]], None) is False


# --- delete must not become an existence oracle ------------------------------

def test_a_delete_probe_cannot_tell_a_foreign_file_from_a_missing_one(
        tmp_path, monkeypatch):
    """200 vs 403 must not reveal whether another account's file exists.

    A viewer who may not modify a file used to get "virtual" (200) when it was
    there and "denied" (403) when it was not — one probe per filename, over
    every account's output tree, each leaving a tombstone row behind.
    """
    import mobile_files_scope as files_scope

    theirs = tmp_path / "theirs.png"
    theirs.write_bytes(b"\x89PNG")
    missing = str(tmp_path / "not-here.png")

    monkeypatch.setattr(files_scope, "may_modify", lambda p, viewer=None: False)
    monkeypatch.setattr(
        files_scope._mobile_auth, "can_read_file",
        lambda path, user=None: False)
    virtual_calls = []
    monkeypatch.setattr(
        files_scope._mobile_auth, "virtual_delete_file",
        lambda path, user=None: virtual_calls.append(path) or True)

    assert files_scope.delete_verdict(str(theirs), {"id": "u2"}) == "denied"
    assert files_scope.delete_verdict(missing, {"id": "u2"}) == "denied"
    # And it never got as far as writing a tombstone for the probe.
    assert virtual_calls == []


def test_hiding_a_file_you_can_see_but_not_delete_still_works(
        tmp_path, monkeypatch):
    """The feature itself: a readable file you don't own hides for you."""
    import mobile_files_scope as files_scope

    shared = tmp_path / "shared.png"
    shared.write_bytes(b"\x89PNG")

    monkeypatch.setattr(files_scope, "may_modify", lambda p, viewer=None: False)
    monkeypatch.setattr(
        files_scope._mobile_auth, "can_read_file", lambda path, user=None: True)
    monkeypatch.setattr(
        files_scope._mobile_auth, "virtual_delete_file",
        lambda path, user=None: True)

    assert files_scope.delete_verdict(str(shared), {"id": "u2"}) == "virtual"


def test_an_owner_still_gets_a_real_delete(tmp_path, monkeypatch):
    import mobile_files_scope as files_scope

    mine = tmp_path / "mine.png"
    mine.write_bytes(b"\x89PNG")
    monkeypatch.setattr(files_scope, "may_modify", lambda p, viewer=None: True)

    assert files_scope.delete_verdict(str(mine), {"id": "u1"}) is None


# --- hidden must not leak through the inputs/temp listing branch -------------

def test_hidden_inputs_are_not_listed_to_a_restricted_viewer(monkeypatch):
    """The inputs/temp branch never called filter_files.

    Outputs get their allowed-set from `filter_files`, which gates hidden. The
    inputs/temp branch builds its own instead, because the shared upload pool
    has to stay visible -- ownership-gating it would empty every LoadImage
    picker. But that branch reads a falsy badge as "no ownership objection" and
    admits the file, and a falsy badge is exactly what a hidden file answers.
    """
    import mobile_files_scope as files_scope

    monkeypatch.setattr(
        files_scope._mobile_auth, "can_manage_hidden", lambda viewer=None: False)
    monkeypatch.setattr(
        files_scope, "hidden_file_paths",
        lambda paths, viewer: [p for p in paths if p == "/in/secret.png"])

    allowed = files_scope.drop_hidden_from_listing(
        {"/in/shared.png", "/in/secret.png"}, {"id": "u1"})
    assert allowed == {"/in/shared.png"}


def test_a_hidden_manager_still_sees_hidden_inputs(monkeypatch):
    import mobile_files_scope as files_scope

    monkeypatch.setattr(
        files_scope._mobile_auth, "can_manage_hidden", lambda viewer=None: True)
    monkeypatch.setattr(
        files_scope, "hidden_file_paths",
        lambda paths, viewer: list(paths))

    listed = {"/in/shared.png", "/in/secret.png"}
    assert files_scope.drop_hidden_from_listing(listed, {"id": "admin"}) == listed


def test_an_empty_listing_does_not_consult_the_hidden_store(monkeypatch):
    import mobile_files_scope as files_scope

    called = []
    monkeypatch.setattr(
        files_scope._mobile_auth, "can_manage_hidden", lambda viewer=None: False)
    monkeypatch.setattr(
        files_scope, "hidden_file_paths",
        lambda paths, viewer: called.append(paths) or [])

    assert files_scope.drop_hidden_from_listing(set(), {"id": "u1"}) == set()
    assert called == []


def test_the_listing_actually_applies_the_hidden_filter():
    """Wiring, not logic: the helper above is useless if nothing calls it.

    A static check because reaching `_filter_by_ownership`'s inputs/temp branch
    end-to-end needs a whole listing request stood up; the same AST-guard shape
    the file-state scoping tests use for their lazily-resolved spellings.
    """
    import ast

    import mobile_files_scope as files_scope

    tree = ast.parse(open(files_scope.__file__).read())

    def calls_in(name):
        target = next(
            node for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name == name
        )
        return {
            node.func.id
            for node in ast.walk(target)
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
        }

    # The file rule lives in `_allowed_files`, shared with the folder counts.
    assert "_allowed_files" in calls_in("_filter_by_ownership")
    assert "drop_hidden_from_listing" in calls_in("_allowed_files"), (
        "_filter_by_ownership must subtract hidden files; without it the "
        "inputs/temp branch lists them to every non-isolated viewer"
    )
