# Server settings

These environment variables are for people who run ComfyUI for others or maintain a fork. A normal install needs none of them. Each one is read from the environment ComfyUI runs under, so set it where ComfyUI is started, then **restart ComfyUI**.

## Variables

| Variable | Default | What it does |
|---|---|---|
| `COMFYUI_MOBILE_WEB_PUSH_HOSTS` | *(empty)* | Extra push services that browser notifications may be sent to. See [Allowing another push service](#allowing-another-push-service). |
| `COMFYUI_MOBILE_APP_PUSH_RELAYS` | *(empty)* | Extra relay origins for iOS app notifications, for operators running their own relay. See [CUEFORGE_PRIVACY.md](./CUEFORGE_PRIVACY.md#where-it-can-be-sent). |
| `COMFYUI_MOBILE_APP_PUSH` | on | Set to `0` to turn off iOS app notification pairing entirely. |
| `COMFYUI_MOBILE_TELEMETRY` | *(unset)* | `0` turns anonymous operational telemetry off, `1` forces it on; unset leaves it to **Preferences → Share operational telemetry**, which is on by default. See [CUEFORGE_PRIVACY.md](./CUEFORGE_PRIVACY.md#operational-telemetry). |
| `COMFYUI_MOBILE_CIVITAI_METADATA` | *(unset)* | `0` stops model-metadata lookups on CivitAI, `1` forces them on; unset leaves it to **Preferences → Fetch model details from CivitAI**, which is on by default. See [CUEFORGE_PRIVACY.md](./CUEFORGE_PRIVACY.md#civitai-model-metadata). |
| `COMFYUI_MOBILE_TELEMETRY_DEPLOYMENT` | `prod` | Labels this server's telemetry as `dev`, `review` or `prod`, so test servers can be filtered out. |

## Setting one

How to set one depends on how you start ComfyUI:

- **From a shell:** `COMFYUI_MOBILE_WEB_PUSH_HOSTS=push.example.org python main.py --listen`
- **A systemd service:** add `Environment=COMFYUI_MOBILE_WEB_PUSH_HOSTS=push.example.org` under `[Service]`, then `systemctl daemon-reload` and restart the service.
- **Windows portable (`run_nvidia_gpu.bat` and friends):** add `set COMFYUI_MOBILE_WEB_PUSH_HOSTS=push.example.org` on a line before the one that starts ComfyUI.
- **Docker:** `-e COMFYUI_MOBILE_WEB_PUSH_HOSTS=push.example.org` on `docker run`, or an `environment:` entry in Compose.

## Allowing another push service

Browser notifications are sent by your server to the push service run by the user's browser vendor. The server only sends to the services mainstream browsers use, and refuses any other address. Without that check, anyone who can reach your server could make it send requests to other machines on your network.

The built-in list covers:

| Service | Used by |
|---|---|
| `push.apple.com` | Safari on macOS, and Home Screen web apps on iPhone and iPad |
| `fcm.googleapis.com` | Chrome, and most Chromium-based browsers (Brave, Opera, Vivaldi) |
| `push.services.mozilla.com` | Firefox |
| `notify.windows.com` | Edge |

**You only need this setting if** a user's browser uses a push service that isn't listed, for example a Firefox build pointed at a self-hosted push server. When that happens, the user sees *"This server doesn't send to this browser's push service (…)"* in **Preferences → Notifications**, and the ComfyUI log shows the exact host to add:

```
[Mobile Push] refused a subscription to push.example.org: not a known push service. If this is the browser's real push service, add push.example.org to COMFYUI_MOBILE_WEB_PUSH_HOSTS and restart ComfyUI.
```

Rules for the value:

- It's a comma-separated list of hostnames, for example `push.example.org,push.example.net`.
- Each entry also covers its subdomains, so `example.org` allows `push.example.org` as well. `*.example.org` and a pasted `https://…` URL work too; only the hostname is used.
- Endpoints must use HTTPS on the standard port (443). A push service on any other port can't be allowed.
- Removing a host takes effect on restart. Subscriptions to that host are deleted the next time a notification is sent, without the server contacting them.

> [!CAUTION]
> Only add a host you know is a real push service. Every host on this list is somewhere your server will POST to at a client's request. Never add `localhost`, an IP address, or a machine on your own network.

## Running your own feedback service

Only a fork that hosts its own feedback service needs this. Set both to the same HTTPS address:

- `VITE_FEEDBACK_ENDPOINT` when you build the app. The browser sends new feedback and checks for activity there. An empty value turns feedback off.
- `COMFYUI_MOBILE_FEEDBACK_ENDPOINT` where ComfyUI runs. The server sends replies and unfollows there.

If you set only the first, replies and unfollows still go to this project's service.
