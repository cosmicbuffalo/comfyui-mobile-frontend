"""Inputs a node validates itself are read from its validate function's signature.

ComfyUI skips its combo and min/max checks for an input named as an argument of
the node's ``VALIDATE_INPUTS`` (or V3 ``validate_inputs``), and for every input
when the function takes ``**kwargs``. The route reports the same set.
"""
import asyncio
import json
import sys
from types import ModuleType, SimpleNamespace

import mobile_validate_inputs as mvi


class Plain:
    pass


class NamedArgs:
    @classmethod
    def VALIDATE_INPUTS(cls, model_name, n_ctx):
        return True


class Kwargs:
    @classmethod
    def VALIDATE_INPUTS(cls, **kwargs):
        return True


class TypesOnly:
    @classmethod
    def VALIDATE_INPUTS(cls, input_types):
        return True


def test_named_arguments_are_the_validated_inputs_as_comfyui_reads_them():
    # getfullargspec keeps a bound classmethod's `cls`, as ComfyUI's list does.
    assert mvi.self_validated_inputs(NamedArgs) == ["cls", "model_name", "n_ctx"]


def test_kwargs_means_every_input():
    assert mvi.self_validated_inputs(Kwargs) is mvi.ALL_INPUTS


def test_a_node_without_a_validate_function_is_not_reported():
    assert mvi.self_validated_inputs(Plain) is None
    assert mvi.resolve_self_validated(["Plain", "NamedArgs", "Unknown"], {
        "Plain": Plain, "NamedArgs": NamedArgs,
    }) == {"NamedArgs": ["cls", "model_name", "n_ctx"]}


def test_input_types_is_reported_verbatim():
    assert mvi.self_validated_inputs(TypesOnly) == ["cls", "input_types"]


def test_v3_node_reports_its_validate_inputs_override(monkeypatch):
    internal = ModuleType("comfy_api.internal")

    class Base:
        @classmethod
        def validate_inputs(cls, **kwargs):  # the placeholder
            return True

    class V3Node(Base):
        @classmethod
        def validate_inputs(cls, choice):
            return True

    class V3Plain(Base):
        pass

    def first_real_override(node_class, name):
        attr = getattr(node_class, name)
        return None if attr.__func__ is Base.__dict__[name].__func__ else attr

    internal._ComfyNodeInternal = Base
    internal.first_real_override = first_real_override
    package = ModuleType("comfy_api")
    package.internal = internal
    monkeypatch.setitem(sys.modules, "comfy_api", package)
    monkeypatch.setitem(sys.modules, "comfy_api.internal", internal)
    assert mvi.self_validated_inputs(V3Node) == ["cls", "choice"]
    assert mvi.self_validated_inputs(V3Plain) is None


def test_route_answers_only_the_asked_types(monkeypatch):
    fake_nodes = ModuleType("nodes")
    fake_nodes.NODE_CLASS_MAPPINGS = {"NamedArgs": NamedArgs, "Kwargs": Kwargs}
    monkeypatch.setitem(sys.modules, "nodes", fake_nodes)
    # aiohttp is a stub in the backend suite: answer with what was passed.
    monkeypatch.setattr(mvi.web, "json_response",
                        lambda data, status=200: SimpleNamespace(body=json.dumps(data), status=status), raising=False)

    class Request:
        def __init__(self, body):
            self._body = body

        async def json(self):
            return self._body

    response = asyncio.run(mvi.api_self_validated_inputs(Request({"types": ["Kwargs", "Plain"]})))
    assert json.loads(response.body) == {"inputs": {"Kwargs": True}}
    bad = asyncio.run(mvi.api_self_validated_inputs(Request({"types": "Kwargs"})))
    assert bad.status == 400


def test_route_is_registered_on_the_mobile_app():
    routes = []
    app = SimpleNamespace(router=SimpleNamespace(add_post=lambda path, handler: routes.append(path)))
    mvi.register_routes(app)
    assert routes == ["/api/self-validated-inputs"]
