"""Where a model category's files live, for the preview route.

`model_metadata` knows only the three categories the rich model picker draws
(checkpoints, loras, embeddings). A server here has vae, text_encoders,
upscale_models, controlnet and more, so this enumerates every category
ComfyUI resolves under its models directory (`_model_categories`) and the
folders each one's files live in (`category_roots`).

A folder of the models directory that no category covers is a category under
its own name: packs read weights from `models/<name>` without registering it,
and the auth node tags and gates such folders all the same. Categories are
named as ComfyUI names them (`<category>/<filename>`).
"""

import os

import folder_paths


def _models_dir():
    try:
        return os.path.realpath(folder_paths.models_dir)
    except Exception:
        return None


def _registered_under(models_dir):
    """`{name: [real roots]}` for registered categories with a root under the models directory."""
    found = {}
    for name, entry in folder_paths.folder_names_and_paths.items():
        paths = entry[0] if isinstance(entry, (list, tuple)) and entry else ()
        for path in paths:
            try:
                real = os.path.realpath(path)
            except Exception:
                continue
            if real == models_dir or real.startswith(models_dir + os.sep):
                found.setdefault(name, []).append(real)
    return found


def _unregistered_dirs(models_dir, registered):
    """Top-level folders of the models directory that no category covers.

    A pack can read its weights from `models/<name>` without registering the
    folder with ComfyUI (it joins the path itself). The auth node still tags
    and gates such a folder, so the browser lists it under its own name. A
    folder holding, or held by, a registered root is left to that category,
    so nothing is listed twice; dot folders are left out.
    """
    roots = {real for reals in registered.values() for real in reals}
    try:
        children = sorted(os.listdir(models_dir))
    except OSError:
        return []
    out = []
    for child in children:
        # A registered name is that category's, wherever its roots are.
        if child.startswith(".") or _is_registered(child):
            continue
        real = os.path.realpath(os.path.join(models_dir, child))
        if not os.path.isdir(real):
            continue
        if any(root == real or root.startswith(real + os.sep) or real.startswith(root + os.sep)
               for root in roots):
            continue
        out.append(child)
    return out


def _model_categories():
    """Category names whose configured roots lie under the models directory,
    then the models directory's own folders that no category covers.

    Excludes what ComfyUI tracks but does not keep there — `custom_nodes` is
    the clear one, and anything a custom root put elsewhere. The test is the
    path, not a hand-kept list, so a category added by an extension appears
    without this file knowing about it.
    """
    models_dir = _models_dir()
    if models_dir is None:
        return []
    try:
        registered = _registered_under(models_dir)
    except Exception:
        return []
    return sorted(set(registered) | set(_unregistered_dirs(models_dir, registered)))


def _is_registered(category):
    try:
        return category in folder_paths.folder_names_and_paths
    except Exception:
        return False


def category_roots(category):
    """The folders a category's files live in: ComfyUI's for a registered
    category, `models/<category>` for a folder no category covers."""
    if not _is_registered(category):
        models_dir = _models_dir()
        if (models_dir is not None and category not in ("", ".", "..")
                and "/" not in category and os.sep not in category):
            root = os.path.join(models_dir, category)
            if os.path.isdir(root):
                return [root]
    try:
        return list(folder_paths.get_folder_paths(category))
    except Exception:
        return []

