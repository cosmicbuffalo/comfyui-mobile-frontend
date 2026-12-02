"""One fake auth node, in each of the states this node has to behave under.

Every access-control bug this integration produced was the same shape: a route
that was correct for the persona it was written against and wrong for another
one. Ownership checks that were never asked for, an unresolvable viewer read as
"everyone", a listing branch that admitted anything its badge did not object
to. None of those needed a browser to find — they needed the same assertion run
against a different kind of viewer.

So this is deliberately not a mock of comfyui-multiuser. It is a stand-in for
the *contract*, which is what this repo can actually be held to, and it can be
put into states the real node cannot be asked for on demand — notably a gate
that is switched on and raising, which is what turns "who is this?" into
"everyone".

The contract, as confirmed with the node's author:

* ``current_user()`` returns a dict carrying a stable ``id``, or None. There is
  no third shape.
* ``is_enabled()`` is truthful and not cached across a request.
* ``prompt_owner`` is exported and stays exported.
* Import name is ``comfyui_multiuser``; the api module is
  ``comfyui_multiuser.api``.
"""

import sys
import types

# The account the fixture files belong to, and a second one that owns nothing.
OWNER_ID = "u1"
STRANGER_ID = "u2"
ADMIN_ID = "root"

#: Paths the fake reasons about. Ownership is encoded in the path so a test can
#: name a file without registering it anywhere. OWNED belongs to the `owner`
#: persona, so it is exactly the `stranger` persona's foreign file — which is
#: the polarity every assertion below is written against.
OWNED = "/files/u1/mine.png"
FOREIGN = "/files/u2/theirs.png"
#: A video and its same-named sidecar image — the VHS_VideoCombine shape, and
#: the pair that let a hidden frame be read through the clip beside it.
OWNED_CLIP = "/files/u1/clip.mp4"
OWNED_SIDECAR = "/files/u1/clip.png"

#: Every persona this node must behave correctly under.
PERSONAS = ("no_node", "disabled", "admin", "owner", "stranger", "broken")

#: Personas where nothing is gating, so unscoped answers are the honest ones.
UNGATED = ("no_node", "disabled")


def _owner_of(path):
    """Which account a fixture path belongs to, by its prefix."""
    if f"/{OWNER_ID}/" in path:
        return OWNER_ID
    if f"/{STRANGER_ID}/" in path:
        return STRANGER_ID
    return None


class _Persona:
    """The api module's behaviour for one kind of viewer."""

    def __init__(self, name):
        self.name = name
        self.enabled = name not in ("no_node", "disabled")
        self.raises = name == "broken"
        self.is_admin = name == "admin"
        self.viewer_id = {
            "admin": ADMIN_ID, "owner": OWNER_ID, "stranger": STRANGER_ID,
        }.get(name)
        #: Paths hidden from viewers who cannot manage hidden content.
        self.hidden = set()

    # --- identity ---------------------------------------------------------

    def is_enabled(self):
        return self.enabled

    def current_user(self):
        if self.raises:
            raise RuntimeError("auth node is installed and erroring")
        if self.viewer_id is None:
            return None
        user = {"id": self.viewer_id, "username": self.viewer_id}
        if self.is_admin:
            user["roles"] = ["admin"]
        return user

    def _viewer(self, user):
        if isinstance(user, dict) and user.get("id") is not None:
            return user.get("id")
        resolved = self.current_user()
        return resolved.get("id") if isinstance(resolved, dict) else None

    # --- files ------------------------------------------------------------

    def can_read_file(self, path, user=None):
        # A switched-off gate restricts nothing. mobile_auth delegates these
        # without consulting is_enabled, so the node is what has to say so —
        # and a fake that forgot would make every "disabled" case look denied.
        if not self.enabled:
            return True
        if self.is_admin:
            return True
        viewer = self._viewer(user)
        owner = _owner_of(path)
        # An unowned path is shared; an owned one is its owner's alone.
        return owner is None or owner == viewer

    def can_modify_file(self, path, user=None):
        return self.can_read_file(path, user=user)

    def filter_files(self, paths, user=None):
        return [p for p in paths if self.can_read_file(p, user=user)]

    def badge_for_file(self, path, user=None):
        if not self.can_read_file(path, user=user):
            return None
        owner = _owner_of(path)
        return {
            "globe": False,
            "owned": owner is not None and owner == self._viewer(user),
            "avatarUserId": owner,
        }

    def folder_badges(self, paths, tree="output", user=None):
        return {}

    def virtual_delete_file(self, path, user=None):
        return True

    def virtually_deleted_paths(self, paths, user=None):
        return []

    def can_manage_hidden(self, user=None):
        # Admins only, matching the node's own rule. Everyone else sees the
        # hidden set applied to them. Off means unrestricted, as above.
        return (not self.enabled) or self.is_admin

    # --- prompts ----------------------------------------------------------

    def prompt_owner(self, prompt_tuple):
        if self.raises:
            raise RuntimeError("auth node is installed and erroring")
        if isinstance(prompt_tuple, dict):
            return prompt_tuple.get("owner")
        return None

    def can_view_foreign_prompts(self, user=None):
        return self.is_admin

    def can_access_model(self, rel_path, user=None):
        return True


def install(name, monkeypatch):
    """Put ``comfyui_multiuser`` into the state ``name`` describes.

    ``no_node`` removes it entirely, which is the supported no-accounts
    configuration and the one every other persona has to not break.

    Returns the persona object so a test can adjust it (e.g. add hidden paths).
    """
    import mobile_auth
    import mobile_viewer_scope  # noqa: F401 - imported for its own cache reset

    for module in ("comfyui_multiuser", "comfyui_multiuser.api"):
        monkeypatch.delitem(sys.modules, module, raising=False)

    persona = _Persona(name)
    if name != "no_node":
        package = types.ModuleType("comfyui_multiuser")
        api = types.ModuleType("comfyui_multiuser.api")
        for attr in (
            "is_enabled", "current_user", "can_read_file", "can_modify_file",
            "filter_files", "badge_for_file", "folder_badges",
            "virtual_delete_file", "virtually_deleted_paths",
            "can_manage_hidden", "prompt_owner", "can_view_foreign_prompts",
            "can_access_model",
        ):
            setattr(api, attr, getattr(persona, attr))
        package.api = api
        monkeypatch.setitem(sys.modules, "comfyui_multiuser", package)
        monkeypatch.setitem(sys.modules, "comfyui_multiuser.api", api)

    # _resolve() memoises the import, so a persona swap has to invalidate it.
    mobile_auth.reset_cache()
    monkeypatch.setattr(
        mobile_auth, "_warned", set(), raising=False)
    return persona
