#!/usr/bin/env python3
"""Exercise CueForge's ComfyUI API contract against a running server.

Two ways to point it at a server:

    # Boot a throwaway ComfyUI (CPU, a free port, a temp base directory holding
    # only this node), run the checks, shut it down:
    python scripts/api-contract/check_live.py --boot --comfy /path/to/ComfyUI \
        [--python /path/to/venv/bin/python]

    # Check a server that is already running. Read-only unless --write, which
    # queues two tiny model-free prompts and creates and then removes files
    # named contract-check-* in its input/output/user directories:
    python scripts/api-contract/check_live.py --url http://127.0.0.1:8190 [--write]

It needs aiohttp, which every ComfyUI install already has. Each assertion is
tied to a contract.json id (or to a /mobile route), and the run ends with a
table of what passed, failed and was skipped. Exit 1 when a required stock
entry or any /mobile route fails.

The /mobile routes are CueForge's own, so they are checked for "answers, and
answers JSON of the right kind on this ComfyUI version", not for every field.
The routes that would reach the network (Civitai, push services, the feedback
relay) or restart the server are listed with the reason they
are skipped, and the route table is compared against what the backend
registers so a new route cannot go unlisted.
"""

import argparse
import asyncio
import json
import os
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import uuid
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
CONTRACT_PATH = os.path.join(HERE, "contract.json")
PREFIX = "contract-check"
NODE_DIR = "comfyui-mobile-frontend"
# A stand-in model file, so the model routes have something to describe.
DUMMY_MODEL = ("loras", PREFIX + ".safetensors")

# (method, path as registered, how to call it) for every /mobile route. `call`
# is (path with query, json body or None, expected JSON type) or a skip reason.
# `{upload}` / `{output}` / `{prompt_id}` are filled in from earlier steps.
MOBILE_ROUTES = [
    ("GET", "/api/capabilities", ("/api/capabilities", None, dict)),
    ("GET", "/api/cpu-stats", ("/api/cpu-stats", None, dict)),
    ("GET", "/api/history-count", ("/api/history-count", None, dict)),
    ("GET", "/api/history-page", ("/api/history-page?max_items=5", None, dict)),
    ("GET", "/api/history-item/{prompt_id}", ("/api/history-item/{prompt_id}", None, dict)),
    ("GET", "/api/preferences", ("/api/preferences", None, dict)),
    ("POST", "/api/preferences", ("/api/preferences", {}, dict)),
    ("GET", "/api/telemetry", ("/api/telemetry", None, dict)),
    ("GET", "/api/queue-metadata", ("/api/queue-metadata?prompt_id={prompt_id}", None, dict)),
    ("POST", "/api/queue-metadata", ("/api/queue-metadata", {"promptId": "{prompt_id}", "metadata": {}}, dict)),
    ("POST", "/api/queue-metadata/remap", ("/api/queue-metadata/remap", {"oldPromptId": "{prompt_id}", "newPromptId": "{prompt_id}"}, dict)),
    ("GET", "/api/files", ("/api/files?path=" + PREFIX + "&source=input", None, dict)),
    ("GET", "/api/files/state", ("/api/files/state?source=input", None, dict)),
    ("POST", "/api/files/state", ("/api/files/state", {"path": "{upload}", "source": "input", "state": "favorite", "value": True}, dict)),
    ("POST", "/api/files/mkdir", ("/api/files/mkdir", {"path": PREFIX + "/made", "source": "input"}, dict)),
    ("POST", "/api/files/rename", ("/api/files/rename", {"path": PREFIX + "/made", "source": "input", "newName": "renamed"}, dict)),
    ("POST", "/api/files/move", ("/api/files/move", {"sources": [PREFIX + "/renamed"], "destination": PREFIX + "/{dest_dir}", "source": "input"}, dict)),
    ("DELETE", "/api/files", ("/api/files", {"path": PREFIX + "/{dest_dir}/renamed", "source": "input"}, dict)),
    ("POST", "/api/files/copy-to-input", ("/api/files/copy-to-input", {"path": "{output}", "source": "output", "overwrite": True}, dict)),
    ("GET", "/api/file-metadata", ("/api/file-metadata?path={output}&source=output", None, dict)),
    ("GET", "/api/image-metadata", ("/api/image-metadata?path={output}&source=output", None, dict)),
    ("GET", "/api/workflow-availability", ("/api/workflow-availability?path={output}&source=output", None, dict)),
    ("POST", "/api/file-dimensions", ("/api/file-dimensions", {"paths": ["{output}"], "source": "output"}, dict)),
    ("POST", "/api/video-durations", ("/api/video-durations", {"paths": [], "source": "output"}, dict)),
    ("GET", "/api/thumbnail", ("/api/thumbnail?filename={output_name}&subfolder={output_subfolder}&source=output", None, "image")),
    ("GET", "/api/preview", ("/api/preview?filename={output_name}&subfolder={output_subfolder}&type=output&maxedge=32", None, "image")),
    ("GET", "/api/video/playable", "needs a video output; a model-free prompt makes none"),
    ("POST", "/api/input-aliases", ("/api/input-aliases", {"paths": ["{upload}"]}, dict)),
    ("POST", "/api/input-aliases/resolve", ("/api/input-aliases/resolve", {"aliases": []}, dict)),
    ("POST", "/api/file-prefix-aliases", ("/api/file-prefix-aliases", {"prefixes": [PREFIX + "/run"]}, dict)),
    ("POST", "/api/file-prefix-aliases/resolve", ("/api/file-prefix-aliases/resolve", {"aliases": []}, dict)),
    ("POST", "/api/workflows/folder", ("/api/workflows/folder", {"path": PREFIX + "-folder"}, dict)),
    ("DELETE", "/api/workflows/folder", ("/api/workflows/folder?path=" + PREFIX + "-folder", None, dict)),
    ("GET", "/api/userdata/own", ("/api/userdata/own?name=workflow_favorites.json", None, "saved-or-none")),
    ("GET", "/api/workflows/hidden", ("/api/workflows/hidden", None, dict)),
    ("POST", "/api/workflows/hidden", ("/api/workflows/hidden", {"base": None, "hidden": []}, dict)),
    ("GET", "/api/models/health-check", ("/api/models/health-check", None, dict)),
    ("GET", "/api/models/{prefix}/list", ("/api/models/loras/list?page=1&page_size=5", None, dict)),
    ("GET", "/api/models/{prefix}/fetch-status", ("/api/models/loras/fetch-status", None, dict)),
    ("GET", "/api/models/{prefix}/fetch-missing", ("/api/models/loras/fetch-missing", None, dict)),
    ("POST", "/api/models/{prefix}/scan", ("/api/models/loras/scan", {}, dict)),
    ("GET", "/api/models/previews", "needs a model file with a preview image"),
    ("GET", "/api/models/civitai", "reports Civitai reachability; a network call"),
    ("POST", "/api/models/{prefix}/fetch-missing", "fetches metadata from Civitai"),
    ("POST", "/api/models/{prefix}/fetch-all-civitai", "fetches metadata from Civitai"),
    ("GET", "/api/node-packs", ("/api/node-packs", None, dict)),
    ("POST", "/api/node-packs", ("/api/node-packs", {"types": ["KSampler", "SaveImage"]}, dict)),
    ("POST", "/api/self-validated-inputs", ("/api/self-validated-inputs", {"types": ["LoadImage", "KSampler"]}, dict)),
    ("GET", "/api/feedback/follows", ("/api/feedback/follows", None, dict)),
    ("POST", "/api/feedback/follows", "stores a feedback follow"),
    ("POST", r"/api/feedback/follows/{number:\d+}/reply", "posts a public reply"),
    ("POST", r"/api/feedback/follows/{number:\d+}/seen", "needs a followed issue"),
    ("DELETE", r"/api/feedback/follows/{number:\d+}", "forgets a followed issue"),
    ("GET", "/api/push/config", ("/api/push/config", None, dict)),
    ("GET", "/api/push/preferences", ("/api/push/preferences", None, dict)),
    ("POST", "/api/push/preferences", ("/api/push/preferences", {}, dict)),
    ("GET", "/api/push/app-targets", ("/api/push/app-targets", None, dict)),
    ("POST", "/api/push/subscribe", "registers a browser push subscription with a push service"),
    ("POST", "/api/push/unsubscribe", "needs a push subscription"),
    ("POST", "/api/push/unsubscribe-all", ("/api/push/unsubscribe-all", {}, dict)),
    ("POST", "/api/push/test", "sends a push notification"),
    ("POST", "/api/push/app-targets", "registers an APNs device with the relay"),
    ("POST", "/api/push/app-targets/remove", "needs an app target"),
    ("POST", "/api/push/app-targets/live-activity/remove", "needs an app target"),
    ("POST", "/api/push/app-test", "sends a push notification through the relay"),
    ("POST", "/api/restart", "restarts the server under test"),
    ("GET", "/api/progress-ws/stats", ("/api/progress-ws/stats", None, dict)),
    ("GET", "/ws/progress", "checked as a websocket below"),
    ("GET", "/assets/{path:.*}", "static assets of the built app; checked through index.html"),
    ("GET", "/", ("/", None, "html")),
    ("GET", "/{path:.*}", ("/some/client/route", None, "html")),
]


def registered_mobile_routes(repo=REPO):
    """(METHOD, path) for every route the backend adds to the /mobile sub-app."""
    found = set()
    pattern = re.compile(r"router\.add_(get|post|delete|put|patch)\(\s*r?['\"]([^'\"]+)['\"]")
    for name in os.listdir(repo):
        if name.endswith(".py") and (name.startswith("mobile_") or name == "__init__.py"):
            with open(os.path.join(repo, name), encoding="utf-8") as handle:
                for method, path in pattern.findall(handle.read()):
                    if path == "/mobile":
                        continue  # the redirect on the main app
                    found.add((method.upper(), path))
    return found


def tiny_png(width=8, height=8):
    """A valid RGB PNG, built without PIL."""
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes([200, 40, 40]) * width for _ in range(height))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


class Results:
    def __init__(self, contract):
        self.entries = {e["id"]: e for e in contract["entries"]}
        self.rows = []  # (id, status, detail, required)

    def record(self, entry_id, ok, detail="", required=None):
        if required is None:
            required = self.entries[entry_id]["required"] if entry_id in self.entries else True
        status = "ok" if ok else ("FAIL" if required else "warn")
        self.rows.append((entry_id, status, detail, required))
        return ok

    def skip(self, entry_id, reason):
        self.rows.append((entry_id, "skip", reason, False))

    def expect(self, entry_id, cond, detail):
        return self.record(entry_id, bool(cond), "" if cond else detail)

    def failed(self):
        return [r for r in self.rows if r[1] == "FAIL"]

    def report(self, label):
        print(f"\nComfyUI API contract, live: {label}")
        width = max(len(r[0]) for r in self.rows)
        for entry_id, status, detail, _ in self.rows:
            if status != "ok":
                print(f"  {status:4}  {entry_id:{width}}  {detail}")
        counts = {s: sum(1 for r in self.rows if r[1] == s) for s in ("ok", "warn", "FAIL", "skip")}
        print(f"  {counts['ok']} ok, {counts['warn']} optional missing, {counts['FAIL']} failed, {counts['skip']} skipped")
        return 1 if counts["FAIL"] else 0


def missing_keys(obj, keys):
    if not isinstance(obj, dict):
        return f"expected an object, got {type(obj).__name__}"
    absent = [k for k in keys if k not in obj]
    return f"missing {absent}" if absent else None


class Live:
    def __init__(self, base, results, write, session, model=None):
        self.model = model  # a model file the booted server has, as folder/name
        self.base = base.rstrip("/")
        self.r = results
        self.write = write
        self.s = session
        self.client_id = f"{PREFIX}-{uuid.uuid4().hex[:8]}"
        self.ctx = {}

    async def get(self, path, **kw):
        async with self.s.get(self.base + path, **kw) as resp:
            body = await resp.read()
            return resp.status, resp.headers.get("Content-Type", ""), body

    async def json(self, method, path, body=None, **kw):
        if body is not None:
            kw["json"] = body
        async with self.s.request(method, self.base + path, **kw) as resp:
            raw = await resp.read()
            try:
                data = json.loads(raw) if raw else None
            except ValueError:
                data = raw[:200]
            return resp.status, data

    # -- stock read-only ------------------------------------------------------

    async def system_stats(self):
        status, data = await self.json("GET", "/system_stats")
        spec = self.r.entries["route.system_stats"]["live"]
        problem = None if status == 200 else f"HTTP {status}"
        problem = problem or missing_keys(data, ["system", "devices"]) or missing_keys(data["system"], spec["system_fields"])
        if not problem:
            devices = data["devices"]
            if not isinstance(devices, list) or not devices:
                problem = "devices is not a non-empty list"
            else:
                problem = missing_keys(devices[0], spec["device_fields"])
        self.r.expect("route.system_stats", not problem, problem)
        return data if not problem else None

    async def object_info(self):
        status, data = await self.json("GET", "/api/object_info")
        spec = self.r.entries["route.object_info"]["live"]
        if status != 200 or not isinstance(data, dict):
            return self.r.record("route.object_info", False, f"HTTP {status}")
        problems = []
        for node_type in spec["node_types"]:
            info = data.get(node_type)
            if info is None:
                problems.append(f"{node_type} absent")
                continue
            gap = missing_keys(info, spec["type_fields"])
            if gap:
                problems.append(f"{node_type}: {gap}")
                continue
            required = (info.get("input") or {}).get("required")
            if not isinstance(required, dict) or not isinstance(info["output"], list):
                problems.append(f"{node_type}: input.required/output malformed")
                continue
            for name, spec_entry in required.items():
                if not isinstance(spec_entry, list) or not spec_entry:
                    problems.append(f"{node_type}.{name}: input spec is not a list")
                    continue
                kind = spec_entry[0]
                if isinstance(kind, list):
                    continue  # legacy combo
                if kind == "COMBO":
                    opts = spec_entry[1] if len(spec_entry) > 1 and isinstance(spec_entry[1], dict) else {}
                    if not isinstance(opts.get("options"), list):
                        problems.append(f"{node_type}.{name}: V3 combo without options list")
                elif not isinstance(kind, str):
                    problems.append(f"{node_type}.{name}: type is {type(kind).__name__}")
        self.r.expect("route.object_info", not problems, "; ".join(problems))
        status, single = await self.json("GET", "/api/object_info/KSampler")
        self.r.record("route.object_info", status == 200 and isinstance(single, dict) and "KSampler" in single,
                      f"/object_info/KSampler: HTTP {status}")

    async def simple_lists(self):
        for entry_id, path, typ in (("route.embeddings", "/api/embeddings", list),
                                    ("route.extensions", "/api/extensions", list),
                                    ("route.models", "/api/models", list),
                                    ("route.models.folder", "/api/models/checkpoints", list),
                                    ("route.settings", "/api/settings", dict),
                                    ("route.workflow_templates", "/api/workflow_templates", dict),
                                    ("route.queue.get", "/api/queue", dict)):
            status, data = await self.json("GET", path)
            ok = status == 200 and isinstance(data, typ)
            if ok and entry_id == "route.queue.get":
                gap = missing_keys(data, self.r.entries[entry_id]["live"]["response_fields"])
                ok = not gap and all(isinstance(data[k], list) for k in ("queue_running", "queue_pending"))
            self.r.record(entry_id, ok, f"{path}: HTTP {status}, {type(data).__name__}")
        status, ctype, body = await self.get("/default_workflow")
        ok = status == 200
        if ok:
            try:
                wf = json.loads(body)
                ok = isinstance(wf.get("nodes"), list) and isinstance(wf.get("links"), list)
            except ValueError:
                ok = False
        self.r.record("route.default_workflow", ok, f"HTTP {status} (the app falls back on 404/405)")
        status, _, body = await self.get("/templates/index.json")
        ok = status == 200 and body[:1] in (b"[", b"{")
        self.r.record("route.templates.index", ok, f"HTTP {status}")
        status, data = await self.json("GET", "/internal/logs/raw")
        gap = None if status == 200 else f"HTTP {status}"
        gap = gap or missing_keys(data, ["entries"])
        if not gap and data["entries"]:
            gap = missing_keys(data["entries"][0], ["m"])
        self.r.expect("route.internal.logs.raw", not gap, gap)
        status, _ = await self.json("PATCH", "/internal/logs/subscribe", {"clientId": self.client_id, "enabled": False})
        self.r.expect("route.internal.logs.subscribe", status == 200, f"HTTP {status}")

    # -- stock writes ---------------------------------------------------------

    async def settings_roundtrip(self):
        key = "CueForge.ContractCheck"
        status, _ = await self.json("POST", f"/api/settings/{key}", 7)
        ok_post = status == 200
        self.r.expect("route.settings.id.post", ok_post, f"HTTP {status}")
        status, value = await self.json("GET", f"/api/settings/{key}")
        self.r.expect("route.settings.id.get", status == 200 and value == 7, f"HTTP {status}, value {value!r}")

    async def userdata(self):
        name = f"{PREFIX}-{uuid.uuid4().hex[:6]}"
        src = f"workflows%2F{name}.json"
        dest = f"workflows%2F{name}-moved.json"
        doc = {"nodes": [], "links": [], "contract": True}
        status, _ = await self.json("POST", f"/api/userdata/{src}?overwrite=true", doc)
        self.r.expect("route.userdata.post", status == 200, f"HTTP {status}")
        status, listing = await self.json("GET", "/api/v2/userdata?path=workflows")
        fields = self.r.entries["route.userdata.list_v2"]["live"]["item_fields"]
        mine = [i for i in listing if isinstance(i, dict) and i.get("name") == f"{name}.json"] if isinstance(listing, list) else []
        self.r.expect("route.userdata.list_v2", status == 200 and mine and not missing_keys(mine[0], fields),
                      f"HTTP {status}, listed {bool(mine)}")
        status, back = await self.json("GET", f"/api/userdata/{src}")
        self.r.expect("route.userdata.get", status == 200 and back == doc, f"HTTP {status}")
        status, _ = await self.json("POST", f"/api/userdata/{src}/move/{dest}?overwrite=false")
        self.r.expect("route.userdata.move", status == 200, f"HTTP {status}")
        status, _ = await self.json("DELETE", f"/api/userdata/{dest}")
        status2, _ = await self.json("GET", f"/api/userdata/{dest}")
        self.r.expect("route.userdata.delete", status in (200, 204) and status2 == 404, f"DELETE {status}, GET after {status2}")

    async def upload_and_view(self):
        import aiohttp
        png = tiny_png()
        form = aiohttp.FormData()
        form.add_field("image", png, filename=f"{PREFIX}.png", content_type="image/png")
        form.add_field("subfolder", PREFIX)
        form.add_field("type", "input")
        form.add_field("overwrite", "true")
        status, data = await self.json("POST", "/upload/image", data=form)
        gap = None if status == 200 else f"HTTP {status}"
        gap = gap or missing_keys(data, self.r.entries["route.upload.image"]["live"]["response_fields"])
        self.r.expect("route.upload.image", not gap, gap)
        if gap:
            return
        self.ctx["upload"] = f"{data['subfolder']}/{data['name']}" if data["subfolder"] else data["name"]
        status, ctype, body = await self.get(f"/view?filename={data['name']}&subfolder={data['subfolder']}&type=input")
        self.r.expect("route.view", status == 200 and body == png, f"HTTP {status}, {len(body)} bytes, {ctype}")
        form = aiohttp.FormData()
        form.add_field("image", png, filename=f"{PREFIX}-mask.png", content_type="image/png")
        form.add_field("subfolder", PREFIX)
        form.add_field("type", "input")
        form.add_field("original_ref", json.dumps({"filename": data["name"], "subfolder": data["subfolder"], "type": "input"}))
        status, mask = await self.json("POST", "/upload/mask", data=form)
        self.r.expect("route.upload.mask", status == 200 and isinstance(mask, dict) and "name" in mask, f"HTTP {status}")

    # -- the websocket and a model-free prompt --------------------------------

    def _prompt(self, prefix):
        color = int.from_bytes(os.urandom(3), "big")  # never a cache hit across runs
        return {
            "1": {"class_type": "EmptyImage", "inputs": {"width": 16, "height": 16, "batch_size": 1, "color": color}},
            "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": prefix}},
        }

    async def run_prompt(self, ws, prompt, timeout=120):
        status, data = await self.json("POST", "/api/prompt", {"prompt": prompt, "client_id": self.client_id,
                                                               "extra_data": {"extra_pnginfo": {"workflow": {"nodes": [], "links": []}}}})
        if status != 200 or not isinstance(data, dict) or "prompt_id" not in data:
            return status, data, []
        prompt_id = data["prompt_id"]
        events = []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                msg = await ws.receive(timeout=max(0.1, deadline - time.monotonic()))
            except asyncio.TimeoutError:
                # The prompt stalled: stop it so cleanup can run, and let the
                # missing events fail their entries in the report.
                try:
                    await self.json("POST", "/api/interrupt", {"prompt_id": prompt_id})
                except Exception:
                    pass
                break
            if msg.type.name != "TEXT":
                if msg.type.name in ("CLOSED", "ERROR", "CLOSE"):
                    break
                continue
            event = json.loads(msg.data)
            data_ = event.get("data") or {}
            if data_.get("prompt_id") not in (prompt_id, None):
                continue
            events.append(event)
            if event["type"] in ("execution_success", "execution_error", "execution_interrupted") and data_.get("prompt_id") == prompt_id:
                break
        return status, data, events

    def _check_event(self, events, entry_id, prompt_id, require=None):
        kind = self.r.entries[entry_id]["check"]["event"]
        mine = [e for e in events if e["type"] == kind]
        if not mine:
            return self.r.record(entry_id, False, f"no {kind} event for the prompt")
        fields = self.r.entries[entry_id].get("live", {}).get("fields", [])
        for event in mine:
            gap = missing_keys(event.get("data"), fields)
            if gap:
                return self.r.record(entry_id, False, f"{kind}: {gap}")
        if require:
            problem = require(mine)
            if problem:
                return self.r.record(entry_id, False, problem)
        return self.r.record(entry_id, True)

    async def websocket_and_prompt(self):
        url = self.base.replace("http", "ws", 1) + f"/ws?clientId={self.client_id}"
        async with self.s.ws_connect(url, max_msg_size=0) as ws:
            try:
                first = await ws.receive(timeout=15)
            except asyncio.TimeoutError:
                self.r.record("route.ws", False, "no first frame within 15s")
                return
            self.r.record("route.ws", first.type.name == "TEXT", f"first frame {first.type.name}")
            hello = json.loads(first.data) if first.type.name == "TEXT" else {}
            spec = self.r.entries["ws.status"]["live"]
            gap = missing_keys(hello.get("data"), spec["fields"]) if hello.get("type") == "status" else "first message is not status"
            if not gap:
                node = hello["data"]
                for path in spec["path_fields"]:
                    for key in path:
                        node = node.get(key) if isinstance(node, dict) else None
                    if node is None:
                        gap = "missing " + ".".join(path)
                if not gap and spec.get("first_has_sid") and "sid" not in hello["data"]:
                    gap = "first status has no sid"
            self.r.expect("ws.status", not gap, gap)
            if not self.write:
                for entry in ("ws.execution_start", "ws.execution_cached", "ws.executing", "ws.executed",
                              "ws.execution_success", "ws.execution_error", "route.prompt.post", "route.history.get"):
                    self.r.skip(entry, "needs --write (queues a prompt)")
                return

            status, resp, events = await self.run_prompt(ws, self._prompt(f"{PREFIX}/run"))
            gap = None if status == 200 else f"HTTP {status}: {resp}"
            gap = gap or missing_keys(resp, self.r.entries["route.prompt.post"]["live"]["response_fields"])
            self.r.expect("route.prompt.post", not gap, gap)
            if gap:
                return
            prompt_id = resp["prompt_id"]
            self.ctx["prompt_id"] = prompt_id
            self._check_event(events, "ws.execution_start", prompt_id)
            self._check_event(events, "ws.execution_cached", prompt_id,
                              lambda m: None if isinstance(m[0]["data"]["nodes"], list) else "nodes is not a list")
            self._check_event(events, "ws.executing", prompt_id,
                              lambda m: None if any(e["data"]["node"] == "2" for e in m) else "never executing node 2")

            def executed_shape(m):
                out = m[-1]["data"].get("output") or {}
                images = out.get("images")
                if not isinstance(images, list) or not images:
                    return "executed.output.images is empty"
                return missing_keys(images[0], self.r.entries["route.history.get"]["live"]["output_image_fields"])
            self._check_event(events, "ws.executed", prompt_id, executed_shape)
            self._check_event(events, "ws.execution_success", prompt_id)
            for event in events:
                if event["type"] == "executed":
                    image = event["data"]["output"]["images"][0]
                    self.ctx["output_name"] = image["filename"]
                    self.ctx["output_subfolder"] = image["subfolder"]
                    self.ctx["output"] = f"{image['subfolder']}/{image['filename']}" if image["subfolder"] else image["filename"]

            # A runtime failure: SaveImage refuses a prefix outside the output folder.
            _, bad, events = await self.run_prompt(ws, self._prompt(f"../{PREFIX}-outside"))
            if isinstance(bad, dict) and "prompt_id" in bad:
                self.ctx["bad_prompt_id"] = bad["prompt_id"]
                self._check_event(events, "ws.execution_error", bad["prompt_id"])
            else:
                self.r.record("ws.execution_error", False, f"the failing prompt was not accepted: {bad}")

    async def history_and_queue(self):
        prompt_id = self.ctx.get("prompt_id")
        if not prompt_id:
            for entry in ("route.history.get", "route.history.item", "route.history.post", "route.queue.post", "route.interrupt"):
                self.r.skip(entry, "no prompt was queued")
            return
        spec = self.r.entries["route.history.get"]["live"]
        status, hist = await self.json("GET", "/api/history?max_items=10")
        entry = hist.get(prompt_id) if isinstance(hist, dict) else None
        gap = None if status == 200 else f"HTTP {status}"
        gap = gap or (None if entry else "the prompt is not in /history?max_items=10")
        gap = gap or missing_keys(entry, spec["entry_fields"]) or missing_keys(entry["status"], spec["status_fields"])
        if not gap:
            prompt = entry["prompt"]
            if not (isinstance(prompt, list) and len(prompt) >= 5 and prompt[1] == prompt_id and isinstance(prompt[2], dict)):
                gap = "prompt is not [number, prompt_id, prompt, extra_data, outputs]"
            elif entry["status"]["status_str"] != "success" or entry["status"]["completed"] is not True:
                gap = f"status {entry['status']}"
            elif not all(isinstance(m, list) and len(m) == 2 for m in entry["status"]["messages"]):
                gap = "status.messages is not [[type, data], ...]"
        self.r.expect("route.history.get", not gap, gap)
        status, one = await self.json("GET", f"/api/history/{prompt_id}")
        self.r.expect("route.history.item", status == 200 and isinstance(one, dict) and prompt_id in one, f"HTTP {status}")
        bad = self.ctx.get("bad_prompt_id")
        if bad:
            status, one = await self.json("GET", f"/api/history/{bad}")
            st = ((one or {}).get(bad) or {}).get("status") or {}
            kinds = [m[0] for m in st.get("messages", []) if isinstance(m, list) and m]
            self.r.record("route.history.item", st.get("status_str") == "error" and "execution_error" in kinds,
                          f"failed run status {st.get('status_str')!r}, messages {kinds}")
        if bad:
            await self.history_paging({prompt_id, bad})
        status, _ = await self.json("POST", "/api/interrupt", {"prompt_id": prompt_id})
        self.r.expect("route.interrupt", status == 200, f"HTTP {status}")
        status, _ = await self.json("POST", "/api/queue", {"delete": [prompt_id]})
        self.r.expect("route.queue.post", status == 200, f"HTTP {status}")

    async def history_paging(self, ran):
        """The Queue's older-runs paging past its first page: one run per page,
        the second page asked for by the first page's run as its cursor."""
        status, first = await self.json("GET", "/mobile/api/history-page?max_items=1")
        runs = list((first or {}).get("history") or {}) if status == 200 else []
        gap = None if status == 200 else f"first page HTTP {status}"
        gap = gap or (None if len(runs) == 1 and first.get("has_more") is True else f"first page {runs}, has_more {first.get('has_more')!r}")
        if not gap:
            status, second = await self.json("GET", f"/mobile/api/history-page?max_items=1&before={runs[0]}")
            older = list((second or {}).get("history") or {}) if status == 200 else []
            if status != 200:
                gap = f"second page HTTP {status}"
            elif len(older) != 1 or older[0] == runs[0] or second.get("cursor_found") is not True:
                gap = f"second page {older} after {runs}, cursor_found {second.get('cursor_found')!r}"
            elif runs[0] in ran and older[0] not in ran:
                gap = f"second page {older[0]} is not the other run this check made"
        self.r.record("mobile history-page paging", not gap, gap or "two pages of one run each", required=True)

    async def delete_history(self):
        ids = [i for i in (self.ctx.get("prompt_id"), self.ctx.get("bad_prompt_id")) if i]
        if not ids:
            return
        status, _ = await self.json("POST", "/api/history", {"delete": ids})
        _, after = await self.json("GET", f"/api/history/{ids[0]}")
        self.r.expect("route.history.post", status == 200 and after == {}, f"HTTP {status}, then {after!r}")

    # -- CueForge's own routes ------------------------------------------------

    async def mobile(self):
        status, ctype, body = await self.get("/mobile/")
        self.r.record("mobile GET /", status == 200 and b"<" in body[:200], f"HTTP {status}", required=True)
        async with self.s.get(self.base + "/mobile", allow_redirects=False) as resp:
            self.r.record("mobile GET /mobile (redirect)", resp.status in (301, 302, 307, 308), f"HTTP {resp.status}", required=True)
        registered = registered_mobile_routes()
        listed = {(m, p) for m, p, _ in MOBILE_ROUTES}
        for method, path in sorted(registered - listed):
            self.r.record(f"mobile {method} {path}", False, "registered but not in check_live.MOBILE_ROUTES", required=True)
        for method, path in sorted(listed - registered):
            self.r.record(f"mobile {method} {path}", False, "in MOBILE_ROUTES but no longer registered", required=True)
        writes = {"POST", "DELETE", "PUT", "PATCH"}
        if self.write:
            # The move needs an existing destination folder.
            status, _ = await self.json("POST", "/mobile/api/files/mkdir", {"path": PREFIX + "/dest", "source": "input"})
            if status == 200:
                self.ctx["dest_dir"] = "dest"
        if self.model:
            self.ctx["model"] = self.model
        for method, path, call in MOBILE_ROUTES:
            label = f"mobile {method} {path}"
            if isinstance(call, str):
                self.r.skip(label, call)
                continue
            if method in writes and not self.write:
                self.r.skip(label, "needs --write")
                continue
            target, body, kind = call
            text = json.dumps([target, body])
            needed = re.findall(r"\{(upload|output|output_name|output_subfolder|prompt_id|model|dest_dir)\}", text)
            if any(k not in self.ctx for k in needed):
                self.r.skip(label, f"needs {needed} from an earlier step")
                continue
            for k in needed:
                text = text.replace("{" + k + "}", str(self.ctx[k]))
            target, body = json.loads(text)
            kw = {"json": body} if body is not None else {}
            async with self.s.request(method, self.base + "/mobile" + target, **kw) as resp:
                raw = await resp.read()
                ctype = resp.headers.get("Content-Type", "")
                # "saved-or-none": a 204 is the answer for a file not saved yet.
                ok = resp.status == 200 or (kind == "saved-or-none" and resp.status == 204)
                detail = f"HTTP {resp.status}: {raw[:160]!r}"
                if ok and resp.status == 200 and kind in (dict, list, "saved-or-none"):
                    try:
                        ok = isinstance(json.loads(raw), (dict, list))
                    except ValueError:
                        ok, detail = False, f"not JSON ({ctype})"
                elif ok and kind == "image":
                    ok, detail = ctype.startswith("image/"), f"content type {ctype}"
                elif ok and kind == "html":
                    ok, detail = "html" in ctype, f"content type {ctype}"
                self.r.record(label, ok, detail, required=True)
        await self.progress_ws()

    async def progress_ws(self):
        url = self.base.replace("http", "ws", 1) + "/mobile/ws/progress"
        try:
            async with self.s.ws_connect(url) as ws:
                await ws.send_str(json.dumps({"type": "hello", "min_interval_ms": 200}))
                try:
                    msg = await ws.receive(timeout=3)
                    ok = msg.type.name in ("TEXT",) and isinstance(json.loads(msg.data), dict)
                    detail = f"first frame {msg.type.name}"
                except asyncio.TimeoutError:
                    ok, detail = True, "connected; nothing to report while idle"
                self.r.record("mobile GET /ws/progress", ok, detail, required=True)
        except Exception as exc:
            self.r.record("mobile GET /ws/progress", False, f"{type(exc).__name__}: {exc}", required=True)

    async def cleanup(self):
        for path, source in ((PREFIX, "input"), (PREFIX, "output")):
            async with self.s.request("DELETE", self.base + "/mobile/api/files", json={"path": path, "source": source}) as resp:
                await resp.read()


async def run_checks(base, write, contract, model=None):
    import aiohttp
    results = Results(contract)
    timeout = aiohttp.ClientTimeout(total=180)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        live = Live(base, results, write, session, model)
        try:
            await live.system_stats()
            await live.object_info()
            await live.simple_lists()
            if write:
                await live.settings_roundtrip()
                await live.userdata()
                await live.upload_and_view()
            else:
                for entry in ("route.settings.id.post", "route.settings.id.get", "route.userdata.post", "route.userdata.list_v2",
                              "route.userdata.get", "route.userdata.move", "route.userdata.delete", "route.upload.image",
                              "route.view", "route.upload.mask"):
                    results.skip(entry, "needs --write")
            await live.websocket_and_prompt()
            if write:
                await live.history_and_queue()
            await live.mobile()
        finally:
            # Whatever failed above, take the files and history entries the
            # run made back off the server.
            if write:
                await live.delete_history()
                await live.cleanup()
    # Stock entries this run has no way to exercise.
    seen = {r[0] for r in results.rows}
    for entry in contract["entries"]:
        if entry["id"].startswith(("route.", "ws.")) and entry["id"] not in seen:
            results.skip(entry["id"], entry.get("note") or "not exercised live; static only")
    return results


# -- booting a throwaway ComfyUI ------------------------------------------------

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def install_node(base_dir):
    """Copy this node (backend + dist) into base_dir/custom_nodes."""
    if not os.path.isfile(os.path.join(REPO, "dist", "index.html")):
        raise SystemExit("dist/index.html is missing: run `npm run build` (or fetch the release dist) first")
    dest = os.path.join(base_dir, "custom_nodes", NODE_DIR)
    ignore = shutil.ignore_patterns("node_modules", ".git", "src", "tests", "docs", "images", "scripts", "public",
                                    ".cache", "__pycache__", "*.zip", "coverage")
    shutil.copytree(REPO, dest, ignore=ignore, symlinks=False)
    models = os.path.join(base_dir, "models", DUMMY_MODEL[0])
    os.makedirs(models, exist_ok=True)
    header = json.dumps({"__metadata__": {}}).encode()
    with open(os.path.join(models, DUMMY_MODEL[1]), "wb") as handle:
        handle.write(struct.pack("<Q", len(header)) + header)
    return dest


def boot(comfy, python, port, base_dir, log_path, timeout):
    args = [python, os.path.join(comfy, "main.py"), "--cpu", "--listen", "127.0.0.1", "--port", str(port),
            "--base-directory", base_dir, "--disable-auto-launch"]
    with open(os.path.join(comfy, "comfy", "cli_args.py"), encoding="utf-8") as handle:
        cli = handle.read()
    if "--disable-api-nodes" in cli:
        args.append("--disable-api-nodes")  # skips importing the partner-node packs; faster, no network
    if "--database-url" in cli:
        args += ["--database-url", "sqlite:///" + os.path.join(base_dir, "comfyui.db")]
    env = dict(os.environ, COMFYUI_MOBILE_TELEMETRY="0", PYTHONUNBUFFERED="1", HOME=base_dir)
    log = open(log_path, "w", encoding="utf-8")
    started = time.monotonic()
    proc = subprocess.Popen(args, cwd=base_dir, stdout=log, stderr=subprocess.STDOUT, env=env,
                            start_new_session=True)
    import urllib.request
    while time.monotonic() - started < timeout:
        if proc.poll() is not None:
            log.close()
            with open(log_path, encoding="utf-8", errors="replace") as handle:
                tail = handle.read()[-3000:]
            raise SystemExit(f"ComfyUI exited with {proc.returncode} during startup:\n{tail}")
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/system_stats", timeout=2) as resp:
                if resp.status == 200:
                    return proc, log, time.monotonic() - started
        except Exception:
            time.sleep(0.5)
    stop(proc, log)
    # The base directory holding the log is removed on the way out, so show it.
    with open(log_path, encoding="utf-8", errors="replace") as handle:
        tail = handle.read()[-3000:]
    raise SystemExit(f"ComfyUI did not answer within {timeout}s:\n{tail}")


def stop(proc, log):
    try:
        os.killpg(proc.pid, signal.SIGINT)
        proc.wait(timeout=15)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            pass
    log.close()


def log_findings(log_path):
    """Startup problems with this node, read from the server log."""
    with open(log_path, encoding="utf-8", errors="replace") as handle:
        text = handle.read()
    problems = []
    if "Mobile UI enabled at" not in text:
        problems.append("the node never reported 'Mobile UI enabled'")
    node_path = os.sep + os.path.join("custom_nodes", NODE_DIR) + os.sep
    for line in text.splitlines():
        if (node_path in line or line.rstrip().endswith(NODE_DIR)) and ("IMPORT FAILED" in line or "Cannot import" in line):
            problems.append(line.strip())
    # A traceback with a frame inside the installed node. The deliberate
    # SaveImage failure the checks provoke has none.
    for block in re.split(r"(?=Traceback \(most recent call last\))", text)[1:]:
        lines = block.splitlines()
        frames = [l for l in lines if l.strip().startswith("File ") and node_path in l]
        if frames:
            last = next((l for l in lines[1:] if l and not l.startswith((" ", "\t", "Traceback"))), lines[-1])
            problems.append(f"traceback through the node at {frames[-1].strip()}: {last.strip()}")
    return problems


#: Set when main() has re-run itself under --python, so it never loops.
REEXEC_ENV = "CUEFORGE_CHECK_LIVE_REEXEC"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--url", help="check this already-running server")
    parser.add_argument("--write", action="store_true", help="with --url: also run the checks that write (see --help)")
    parser.add_argument("--boot", action="store_true", help="boot a throwaway ComfyUI from --comfy")
    parser.add_argument("--comfy", help="ComfyUI source tree to boot")
    parser.add_argument("--python", default=sys.executable, help="interpreter with ComfyUI's requirements")
    parser.add_argument("--port", type=int, default=0, help="port for --boot (default: a free one)")
    parser.add_argument("--timeout", type=int, default=300, help="seconds to wait for startup")
    parser.add_argument("--keep", action="store_true", help="keep the temp base directory")
    parser.add_argument("--json", help="write the result rows here")
    args = parser.parse_args(argv)
    try:
        import aiohttp  # noqa: F401
    except ImportError:
        # Paths as given, not resolved: a venv's python is a symlink to the
        # interpreter that made it, yet it sees the venv's packages.
        if (os.path.abspath(args.python) != os.path.abspath(sys.executable)
                and not os.environ.get(REEXEC_ENV)):
            # Started from a bare python3 (e.g. `npm run api-contract:live`):
            # carry on under ComfyUI's interpreter, which has aiohttp.
            os.environ[REEXEC_ENV] = "1"
            os.execv(args.python, [args.python, os.path.abspath(__file__)] + list(sys.argv[1:] if argv is None else argv))
        raise SystemExit("check_live.py needs aiohttp: run it with ComfyUI's Python, or pass --python")
    with open(CONTRACT_PATH, encoding="utf-8") as handle:
        contract = json.load(handle)

    if args.url:
        results = asyncio.run(run_checks(args.url, args.write, contract))
        label = args.url
    elif args.boot and args.comfy:
        comfy = os.path.abspath(args.comfy)
        port = args.port or free_port()
        base_dir = tempfile.mkdtemp(prefix="cueforge-contract-")
        try:
            install_node(base_dir)
            log_path = os.path.join(base_dir, "comfyui.log")
            print(f"booting {comfy} on 127.0.0.1:{port}, base directory {base_dir}")
            proc, log, boot_seconds = boot(comfy, args.python, port, base_dir, log_path, args.timeout)
            print(f"answered after {boot_seconds:.1f}s")
            try:
                started = time.monotonic()
                results = asyncio.run(run_checks(f"http://127.0.0.1:{port}", True, contract, "/".join(DUMMY_MODEL)))
                print(f"checks took {time.monotonic() - started:.1f}s")
            finally:
                stop(proc, log)
            for problem in log_findings(log_path):
                results.record("startup log", False, problem, required=True)
        finally:
            # Also on a failed boot: the log tail is already printed.
            if args.keep:
                print(f"kept {base_dir}")
            else:
                shutil.rmtree(base_dir, ignore_errors=True)
        label = f"{comfy} (booted)"
    else:
        parser.error("give --url, or --boot with --comfy")
    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump([{"id": i, "status": s, "detail": d, "required": r} for i, s, d, r in results.rows], handle, indent=2)
    return results.report(label)


if __name__ == "__main__":
    sys.exit(main())
