"""Every access-control decision, run against every kind of viewer.

The 4.0.0 review found six access-control bugs and they were all one mistake:
a decision that was correct for the viewer it was written against and wrong for
another. Ownership never asked for on the metadata routes. An unresolvable
viewer read as "everyone" by push and by the progress socket. A delete that
answered differently for a foreign file than for a missing one. A listing
branch that admitted anything its badge did not object to.

None of them needed a browser. Each needed the same assertion run against a
different persona, which is what this file is: one matrix over
`auth_personas.PERSONAS`, so a route that is only correct for the case its
author had in mind fails here rather than in somebody's outputs folder.

The personas, and what each is for:

``no_node``   no auth node installed — the supported single-user configuration
              every other behaviour must not break
``disabled``  installed, switched off — same answers, different route to them
``admin``     sees everything, including hidden
``owner``     an ordinary account, looking at its own file
``stranger``  an ordinary account, looking at somebody else's
``broken``    switched ON and raising — the state that turns "who is this?"
              into "everyone" if a caller reads None as unscoped
"""

import pytest

from auth_personas import (
    FOREIGN,
    OWNED,
    OWNED_CLIP,
    OWNED_SIDECAR,
    PERSONAS,
    UNGATED,
)

pytestmark = pytest.mark.parametrize("persona", PERSONAS, indirect=True)


# --- who is asking ----------------------------------------------------------

def test_only_a_broken_gate_counts_as_unresolved(persona):
    import mobile_auth

    # "No accounts here" and "cannot say" both arrive as a None viewer, and
    # only the second may deny. Conflating them is the root of findings 2 and 9.
    expected = persona.name == "broken"
    assert mobile_auth.viewer_unresolved() is expected


def test_a_prompt_owner_that_cannot_be_determined_is_distinguishable(persona):
    import mobile_auth

    owner = mobile_auth.prompt_owner_or_unknown({"owner": "u1"})
    if persona.name == "broken":
        # Must be tellable apart from "nobody owns this", or a notification
        # addressed to nobody goes to everybody.
        assert owner is mobile_auth.OWNER_UNKNOWN
    elif persona.name == "no_node":
        # Nothing to ask, so genuinely unowned rather than undetermined.
        assert owner is None
    else:
        # Deliberately NOT gated on is_enabled: a switched-off node can still
        # say who queued a job, and prompt_owner is documented as off the deny
        # path so a notification is never silenced by it.
        assert owner == "u1"


# --- reading a file ---------------------------------------------------------

def test_someone_elses_file_is_not_readable(persona):
    import mobile_routes_media as media

    viewer = None if persona.name == "broken" else persona.current_user()
    denied = media._read_denied([OWNED], viewer)

    # OWNED belongs to `owner`. Ungated servers have no boundary; an admin is
    # past it; the owner is not a stranger to their own file. `stranger` must
    # be refused, and so must `broken` — an auth node that is gating and cannot
    # answer has to deny, not wave it through.
    assert denied is (persona.name in ("stranger", "broken"))


def test_the_owner_can_still_read_their_own_file(persona):
    import mobile_routes_media as media

    if persona.name != "owner":
        pytest.skip("only meaningful for the file's owner")
    assert media._read_denied([OWNED], persona.current_user()) is False


def test_a_hidden_sidecar_cannot_be_read_through_the_clip_beside_it(
        persona, monkeypatch):
    import mobile_routes_media as media

    # The metadata routes redirect a video to its same-named image and then
    # opened it unchecked. Both paths are asked about now, so hiding either
    # closes the door.
    persona.hidden.add(OWNED_SIDECAR)
    # monkeypatch, not assignment: a bare rebind here leaks the fake into every
    # later test in the process, which is exactly what it did the first time.
    monkeypatch.setattr(
        media, "hidden_file_paths",
        lambda paths, viewer: [p for p in paths if p in persona.hidden])

    denied = media._read_denied(
        {OWNED_CLIP, OWNED_SIDECAR},
        persona.current_user() if persona.name != "broken" else None)
    # An admin may manage hidden content and so still sees it; nobody else does.
    assert denied is (persona.enabled and not persona.is_admin)


# --- listing ----------------------------------------------------------------

def test_hidden_files_leave_the_listing_for_everyone_who_cannot_manage_them(
        persona, monkeypatch):
    import mobile_files_scope as files_scope

    persona.hidden.add(OWNED)
    monkeypatch.setattr(
        files_scope, "hidden_file_paths",
        lambda paths, viewer: [p for p in paths if p in persona.hidden])

    allowed = files_scope.drop_hidden_from_listing(
        {OWNED, OWNED_CLIP}, persona.current_user()
        if persona.name != "broken" else None)

    # The inputs/temp branch never called filter_files, so a hidden input was
    # listed to every non-isolated viewer until this subtraction existed.
    if persona.enabled and not persona.is_admin:
        assert allowed == {OWNED_CLIP}
    else:
        assert allowed == {OWNED, OWNED_CLIP}


# --- deleting ---------------------------------------------------------------

def test_a_refused_delete_says_the_same_thing_whether_the_file_exists(
        persona, tmp_path):
    import mobile_files_scope as files_scope

    if persona.name != "stranger":
        pytest.skip("only a viewer who may not modify the file can probe")

    viewer = persona.current_user()
    # Both paths must sit in the OTHER account's namespace, and exactly one of
    # them must exist on disk — that difference is what the probe was reading.
    foreign_dir = tmp_path / "files" / "u1"
    foreign_dir.mkdir(parents=True)
    present = foreign_dir / "present.png"
    present.write_bytes(b"\x89PNG")
    absent = foreign_dir / "absent.png"

    # Answering "virtual" for the one that exists and "denied" for the one that
    # does not enumerated every account's filenames a probe at a time, and left
    # a content-keyed tombstone row behind for each.
    assert files_scope.delete_verdict(str(present), viewer) == "denied"
    assert files_scope.delete_verdict(str(absent), viewer) == "denied"


def test_the_owner_still_gets_a_real_delete(persona):
    import mobile_files_scope as files_scope

    verdict = files_scope.delete_verdict(
        OWNED, persona.current_user() if persona.name != "broken" else None)
    if persona.name in ("stranger", "broken"):
        # Refused either because it is not theirs, or because the gate is on
        # and cannot say whose it is.
        assert verdict == "denied"
    else:
        # None means "remove the bytes" — the owner, an admin, and every
        # ungated server.
        assert verdict is None


# --- push scoping -----------------------------------------------------------

def test_push_is_refused_rather_than_scoped_to_the_whole_server(persona):
    import mobile_routes_push

    if persona.name == "broken":
        # None would address every paired device on the server.
        with pytest.raises(mobile_routes_push._UnresolvedViewer):
            mobile_routes_push._push_owner()
    elif persona.name in UNGATED:
        # The honest unscoped answer: one user's devices ARE everyone's.
        assert mobile_routes_push._push_owner() is None
    else:
        assert mobile_routes_push._push_owner() == persona.viewer_id


# --- progress visibility ----------------------------------------------------

def test_an_undetermined_job_owner_is_not_broadcast(persona):
    import mobile_progress_ws

    viewer = {"id": persona.viewer_id, "admin": persona.is_admin,
              "foreign_ok": persona.is_admin}
    visible = mobile_progress_ws._may_see(viewer, None)

    # owner=None means "nobody owns it" on an ungated server and "could not
    # say" on a gated one; only the first is safe to put on every socket.
    assert visible is (not persona.enabled or persona.is_admin)


def test_a_job_is_visible_to_its_owner_and_to_nobody_else(persona):
    import mobile_progress_ws

    viewer = {"id": persona.viewer_id, "admin": persona.is_admin,
              "foreign_ok": persona.is_admin}
    assert mobile_progress_ws._may_see(viewer, "u1") is (
        persona.is_admin or persona.viewer_id == "u1")


# --- per-viewer state -------------------------------------------------------

def test_file_state_goes_to_a_store_the_viewer_is_entitled_to(persona):
    import mobile_common as common
    import mobile_viewer_scope as scope

    path = scope.viewer_file_state_path()
    if not persona.enabled:
        assert path == common.FILE_STATE_CACHE_PATH
    elif persona.name == "broken":
        # Quarantined, never the server-wide legacy file.
        assert path == common.UNRESOLVED_FILE_STATE_PATH
    elif persona.is_admin:
        assert path == common.FILE_STATE_CACHE_PATH
    else:
        assert path.endswith(f"file_state.u_{persona.viewer_id}.json")
