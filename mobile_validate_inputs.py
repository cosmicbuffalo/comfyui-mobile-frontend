"""Which inputs a node type checks itself, in its own ``VALIDATE_INPUTS``.

ComfyUI skips its own checks on an input that the node's validate function
takes as an argument: no combo membership test, no min/max. It finds those
inputs by reading the function's signature (``execution.validate_inputs``):

- a V1 node's ``VALIDATE_INPUTS``; a V3 node's ``validate_inputs`` override;
- every named argument is one it validates itself, and a ``**kwargs`` means
  all of them.

``object_info`` doesn't carry this, so a card would call a value the node
accepts (a number saved before an input became a list, a label the node maps
itself) "missing on the server". The frontend asks here for the types it
has and skips that note for these inputs.

Only the types a client asks about are answered: it already has them from
``object_info``, which the auth node filters per user, so nothing here tells a
user about node types they cannot see.
"""

import inspect

from aiohttp import web

MAX_TYPES = 5000

#: The answer for a validate function with ``**kwargs``: every input.
ALL_INPUTS = True


def _validate_function(node_class):
    """The function ComfyUI calls to validate ``node_class``, or None."""
    try:
        from comfy_api.internal import _ComfyNodeInternal, first_real_override
    except Exception:
        _ComfyNodeInternal = None
    if (
        _ComfyNodeInternal is not None
        and isinstance(node_class, type)
        and issubclass(node_class, _ComfyNodeInternal)
    ):
        return first_real_override(node_class, "validate_inputs")
    return getattr(node_class, "VALIDATE_INPUTS", None)


def self_validated_inputs(node_class):
    """``ALL_INPUTS``, the list of argument names, or None when there is none.

    The names are ``getfullargspec(...).args`` as ComfyUI reads them, so a
    bound classmethod's ``cls`` is included, as it is in ComfyUI's own list.
    """
    try:
        function = _validate_function(node_class)
        if function is None:
            return None
        spec = inspect.getfullargspec(function)
    except Exception:
        return None
    if spec.varkw is not None:
        return ALL_INPUTS
    return list(spec.args) or None


def resolve_self_validated(types, node_class_mappings):
    """``{type: answer}`` for the asked types that have a validate function."""
    out = {}
    for node_type in types:
        node_class = node_class_mappings.get(node_type)
        if node_class is None:
            continue
        answer = self_validated_inputs(node_class)
        if answer is not None:
            out[node_type] = answer
    return out


async def api_self_validated_inputs(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "expected a JSON body"}, status=400)
    types = body.get("types") if isinstance(body, dict) else None
    if not isinstance(types, list) or not all(isinstance(t, str) for t in types):
        return web.json_response({"error": "types must be a list of strings"}, status=400)
    import nodes

    types = list(dict.fromkeys(types))[:MAX_TYPES]
    return web.json_response({"inputs": resolve_self_validated(types, nodes.NODE_CLASS_MAPPINGS)})


def register_routes(mobile_app):
    mobile_app.router.add_post('/api/self-validated-inputs', api_self_validated_inputs)
