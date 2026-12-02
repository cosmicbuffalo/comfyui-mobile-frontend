"""The history-page endpoint: the runs just older than the client's oldest.

Core's /history offset counts from the oldest entry and the auth node filters
the answer after slicing, so the client pages by cursor and the server turns
that cursor into a page.
"""
import asyncio
import json
import threading
from types import SimpleNamespace

import pytest

import mobile_routes_system as routes


class FakeQueue:
    def __init__(self, history):
        self.history = history
        self.mutex = threading.RLock()

    # Core's PromptQueue.get_history list path, verbatim in behaviour.
    def get_history(self, prompt_id=None, max_items=None, offset=-1, map_function=None):
        with self.mutex:
            out = {}
            i = 0
            if offset < 0 and max_items is not None:
                offset = len(self.history) - max_items
            for k in self.history:
                if i >= offset:
                    out[k] = self.history[k]
                    if max_items is not None and len(out) >= max_items:
                        break
                i += 1
            return out


class Query(dict):
    def getall(self, key, default):
        value = self.get(key)
        if value is None:
            return default
        return value if isinstance(value, list) else [value]


def _entry(owner=None):
    return {"prompt": [0, "x", {}, {"owner": owner} if owner else {}, []], "outputs": {}}


def _owner_of(prompt_tuple):
    extra = prompt_tuple[3] if isinstance(prompt_tuple, list) and len(prompt_tuple) > 3 else None
    return extra.get("owner") if isinstance(extra, dict) else None


@pytest.fixture
def page(monkeypatch):
    import server

    monkeypatch.setattr(
        routes, "web", SimpleNamespace(
            json_response=lambda body, status=200: SimpleNamespace(
                status=status, body=json.dumps(body).encode())))

    def fetch(history, **query):
        monkeypatch.setattr(server.PromptServer, "instance",
                            SimpleNamespace(prompt_queue=FakeQueue(history)), raising=False)
        response = asyncio.run(routes.api_history_page(SimpleNamespace(query=Query(query))))
        return response.status, json.loads(response.body)

    return fetch


def _history(n):
    return {f"p{i}": _entry() for i in range(n)}


def test_pages_backwards_from_the_cursor(page):
    status, body = page(_history(30), before="p20", max_items="5")
    assert status == 200
    assert list(body["history"]) == ["p15", "p16", "p17", "p18", "p19"]
    assert body["has_more"] is True
    assert body["cursor_found"] is True


def test_last_page_reports_no_more(page):
    _, body = page(_history(30), before="p3", max_items="5")
    assert list(body["history"]) == ["p0", "p1", "p2"]
    assert body["has_more"] is False


def test_nothing_older_than_the_oldest_run(page):
    _, body = page(_history(3), before="p0", max_items="5")
    assert body == {"history": {}, "has_more": False, "cursor_found": True}


def test_runs_added_after_the_cursor_do_not_move_the_page(page):
    history = _history(30)
    history.update({f"new{i}": _entry() for i in range(4)})
    _, body = page(history, before="p20", max_items="5")
    assert list(body["history"]) == ["p15", "p16", "p17", "p18", "p19"]


def test_a_deleted_cursor_falls_back_to_the_next_candidate(page):
    history = _history(30)
    del history["p20"]
    _, body = page(history, before=["p20", "p21", "p22"], max_items="5")
    assert list(body["history"]) == ["p15", "p16", "p17", "p18", "p19"]


def test_earliest_candidate_anchors_and_runs_deleted_older_are_not_skipped(page):
    history = _history(30)
    del history["p20"]
    del history["p18"]
    _, body = page(history, before=["p22", "p20", "p21"], max_items="5")
    assert list(body["history"]) == ["p14", "p15", "p16", "p17", "p19"]


def test_no_surviving_cursor_is_reported(page):
    _, body = page(_history(5), before=["gone1", "gone2"], max_items="5")
    assert body == {"history": {}, "has_more": True, "cursor_found": False}


def test_no_cursor_pages_from_the_newest_end(page):
    _, body = page(_history(8), max_items="3")
    assert list(body["history"]) == ["p5", "p6", "p7"]
    assert body["has_more"] is True


def test_rejects_a_non_integer_size(page):
    status, _ = page(_history(3), max_items="ten")
    assert status == 400


def test_clamps_the_page_size(page):
    _, body = page(_history(500), max_items="100000")
    assert len(body["history"]) == routes.HISTORY_PAGE_MAX_ITEMS


SHARED = {
    "a1": _entry("v1"),
    "b1": _entry("v2"),
    "a2": _entry("v1"),
    "u": _entry(),  # pre-gate run: no owner stamped
    "b2": _entry("v2"),
    "a3": _entry("v1"),
    "b3": _entry("v2"),
    "a4": _entry("v1"),
}


@pytest.fixture
def gated(monkeypatch, page):
    import mobile_auth

    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "prompt_owner", _owner_of)

    def fetch_as(user, **query):
        monkeypatch.setattr(mobile_auth, "current_user", lambda: user)
        return page(dict(SHARED), **query)

    return fetch_as


def test_a_non_admin_pages_through_only_their_own_runs(gated):
    _, body = gated({"id": "v1", "roles": ["public"]}, before="a4", max_items="2")
    assert list(body["history"]) == ["a2", "a3"]
    assert body["has_more"] is True
    _, body = gated({"id": "v1", "roles": ["public"]}, before="a2", max_items="2")
    assert list(body["history"]) == ["a1"]
    assert body["has_more"] is False


def test_only_visible_runs_can_anchor_a_member_page(gated):
    viewer = {"id": "v1", "roles": []}
    _, body = gated(viewer, before=["b1", "a3"], max_items="5")
    assert body["cursor_found"] is True
    assert list(body["history"]) == ["a1", "a2"]
    _, body = gated(viewer, before="b1", max_items="5")
    assert body == {"history": {}, "has_more": True, "cursor_found": False}


def test_unowned_runs_are_admin_only(gated):
    _, body = gated({"id": "v2", "roles": ["public"]}, before="b3", max_items="5")
    assert list(body["history"]) == ["b1", "b2"]
    _, body = gated({"id": "boss", "roles": ["admin"]}, before="b3", max_items="5")
    assert list(body["history"]) == ["b1", "a2", "u", "b2", "a3"]


def test_no_resolvable_viewer_gets_nothing(gated):
    _, body = gated(None, max_items="5")
    assert body["history"] == {}
    assert body["has_more"] is False
