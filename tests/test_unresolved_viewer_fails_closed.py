"""A gate that is on but cannot name the viewer must deny, not serve everyone.

`current_user()` and `prompt_owner()` both answer None for two different
situations: "there are no accounts here" and "the auth node could not say".
The first legitimately means unscoped — with one user, everyone's things and
this person's things are the same set. The second means unknown, and every
scoping path downstream reads None as *everyone*, so conflating them turns a
momentarily-broken gate into a disclosure.
"""

import types

import pytest

import mobile_auth
import mobile_progress_ws


class _Api:
    """Stand-in auth node whose calls can be made to fail individually."""

    def __init__(self, enabled=True, user=None, raises=False):
        self._enabled = enabled
        self._user = user
        self._raises = raises

    def is_enabled(self):
        return self._enabled

    def current_user(self):
        if self._raises:
            raise RuntimeError("auth node exploded")
        return self._user


@pytest.fixture
def install(monkeypatch):
    def _install(**kwargs):
        api = _Api(**kwargs)
        monkeypatch.setattr(mobile_auth, "_resolve", lambda: api)
        # _warn_once dedupes on message; clear it so each case reports.
        if hasattr(mobile_auth, "_warned"):
            try:
                mobile_auth._warned.clear()
            except Exception:
                pass
        return api
    return _install


# --- mobile_auth.viewer_unresolved -----------------------------------------

def test_no_auth_node_is_not_unresolved(monkeypatch):
    monkeypatch.setattr(mobile_auth, "_resolve", lambda: None)
    # Nothing is gating, so an absent viewer is the honest unscoped answer.
    assert mobile_auth.viewer_unresolved() is False


def test_gate_off_is_not_unresolved(install):
    install(enabled=False, user=None)
    assert mobile_auth.viewer_unresolved() is False


def test_gate_on_with_a_viewer_is_resolved(install):
    install(enabled=True, user={"id": "u1"})
    assert mobile_auth.viewer_unresolved() is False


def test_gate_on_but_viewer_raises_is_unresolved(install):
    install(enabled=True, raises=True)
    assert mobile_auth.viewer_unresolved() is True


def test_gate_on_with_no_viewer_is_unresolved(install):
    install(enabled=True, user=None)
    assert mobile_auth.viewer_unresolved() is True


def test_a_viewer_without_an_id_is_unresolved(install):
    install(enabled=True, user={"name": "someone"})
    assert mobile_auth.viewer_unresolved() is True


def test_an_explicit_viewer_is_honoured(install):
    install(enabled=True, raises=True)
    # Callers that already resolved the viewer must not be punished for the
    # ContextVar being unavailable wherever they are.
    assert mobile_auth.viewer_unresolved({"id": "u1"}) is False


# --- push routes ------------------------------------------------------------

def test_push_owner_raises_rather_than_scoping_to_everyone(install):
    import mobile_routes_push

    install(enabled=True, raises=True)
    with pytest.raises(mobile_routes_push._UnresolvedViewer):
        mobile_routes_push._push_owner()


def test_push_owner_still_returns_none_without_accounts(install):
    import mobile_routes_push

    install(enabled=False, user=None)
    # The honest unscoped answer, and the one the push modules are built on.
    assert mobile_routes_push._push_owner() is None


def test_push_owner_returns_the_id_when_resolved(install):
    import mobile_routes_push

    install(enabled=True, user={"id": "u7"})
    assert mobile_routes_push._push_owner() == "u7"


@pytest.mark.asyncio
async def test_a_broken_gate_refuses_the_request(install):
    import mobile_routes_push

    install(enabled=True, raises=True)

    async def handler(request):
        mobile_routes_push._push_owner()
        raise AssertionError("handler should not get past the owner lookup")

    wrapped = mobile_routes_push._refuse_when_unscopable(handler)
    # aiohttp's web module is stubbed in this environment, so the response
    # object is a mock; what matters is the status it was asked to build.
    mobile_routes_push.web.json_response.reset_mock()
    await wrapped(object())
    _, kwargs = mobile_routes_push.web.json_response.call_args
    assert kwargs.get("status") == 503


@pytest.mark.asyncio
async def test_a_healthy_gate_passes_through(install):
    import mobile_routes_push

    install(enabled=True, user={"id": "u1"})
    sentinel = object()

    async def handler(request):
        return sentinel

    wrapped = mobile_routes_push._refuse_when_unscopable(handler)
    assert await wrapped(object()) is sentinel


# --- progress socket --------------------------------------------------------

def _viewer(**kwargs):
    base = {"id": None, "admin": False, "foreign_ok": False}
    base.update(kwargs)
    return base


def test_an_unowned_job_stays_public_without_accounts(install):
    install(enabled=False, user=None)
    assert mobile_progress_ws._may_see(_viewer(id="u1"), None) is True


def test_an_undetermined_owner_is_hidden_while_accounts_are_on(install):
    install(enabled=True, user={"id": "u1"})
    # prompt_owner returned None because it could not say, not because the job
    # is ownerless — broadcasting would disclose it to the whole server.
    assert mobile_progress_ws._may_see(_viewer(id="u1"), None) is False


def test_an_admin_still_sees_an_undetermined_owner(install):
    install(enabled=True, user={"id": "root"})
    assert mobile_progress_ws._may_see(_viewer(id="root", admin=True), None) is True
    assert mobile_progress_ws._may_see(_viewer(id="u2", foreign_ok=True), None) is True


def test_ownership_still_decides_a_known_owner(install):
    install(enabled=True, user={"id": "u1"})
    assert mobile_progress_ws._may_see(_viewer(id="u1"), "u1") is True
    assert mobile_progress_ws._may_see(_viewer(id="u2"), "u1") is False


# --- the file-state store must not be shared by unresolvable viewers ---------

def test_a_viewer_without_an_id_gets_the_quarantine_store(install, monkeypatch):
    """Without this the path interpolates to file_state.u_None.json.

    Every request with an id-less viewer would then read and write one shared
    store — the same conflation of "unknown" with a real identity that the
    rest of this file is about.
    """
    import mobile_common as common
    import mobile_viewer_scope as scope

    install(enabled=True, user={"name": "no id here"})
    path = scope.viewer_file_state_path()
    assert path == common.UNRESOLVED_FILE_STATE_PATH


def test_a_non_string_role_does_not_take_the_request_down(install):
    """The hand-rolled copy dropped is_admin's isinstance guard, so a role that
    was not a string raised on casefold."""
    import mobile_viewer_scope as scope

    install(enabled=True, user={"id": "u1", "roles": ["user", 7, None]})
    # Resolves to that viewer's own store rather than raising.
    assert scope.viewer_file_state_path().endswith("file_state.u_u1.json")


def test_an_admin_still_gets_the_legacy_global_store(install):
    import mobile_common as common
    import mobile_viewer_scope as scope

    install(enabled=True, user={"id": "root", "roles": ["admin"]})
    assert scope.viewer_file_state_path() == common.FILE_STATE_CACHE_PATH


# --- sign-out from an app without the native bridge -------------------------

def _remove_request(body):
    class _Request:
        async def json(self):
            return body
    return _Request()


def _response_body(mobile_routes_push):
    args, _ = mobile_routes_push.web.json_response.call_args
    return args[0]


@pytest.mark.asyncio
async def test_all_mine_unpairs_only_the_signing_out_accounts_devices(install, monkeypatch):
    import mobile_app_push
    import mobile_routes_push

    install(enabled=True, user={"id": "u1"})
    swept = []
    monkeypatch.setattr(mobile_routes_push, "_app_push_pairing_enabled", True)
    monkeypatch.setattr(mobile_app_push, "remove_owned_targets",
                        lambda owner: swept.append(owner) or 2)
    mobile_routes_push.web.json_response.reset_mock()

    await mobile_routes_push.api_push_app_targets_remove(_remove_request({"all_mine": True}))

    assert swept == ["u1"]
    assert _response_body(mobile_routes_push) == {"ok": True, "removed": 2}


@pytest.mark.asyncio
async def test_all_mine_removes_nothing_without_accounts(install, monkeypatch):
    """With no accounts the owner is None, which the store reads as every
    device on the server: that is never what one sign-out means."""
    import mobile_app_push
    import mobile_routes_push

    install(enabled=False, user=None)
    swept = []
    monkeypatch.setattr(mobile_routes_push, "_app_push_pairing_enabled", True)
    monkeypatch.setattr(mobile_app_push, "remove_owned_targets",
                        lambda owner: swept.append(owner) or 5)
    mobile_routes_push.web.json_response.reset_mock()

    await mobile_routes_push.api_push_app_targets_remove(_remove_request({"all_mine": True}))

    assert swept == []
    assert _response_body(mobile_routes_push) == {"ok": True, "removed": 0}
