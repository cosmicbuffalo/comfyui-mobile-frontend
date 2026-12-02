#!/usr/bin/env python3
"""Check a ComfyUI source tree against CueForge's API contract, without running it.

Reads ``contract.json`` beside this file and, for each entry, asserts the
symbol, signature, route or websocket event exists in ComfyUI's source with
the shape CueForge uses. Python is parsed, not imported, so no torch and no
ComfyUI dependencies are needed and every version checks in well under a
second. With ``--import`` (and a tree, not a git ref), ``folder_paths``,
which the backend calls more than anything else, is also imported for real in
a subprocess and its directory getters called; that needs only the standard
library.

    python scripts/api-contract/check_static.py --comfy /path/to/ComfyUI
    python scripts/api-contract/check_static.py --git /path/to/ComfyUI.git --ref v0.3.46
    python scripts/api-contract/check_static.py --git ... --since   # first tag each entry holds

Exit status: 0 when every required entry holds (optional misses are listed
as warnings), 1 when a required entry is missing, 2 on a usage error.
"""

import argparse
import ast
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CONTRACT_PATH = os.path.join(HERE, "contract.json")
ROUTE_METHODS = {"get", "post", "put", "patch", "delete"}
SKIP_DIRS = {"custom_nodes", "tests", "tests-unit", "script_examples", ".git", "web", "node_modules", "models", "output", "input", "user", "temp"}
# Websocket events are sent from these files (and the comfy_execution package).
WS_SOURCES = ("server.py", "main.py", "execution.py", "api_server", "comfy_execution", "app")


def load_contract(path=CONTRACT_PATH):
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


class Source:
    """Read files from a directory tree or from one ref of a git repository."""

    def __init__(self, tree=None, git=None, ref=None):
        self.tree, self.git, self.ref = tree, git, ref
        self._cache = {}
        self._ast = {}
        self._files = None
        self._route_files = None

    def label(self):
        return self.tree or f"{self.git}@{self.ref}"

    def read(self, rel):
        if rel in self._cache:
            return self._cache[rel]
        text = None
        if self.tree:
            path = os.path.join(self.tree, rel)
            if os.path.isfile(path):
                with open(path, encoding="utf-8", errors="replace") as handle:
                    text = handle.read()
        else:
            result = subprocess.run(["git", "-C", self.git, "show", f"{self.ref}:{rel}"],
                                    capture_output=True)
            if result.returncode == 0:
                text = result.stdout.decode("utf-8", errors="replace")
        self._cache[rel] = text
        return text

    def files(self):
        if self._files is None:
            if self.tree:
                found = []
                for root, dirs, names in os.walk(self.tree):
                    dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
                    for name in names:
                        if name.endswith(".py"):
                            found.append(os.path.relpath(os.path.join(root, name), self.tree))
                self._files = found
            else:
                out = subprocess.run(["git", "-C", self.git, "ls-tree", "-r", "--name-only", self.ref],
                                     capture_output=True, text=True, check=True).stdout.split()
                self._files = [f for f in out if f.endswith(".py")
                               and not set(f.split("/")[:-1]) & SKIP_DIRS]
        return self._files

    def may_hold_routes(self, rel):
        """Cheap text prefilter before parsing a file for route registrations."""
        if self.tree:
            text = self.read(rel) or ""
            return "routes" in text or "add_get" in text or "add_post" in text
        if self._route_files is None:
            # One git grep per ref instead of a git show per file.
            out = subprocess.run(["git", "-C", self.git, "grep", "-l", "-E", "routes|add_get|add_post",
                                  self.ref, "--", "*.py"], capture_output=True, text=True).stdout
            self._route_files = {line.split(":", 1)[1] for line in out.splitlines() if ":" in line}
        return rel in self._route_files

    def module_file(self, module):
        base = module.replace(".", "/")
        for rel in (base + ".py", base + "/__init__.py"):
            if self.read(rel) is not None:
                return rel
        return None

    def tree_of(self, rel):
        if rel not in self._ast:
            text = self.read(rel)
            try:
                self._ast[rel] = ast.parse(text) if text is not None else None
            except SyntaxError:
                self._ast[rel] = None
        return self._ast[rel]


def _params(fn):
    """(positional names after self/cls, every accepted keyword name, has **kwargs)."""
    args = fn.args
    positional = [a.arg for a in args.posonlyargs + args.args]
    if positional and positional[0] in ("self", "cls"):
        positional = positional[1:]
    keywords = set(positional) | {a.arg for a in args.kwonlyargs}
    return positional, keywords, args.kwarg is not None, args.vararg is not None


def _signature_problem(fn, check):
    positional, keywords, has_kwargs, has_varargs = _params(fn)
    want_pos = check.get("positional")
    if want_pos is not None:
        if positional[:len(want_pos)] != want_pos and not (has_varargs and not positional):
            return f"positional parameters are {positional}, expected to start {want_pos}"
    for name in check.get("params", []):
        if name not in keywords and not has_kwargs:
            return f"no parameter {name!r} (has {sorted(keywords)})"
    return None


def _class(tree, name):
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef) and node.name == name:
            return node
    return None


def _module_level(tree, name):
    """The module-level def/class/assignment/import binding `name`, if any."""
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name == name:
            return node
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                for t in ast.walk(target):
                    if isinstance(t, ast.Name) and t.id == name:
                        return node
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                if (alias.asname or alias.name.split(".")[0]) == name:
                    return node
        if isinstance(node, (ast.If, ast.Try)):
            # `try: X = ... except: X = ...` and `if ...: X = ...` at module level.
            inner = ast.Module(body=getattr(node, "body", []) + getattr(node, "orelse", [])
                               + [s for h in getattr(node, "handlers", []) for s in h.body], type_ignores=[])
            found = _module_level(inner, name)
            if found is not None:
                return found
    return None


def _method(cls, name):
    for node in cls.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return node
    return None


def _assigns_attr(tree, name, self_only=False):
    for node in ast.walk(tree):
        targets = []
        if isinstance(node, ast.Assign):
            targets = node.targets
        elif isinstance(node, (ast.AnnAssign, ast.AugAssign)):
            targets = [node.target]
        for target in targets:
            for t in ast.walk(target):
                if isinstance(t, ast.Attribute) and t.attr == name:
                    if not self_only or (isinstance(t.value, ast.Name) and t.value.id == "self"):
                        return True
    return False


def _class_binds(cls, name):
    """A class attribute or annotated field named `name` in the class body."""
    for node in cls.body:
        if isinstance(node, ast.Assign):
            if any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
                return True
        if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id == name:
            return True
    return False


def _const_value(cls, name):
    for node in cls.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
            if isinstance(node.value, ast.Constant):
                return node.value.value
            return "<non-constant>"
    return None


class Checker:
    def __init__(self, source):
        self.src = source
        self._routes = None
        self._strings = None

    def _module_tree(self, module):
        rel = self.src.module_file(module)
        if rel is None:
            return None, f"module {module} not found"
        tree = self.src.tree_of(rel)
        if tree is None:
            return None, f"{rel} does not parse"
        return tree, None

    def _cls(self, check):
        tree, err = self._module_tree(check["module"])
        if err:
            return None, err
        cls = _class(tree, check["class"])
        if cls is None:
            return None, f"class {check['module']}.{check['class']} not found"
        return cls, None

    def routes(self):
        """{(METHOD, path)} for every literal route registration in the tree."""
        if self._routes is None:
            found = set()
            for rel in self.src.files():
                if rel.startswith(("comfy/", "comfy_extras/", "comfy_api_nodes/")) and not rel.startswith("comfy_api_nodes/apis"):
                    # Model code and node packs; no stock HTTP route lives there.
                    continue
                if not self.src.may_hold_routes(rel):
                    continue
                tree = self.src.tree_of(rel)
                if tree is None:
                    continue
                for node in ast.walk(tree):
                    if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                        continue
                    attr = node.func.attr
                    method = attr[4:] if attr.startswith("add_") else attr
                    if method not in ROUTE_METHODS or not node.args:
                        continue
                    first = node.args[0]
                    if isinstance(first, ast.Constant) and isinstance(first.value, str) and first.value.startswith("/"):
                        found.add((method.upper(), first.value))
            self._routes = found
        return self._routes

    def ws_strings(self):
        """Every string literal in the files that send websocket events."""
        if self._strings is None:
            found = set()
            for rel in self.src.files():
                if not any(rel == s or rel.startswith(s + "/") for s in WS_SOURCES):
                    continue
                tree = self.src.tree_of(rel)
                if tree is None:
                    continue
                for node in ast.walk(tree):
                    if isinstance(node, ast.Constant) and isinstance(node.value, str):
                        found.add(node.value)
            self._strings = found
        return self._strings

    def check(self, entry):
        """None when the entry holds, else a reason string."""
        c = entry["check"]
        kind = c["kind"]
        if kind == "live_only":
            return None
        if kind == "route":
            want = (c["method"], c.get("source_path", c["path"]))
            return None if want in self.routes() else f"no {want[0]} {want[1]} route registered"
        if kind == "ws_event":
            return None if c["event"] in self.ws_strings() else f"event {c['event']!r} never sent"
        if kind in ("function", "functions"):
            tree, err = self._module_tree(c["module"])
            if err:
                return err
            for name in c.get("names", [c.get("name")]):
                node = _module_level(tree, name)
                if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    return f"function {c['module']}.{name} not found"
                problem = _signature_problem(node, c)
                if problem:
                    return f"{c['module']}.{name}: {problem}"
            return None
        if kind == "inner_function":
            tree, err = self._module_tree(c["module"])
            if err:
                return err
            outer = _module_level(tree, c["outer"])
            if not isinstance(outer, (ast.FunctionDef, ast.AsyncFunctionDef)):
                return f"function {c['module']}.{c['outer']} not found"
            for node in ast.walk(outer):
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == c["name"]:
                    problem = _signature_problem(node, c)
                    return f"{c['outer']}.{c['name']}: {problem}" if problem else None
            return f"{c['outer']} defines no inner {c['name']}"
        if kind in ("name", "names"):
            tree, err = self._module_tree(c["module"])
            if err:
                return err
            for name in c.get("names", [c.get("name")]):
                if _module_level(tree, name) is None:
                    return f"{c['module']}.{name} not defined"
            return None
        if kind == "method":
            cls, err = self._cls(c)
            if err:
                return err
            fn = _method(cls, c["name"])
            if fn is None:
                return f"{c['class']}.{c['name']} not found"
            problem = _signature_problem(fn, c)
            return f"{c['class']}.{c['name']}: {problem}" if problem else None
        if kind == "methods":
            cls, err = self._cls(c)
            if err:
                return err
            missing = [n for n in c["names"] if _method(cls, n) is None]
            return f"{c['class']} lacks {missing}" if missing else None
        if kind in ("attr", "attrs", "fields"):
            cls, err = self._cls(c)
            if err:
                return err
            missing = []
            for name in c.get("names", [c.get("name")]):
                if c.get("class_level"):
                    ok = _class_binds(cls, name) or _assigns_attr(cls, name)
                elif kind == "fields":
                    ok = _class_binds(cls, name)
                else:
                    ok = _assigns_attr(cls, name, self_only=True) or _class_binds(cls, name)
                if not ok:
                    missing.append(name)
            return f"{c['class']} never sets {missing}" if missing else None
        if kind == "assigned":
            for module in c["modules"]:
                tree, err = self._module_tree(module)
                if tree is not None and _assigns_attr(tree, c["name"]):
                    return None
            return f".{c['name']} is never assigned in {c['modules']}"
        if kind == "enum":
            cls, err = self._cls(c)
            if err:
                return err
            missing = [n for n in c["names"] if not _class_binds(cls, n)]
            return f"{c['class']} lacks members {missing}" if missing else None
        if kind == "consts":
            reasons = []
            for module in c["modules"]:
                tree, err = self._module_tree(module)
                cls = _class(tree, c["class"]) if tree is not None else None
                if cls is None:
                    reasons.append(f"no {module}.{c['class']}")
                    continue
                wrong = {k: _const_value(cls, k) for k, v in c["values"].items() if _const_value(cls, k) != v}
                if not wrong:
                    return None
                reasons.append(f"{module}.{c['class']} has {wrong}, expected {c['values']}")
            return "; ".join(reasons)
        return f"unknown check kind {kind!r}"


RUNTIME_PROBE = r"""
import json, sys, os, importlib
tree, spec = sys.argv[1], json.loads(sys.argv[2])
sys.argv = [sys.argv[0]]
os.chdir(tree)
sys.path.insert(0, tree)
out = {}
for entry_id, module, runtime in spec:
    try:
        mod = importlib.import_module(module)
    except Exception as exc:
        out[entry_id] = f"import {module} failed: {type(exc).__name__}: {exc}"
        continue
    problem = None
    for name in runtime.get("call", []):
        try:
            value = getattr(mod, name)()
        except Exception as exc:
            problem = f"{module}.{name}() raised {type(exc).__name__}: {exc}"
            break
        if runtime.get("returns") == "str" and not isinstance(value, str):
            problem = f"{module}.{name}() returned {type(value).__name__}"
            break
    for name, typ in (runtime.get("types") or {}).items():
        if problem:
            break
        value = getattr(mod, name, None)
        if type(value).__name__ != typ and not (typ == "dict" and isinstance(value, dict)):
            problem = f"{module}.{name} is {type(value).__name__}, expected {typ}"
    table = runtime.get("folder_entry_is_paths_first")
    if not problem and table:
        for key, value in getattr(mod, table).items():
            paths = value[0] if isinstance(value, (list, tuple)) and value else None
            if not isinstance(paths, (list, tuple)) or not all(isinstance(p, str) for p in paths):
                problem = f"{module}.{table}[{key!r}] does not start with a list of paths"
                break
    out[entry_id] = problem
print(json.dumps(out))
"""


def runtime_checks(tree, entries, python=sys.executable):
    """Import the light modules for real and call what the backend calls."""
    spec = [(e["id"], e["check"]["module"], e["runtime"]) for e in entries if e.get("runtime")]
    if not spec:
        return {}
    with tempfile.TemporaryDirectory() as scratch:
        env = dict(os.environ, HOME=scratch)
        result = subprocess.run([python, "-I", "-c", RUNTIME_PROBE, tree, json.dumps(spec)],
                                capture_output=True, text=True, env=env, cwd=scratch)
    if result.returncode != 0:
        return {i: f"runtime probe crashed: {result.stderr.strip()[-400:]}" for i, _, _ in spec}
    return json.loads(result.stdout.strip().splitlines()[-1])


def run(source, contract, do_import=False, python=sys.executable):
    checker = Checker(source)
    results = []
    runtime = {}
    if do_import and source.tree:
        runtime = runtime_checks(source.tree, contract["entries"], python)
    for entry in contract["entries"]:
        reason = checker.check(entry)
        if reason is None and runtime.get(entry["id"]):
            reason = runtime[entry["id"]]
        results.append((entry, reason))
    return results


def report(results, label, quiet=False):
    failed = [(e, r) for e, r in results if r and e["required"]]
    warned = [(e, r) for e, r in results if r and not e["required"]]
    if not quiet:
        print(f"ComfyUI API contract, static: {label}")
    for entry, reason in failed:
        print(f"  FAIL  {entry['id']}: {reason}")
    for entry, reason in warned:
        print(f"  warn  {entry['id']}: {reason}  [fallback: {entry.get('fallback', '-')}]")
    ok = len(results) - len(failed) - len(warned)
    print(f"  {ok} ok, {len(warned)} optional missing, {len(failed)} required missing")
    return 1 if failed else 0


def tags(git):
    out = subprocess.run(["git", "-C", git, "tag", "--sort=creatordate"], capture_output=True, text=True, check=True)
    return [t for t in out.stdout.split() if t.startswith("v")]


def since(git, contract):
    """The first tag from which each entry holds in every later tag checked."""
    all_tags = tags(git)
    holds = {e["id"]: None for e in contract["entries"]}
    # Walk newest to oldest and stop moving an entry's floor at its first miss.
    open_ids = set(holds)
    for tag in reversed(all_tags):
        if not open_ids:
            break
        checker = Checker(Source(git=git, ref=tag))
        for entry in contract["entries"]:
            if entry["id"] not in open_ids:
                continue
            if checker.check(entry) is None:
                holds[entry["id"]] = tag
            else:
                open_ids.discard(entry["id"])
    for entry in contract["entries"]:
        found = holds[entry["id"]]
        recorded = entry.get("since")
        flag = "" if found == recorded or recorded == "package" else "   <- contract says " + str(recorded)
        print(f"{entry['id']:60} {found or 'never'}{flag}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--comfy", help="a ComfyUI source tree (checkout or extracted release)")
    parser.add_argument("--git", help="a ComfyUI git repository, read with git show (no checkout)")
    parser.add_argument("--ref", help="the tag or commit to read from --git")
    parser.add_argument("--since", action="store_true", help="with --git: print the first tag each entry holds from")
    parser.add_argument("--import", dest="do_import", action="store_true",
                        help="with --comfy: also import folder_paths etc. for real and call the getters")
    parser.add_argument("--python", default=sys.executable, help="interpreter for --import")
    parser.add_argument("--contract", default=CONTRACT_PATH)
    parser.add_argument("--json", help="write per-entry results here")
    args = parser.parse_args(argv)
    contract = load_contract(args.contract)
    if args.since:
        if not args.git:
            parser.error("--since needs --git")
        since(args.git, contract)
        return 0
    if bool(args.comfy) == bool(args.git):
        parser.error("give exactly one of --comfy or --git")
    if args.git and not args.ref:
        parser.error("--git needs --ref")
    if args.do_import and not args.comfy:
        # The runtime-only entries would otherwise pass unchecked.
        parser.error("--import needs --comfy (a tree it can import from)")
    source = Source(tree=os.path.abspath(args.comfy)) if args.comfy else Source(git=args.git, ref=args.ref)
    if args.comfy and source.read("server.py") is None:
        parser.error(f"{args.comfy} has no server.py; is it a ComfyUI tree?")
    results = run(source, contract, do_import=args.do_import, python=args.python)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as handle:
            json.dump({e["id"]: {"ok": r is None, "required": e["required"], "reason": r} for e, r in results},
                      handle, indent=2)
    return report(results, source.label())


if __name__ == "__main__":
    sys.exit(main())
