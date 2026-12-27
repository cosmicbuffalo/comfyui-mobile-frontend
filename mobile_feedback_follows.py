"""Feedback issues this server follows on the submitter's behalf.

The feedback service issues a reply token for one issue, good only for posting
an anonymous reply to or unfollowing that issue, and only ever sent back to that
service. The browser stores it here per user so every device on the server sees
the activity banner. The server uses it to reply or stop following.

Stored in user/__mobile/feedback_follows.json as
{user_key: [{number, title, reply_token, canReply, followedAt, seenAt}, ...]}.
canReply is false when the submitter's GitHub handle was mentioned on the
issue, so they answer there instead of through the app.
"""
import asyncio
import json
import os
import threading
from urllib.parse import urlsplit

import aiohttp

import mobile_private_store
from json_cache_io import atomic_write_json, now_ms

_LOG_PREFIX = "[\033[34mMobile\033[0m]"

_FEEDBACK_ENDPOINT = "https://feedback.comfyui-mobile-frontend.com/feedback"
_SERVICE_ERRORS = {
    "invalid_json", "invalid_fields", "not_found", "not_following", "reply_on_github",
    "issue_locked", "rate_limited", "github_unavailable", "github_create_failed",
}
_MAX_TITLE_LEN = 200
_MAX_REPLY_TOKEN_LEN = 100
#: Follows kept per user; following one more forgets the oldest, so the file
#: cannot grow without bound.
MAX_FOLLOWS_PER_USER = 200

_lock = threading.Lock()
_follows = None


def _follows_path():
    return mobile_private_store.store_path("feedback_follows.json")


def _load_locked() -> dict:
    """Caller MUST already hold _lock."""
    global _follows
    if _follows is None:
        loaded = {}
        try:
            with open(_follows_path(), "r", encoding="utf-8") as f:
                loaded = json.load(f)
        except FileNotFoundError:
            pass
        except (ValueError, RecursionError) as exc:
            print(f"{_LOG_PREFIX} failed to read feedback follows, starting empty: {type(exc).__name__}", flush=True)
        _follows = loaded if isinstance(loaded, dict) else {}
        for entries in _follows.values():
            for entry in entries:
                if "reply_token" not in entry:
                    entry["reply_token"] = entry.get("replyToken", entry.get("secret"))
                entry.pop("secret", None)
                entry.pop("replyToken", None)
    return _follows


def _save_locked(follows: dict) -> None:
    global _follows
    # Persist first so a failed write never leaves memory ahead of disk.
    atomic_write_json(_follows_path(), follows, prefix=".feedback_follows.")
    _follows = follows


def _valid_number(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def list_follows(user_key: str) -> list:
    with _lock:
        return [{key: entry[key] for key in ("number", "title", "canReply", "followedAt", "seenAt")}
                for entry in _load_locked().get(user_key, [])]


def get_reply_token(user_key: str, number):
    with _lock:
        for entry in _load_locked().get(user_key, []):
            if entry.get("number") == number:
                return entry["reply_token"]
    return None


def add_follow(user_key: str, number, title, reply_token, can_reply) -> bool:
    if not _valid_number(number) or not isinstance(can_reply, bool):
        return False
    if not isinstance(title, str) or not isinstance(reply_token, str):
        return False
    title = title.strip()[:_MAX_TITLE_LEN]
    if not reply_token or len(reply_token) > _MAX_REPLY_TOKEN_LEN:
        return False
    with _lock:
        follows = dict(_load_locked())
        entries = [e for e in follows.get(user_key, []) if e.get("number") != number]
        now = now_ms()
        entries.append({"number": number, "title": title, "reply_token": reply_token, "canReply": can_reply,
                        "followedAt": now, "seenAt": now})
        follows[user_key] = entries[-MAX_FOLLOWS_PER_USER:]
        _save_locked(follows)
        return True


def mark_seen(user_key: str, number, seen_at) -> bool:
    if not _valid_number(number) or not _valid_number(seen_at):
        return False
    with _lock:
        follows = dict(_load_locked())
        entries = [dict(e) for e in follows.get(user_key, [])]
        for entry in entries:
            if entry.get("number") == number:
                entry["seenAt"] = max(entry.get("seenAt", 0), seen_at)
                follows[user_key] = entries
                _save_locked(follows)
                return True
        return False


def remove_follow(user_key: str, number, *, expected_token=None) -> bool:
    if not _valid_number(number):
        return False
    with _lock:
        follows = dict(_load_locked())
        entries = follows.get(user_key, [])
        # A new follow may have replaced this one while /forget was in flight.
        kept = [e for e in entries if e.get("number") != number
                or (expected_token is not None and e.get("reply_token") != expected_token)]
        if len(kept) == len(entries):
            return False
        if kept:
            follows[user_key] = kept
        else:
            follows.pop(user_key, None)
        _save_locked(follows)
        return True


def remove_user(user_id) -> bool:
    """Forget every issue a deleted account followed, reply tokens included.

    Called from the account-deletion sweep: nobody can sign in as that account
    again to unfollow, so its titles and tokens would otherwise sit in this
    file for good. Keyed the way the routes key it (`str(user["id"])`).
    """
    if user_id is None:
        return False
    key = str(user_id)
    with _lock:
        follows = dict(_load_locked())
        if key not in follows:
            return False
        follows.pop(key)
        _save_locked(follows)
        return True


async def post_to_service(number, token, *, body=None, website=None):
    """Return only the comment URL or a known error. Never relay raw service data."""
    endpoint = os.environ.get("COMFYUI_MOBILE_FEEDBACK_ENDPOINT", _FEEDBACK_ENDPOINT).rstrip("/")
    payload = {"number": number, "secret": token}
    action = "forget" if body is None else "reply"
    if body is not None:
        payload["body"] = body
        if website is not None:
            payload["website"] = website
    try:
        parsed = urlsplit(endpoint)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.query or parsed.fragment):
            return 502, {"error": "network_error"}
        # Shorter than the browser's own 30 seconds, so it hears the outcome.
        async with aiohttp.ClientSession() as session:
            async with session.post(f"{endpoint}/{action}", json=payload,
                                    allow_redirects=False,
                                    timeout=aiohttp.ClientTimeout(total=25)) as response:
                status = response.status
                if 300 <= status < 400:
                    return 502, {"error": "invalid_response"}
                data = await response.json()
    except asyncio.TimeoutError:
        return 504, {"error": "timeout"}
    except Exception:
        return 502, {"error": "network_error"}

    if not isinstance(data, dict):
        return 502, {"error": "invalid_response"}
    if 400 <= status < 600:
        error = data.get("error")
        if isinstance(error, str) and error in _SERVICE_ERRORS:
            return status, {"error": error}
        return status, {"error": "unknown_error"}
    if status == 200:
        if action == "forget" and data.get("ok") is True:
            return 200, {}
        url = data.get("url")
        if action == "reply" and isinstance(url, str) and url.startswith("https://") and token not in url:
            return 200, {"url": url}
    return 502, {"error": "invalid_response"}
