"""Node type -> the pack whose frontend scripts belong to it.

`python_module` cannot be trusted for this: a pack that re-exports ComfyUI's
global NODE_CLASS_MAPPINGS gets every earlier class stamped with its name, and
a pack's web directory may be registered under its pyproject name rather than
its folder. The route answers from where each class is defined.
"""
import asyncio
import importlib.util
import json
import os
import sys
import threading
from types import SimpleNamespace

import pytest

import mobile_node_packs as packs


def _pack(tmp_path, folder, source, web=None):
    root = tmp_path / "custom_nodes" / folder
    (root / "nodes").mkdir(parents=True)
    (root / "nodes" / "defs.py").write_text(source)
    if web:
        (root / web).mkdir()
    spec = importlib.util.spec_from_file_location(f"_test_pack_{folder.replace('-', '_')}", root / "nodes" / "defs.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return root, module


def test_pack_comes_from_the_defining_file_not_relative_python_module(tmp_path):
    canvas_root, canvas = _pack(tmp_path, "CanvasPack", "class SizeCanvas: pass\n", web="web")
    greedy_root, greedy = _pack(tmp_path, "greedy_pack", "class Own: pass\n", web="static")
    # What a pack's `from nodes import *` does: ComfyUI stamps the later pack's
    # name on a class another pack defined.
    canvas.SizeCanvas.RELATIVE_PYTHON_MODULE = "custom_nodes.greedy_pack"
    result = packs.resolve_node_packs(
        ["SizeCanvas", "Own"],
        {"SizeCanvas": canvas.SizeCanvas, "Own": greedy.Own},
        {"CanvasPack": str(canvas_root), "greedy_pack": str(greedy_root)},
        {"CanvasPack": str(canvas_root / "web"), "greedy_pack": str(greedy_root / "static")},
    )
    assert result == {"SizeCanvas": "CanvasPack", "Own": "greedy_pack"}


def test_web_key_is_the_registered_project_name(tmp_path):
    root, module = _pack(tmp_path, "comfyui-impact-like", "class Detailer: pass\n", web="js")
    result = packs.resolve_node_packs(
        ["Detailer"], {"Detailer": module.Detailer},
        {"comfyui-impact-like": str(root)},
        {"ComfyUI-Impact-Like": str(root / "js")},
    )
    assert result == {"Detailer": "ComfyUI-Impact-Like"}


def test_types_without_frontend_scripts_or_unknown_resolve_to_none(tmp_path):
    root, module = _pack(tmp_path, "no_web", "class Plain: pass\n")
    other_root, _ = _pack(tmp_path, "AAA_first", "class Other: pass\n", web="web")
    single = tmp_path / "custom_nodes" / "single_file.py"
    single.write_text("class SingleFile: pass\n")
    spec = importlib.util.spec_from_file_location("_test_single_file", single)
    single_module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(single_module)
    result = packs.resolve_node_packs(
        ["Plain", "SingleFile", "Missing", "Builtin"],
        {"Plain": module.Plain, "SingleFile": single_module.SingleFile, "Builtin": int},
        # A single-file pack's directory is custom_nodes itself, which holds
        # every other pack's web directory: it must not claim one of them.
        {"no_web": str(root), "AAA_first": str(other_root), str(single)[:-3]: str(tmp_path / "custom_nodes")},
        {"AAA_first": str(other_root / "web")},
    )
    assert result == {"Plain": None, "SingleFile": None, "Missing": None, "Builtin": None}


def test_class_from_a_module_missing_from_sys_modules(tmp_path):
    # Packs that load their node files with spec_from_file_location and never
    # register them: inspect cannot look the module up, the methods still
    # know their file.
    root = tmp_path / "custom_nodes" / "LoosePack"
    (root / "nodes").mkdir(parents=True)
    (root / "web").mkdir()
    (root / "nodes" / "defs.py").write_text("class Loose:\n    def run(self):\n        pass\n\nclass Bare:\n    RELATIVE_PYTHON_MODULE = 'custom_nodes.LoosePack'\n")
    spec = importlib.util.spec_from_file_location("loosepack.nodes.defs", root / "nodes" / "defs.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert "loosepack.nodes.defs" not in sys.modules
    result = packs.resolve_node_packs(
        ["Loose", "Bare"], {"Loose": module.Loose, "Bare": module.Bare},
        {"LoosePack": str(root)}, {"LoosePack": str(root / "web")},
    )
    assert result == {"Loose": "LoosePack", "Bare": "LoosePack"}


def test_frontend_only_types_come_from_the_scripts_that_register_them(tmp_path):
    web = tmp_path / "NotesPack" / "web"
    (web / "node_modules").mkdir(parents=True)
    (web / "notes.js").write_text(
        'const TYPE = "Sticky Note (notes)";\n'
        'LiteGraph.registerNodeType(TYPE, StickyNote);\n'
        "LiteGraph.registerNodeType('Plain Label', Label);\n"
        'class Big { static type = "Big Note"; register() { LiteGraph.registerNodeType(this.type, Big); } }\n'
        'class Base { static setUp() { LiteGraph.registerNodeType(this.type, this); } }\nEditor.type = "Editor Note";\n'
        "LiteGraph.registerNodeType(unknownName, X);\n"
    )
    (web / "node_modules" / "dep.js").write_text("LiteGraph.registerNodeType('Vendored', X);")
    assert packs.frontend_node_types({"NotesPack": str(web)}) == {
        "Sticky Note (notes)": "NotesPack", "Plain Label": "NotesPack", "Big Note": "NotesPack", "Editor Note": "NotesPack",
    }


def test_only_names_a_script_really_registers_are_found():
    text = (
        '// LiteGraph.registerNodeType("Old Constant", Constant)\n'
        ' * LiteGraph.registerNodeType("Documented", X)\n'
        'Base.type = "__NEED_CLASS_TYPE__";\n'
        'Base.setUp = function () { LiteGraph.registerNodeType(this.type, this); };\n'
        'Collector.title = "Collector";\nOther.title = "A title";\n'
        'LiteGraph.registerNodeType(Collector.title, Collector);\n'
    )
    assert packs.registered_types_in(text) == ["Collector"]


def test_rgthree_names_come_from_its_table():
    text = 'const T = { FAST: addRgthree("Fast Groups Bypasser"), SEED: addRgthree("Seed") };'
    assert packs.registered_types_in(text) == ["Fast Groups Bypasser (rgthree)"]


def test_listing_leaves_out_types_the_server_defines(server_nodes, monkeypatch):
    monkeypatch.setattr(packs, "_frontend", {"FrontendNode": "RoutePack", "RouteNode": "RoutePack"})
    response = asyncio.run(packs.api_frontend_node_types(None))
    assert json.loads(response.body) == {"types": {"FrontendNode": "RoutePack"}}


def test_route_answers_a_frontend_only_type(server_nodes, monkeypatch):
    monkeypatch.setattr(packs, "_frontend", {"Sticky Note (notes)": "RoutePack"})
    _, body = _call({"types": ["Sticky Note (notes)", "RouteNode"]})
    assert body == {"packs": {"Sticky Note (notes)": "RoutePack", "RouteNode": "RoutePack"}}


def _call(body):
    response = asyncio.run(_call_route(body))
    return response.status, json.loads(response.body)


async def _call_route(body):
    request = SimpleNamespace(json=lambda: _json(body))
    return await packs.api_node_packs(request)


async def _json(body):
    if isinstance(body, Exception):
        raise body
    return body


@pytest.fixture
def server_nodes(tmp_path, monkeypatch):
    root, module = _pack(tmp_path, "RoutePack", "class RouteNode: pass\n", web="web")
    monkeypatch.setattr(packs, "_server_tables", lambda: (
        {"RouteNode": module.RouteNode, "Hidden": module.RouteNode, "Builtin": int},
        {"RoutePack": str(root)},
        {"RoutePack": str(root / "web")},
    ))
    monkeypatch.setattr(packs, "_cache", {})
    monkeypatch.setattr(packs, "_frontend", None)
    monkeypatch.setattr(packs, "web", SimpleNamespace(
        json_response=lambda body, status=200: SimpleNamespace(status=status, body=json.dumps(body).encode())))


def test_route_answers_only_the_requested_types(server_nodes):
    status, body = _call({"types": ["RouteNode", "Nope"]})
    assert status == 200
    # "Hidden" exists on the server but was not asked about.
    assert body == {"packs": {"RouteNode": "RoutePack", "Nope": None}}


def test_route_caches_only_registered_or_discovered_types(server_nodes, monkeypatch):
    monkeypatch.setattr(packs, "_frontend", {"FrontendNode": "RoutePack"})
    types = ["RouteNode", "Builtin", "FrontendNode", "Unknown"]
    expected_cache = {"RouteNode": "RoutePack", "Builtin": None, "FrontendNode": "RoutePack"}
    status, body = _call({"types": types})
    assert status == 200
    assert body == {"packs": {**expected_cache, "Unknown": None}}
    assert packs._cache == expected_cache


def test_concurrent_cold_requests_share_an_off_loop_frontend_scan(server_nodes, monkeypatch):
    loop_thread = threading.get_ident()
    scan_threads = []

    def scan(web_dirs):
        scan_threads.append(threading.get_ident())
        return {"FrontendNode": "RoutePack"}

    monkeypatch.setattr(packs, "frontend_node_types", scan)

    async def request_both():
        return await asyncio.gather(
            _call_route({"types": ["FrontendNode"]}),
            _call_route({"types": ["Unknown"]}),
        )

    frontend, unknown = asyncio.run(request_both())
    assert json.loads(frontend.body) == {"packs": {"FrontendNode": "RoutePack"}}
    assert json.loads(unknown.body) == {"packs": {"Unknown": None}}
    assert len(scan_threads) == 1
    assert scan_threads[0] != loop_thread


@pytest.mark.parametrize("body", [ValueError("not json"), ["RouteNode"], {"types": "RouteNode"}, {"types": [1]}])
def test_route_rejects_malformed_bodies(server_nodes, body):
    status, _ = _call(body)
    assert status == 400


def test_cancelling_one_waiter_keeps_the_shared_scan_for_the_others(server_nodes, monkeypatch):
    release = threading.Event()
    started = threading.Event()
    scans = []

    def scan(web_dirs):
        scans.append(1)
        started.set()
        release.wait(5)
        return {"FrontendNode": "RoutePack"}

    monkeypatch.setattr(packs, "frontend_node_types", scan)
    monkeypatch.setattr(packs, "_frontend_scan", None)

    async def run():
        first = asyncio.ensure_future(_call_route({"types": ["FrontendNode"]}))
        second = asyncio.ensure_future(_call_route({"types": ["FrontendNode"]}))
        while not started.is_set():
            await asyncio.sleep(0.01)
        first.cancel()
        await asyncio.sleep(0.05)
        # A request arriving now must join the running scan, not start another.
        third = asyncio.ensure_future(_call_route({"types": ["FrontendNode"]}))
        await asyncio.sleep(0.05)
        release.set()
        return await second, await third

    second, third = asyncio.run(run())
    assert json.loads(second.body) == {"packs": {"FrontendNode": "RoutePack"}}
    assert json.loads(third.body) == {"packs": {"FrontendNode": "RoutePack"}}
    assert len(scans) == 1
