"""The media references a history entry's outputs name.

What is left of this module once "Search all history" moved out of this
release: the history routes read each run's media through ``media_outputs`` to
decide which runs a viewer may see.
"""


def _values(container):
    if isinstance(container, dict):
        return container.values()
    if isinstance(container, (list, tuple)):
        return container
    return ()


def media_outputs(outputs):
    paths = []
    for node_output in _values(outputs):
        if not isinstance(node_output, dict):
            continue
        for items in node_output.values():
            for item in items if isinstance(items, list) else ():
                if not isinstance(item, dict):
                    continue
                name, folder = item.get("filename"), item.get("subfolder", "")
                tree = item.get("type", "output")
                if isinstance(name, str) and name and isinstance(folder, str):
                    paths.append((tree, folder, name))
    return tuple(paths)
