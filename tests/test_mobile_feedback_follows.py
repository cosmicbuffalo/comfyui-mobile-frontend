import json

import pytest

import mobile_auth
import mobile_feedback_follows as follows
import mobile_routes_system


@pytest.fixture
def follows_file(tmp_path, monkeypatch):
    path = tmp_path / "mobile" / "feedback_follows.json"
    monkeypatch.setattr(follows, "_follows_path", lambda: str(path))
    monkeypatch.setattr(follows, "_follows", None)
    return path


def test_add_persists_and_lists_per_user(follows_file):
    assert follows.add_follow("default", 7, " Crash on save ", "s3cret", True)

    [entry] = follows.list_follows("default")
    assert entry["number"] == 7
    assert entry["title"] == "Crash on save"
    assert set(entry) == {"number", "title", "canReply", "followedAt", "seenAt"}
    assert follows.get_reply_token("default", 7) == "s3cret"
    assert entry["canReply"] is True
    assert entry["seenAt"] == entry["followedAt"]
    assert follows.list_follows("someone-else") == []
    assert json.loads(follows_file.read_text())["default"][0]["number"] == 7


def test_rejects_bad_entries(follows_file):
    assert not follows.add_follow("default", 0, "t", "s", True)
    assert not follows.add_follow("default", True, "t", "s", True)
    assert not follows.add_follow("default", "7", "t", "s", True)
    assert not follows.add_follow("default", 7, "t", "", True)
    assert not follows.add_follow("default", 7, "t", "x" * 101, True)
    assert not follows.add_follow("default", 7, "t", "s", None)
    assert not follows_file.exists()


def test_refollowing_replaces_the_entry(follows_file):
    follows.add_follow("default", 5, "t", "old", True)
    follows.add_follow("default", 6, "t", "s", True)
    follows.add_follow("default", 5, "t", "new", True)

    assert [(e["number"], follows.get_reply_token("default", e["number"])) for e in follows.list_follows("default")] == [(6, "s"), (5, "new")]


def test_seen_only_moves_forward(follows_file):
    follows.add_follow("default", 7, "t", "s", True)
    start = follows.list_follows("default")[0]["seenAt"]

    assert follows.mark_seen("default", 7, start + 1000)
    assert not follows.mark_seen("default", 7, "soon")
    assert follows.mark_seen("default", 7, start)
    assert follows.list_follows("default")[0]["seenAt"] == start + 1000
    assert not follows.mark_seen("default", 8, start)


def test_remove(follows_file):
    follows.add_follow("default", 7, "t", "s", True)

    assert follows.remove_follow("default", 7)
    assert not follows.remove_follow("default", 7)
    assert json.loads(follows_file.read_text()) == {}


def test_user_key_without_auth(monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    assert mobile_routes_system._feedback_user_key() == "default"


def test_user_key_with_auth(monkeypatch):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "current_user", lambda: {"id": 42, "roles": []})
    assert mobile_routes_system._feedback_user_key() == "42"
    # Auth on but no user (or a broken auth layer) must not fall back to the
    # shared list.
    monkeypatch.setattr(mobile_auth, "current_user", lambda: None)
    assert mobile_routes_system._feedback_user_key() is None
    # A user the auth node returns without an id is just as unresolved: it
    # must answer 403, not raise KeyError out of the handler.
    monkeypatch.setattr(mobile_auth, "current_user", lambda: {"roles": ["user"]})
    assert mobile_routes_system._feedback_user_key() is None


@pytest.mark.parametrize("token_key", ["secret", "replyToken", "reply_token"])
def test_load_and_save_token_key(follows_file, token_key):
    follows_file.parent.mkdir(parents=True)
    follows_file.write_text(json.dumps({"default": [{"number": 7, token_key: "legacy", "title": "t",
                                                     "canReply": True, "followedAt": 1, "seenAt": 1}]}))
    assert follows.get_reply_token("default", 7) == "legacy"
    assert set(follows.list_follows("default")[0]) == {"number", "title", "canReply", "followedAt", "seenAt"}
    assert follows.mark_seen("default", 7, 2)
    entry = json.loads(follows_file.read_text())["default"][0]
    assert entry["reply_token"] == "legacy"
    assert "secret" not in entry and "replyToken" not in entry


@pytest.fixture
def route_call(monkeypatch):
    import asyncio
    from types import SimpleNamespace
    monkeypatch.setattr(mobile_routes_system, "web", SimpleNamespace(
        json_response=lambda data, status=200: SimpleNamespace(data=data, status=status)))

    def call(handler, number=7, body=None):
        async def json_body():
            return body
        return asyncio.run(handler(SimpleNamespace(match_info={"number": str(number)}, json=json_body)))
    return call


@pytest.mark.parametrize("action", ["get", "add", "seen", "delete"])
def test_route_lists_never_include_tokens(follows_file, monkeypatch, route_call, service, action):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    follows.add_follow("default", 7, "t", "private", True)
    follows.add_follow("default", 8, "kept", "other", False)
    body = {"number": 7, "title": "t", "replyToken": "new", "canReply": True, "seenAt": 9999999999999}
    response = route_call(getattr(mobile_routes_system, "api_feedback_follows_" + action), body=body)
    assert response.status == 200
    assert response.data["follows"]
    for entry in response.data["follows"]:
        assert set(entry) == {"number", "title", "canReply", "followedAt", "seenAt"}


@pytest.mark.parametrize("action", ["reply", "delete"])
@pytest.mark.parametrize("user,number,expected", [("alice", 7, 200), ("alice", 8, 404),
                                                  ("bob", 7, 200), ("eve", 7, 404), (None, 7, 403)])
def test_token_use_is_scoped_to_signed_in_user(follows_file, monkeypatch, route_call, service, action, user, number, expected):
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: True)
    monkeypatch.setattr(mobile_auth, "current_user", lambda: {"id": user} if user else None)
    follows.add_follow("alice", 7, "a", "alice-token", True)
    follows.add_follow("bob", 7, "b", "bob-token", True)
    post, _ = service
    handler = getattr(mobile_routes_system, "api_feedback_follows_" + action)
    response = route_call(handler, number=number, body={"body": "a useful reply"})
    # Removing a follow that isn't there leaves the caller's list as it is.
    assert response.status == (200 if (action, expected) == ("delete", 404) else expected)
    assert "token" not in json.dumps(response.data)
    if expected == 200:
        assert post.call_args.kwargs["json"]["secret"] == user + "-token"
    else:
        post.assert_not_called()
        assert follows.get_reply_token("alice", 7) == "alice-token"


def test_a_forget_the_service_did_not_confirm_keeps_the_follow(follows_file, service, route_call):
    _, response = service
    follows.add_follow("default", 7, "t", "stored-token", True)
    response.status = 200
    response.json.return_value = {"ok": False}
    assert route_call(mobile_routes_system.api_feedback_follows_delete).status == 502
    assert follows.get_reply_token("default", 7) == "stored-token"


def test_remove_user_drops_a_deleted_accounts_follows_and_tokens(follows_file):
    follows.add_follow("42", 7, "Crash on save", "s3cret", True)
    follows.add_follow("43", 8, "Other", "t0ken", True)

    assert follows.remove_user(42)

    stored = json.loads(follows_file.read_text())
    assert "42" not in stored
    assert "s3cret" not in follows_file.read_text()
    assert follows.list_follows("43")[0]["number"] == 8
    assert not follows.remove_user(42)
    assert not follows.remove_user(None)


def test_one_user_keeps_at_most_the_newest_follows(follows_file):
    cap = follows.MAX_FOLLOWS_PER_USER
    for number in range(1, cap + 2):
        assert follows.add_follow("default", number, "t", "s", True)
    numbers = [entry["number"] for entry in follows.list_follows("default")]
    assert len(numbers) == cap
    assert 1 not in numbers and cap + 1 in numbers
    follows.add_follow("other", 1, "t", "s", True)
    assert [e["number"] for e in follows.list_follows("other")] == [1]


def test_no_route_serves_a_stored_reply_token():
    from unittest.mock import Mock

    app = Mock()
    mobile_routes_system.register_routes(app)
    paths = [call.args[0] for call in app.router.add_get.call_args_list]
    assert not any("reply-token" in path for path in paths)
    assert any(call.args[0].endswith("/reply") for call in app.router.add_post.call_args_list)


@pytest.fixture
def service(monkeypatch):
    import aiohttp
    from unittest.mock import AsyncMock, MagicMock

    monkeypatch.delenv("COMFYUI_MOBILE_FEEDBACK_ENDPOINT", raising=False)
    monkeypatch.setattr(mobile_auth, "is_enabled", lambda: False)
    session = MagicMock()
    monkeypatch.setattr(aiohttp, "ClientSession", session)
    post = MagicMock()
    session.return_value.__aenter__.return_value.post = post
    response = post.return_value.__aenter__.return_value
    response.status = 200
    response.json = AsyncMock(return_value={"ok": True, "url": "https://github.com/a/b/issues/7#issuecomment-1",
                                           "secret": "stored-token"})
    monkeypatch.setattr(follows.aiohttp, "ClientTimeout", lambda total: total)
    return post, response


def test_delete_forgets_on_server_before_removal(follows_file, route_call, service):
    post, response = service
    follows.add_follow("default", 7, "t", "stored-token", True)
    response.status = 429
    response.json.return_value = {"error": "rate_limited", "secret": "stored-token"}
    result = route_call(mobile_routes_system.api_feedback_follows_delete)
    assert result.status == 429
    assert result.data == {"error": "rate_limited"}
    assert follows.get_reply_token("default", 7) == "stored-token"
    response.status = 200
    response.json.return_value = {"ok": True}
    result = route_call(mobile_routes_system.api_feedback_follows_delete)
    assert result.status == 200
    assert result.data == {"follows": []}
    assert post.call_args.args == ("https://feedback.comfyui-mobile-frontend.com/feedback/forget",)
    assert post.call_args.kwargs["json"] == {"number": 7, "secret": "stored-token"}
    assert post.call_args.kwargs["allow_redirects"] is False
    assert post.call_args.kwargs["timeout"] == 25
    assert follows.get_reply_token("default", 7) is None


def test_reply_uses_only_stored_token_and_configured_endpoint(follows_file, service, route_call, monkeypatch):
    post, response = service
    follows.add_follow("default", 7, "t", "stored-token", True)
    body = {"body": "   long enough   ", "website": "", "secret": "injected",
            "number": 99, "endpoint": "https://other.example"}
    result = route_call(mobile_routes_system.api_feedback_follows_reply, body=body)
    assert result.status == 200
    assert result.data == {"url": response.json.return_value["url"]}
    post.assert_called_once_with("https://feedback.comfyui-mobile-frontend.com/feedback/reply",
                                 json={"number": 7, "secret": "stored-token", "body": "long enough", "website": ""},
                                 timeout=25, allow_redirects=False)
    monkeypatch.setenv("COMFYUI_MOBILE_FEEDBACK_ENDPOINT", "https://feedback.example/custom/")
    result = route_call(mobile_routes_system.api_feedback_follows_reply, body={"body": "x" * 8000})
    assert result.status == 200
    assert post.call_args.args == ("https://feedback.example/custom/reply",)
    assert "website" not in post.call_args.kwargs["json"]


@pytest.mark.parametrize("body", [None, 7, "  too short  ", "x" * 8001, "😀" * 4001])
def test_reply_body_limits(follows_file, route_call, service, body):
    follows.add_follow("default", 7, "t", "stored-token", True)
    result = route_call(mobile_routes_system.api_feedback_follows_reply, body={"body": body})
    assert result.status == 400
    assert result.data == {"error": "invalid_fields"}
    service[0].assert_not_called()


@pytest.mark.parametrize("action", ["reply", "delete"])
@pytest.mark.parametrize("status,code", [
    (400, "invalid_json"), (400, "invalid_fields"), (403, "not_following"), (403, "reply_on_github"),
    (404, "not_found"), (409, "issue_locked"), (429, "rate_limited"),
    (502, "github_unavailable"), (502, "github_create_failed"),
])
def test_service_errors(follows_file, route_call, service, action, status, code):
    _, response = service
    follows.add_follow("default", 7, "t", "stored-token", True)
    response.status = status
    response.json.return_value = {"error": code, "details": "stored-token"}
    handler = getattr(mobile_routes_system, "api_feedback_follows_" + action)
    result = route_call(handler, body={"body": "a useful reply"})
    if action == "delete" and code == "not_following":
        assert result.status == 200
        assert result.data == {"follows": []}
        assert follows.get_reply_token("default", 7) is None
    else:
        assert result.status == status
        assert result.data == {"error": code}
        assert follows.get_reply_token("default", 7) == "stored-token"


@pytest.mark.parametrize("action", ["reply", "delete"])
@pytest.mark.parametrize("failure,status,code", [
    ("redirect", 502, "invalid_response"), ("timeout", 504, "timeout"),
    ("network", 502, "network_error"), ("http", 502, "network_error"),
    ("unknown", 502, "unknown_error"), ("echo", 502, "invalid_response"),
])
def test_service_failure_never_discloses_or_drops_token(
        follows_file, service, route_call, monkeypatch, caplog, capsys, action, failure, status, code):
    import asyncio

    post, response = service
    follows.add_follow("default", 7, "t", "stored-token", True)
    if failure == "redirect":
        response.status = 307
    elif failure == "timeout":
        post.side_effect = asyncio.TimeoutError("stored-token")
    elif failure == "network":
        post.side_effect = OSError("stored-token")
    elif failure == "http":
        monkeypatch.setenv("COMFYUI_MOBILE_FEEDBACK_ENDPOINT", "http://feedback.example/feedback")
    elif failure == "unknown":
        response.status = 502
        response.json.return_value = {"error": "stored-token"}
    elif failure == "echo":
        response.json.return_value = {"url": "https://github.com/stored-token"}
    handler = getattr(mobile_routes_system, "api_feedback_follows_" + action)
    result = route_call(handler, body={"body": "a useful reply"})
    assert result.status == status
    assert result.data == {"error": code}
    assert "stored-token" not in caplog.text + str(capsys.readouterr())
    assert follows.get_reply_token("default", 7) == "stored-token"
    if failure == "http":
        post.assert_not_called()
    else:
        assert post.call_count == 1
        assert post.call_args.kwargs["allow_redirects"] is False


def test_forget_does_not_remove_a_replacement_follow(follows_file, route_call, service):
    _, response = service
    follows.add_follow("default", 7, "t", "stored-token", True)

    async def replace():
        follows.add_follow("default", 7, "replacement", "new-token", True)
        return {"ok": True}

    response.json.side_effect = replace
    result = route_call(mobile_routes_system.api_feedback_follows_delete)
    assert result.status == 200
    assert result.data["follows"][0]["title"] == "replacement"
    assert "token" not in json.dumps(result.data)
    assert follows.get_reply_token("default", 7) == "new-token"
