"""The history-count endpoint's hidden tally.

The queue panel filters runs of a hidden workflow out of its list while hidden
files are hidden, but its header count comes from this endpoint — which spans
the whole server-side history, not the page the client has loaded. Without a
tally measured over that same population the header advertises generations the
list isn't showing.
"""
import asyncio
import json
from types import SimpleNamespace

import pytest

import mobile_routes_system as routes

HIDDEN = routes.HIDDEN_WORKFLOW_EXTRA_DATA_KEY


def _entry(number, prompt_id, extra_data):
    # ComfyUI's history prompt tuple: (number, prompt_id, prompt,
    # extra_data, outputs_to_execute).
    return {"prompt": (number, prompt_id, {}, extra_data, []), "outputs": {}}


@pytest.fixture
def counted(monkeypatch):
    import server

    monkeypatch.setattr(
        routes, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))

    def install(history):
        queue = SimpleNamespace(history=history)
        monkeypatch.setattr(server.PromptServer, "instance",
                            SimpleNamespace(prompt_queue=queue), raising=False)
        response = asyncio.run(routes.api_history_count(SimpleNamespace()))
        return json.loads(response.body)

    return install


def test_counts_hidden_runs_separately(counted):
    body = counted({
        "a": _entry(1, "a", {}),
        "b": _entry(2, "b", {HIDDEN: True}),
        "c": _entry(3, "c", {"client_id": "x"}),
        "d": _entry(4, "d", {HIDDEN: True}),
    })
    assert body["count"] == 4
    assert body["hidden_count"] == 2


def test_only_a_true_marker_hides_a_run(counted):
    # The marker is written as a literal true; anything else is a run the user
    # can see, and must not be subtracted from the count.
    body = counted({
        "a": _entry(1, "a", {HIDDEN: False}),
        "b": _entry(2, "b", {HIDDEN: "true"}),
        "c": _entry(3, "c", {HIDDEN: 1}),
    })
    assert body["count"] == 3
    assert body["hidden_count"] == 0


def test_survives_entries_with_no_extra_data(counted):
    body = counted({
        "a": {"prompt": (1, "a"), "outputs": {}},
        "b": {"outputs": {}},
        "c": _entry(3, "c", {HIDDEN: True}),
        "d": _entry(4, "d", None),
    })
    assert body["count"] == 4
    assert body["hidden_count"] == 1


def test_empty_history_counts_zero(counted):
    assert counted({}) == {"count": 0, "hidden_count": 0}


def test_missing_history_reports_nothing(monkeypatch):
    import server

    monkeypatch.setattr(
        routes, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))
    monkeypatch.setattr(
        server.PromptServer, "instance",
        SimpleNamespace(prompt_queue=SimpleNamespace(history=None)),
        raising=False)
    response = asyncio.run(routes.api_history_count(SimpleNamespace()))
    assert json.loads(response.body) == {"count": None, "hidden_count": None}


# --- multiuser scoping ------------------------------------------------------
#
# The auth node's /history middleware filters a non-admin's list down to their
# own runs (unowned pre-gate entries are admin-only there), so the header
# total from this endpoint must count that same population — otherwise the
# TopBar advertises a server-wide figure over a three-item list.

def _owner_of(prompt_tuple):
    if isinstance(prompt_tuple, (list, tuple)) and len(prompt_tuple) > 3:
        extra = prompt_tuple[3]
        if isinstance(extra, dict):
            return extra.get("owner")
    return None


SHARED_HISTORY = {
    "a": _entry(1, "a", {"owner": "v1"}),
    "b": _entry(2, "b", {"owner": "v1", HIDDEN: True}),
    "c": _entry(3, "c", {"owner": "v2"}),
    "d": _entry(4, "d", {"owner": "v2", HIDDEN: True}),
    "e": _entry(5, "e", {}),  # pre-gate run: no owner stamped
}


@pytest.fixture
def gated(monkeypatch, counted):
    import mobile_auth

    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "prompt_owner", _owner_of)

    def count_as(user):
        monkeypatch.setattr(mobile_auth, "current_user", lambda: user)
        return counted(dict(SHARED_HISTORY))

    return count_as


def test_a_non_admin_is_counted_only_their_own_runs(gated):
    body = gated({"id": "v1", "roles": ["public"]})
    assert body["count"] == 2
    # The hidden tally spans the same scoped population: v2's hidden run and
    # the unowned entry are not on this viewer's screen to subtract.
    assert body["hidden_count"] == 1


def test_unowned_pre_gate_runs_count_for_admins_only(gated):
    body = gated({"id": "v2", "roles": ["public"]})
    assert body["count"] == 2
    assert body["hidden_count"] == 1


def test_an_admin_keeps_the_server_wide_count(gated):
    body = gated({"id": "boss", "roles": ["admin"]})
    assert body["count"] == 5
    assert body["hidden_count"] == 2


def test_no_resolvable_viewer_counts_nothing(gated):
    # Fail closed: an enabled gate with no viewer is not a license to report
    # the whole server's history.
    body = gated(None)
    assert body["count"] == 0
    assert body["hidden_count"] == 0


def test_disabled_auth_keeps_the_full_count(monkeypatch, counted):
    import mobile_auth

    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    monkeypatch.setattr(
        mobile_auth, "current_user", lambda: {"id": "v1", "roles": ["public"]})
    body = counted(dict(SHARED_HISTORY))
    assert body["count"] == 5
    assert body["hidden_count"] == 2
