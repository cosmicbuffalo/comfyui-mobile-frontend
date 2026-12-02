"""Per-user file-state routing: favorites/rejects/hides are per-user, and an
admin's hides are global. Admins keep the legacy store (the locked decision
routes the pre-auth back catalogue of marks to them)."""
import ast
import importlib
import os
import sys
import types

import pytest

# 3.3.0 split __init__.py into modules; these helpers live with the other
# shared file-state constants now.
mobile_init = importlib.import_module("mobile_common")
# Policy moved to its own module; patch and call the canonical home. The
# legacy mobile_common spellings resolve lazily and are covered by the AST
# guard, not exercised here.
scope = importlib.import_module("mobile_viewer_scope")


@pytest.fixture(autouse=True)
def _fresh_auth():
    import mobile_auth

    mobile_auth.reset_cache()
    yield
    sys.modules.pop("comfyui_multiuser.api", None)
    sys.modules.pop("comfyui_multiuser", None)
    mobile_auth.reset_cache()


def _install_auth(user):
    package = types.ModuleType("comfyui_multiuser")
    api = types.ModuleType("comfyui_multiuser.api")
    api.is_enabled = lambda: True
    api.current_user = lambda: user
    package.api = api
    sys.modules["comfyui_multiuser"] = package
    sys.modules["comfyui_multiuser.api"] = api


_FUNC_NODES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)


# The 3.3.0 refactor moved every handler out of __init__.py's
# setup_mobile_route and into these modules — pointing the guards anywhere
# else scans an empty set and asserts nothing. Every route module is listed:
# merges from the 3.x line add ownership checks to the others too, and
# 3.4.0's first draft of them ran on the loop.
_ROUTE_MODULES = (
    "mobile_routes_aliases.py",
    "mobile_routes_files.py",
    "mobile_routes_media.py",
    "mobile_routes_models.py",
    "mobile_routes_push.py",
    "mobile_routes_system.py",
    "mobile_routes_workflows.py",
)


def _route_handler_functions():
    """Every request handler across the split route modules.

    A handler is any module-level async function. Module-level sync helpers
    stay exempt from the depth rules, exactly as they were before the split:
    they are only ever reached as executor targets.
    """
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    for name in _ROUTE_MODULES:
        with open(os.path.join(base, name), encoding="utf-8") as handle:
            tree = ast.parse(handle.read())
        for node in tree.body:
            if isinstance(node, ast.AsyncFunctionDef):
                yield name, node


def _nested_functions(handler):
    """Functions nested inside a handler — in these modules, executor work."""
    for child in ast.iter_child_nodes(handler):
        if isinstance(child, _FUNC_NODES):
            yield child
            yield from _nested_functions(child)
        else:
            yield from _nested_functions(child)


def _loop_side_calls(handler):
    """Calls in the handler's own body — the code that runs on the event
    loop. Anything inside a nested def/lambda is executor-bound and skipped."""
    for child in ast.iter_child_nodes(handler):
        if isinstance(child, _FUNC_NODES):
            continue
        if isinstance(child, ast.Call):
            yield child
        yield from _loop_side_calls(child)


def _called_name(call):
    target = call.func
    return (target.attr if isinstance(target, ast.Attribute)
            else getattr(target, "id", None))


def test_no_executor_closure_resolves_the_viewer_for_itself():
    """The viewer must be resolved on the event loop and closed over.

    The auth node reads the viewer from a ContextVar, and
    `loop.run_in_executor` does not propagate one — so a nested function
    (which in these handlers is always executor-bound work) that calls
    `current_user()` or the argument-less `_viewer_file_state_path()` gets
    None, silently falls back to the global admin store, and edits somebody
    else's marks. Both must be passed in from the handler instead.
    """
    offenders = []
    for module, handler in _route_handler_functions():
        for func in _nested_functions(handler):
            for call in (n for n in ast.walk(func) if isinstance(n, ast.Call)):
                name = _called_name(call)
                if name == "_viewer_file_state_path" and not call.args:
                    offenders.append((module, handler.name, call.lineno,
                                      "_viewer_file_state_path()"))
                elif name == "current_user":
                    offenders.append((module, handler.name, call.lineno,
                                      "current_user()"))
    assert offenders == []


# Deciding ownership means hashing a file's contents, so these must never run
# on the event loop: one of them on a large video is a multi-megabyte read
# that freezes websockets, queue progress, and every other client.
_HASHING_AUTH_CALLS = frozenset({
    "can_modify_file",
    "can_read_file",
    "badge_for_file",
    "filter_files",
    "virtual_delete_file",
    "virtually_deleted_paths",
    # Local wrappers around the above — calling one on the loop is the same
    # regression wearing a different name.
    "may_modify",
    "_combined_hidden_view",
    "_filter_by_ownership",
    "_set_hidden_with_override",
})


def test_ownership_checks_never_run_on_the_event_loop():
    """Handlers must delegate hashing auth calls to executor-bound work.

    Passing the function to `run_in_executor` (as an argument, a def, or a
    lambda) is what moves it off the loop; a bare call in the handler body is
    the regression this pins.
    """
    offenders = [
        (module, handler.name, call.lineno, _called_name(call))
        for module, handler in _route_handler_functions()
        for call in _loop_side_calls(handler)
        if _called_name(call) in _HASHING_AUTH_CALLS
    ]
    assert offenders == []


def test_auth_off_uses_the_legacy_global_store():
    assert scope.viewer_file_state_path() == mobile_init.FILE_STATE_CACHE_PATH


def test_admins_keep_the_legacy_store_which_is_the_global_one():
    _install_auth({"id": "a1", "roles": ["admin"], "role": "admin"})
    assert scope.viewer_file_state_path() == mobile_init.FILE_STATE_CACHE_PATH


def test_regular_users_get_their_own_store():
    _install_auth({"id": "u42", "roles": [], "role": "user"})
    path = scope.viewer_file_state_path()
    assert path.endswith("file_state.u_u42.json")
    assert path != mobile_init.FILE_STATE_CACHE_PATH


def test_two_users_never_share_a_store():
    import mobile_auth

    _install_auth({"id": "u1", "roles": []})
    first = scope.viewer_file_state_path()
    mobile_auth.reset_cache()  # the shim caches the resolved module
    _install_auth({"id": "u2", "roles": []})
    assert scope.viewer_file_state_path() != first


def test_combined_hidden_view_merges_admin_hides_for_users(tmp_path, monkeypatch):
    calls = []

    def fake_view(cache_path, source, base_dir):
        calls.append(cache_path)
        if cache_path == mobile_init.FILE_STATE_CACHE_PATH:
            return (["admin-hid.png"], {"admin-hid.png"})
        return (["mine.png"], {"mine.png"})

    monkeypatch.setattr(scope._mobile_file_state, "get_hidden_listing_view",
                        fake_view)
    monkeypatch.setattr(scope._mobile_file_state, "get_paths",
                        lambda cache_path, source, state, base_dir: [])
    _install_auth({"id": "u1", "roles": []})
    verified, hidden, global_marks, overrides = (
        scope.combined_hidden_view("output", "/out"))
    # An item hidden by an admin is hidden for every user; the user's own
    # hides ride along. The global mark is reported separately so the listing
    # can flag it hidden even though it isn't in the viewer's own store.
    assert set(verified) == {"mine.png", "admin-hid.png"}
    assert hidden == {"mine.png", "admin-hid.png"}
    assert global_marks == {"admin-hid.png"}
    assert overrides == set()
    assert len(calls) == 2


def test_an_unhide_override_carves_a_file_out_of_the_global_hides(
        tmp_path, monkeypatch):
    def fake_view(cache_path, source, base_dir):
        if cache_path == mobile_init.FILE_STATE_CACHE_PATH:
            return (["admin-hid.png", "also-hid.png"], set())
        return ([], set())

    monkeypatch.setattr(scope._mobile_file_state, "get_hidden_listing_view",
                        fake_view)
    monkeypatch.setattr(scope._mobile_file_state, "get_paths",
                        lambda cache_path, source, state, base_dir: ["admin-hid.png"])
    _install_auth({"id": "u1", "roles": []})
    verified, hidden, global_marks, overrides = (
        scope.combined_hidden_view("output", "/out"))
    # The overridden file leaves both the walk pre-filter and the marks: this
    # viewer sees it as a normal file while everyone else still sees it hidden.
    assert set(verified) == {"also-hid.png"}
    assert global_marks == {"also-hid.png"}
    assert overrides == {"admin-hid.png"}


def test_admin_view_reads_only_the_global_store(monkeypatch):
    calls = []
    monkeypatch.setattr(
        scope._mobile_file_state, "get_hidden_listing_view",
        lambda cache_path, source, base_dir: (calls.append(cache_path), ([], set()))[1],
    )
    _install_auth({"id": "a1", "roles": ["admin"]})
    scope.combined_hidden_view("output", "/out")
    assert calls == [mobile_init.FILE_STATE_CACHE_PATH]


def test_unhiding_a_globally_hidden_file_records_an_override(tmp_path, monkeypatch):
    base = tmp_path / "out"
    base.mkdir()
    (base / "pic.png").write_bytes(b"pixels")
    global_store = str(tmp_path / "global.json")
    own_store = str(tmp_path / "own.json")
    monkeypatch.setattr(mobile_init, "FILE_STATE_CACHE_PATH", global_store)
    fs = scope._mobile_file_state

    assert fs.set_state(global_store, "output", "hidden", str(base), "pic.png", True)
    # Unhide: nothing of the viewer's to remove, so an override is recorded —
    # and the global store is never touched.
    assert scope.set_hidden_with_override(
        own_store, "output", "hidden", str(base), "pic.png", False)
    assert fs.get_paths(own_store, "output", "unhidden", str(base)) == ["pic.png"]
    assert fs.get_paths(global_store, "output", "hidden", str(base)) == ["pic.png"]
    # Re-hiding withdraws the override (the two are mutually exclusive).
    assert scope.set_hidden_with_override(
        own_store, "output", "hidden", str(base), "pic.png", True)
    assert fs.get_paths(own_store, "output", "unhidden", str(base)) == []
    assert fs.get_paths(own_store, "output", "hidden", str(base)) == ["pic.png"]
    # And unhiding again removes the own hide and re-records the override.
    assert scope.set_hidden_with_override(
        own_store, "output", "hidden", str(base), "pic.png", False)
    assert fs.get_paths(own_store, "output", "hidden", str(base)) == []
    assert fs.get_paths(own_store, "output", "unhidden", str(base)) == ["pic.png"]


def test_unhiding_an_ordinary_file_leaves_no_override_debris(tmp_path, monkeypatch):
    base = tmp_path / "out"
    base.mkdir()
    (base / "pic.png").write_bytes(b"pixels")
    global_store = str(tmp_path / "global.json")
    own_store = str(tmp_path / "own.json")
    monkeypatch.setattr(mobile_init, "FILE_STATE_CACHE_PATH", global_store)
    fs = scope._mobile_file_state

    assert scope.set_hidden_with_override(
        own_store, "output", "hidden", str(base), "pic.png", True)
    assert scope.set_hidden_with_override(
        own_store, "output", "hidden", str(base), "pic.png", False)
    assert fs.get_paths(own_store, "output", "hidden", str(base)) == []
    assert fs.get_paths(own_store, "output", "unhidden", str(base)) == []


def test_admin_unhide_goes_straight_to_the_global_store(tmp_path, monkeypatch):
    base = tmp_path / "out"
    base.mkdir()
    (base / "pic.png").write_bytes(b"pixels")
    global_store = str(tmp_path / "global.json")
    monkeypatch.setattr(mobile_init, "FILE_STATE_CACHE_PATH", global_store)
    fs = scope._mobile_file_state

    assert fs.set_state(global_store, "output", "hidden", str(base), "pic.png", True)
    # The admin's store IS the global one: unhide removes the entry for
    # everyone, no override machinery involved.
    assert scope.set_hidden_with_override(
        global_store, "output", "hidden", str(base), "pic.png", False)
    assert fs.get_paths(global_store, "output", "hidden", str(base)) == []
    assert fs.get_paths(global_store, "output", "unhidden", str(base)) == []


def test_enabled_but_unresolvable_viewer_gets_the_quarantine_store():
    """Auth node installed yet unable to say who this is (deny mode). The
    request must dead-end in the quarantine store — falling back to the
    legacy file routed a broken auth layer's reads AND writes into the
    admin/global store, where a written "hidden" applies to everyone."""
    _install_auth(None)
    path = scope.viewer_file_state_path()
    assert path == mobile_init.UNRESOLVED_FILE_STATE_PATH
    assert path != mobile_init.FILE_STATE_CACHE_PATH


def test_unresolvable_viewer_userdata_dir_is_quarantined_too():
    _install_auth(None)
    assert scope.viewer_userdata_dir() == '__unresolved__'
    # A viewer dict with no usable id is equally unresolvable.
    assert scope.viewer_userdata_dir({}) == '__unresolved__'


def test_auth_off_still_uses_the_default_userdata_dir():
    assert scope.viewer_userdata_dir() == 'default'


def test_a_quarantined_hide_never_becomes_a_global_mark(tmp_path, monkeypatch):
    """A write from an unresolvable request lands in the quarantine store and
    stays there: the global store is untouched and resolved viewers never
    read the quarantine file."""
    import mobile_file_state as file_state

    _install_auth(None)
    global_store = str(tmp_path / 'file_state.json')
    quarantine = str(tmp_path / 'file_state.__unresolved__.json')
    monkeypatch.setattr(mobile_init, 'FILE_STATE_CACHE_PATH', global_store)
    monkeypatch.setattr(mobile_init, 'UNRESOLVED_FILE_STATE_PATH', quarantine)
    base = tmp_path / 'output'
    base.mkdir()
    (base / 'a.png').write_bytes(b'a')

    own_path = scope.viewer_file_state_path()
    assert own_path == quarantine
    assert scope.set_hidden_with_override(
        own_path, 'output', 'hidden', str(base), 'a.png', True)
    # The mark exists only in quarantine; the global store was never written.
    assert not os.path.exists(global_store)
    assert file_state.get_paths(quarantine, 'output', 'hidden', str(base)) == ['a.png']
    # An admin (whose store IS the global one) still sees nothing hidden.
    admin = {'id': 'root', 'roles': ['admin']}
    assert scope.viewer_file_state_path(admin) == global_store
    verified, hidden_set, _, _ = scope.combined_hidden_view(
        'output', str(base), admin)
    assert verified == [] and not hidden_set


def test_unresolvable_reads_still_honor_global_hides(tmp_path, monkeypatch):
    """Fail closed both ways: the quarantine store hides nothing from others,
    but globally hidden content stays hidden from the unresolvable viewer."""
    import mobile_file_state as file_state

    _install_auth(None)
    global_store = str(tmp_path / 'file_state.json')
    quarantine = str(tmp_path / 'file_state.__unresolved__.json')
    monkeypatch.setattr(mobile_init, 'FILE_STATE_CACHE_PATH', global_store)
    monkeypatch.setattr(mobile_init, 'UNRESOLVED_FILE_STATE_PATH', quarantine)
    base = tmp_path / 'output'
    base.mkdir()
    (base / 'secret.png').write_bytes(b'secret')
    assert file_state.set_state(
        global_store, 'output', 'hidden', str(base), 'secret.png', True)
    verified, _, global_marks, overrides = scope.combined_hidden_view(
        'output', str(base))
    assert 'secret.png' in verified
    assert 'secret.png' in global_marks
    assert not overrides


@pytest.mark.parametrize("damaged_document", ["{", '{"states":{"output":{"hidden":null}}}'])
def test_get_file_state_distinguishes_missing_and_corrupt_visibility_data(
    monkeypatch, tmp_path, damaged_document,
):
    import asyncio
    import mobile_routes_files as routes

    monkeypatch.setattr(routes, "web", types.SimpleNamespace(
        json_response=lambda body, status=200: types.SimpleNamespace(status=status, body=body),
    ))
    monkeypatch.setattr("mobile_common.web", routes.web)
    path = tmp_path / "marks.json"
    monkeypatch.setattr(routes, "_viewer_file_state_path", lambda viewer: str(path))
    monkeypatch.setattr(routes, "_source_base_dir", lambda source: str(tmp_path))
    request = types.SimpleNamespace(rel_url=types.SimpleNamespace(query={"source": "output"}))

    missing = asyncio.run(routes.api_get_file_state(request))
    assert missing.status == 200
    assert missing.body["hidden"] == []

    path.write_text(damaged_document, encoding="utf-8")
    damaged = asyncio.run(routes.api_get_file_state(request))
    assert damaged.status == 500
