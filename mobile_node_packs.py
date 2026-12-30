"""Which custom-node pack's frontend scripts belong to a node type.

The extension host loads a pack's desktop scripts only for workflows that use
one of its node types, so it needs node type -> ``/extensions/<key>/``.
``object_info``'s ``python_module`` is not a reliable source for that:

- it is ``RELATIVE_PYTHON_MODULE``, which ComfyUI stamps on every class in a
  pack's ``NODE_CLASS_MAPPINGS``. A pack that re-exports ComfyUI's own global
  mapping (``from nodes import *`` inside a package resolves to ComfyUI's
  ``nodes``) re-stamps every class loaded before it with its own name;
- it names the pack's folder, while the web directory is registered under the
  ``pyproject`` project name when the pack has one.

So the pack is found from the file that defines the class, and its web key
from the web directory inside that pack's folder.

A type with no Python class at all is frontend-only (a note, a label, a
preset picker registered with ``LiteGraph.registerNodeType``). Its pack is
the one whose scripts register it, found by reading them.

Only the types a client asks about are answered: it already has them from
``object_info``, which the auth node filters per user, so nothing here tells a
user about node types they cannot see.
"""

import asyncio
import inspect
import os
import re

from aiohttp import web

MAX_TYPES = 5000


def _norm(path):
    return os.path.normcase(os.path.abspath(path))


def _within(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def _pack_roots(loaded_module_dirs):
    """Loaded pack folders. A single-file pack's directory is the custom_nodes
    folder itself, which holds every other pack: it is not a pack folder."""
    roots = {_norm(d) for d in loaded_module_dirs.values()}
    return [r for r in roots if not any(o != r and _within(o, r) for o in roots)]


def web_keys_by_pack_dir(loaded_module_dirs, extension_web_dirs):
    """{pack folder: web key} for packs whose web directory lies inside them."""
    roots = _pack_roots(loaded_module_dirs)
    matches = {}
    for key, web_dir in extension_web_dirs.items():
        path = _norm(web_dir)
        owners = [r for r in roots if _within(path, r)]
        if owners:
            matches.setdefault(max(owners, key=len), []).append(key)
    out = {}
    for root, keys in matches.items():
        # A pack folder holds one web directory; prefer the one registered
        # by folder name if a pack somehow has both.
        folder = os.path.basename(root)
        out[root] = folder if folder in keys else sorted(keys)[0]
    return out


def _defining_file(cls):
    try:
        return inspect.getsourcefile(cls) or inspect.getfile(cls)
    except (TypeError, OSError):
        pass
    # A module loaded with spec_from_file_location and never put in
    # sys.modules: inspect cannot find it by name, but the class's own
    # functions still carry the file they were compiled from.
    for value in vars(cls).values():
        func = getattr(value, "__func__", value)
        code = getattr(func, "__code__", None)
        if code is not None and code.co_filename and not code.co_filename.startswith("<"):
            return code.co_filename
    return None


def pack_dir_of_class(cls, pack_dirs):
    """The loaded pack folder containing the file that defines ``cls``."""
    source = _defining_file(cls)
    if not source:
        return None
    path = _norm(source)
    best = None
    for root in pack_dirs:
        if _within(path, root) and (best is None or len(root) > len(best)):
            best = root
    return best


def resolve_node_packs(types, node_class_mappings, loaded_module_dirs, extension_web_dirs):
    """{node type: web key or None} for the requested types."""
    keys = web_keys_by_pack_dir(loaded_module_dirs, extension_web_dirs)
    pack_dirs = list(keys)
    out = {}
    for node_type in types:
        cls = node_class_mappings.get(node_type)
        root = pack_dir_of_class(cls, pack_dirs) if cls is not None else None
        if root is None and cls is not None:
            # No file to go by (a class with no methods of its own, built
            # dynamically): ComfyUI's own stamp is the best there is.
            relative = str(getattr(cls, "RELATIVE_PYTHON_MODULE", "") or "")
            folder = relative.split(".", 1)[1] if relative.startswith("custom_nodes.") else None
            root = next((r for r in pack_dirs if folder and os.path.basename(r) == folder), None)
        out[node_type] = keys.get(root) if root else None
    return out


_REGISTER = re.compile(r"registerNodeType\(\s*(?:([\"'`])((?:(?!\1).){1,200})\1|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?))")
_MAX_SCRIPT_BYTES = 4 * 1024 * 1024


_COMMENT_LINE = re.compile(r"^[ \t]*(?://|\*).*$", re.M)
# rgthree's nodes take their names from a table its scripts compute, and one
# base class registers them all. These are the ones with no Python class.
_RGTHREE_NAMES = (
    "Bookmark", "Fast Actions Button", "Fast Bypasser", "Fast Groups Bypasser",
    "Fast Groups Muter", "Fast Muter", "Label", "Mute / Bypass Relay",
    "Mute / Bypass Repeater", "Node Collector", "Random Unmuter", "Reroute",
)


def _string_assigned(text, name):
    """The string literal a script declares ``name`` as, if it does."""
    match = re.search(r"(?:const|let|var)\s+" + re.escape(name) + r"\s*=\s*([\"'`])((?:(?!\1).){1,200})\1", text)
    return match.group(2) if match else None


def registered_types_in(text):
    """Node types a script registers: literals, and names it assigns a literal to."""
    text = _COMMENT_LINE.sub("", text)
    found = [f"{name} (rgthree)" for name in _RGTHREE_NAMES if f'addRgthree("{name}")' in text]
    for match in _REGISTER.finditer(text):
        if match.group(2):
            found.append(match.group(2))
            continue
        name = match.group(3)
        if "." in name:
            # Cls.type / this.type (a base class registering its subclasses):
            # every class's static field of that name, or `Cls.type = "..."`.
            owner, field = (re.escape(part) for part in name.split("."))
            literal = r"\s*=\s*([\"'`])((?:(?!\1).){1,200})\1"
            found += [m.group(2) for m in re.finditer(r"static\s+" + field + literal, text)]
            # A named class registers under its own field, `this` under any.
            owner = r"[A-Z][\w$]*" if owner == "this" else owner
            found += [m.group(2) for m in re.finditer(r"\b" + owner + r"\." + field + literal, text)]
        else:
            value = _string_assigned(text, name)
            if value:
                found.append(value)
    # `__NAME__` is a base class's placeholder.
    return [name for name in found if not (name.startswith("__") and name.endswith("__"))]


def frontend_node_types(extension_web_dirs):
    """{node type: web key} for types packs register in their own scripts."""
    out = {}
    for key in sorted(extension_web_dirs):
        for root, dirs, files in os.walk(extension_web_dirs[key]):
            dirs[:] = sorted(d for d in dirs if d not in ("node_modules", "tests", "test", "__pycache__"))
            for name in sorted(files):
                if not name.endswith((".js", ".mjs")):
                    continue
                path = os.path.join(root, name)
                try:
                    if os.path.getsize(path) > _MAX_SCRIPT_BYTES:
                        continue
                    with open(path, encoding="utf-8", errors="replace") as handle:
                        text = handle.read()
                except OSError:
                    continue
                if "registerNodeType" not in text and "addRgthree(" not in text:
                    continue
                for node_type in registered_types_in(text):
                    out.setdefault(node_type, key)
    return out


_cache = {}
_frontend = None
_frontend_scan = None


def _server_tables():
    """ComfyUI's class mappings, loaded pack folders and web directories."""
    import nodes

    return (
        nodes.NODE_CLASS_MAPPINGS,
        getattr(nodes, "LOADED_MODULE_DIRS", {}),
        getattr(nodes, "EXTENSION_WEB_DIRS", {}),
    )


def _scan_finished(scan):
    """Publish or clear the shared scan when the scan ends, not when a waiter
    does: a cancelled request must not clear it while the thread still runs."""
    global _frontend, _frontend_scan
    if _frontend_scan is scan:
        _frontend_scan = None
    if not scan.cancelled() and scan.exception() is None:
        _frontend = scan.result()


async def _frontend_types(web_dirs):
    """The scripts' registered types, read once off the event loop; requests
    that arrive during the read wait for it instead of starting another."""
    global _frontend_scan
    if _frontend is None:
        if _frontend_scan is None:
            _frontend_scan = asyncio.ensure_future(asyncio.to_thread(frontend_node_types, web_dirs))
            _frontend_scan.add_done_callback(_scan_finished)
        # Shielded so cancelling one waiter does not cancel the others.
        return await asyncio.shield(_frontend_scan)
    return _frontend


async def api_node_packs(request):
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"error": "expected a JSON body"}, status=400)
    types = body.get("types") if isinstance(body, dict) else None
    if not isinstance(types, list) or not all(isinstance(t, str) for t in types):
        return web.json_response({"error": "types must be a list of strings"}, status=400)
    types = list(dict.fromkeys(types))[:MAX_TYPES]
    missing = [t for t in types if t not in _cache]
    if missing:
        mappings, loaded, web_dirs = _server_tables()
        resolved = resolve_node_packs(missing, mappings, loaded, web_dirs)
        unclassed = [t for t in missing if t not in mappings]
        if unclassed:
            frontend = await _frontend_types(web_dirs)
            for node_type in unclassed:
                resolved[node_type] = frontend.get(node_type)
        # A type that is neither registered nor found stays uncached, so the
        # cache is bounded by what the server actually knows.
        _cache.update({t: pack for t, pack in resolved.items() if t in mappings or pack is not None})
        return web.json_response({"packs": {t: _cache[t] if t in _cache else resolved.get(t) for t in types}})
    return web.json_response({"packs": {t: _cache[t] for t in types}})


async def api_frontend_node_types(_request):
    """{node type: web key} of every node packs define in their scripts alone,
    which ``object_info`` does not list."""
    mappings, _, web_dirs = _server_tables()
    frontend = await _frontend_types(web_dirs)
    return web.json_response({"types": {t: pack for t, pack in frontend.items() if t not in mappings}})


def register_routes(mobile_app):
    mobile_app.router.add_get('/api/node-packs', api_frontend_node_types)
    mobile_app.router.add_post('/api/node-packs', api_node_packs)
