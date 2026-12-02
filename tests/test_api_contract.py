"""Keep scripts/api-contract honest about the code it describes.

The contract is only useful while it matches the callers: an entry pointing at
code that has moved, or a /mobile route the live check never calls, is a check
that silently stopped checking. These run in the backend suite, without
ComfyUI. Set COMFYUI_SRC to a ComfyUI tree to also run the static layer
against it.
"""

import importlib.util
import json
import os
import textwrap

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHECK_DIR = os.path.join(REPO, "scripts", "api-contract")


def _load(name):
    spec = importlib.util.spec_from_file_location(f"api_contract_{name}", os.path.join(CHECK_DIR, f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check_static = _load("check_static")
check_live = _load("check_live")
CONTRACT = check_static.load_contract()
ENTRIES = CONTRACT["entries"]


def test_entries_are_well_formed():
    ids = [e["id"] for e in ENTRIES]
    assert len(ids) == len(set(ids)), "duplicate contract ids"
    for entry in ENTRIES:
        assert isinstance(entry["required"], bool), entry["id"]
        assert entry.get("since"), entry["id"]
        assert entry.get("callers"), f"{entry['id']} names no caller"
        if not entry["required"]:
            assert entry.get("fallback"), f"optional {entry['id']} does not say what happens without it"


def test_floor_is_the_newest_required_since():
    # The README's floor has to cover every required entry. Optional entries
    # may be newer: their fallback is what an older ComfyUI gets.
    def key(tag):
        return tuple(int(p) for p in tag.lstrip("v").split("."))
    required = [e["since"] for e in ENTRIES if e["required"] and e["since"].startswith("v")]
    assert key(max(required, key=key)) <= key(CONTRACT["floor"])


@pytest.mark.parametrize("entry", ENTRIES, ids=lambda e: e["id"])
def test_every_caller_still_relies_on_it(entry):
    for caller in entry["callers"]:
        path = os.path.join(REPO, caller["file"])
        assert os.path.isfile(path), f"{entry['id']}: {caller['file']} does not exist"
        with open(path, encoding="utf-8") as handle:
            assert caller["needle"] in handle.read(), (
                f"{entry['id']}: {caller['file']} no longer contains {caller['needle']!r}; "
                f"update the contract entry to point at the code that uses it now")


def test_live_check_lists_every_mobile_route():
    registered = check_live.registered_mobile_routes(REPO)
    listed = {(m, p) for m, p, _ in check_live.MOBILE_ROUTES}
    assert registered, "found no /mobile routes; the route pattern no longer matches"
    assert sorted(registered - listed) == [], "add these routes to check_live.MOBILE_ROUTES (a call or a skip reason)"
    assert sorted(listed - registered) == [], "these routes in check_live.MOBILE_ROUTES are no longer registered"


# -- the checkers themselves, against a tree small enough to read ------------

FAKE_TREE = {
    "server.py": """
        class BinaryEventTypes:
            PREVIEW_IMAGE = 1
        class PromptServer:
            instance = None
            def __init__(self):
                PromptServer.instance = self
                self.client_id = None
            def send_sync(self, event, data, sid=None):
                pass
            def add_routes(self, routes):
                @routes.get("/history/{prompt_id}")
                async def h(request):
                    self.send_sync("executing", {})
    """,
    "execution.py": """
        MAXIMUM_HISTORY_SIZE = 10000
        class PromptQueue:
            def __init__(self):
                self.history = {}
            def get_history(self, prompt_id=None, max_items=None, offset=-1):
                pass
    """,
}


@pytest.fixture
def fake_tree(tmp_path):
    for rel, text in FAKE_TREE.items():
        (tmp_path / rel).write_text(textwrap.dedent(text))
    return check_static.Checker(check_static.Source(tree=str(tmp_path)))


@pytest.mark.parametrize("check, holds", [
    ({"kind": "method", "module": "execution", "class": "PromptQueue", "name": "get_history", "params": ["prompt_id", "offset"]}, True),
    ({"kind": "method", "module": "execution", "class": "PromptQueue", "name": "get_history", "params": ["map_function"]}, False),
    ({"kind": "method", "module": "server", "class": "PromptServer", "name": "send_sync", "positional": ["event", "data", "sid"]}, True),
    ({"kind": "method", "module": "server", "class": "PromptServer", "name": "send_sync", "positional": ["data", "event"]}, False),
    ({"kind": "attr", "module": "server", "class": "PromptServer", "name": "client_id"}, True),
    ({"kind": "attr", "module": "server", "class": "PromptServer", "name": "last_node_id"}, False),
    ({"kind": "attr", "module": "server", "class": "PromptServer", "name": "instance", "class_level": True}, True),
    ({"kind": "attr", "module": "execution", "class": "PromptQueue", "name": "history"}, True),
    ({"kind": "name", "module": "execution", "name": "MAXIMUM_HISTORY_SIZE"}, True),
    ({"kind": "name", "module": "nodes", "name": "NODE_CLASS_MAPPINGS"}, False),
    ({"kind": "route", "method": "GET", "path": "/history/{prompt_id}"}, True),
    ({"kind": "route", "method": "POST", "path": "/history/{prompt_id}"}, False),
    ({"kind": "ws_event", "event": "executing"}, True),
    ({"kind": "ws_event", "event": "execution_cached"}, False),
    ({"kind": "consts", "modules": ["protocol", "server"], "class": "BinaryEventTypes", "values": {"PREVIEW_IMAGE": 1}}, True),
    ({"kind": "consts", "modules": ["protocol", "server"], "class": "BinaryEventTypes", "values": {"TEXT": 3}}, False),
])
def test_static_checker_tells_present_from_absent(fake_tree, check, holds):
    reason = fake_tree.check({"id": "x", "check": check, "required": True})
    assert (reason is None) == holds, reason


def test_live_log_scan_blames_only_the_node(tmp_path):
    node = os.path.join("custom_nodes", check_live.NODE_DIR)
    log = tmp_path / "comfyui.log"
    log.write_text("\n".join([
        "Traceback (most recent call last):",
        '  File "/srv/comfy/nodes.py", line 1, in save_images',
        "Exception: saving outside the output folder",
        "[Mobile Frontend] Mobile UI enabled at: /mobile",
        "Traceback (most recent call last):",
        f'  File "/srv/base/{node}/mobile_static.py", line 9, in on_startup',
        "AttributeError: 'PromptQueue' object has no attribute 'mutex'",
    ]))
    problems = check_live.log_findings(str(log))
    assert len(problems) == 1 and "mobile_static.py" in problems[0] and "mutex" in problems[0]
    log.write_text("nothing from the node\n")
    assert check_live.log_findings(str(log)) == ["the node never reported 'Mobile UI enabled'"]


@pytest.mark.skipif(not os.environ.get("COMFYUI_SRC"), reason="set COMFYUI_SRC to a ComfyUI tree")
def test_static_contract_holds_on_comfyui_src():
    source = check_static.Source(tree=os.environ["COMFYUI_SRC"])
    results = check_static.run(source, CONTRACT)
    missing = [(e["id"], r) for e, r in results if r and e["required"]]
    assert missing == []


def test_a_prompt_that_never_finishes_is_interrupted_not_a_traceback():
    import asyncio

    live = check_live.Live("http://127.0.0.1:1", None, True, None)
    calls = []

    async def fake_json(method, path, body=None, **kw):
        calls.append((method, path))
        return 200, {"prompt_id": "stalled"}

    class SilentSocket:
        async def receive(self, timeout=None):
            raise asyncio.TimeoutError

    live.json = fake_json
    status, data, events = asyncio.run(live.run_prompt(SilentSocket(), {}, timeout=0.2))
    assert (status, data["prompt_id"], events) == (200, "stalled", [])
    assert ("POST", "/api/interrupt") in calls


def test_a_boot_timeout_prints_the_server_log(tmp_path, capsys):
    import sys

    comfy = tmp_path / "comfy"
    (comfy / "comfy").mkdir(parents=True)
    (comfy / "comfy" / "cli_args.py").write_text("")
    (comfy / "main.py").write_text(
        "import time\nprint('still importing custom nodes', flush=True)\ntime.sleep(60)\n")
    log_path = tmp_path / "comfyui.log"
    with pytest.raises(SystemExit) as caught:
        check_live.boot(str(comfy), sys.executable, check_live.free_port(), str(tmp_path),
                        str(log_path), 2)
    assert "still importing custom nodes" in str(caught.value)


def test_a_venv_python_linked_to_this_interpreter_is_still_re_executed(tmp_path, monkeypatch):
    import builtins
    import sys

    venv_python = tmp_path / "venv" / "bin" / "python"
    venv_python.parent.mkdir(parents=True)
    venv_python.symlink_to(os.path.realpath(sys.executable))
    real_import = builtins.__import__

    def no_aiohttp(name, *args, **kwargs):
        if name == "aiohttp":
            raise ImportError(name)
        return real_import(name, *args, **kwargs)

    execs = []
    monkeypatch.setattr(builtins, "__import__", no_aiohttp)
    monkeypatch.setattr(check_live.os, "execv", lambda path, argv: execs.append(path) or (_ for _ in ()).throw(SystemExit(0)))
    monkeypatch.delenv(check_live.REEXEC_ENV, raising=False)
    with pytest.raises(SystemExit):
        check_live.main(["--python", str(venv_python), "--url", "http://127.0.0.1:1"])
    assert execs == [str(venv_python)]
    # Once re-executed, it does not loop when that python lacks aiohttp too.
    execs.clear()
    monkeypatch.setenv(check_live.REEXEC_ENV, "1")
    with pytest.raises(SystemExit) as caught:
        check_live.main(["--python", str(venv_python), "--url", "http://127.0.0.1:1"])
    assert execs == [] and "aiohttp" in str(caught.value)


def test_import_with_a_git_ref_is_a_usage_error(tmp_path):
    with pytest.raises(SystemExit) as caught:
        check_static.main(["--git", str(tmp_path), "--ref", "v0.3.46", "--import"])
    assert caught.value.code == 2
