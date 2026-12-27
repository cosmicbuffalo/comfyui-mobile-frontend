"""Web Push (VAPID) for the mobile frontend — browser notifications on a finished
generation, with no relay and no third-party service.

How it works: the browser subscribes via its own vendor push service (Apple's
web.push.apple.com, Google's FCM, etc.) and hands us a subscription. We sign an
encrypted payload with our self-generated VAPID key and POST it directly to that
endpoint (outbound only — ComfyUI need not be internet-reachable). The vendor
wakes the page's service worker, which shows the notification.

State lives under ComfyUI's user-data dir (durable, not a regenerable cache):
  user/__mobile/push/vapid.json          — our VAPID keypair
  user/__mobile/push/subscriptions.json  — registered browser subscriptions

Sending is blocking (pywebpush uses requests), so callers on the event loop must
invoke send_completion via run_in_executor.
"""
import base64
import json
import os
import threading
from urllib.parse import urlsplit

import mobile_push_prefs as _mobile_push_prefs
from json_cache_io import atomic_write_json

_LOG_PREFIX = "[\033[34mMobile Push\033[0m]"

# Localized notification copy, keyed by the locale the frontend sent when it
# subscribed (falls back to English). Kept in sync with the frontend's
# supported locales in src/i18n/locales.ts.
_PUSH_MESSAGES = {
    "en": {
        "render_complete_title": "Render complete",
        "render_complete_body": "Your generation finished with {outputs} output(s).",
        "render_complete_body_empty": "Your generation finished.",
        "generation_failed_title": "Generation failed",
        "generation_failed_body": "A generation errored on your ComfyUI server.",
        "test_title": "Test notification",
        "test_body": "Push notifications are working \U0001f389",
    },
    "zh-CN": {
        "render_complete_title": "生成完成",
        "render_complete_body": "你的生成已完成，共 {outputs} 个输出。",
        "render_complete_body_empty": "你的生成已完成。",
        "generation_failed_title": "生成失败",
        "generation_failed_body": "你的 ComfyUI 服务器上有一个生成任务出错。",
        "test_title": "测试通知",
        "test_body": "推送通知工作正常 \U0001f389",
    },
    "zh-TW": {
        "render_complete_title": "生成完成",
        "render_complete_body": "你的生成已完成，共 {outputs} 個輸出。",
        "render_complete_body_empty": "你的生成已完成。",
        "generation_failed_title": "生成失敗",
        "generation_failed_body": "你的 ComfyUI 伺服器上有一個生成任務出錯。",
        "test_title": "測試通知",
        "test_body": "推播通知運作正常 \U0001f389",
    },
    "ja": {
        "render_complete_title": "生成が完了しました",
        "render_complete_body": "生成が完了しました（出力 {outputs} 件）。",
        "render_complete_body_empty": "生成が完了しました。",
        "generation_failed_title": "生成に失敗しました",
        "generation_failed_body": "ComfyUI サーバーで生成中にエラーが発生しました。",
        "test_title": "テスト通知",
        "test_body": "プッシュ通知は正常に動作しています \U0001f389",
    },
    "ko": {
        "render_complete_title": "생성 완료",
        "render_complete_body": "생성이 완료되었습니다(출력 {outputs}개).",
        "render_complete_body_empty": "생성이 완료되었습니다.",
        "generation_failed_title": "생성 실패",
        "generation_failed_body": "ComfyUI 서버에서 생성 중 오류가 발생했습니다.",
        "test_title": "테스트 알림",
        "test_body": "푸시 알림이 정상 작동 중입니다 \U0001f389",
    },
}


def _messages_for(locale):
    return _PUSH_MESSAGES.get(locale, _PUSH_MESSAGES["en"])

# pywebpush / cryptography are optional — if the dep isn't installed the node
# must still load, with the push endpoints reporting themselves unavailable.
try:
    from pywebpush import webpush, WebPushException
    from py_vapid import Vapid01
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    _PUSH_AVAILABLE = True
    _IMPORT_ERROR = None
except Exception as exc:  # pragma: no cover - depends on environment
    _PUSH_AVAILABLE = False
    # Sent to the client, so only the missing module's name: other import
    # errors quote the path of the file that failed.
    _IMPORT_ERROR = f"No module named '{exc.name}'" if isinstance(exc, ModuleNotFoundError) else None
    print(f"[Mobile Frontend push] web push unavailable: {exc}", flush=True)

# Contact for the VAPID `sub` claim. Push services want a mailto:/https: here as
# a way to reach the sender; some (Apple) reject a non-FQDN like "localhost".
_VAPID_SUB = "mailto:push@comfyui-mobile-frontend.com"

# Where a subscription's endpoint may point. The endpoint comes from the client,
# and this server later POSTs to it, so without a destination check any caller
# could aim that POST at a loopback or LAN service (SSRF). Browsers only ever
# hand out endpoints on their vendor's push service, so the allowlist is those
# services: an entry matches its own host and any subdomain of it. Operators
# whose browser uses another push service (a self-hosted autopush, say) add its
# host with COMFYUI_MOBILE_WEB_PUSH_HOSTS (comma-separated hostnames).
_PUSH_SERVICE_HOSTS = (
    "push.apple.com",               # Safari, iOS/iPadOS home-screen apps
    "fcm.googleapis.com",           # Chrome and most Chromium browsers
    "push.services.mozilla.com",    # Firefox
    "notify.windows.com",           # Edge (WNS)
)
_EXTRA_HOSTS_ENV = "COMFYUI_MOBILE_WEB_PUSH_HOSTS"

_lock = threading.Lock()
_vapid = None  # cached {"private_pem": str, "public_key": str, "vapid_obj": Vapid01}
_subscriptions = None  # cached dict: endpoint -> subscription_info


def is_available():
    return _PUSH_AVAILABLE


def import_error():
    return _IMPORT_ERROR


def _vapid_path():
    return _mobile_push_prefs._push_path("vapid.json")


def _subscriptions_path():
    return _mobile_push_prefs._push_path("subscriptions.json")


def _b64url_nopad(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _derive_public_key(private_pem: str) -> str:
    """Return the applicationServerKey: the uncompressed EC point (0x04||X||Y),
    base64url without padding — the exact form PushManager.subscribe expects."""
    private_key = serialization.load_pem_private_key(private_pem.encode("utf-8"), password=None)
    raw = private_key.public_key().public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )
    return _b64url_nopad(raw)


def _build_vapid(private_pem: str) -> dict:
    # pywebpush treats a bare PEM *string* as a raw base64 key and fails to parse
    # it — so hand it a Vapid01 object built from the PEM instead.
    return {
        "private_pem": private_pem,
        "public_key": _derive_public_key(private_pem),
        "vapid_obj": Vapid01.from_pem(private_pem.encode("utf-8")),
    }


def _load_or_create_vapid():
    """Load the persisted VAPID keypair, generating + saving one on first use."""
    global _vapid
    if _vapid is not None:
        return _vapid

    path = _vapid_path()
    # Only a missing or damaged key is replaced. One that can't be read right
    # now is raised, or every live subscription would silently stop working.
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        text = None
    try:
        if text is not None:
            _vapid = _build_vapid(json.loads(text)["private_pem"])
            return _vapid
    except OSError:
        raise
    except Exception as exc:
        print(f"{_LOG_PREFIX} saved VAPID key is damaged, regenerating: {type(exc).__name__}", flush=True)

    private_key = ec.generate_private_key(ec.SECP256R1())
    private_pem = private_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode("utf-8")
    # Atomic: a truncated VAPID file is rejected on the next load, which would
    # regenerate the keypair and silently invalidate every live subscription.
    atomic_write_json(path, {"private_pem": private_pem}, prefix=".vapid.")
    _vapid = _build_vapid(private_pem)
    print(f"{_LOG_PREFIX} generated new VAPID keypair", flush=True)
    return _vapid


def _load_subscriptions():
    global _subscriptions
    if _subscriptions is not None:
        return _subscriptions
    try:
        with open(_subscriptions_path(), "r", encoding="utf-8") as f:
            _subscriptions = json.load(f)
    except FileNotFoundError:
        _subscriptions = {}
    except (ValueError, RecursionError) as exc:
        print(f"{_LOG_PREFIX} failed to read subscriptions, starting empty: {exc}", flush=True)
        _subscriptions = {}
    return _subscriptions


def _save_subscriptions():
    atomic_write_json(
        _subscriptions_path(),
        _subscriptions,
        prefix=".push_subscriptions.",
    )


def get_public_key() -> str:
    """The applicationServerKey the frontend passes to PushManager.subscribe."""
    with _lock:
        return _load_or_create_vapid()["public_key"]


def _owned_subs(subs, owner):
    """The subset of `subs` (endpoint → subscription) belonging to `owner`.

    Same contract as the app-push `_owned_by`: None means a server with no
    accounts, where everyone's browsers and this person's browsers are the
    same set. With an owner, a subscription stored before this file knew about
    owners has no `user_id` and belongs to nobody — it stays silent until that
    browser re-subscribes.
    """
    if owner is None:
        return dict(subs)
    return {
        endpoint: sub for endpoint, sub in subs.items()
        if isinstance(sub, dict) and sub.get("user_id") == owner
    }


def subscription_count(owner=None) -> int:
    with _lock:
        return len(_owned_subs(_load_subscriptions(), owner))


def _configured_host(entry: str) -> str:
    """One COMFYUI_MOBILE_WEB_PUSH_HOSTS entry as a bare hostname.

    The documented form is a hostname, but a pasted endpoint URL or a
    `*.example.org` wildcard means the same thing, so both are reduced to it
    rather than silently matching nothing.
    """
    entry = entry.strip().lower()
    if "://" in entry:
        try:
            entry = urlsplit(entry).hostname or ""
        except ValueError:
            return ""
    if entry.startswith("*."):
        entry = entry[2:]
    return entry.split("/", 1)[0].rstrip(".")


def _allowed_hosts() -> set[str]:
    allowed = set(_PUSH_SERVICE_HOSTS)
    for configured in os.environ.get(_EXTRA_HOSTS_ENV, "").split(","):
        host = _configured_host(configured)
        if host:
            allowed.add(host)
    return allowed


def endpoint_allowed(endpoint) -> bool:
    """Whether this server may POST to `endpoint`: HTTPS on the default port,
    no credentials, and a host on the push-service allowlist."""
    if not isinstance(endpoint, str) or not endpoint or len(endpoint) >= 2048:
        return False
    try:
        parsed = urlsplit(endpoint)
        if (
            parsed.scheme.lower() != "https"
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.port not in (None, 443)
        ):
            return False
    except ValueError:
        return False
    host = parsed.hostname.lower().rstrip(".")
    return any(host == allowed or host.endswith("." + allowed)
               for allowed in _allowed_hosts())


def refused_host(subscription):
    """The host of a well-formed HTTPS endpoint the allowlist refuses, or None.

    Lets the subscribe route tell "this browser's push service is not on the
    list" (fixable by the operator, so worth naming) apart from a malformed
    subscription.
    """
    endpoint = subscription.get("endpoint") if isinstance(subscription, dict) else None
    if not isinstance(endpoint, str) or endpoint_allowed(endpoint):
        return None
    try:
        parsed = urlsplit(endpoint)
        if parsed.scheme.lower() != "https" or not parsed.hostname:
            return None
    except ValueError:
        return None
    return parsed.hostname.lower()


def _endpoint_of(subscription) -> str:
    if isinstance(subscription, dict):
        endpoint = subscription.get("endpoint")
        if endpoint_allowed(endpoint):
            return endpoint
    return ""


def add_subscription(subscription, locale=None, owner=None) -> bool:
    """Store a PushSubscription ({endpoint, keys:{p256dh, auth}}). Idempotent —
    keyed by endpoint, so re-subscribing the same browser updates in place.
    `locale` (optional) is remembered so completion notifications can be sent
    in the user's language."""
    endpoint = _endpoint_of(subscription)
    keys = subscription.get("keys") if isinstance(subscription, dict) else None
    if not endpoint or not isinstance(keys, dict) or "p256dh" not in keys or "auth" not in keys:
        return False
    with _lock:
        subs = _load_subscriptions()
        stored = dict(subscription)
        if isinstance(locale, str) and locale:
            stored["locale"] = locale
        # Whose browser this is, so completions reach the person whose job
        # finished. Preserved on re-subscribe with auth off, so briefly
        # disabling accounts does not orphan every subscription.
        existing = subs.get(endpoint)
        if isinstance(owner, str) and owner:
            stored["user_id"] = owner
        elif isinstance(existing, dict) and existing.get("user_id"):
            stored["user_id"] = existing["user_id"]
        subs[endpoint] = stored
        _save_subscriptions()
    return True


def remove_subscription(endpoint: str, owner=None) -> bool:
    if not isinstance(endpoint, str) or not endpoint:
        return False
    with _lock:
        subs = _load_subscriptions()
        stored = subs.get(endpoint)
        if stored is None:
            return False
        # Unsubscribing somebody else's browser is not a thing one account may
        # do to another. With no accounts, every subscription is "mine". A
        # subscription with NO owner (registered before this file knew about
        # accounts) is removable by whoever presents its endpoint: the
        # endpoint is a capability URL only that browser holds, and a
        # signed-in user must be able to shed their own pre-accounts
        # registration without it belonging to anybody first.
        stored_owner = stored.get("user_id") if isinstance(stored, dict) else None
        if owner is not None and stored_owner and stored_owner != owner:
            return False
        del subs[endpoint]
        _save_subscriptions()
        return True


def remove_owned_subscriptions(owner) -> int:
    """Drop every subscription belonging to `owner`; the count removed.

    The logout sweep: a shared device must not keep receiving the signed-out
    account's completions. Owner-scoped only — unowned legacy subscriptions
    are shed one at a time through remove_subscription, since nothing ties
    them to this account.
    """
    if not isinstance(owner, str) or not owner:
        return 0
    with _lock:
        subs = _load_subscriptions()
        dead = [endpoint for endpoint, stored in subs.items()
                if isinstance(stored, dict) and stored.get("user_id") == owner]
        for endpoint in dead:
            del subs[endpoint]
        if dead:
            _save_subscriptions()
        return len(dead)


def _send_one(subscription, payload_json: str, vapid_obj):
    """Send to a single subscription. Returns 'ok', 'gone', or 'error'."""
    try:
        webpush(
            subscription_info=subscription,
            data=payload_json,
            vapid_private_key=vapid_obj,
            vapid_claims={"sub": _VAPID_SUB},
            ttl=600,
        )
        return "ok"
    except WebPushException as exc:
        status = getattr(getattr(exc, "response", None), "status_code", None)
        # 404/410 mean the subscription is permanently dead (unsubscribed,
        # browser data cleared) — caller should forget it.
        if status in (404, 410):
            return "gone"
        print(f"{_LOG_PREFIX} push send failed (status={status})", flush=True)
        return "error"
    except Exception as exc:
        print(f"{_LOG_PREFIX} push send error: {type(exc).__name__}", flush=True)
        return "error"


_warned_unowned = False


def _warn_unowned_once(skipped: int) -> None:
    global _warned_unowned
    if _warned_unowned:
        return
    _warned_unowned = True
    print(
        f"{_LOG_PREFIX} {skipped} subscription(s) are not attached to an "
        f"account and were skipped. Re-enable notifications in the app to "
        f"receive them on this server.",
        flush=True,
    )


def _send_grouped(build_payload, data=None, owner=None) -> dict:
    """Fan out one notification per locale group so each subscription receives
    copy in its own language. `build_payload(locale)` returns (title, body).
    Blocking — call via loop.run_in_executor from async code."""
    if not _PUSH_AVAILABLE:
        return {"sent": 0, "pruned": 0, "total": 0}
    with _lock:
        vapid = _load_or_create_vapid()
        stored = dict(_load_subscriptions())  # snapshot; send outside the lock
    subs = _owned_subs(stored, owner)
    skipped = len(stored) - len(subs)
    if skipped:
        # Worth saying out loud once: "my notifications stopped after we
        # turned on accounts" is otherwise an unexplainable silence.
        _warn_unowned_once(skipped)
    if not subs:
        return {"sent": 0, "pruned": 0, "total": 0}

    # A subscription stored before the allowlist existed, or whose host has
    # since been removed from COMFYUI_MOBILE_WEB_PUSH_HOSTS, is discarded
    # without being contacted.
    dead = []
    for endpoint, subscription in subs.items():
        target = subscription.get("endpoint") if isinstance(subscription, dict) else None
        if not endpoint_allowed(endpoint) or target != endpoint:
            dead.append(endpoint)
            try:
                host = urlsplit(endpoint).hostname
            except (TypeError, ValueError):
                host = None
            print(f"{_LOG_PREFIX} dropping subscription to {host or 'an invalid endpoint'}: "
                  f"not a known push service (add it to {_EXTRA_HOSTS_ENV} if it is one)",
                  flush=True)

    groups = {}
    for endpoint, subscription in subs.items():
        if endpoint in dead:
            continue
        locale = subscription.get("locale") if isinstance(subscription, dict) else None
        groups.setdefault(locale or "en", []).append((endpoint, subscription))

    sent = 0
    for locale, group in groups.items():
        title, body = build_payload(locale)
        payload = {"title": title, "body": body}
        if data:
            payload["data"] = data
        payload_json = json.dumps(payload)
        for endpoint, subscription in group:
            result = _send_one(subscription, payload_json, vapid["vapid_obj"])
            if result == "ok":
                sent += 1
            elif result == "gone":
                dead.append(endpoint)

    if dead:
        with _lock:
            current = _load_subscriptions()
            for endpoint in dead:
                current.pop(endpoint, None)
            _save_subscriptions()

    return {"sent": sent, "pruned": len(dead), "total": len(subs)}


def send_completion(prompt_id: str, status: str, outputs: int,
                    image_url: str = None, click_url: str = None,
                    owner=None) -> dict:
    """Build + send the 'generation finished' notification. image_url (optional)
    is shown in the notification; click_url is opened when it's tapped."""
    data = {"prompt_id": prompt_id, "status": status}
    if image_url:
        data["image"] = image_url
    if click_url:
        data["url"] = click_url

    def build_payload(locale):
        messages = _messages_for(locale)
        if status == "error":
            return messages["generation_failed_title"], messages["generation_failed_body"]
        if outputs:
            body = messages["render_complete_body"].format(outputs=outputs)
        else:
            body = messages["render_complete_body_empty"]
        return messages["render_complete_title"], body

    return _send_grouped(build_payload, data=data, owner=owner)


def send_test(owner=None) -> dict:
    """Send a test notification in each subscriber's language."""
    def build_payload(locale):
        messages = _messages_for(locale)
        return messages["test_title"], messages["test_body"]

    return _send_grouped(build_payload, data={"test": True}, owner=owner)
