"""Input-alias & file-prefix-alias routes, plus copy-to-input.

Split out of ``__init__.py`` — handler bodies are unchanged. The alias
*storage* modules (``mobile_input_aliases``, ``mobile_file_prefix_aliases``)
are unchanged; only the route handlers move.
"""

import asyncio
import os
import time

import folder_paths
import file_utils as _file_utils
import mobile_auth as _mobile_auth
from file_utils import safe_join as _safe_join
import mobile_input_aliases as _mobile_input_aliases
import mobile_file_prefix_aliases as _mobile_file_prefix_aliases
from aiohttp import web
from mobile_common import FILE_PREFIX_ALIASES_CACHE_PATH, INPUT_ALIASES_CACHE_PATH, error_text
from mobile_viewer_scope import hidden_file_paths


def _input_alias_readable(path, viewer):
    return (path is not None and _mobile_auth.can_read_file(path, user=viewer)
            and (_mobile_auth.can_manage_hidden(viewer) or not hidden_file_paths([path], viewer)))


async def api_create_input_aliases(request):
    try:
        data = await request.json()
        paths = data.get('paths')
        if not isinstance(paths, list) or not paths:
            return web.json_response({"error": "No input paths provided"}, status=400)
        viewer = _mobile_auth.current_user()
        gated = _mobile_auth.is_enabled()

        def _create():
            return _mobile_input_aliases.ensure_aliases(
                INPUT_ALIASES_CACHE_PATH, folder_paths.get_input_directory(), paths,
                can_alias=(lambda path: _input_alias_readable(path, viewer)) if gated else None,
            )

        aliases = await asyncio.get_running_loop().run_in_executor(None, _create)
        return web.json_response({"aliases": aliases})
    except PermissionError:
        return web.json_response({"error": "Input file not found"}, status=404)
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    except OSError as e:
        # Raised by the alias store with a message for the client; one from
        # the system itself (it has an errno) names the full path.
        status = 400 if isinstance(e, FileNotFoundError) else 409
        text = str(e) if e.errno is None else error_text(e)
        return web.json_response({"error": text}, status=status)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


async def api_resolve_input_aliases(request):
    try:
        data = await request.json()
        aliases = data.get('aliases')
        if not isinstance(aliases, list):
            return web.json_response({"error": "Invalid aliases"}, status=400)
        viewer = _mobile_auth.current_user()
        gated = _mobile_auth.is_enabled()

        def _resolve():
            base = folder_paths.get_input_directory()
            resolved = _mobile_input_aliases.resolve_aliases(INPUT_ALIASES_CACHE_PATH, base, aliases)
            if not gated:
                return resolved
            return {alias: source for alias, source in resolved.items()
                    if _input_alias_readable(_safe_join(base, source), viewer)}

        resolved = await asyncio.get_running_loop().run_in_executor(None, _resolve)
        return web.json_response({"resolved": resolved})
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_create_file_prefix_aliases(request):
    try:
        data = await request.json()
        prefixes = data.get('prefixes')
        if not isinstance(prefixes, list) or not prefixes:
            return web.json_response({"error": "No filename prefixes provided"}, status=400)
        aliases = _mobile_file_prefix_aliases.ensure_aliases(
            FILE_PREFIX_ALIASES_CACHE_PATH,
            prefixes,
        )
        return web.json_response({"aliases": aliases})
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)

async def api_resolve_file_prefix_aliases(request):
    try:
        data = await request.json()
        aliases = data.get('aliases')
        if not isinstance(aliases, list):
            return web.json_response({"error": "Invalid aliases"}, status=400)
        resolved = _mobile_file_prefix_aliases.resolve_aliases(
            FILE_PREFIX_ALIASES_CACHE_PATH,
            aliases,
        )
        return web.json_response({"resolved": resolved})
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


def _publish_without_replacing(src_path, directory, basename, same_as_existing, allow_suffix):
    """Publish a copy of `src_path` as `basename`, or the first free `_1`,
    `_2`, ... variant, without ever replacing a file that is already there.
    Where a name is taken, `same_as_existing(path)` says whether that file
    already holds these bytes, and it is reused. If `allow_suffix` is false,
    any collision returns None.

    The finished copy is linked into place, which fails if the name was taken
    meanwhile, so two copies racing for one name cannot overwrite each other.
    """
    stem, ext = os.path.splitext(basename)
    tmp = os.path.join(directory, '.{}.{}.part'.format(os.getpid(), time.time_ns()))
    n = 0
    candidate = basename
    try:
        while True:
            target = os.path.join(directory, candidate)
            if not os.path.lexists(target):
                if not os.path.lexists(tmp):
                    _file_utils.link_or_copy(src_path, tmp)
                if _claim(tmp, target):
                    return candidate
            if not allow_suffix:
                return None
            if os.path.isfile(target) and same_as_existing(target):
                return candidate
            n += 1
            candidate = '{}_{}{}'.format(stem, n, ext)
    finally:
        if os.path.lexists(tmp):
            os.remove(tmp)


def _same_bytes(a, b):
    """Not filecmp.cmp: that remembers answers by size and time, so a file
    replaced by another of the same size and time still counts as the old one."""
    if os.path.getsize(a) != os.path.getsize(b):
        return False
    with open(a, 'rb') as fa, open(b, 'rb') as fb:
        while True:
            chunk = fa.read(1 << 20)
            if chunk != fb.read(1 << 20):
                return False
            if not chunk:
                return True


def _claim(tmp, target):
    """Give the finished copy `tmp` the name `target`. False if it is taken."""
    try:
        os.link(tmp, target)
        return True
    except FileExistsError:
        return False
    except OSError:
        pass
    # No hard links on this filesystem: claim the name exclusively and let the
    # copy replace the empty claim.
    try:
        os.close(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o666))
    except FileExistsError:
        return False
    try:
        os.replace(tmp, target)
    except BaseException:
        os.remove(target)
        raise
    return True


async def api_copy_file_to_input(request):
    try:
        data = await request.json()
        path = data.get('path')
        source = data.get('source', 'output')
        overwrite = bool(data.get('overwrite', True))

        if not path:
            return web.json_response({"error": "No path provided"}, status=400)
        if source not in ('output', 'temp'):
            return web.json_response({"error": "Source must be output or temp"}, status=400)

        if source == 'temp':
            source_dir = folder_paths.get_temp_directory()
        else:
            source_dir = folder_paths.get_output_directory()
        input_dir = folder_paths.get_input_directory()

        src_path = _safe_join(source_dir, path)
        if src_path is None:
            return web.json_response({"error": "Access denied"}, status=403)
        if not os.path.exists(src_path):
            return web.json_response({"error": "Source not found"}, status=404)
        if os.path.isdir(src_path):
            return web.json_response({"error": "Source must be a file"}, status=400)

        filename = os.path.basename(src_path)
        if not filename:
            return web.json_response({"error": "Invalid filename"}, status=400)

        dst_path = _safe_join(input_dir, filename)
        if dst_path is None:
            return web.json_response({"error": "Access denied"}, status=403)
        if os.path.exists(dst_path) and not overwrite:
            return web.json_response({"error": "Destination already exists"}, status=409)
        if os.path.isdir(dst_path):
            # Materializing onto a directory path would raise deep in
            # link_or_copy and the broad handler would turn it into an opaque
            # 500; reject it up front with a clear status instead.
            return web.json_response({"error": "Destination is a directory"}, status=409)

        # Resolved on the loop: the auth ContextVar does not survive
        # run_in_executor.
        viewer = _mobile_auth.current_user()

        def _authorize_and_copy():
            # Copying into input is a read of the source and a write of the
            # destination, and it must clear the same bars as reading and
            # writing those files directly would -- otherwise this endpoint
            # is a laundering step: link a file you may not see into the
            # shared input root under a bare name, then read it from there.
            # Off the loop: deciding ownership hashes file contents, and the
            # hidden check stats every candidate.
            if not _mobile_auth.can_read_file(src_path, user=viewer):
                return "denied", None
            if (not _mobile_auth.can_manage_hidden(viewer)
                    and hidden_file_paths([src_path], viewer)):
                # Enforced-hidden viewers get the media routes' answer: a 404
                # that does not confirm the file exists.
                return "hidden", None

            def same_as_existing(target):
                return (_mobile_auth.owns_file(target, user=viewer)
                        and (os.path.samefile(src_path, target)
                             or _same_bytes(src_path, target)))

            # An existing input is never replaced, even by its owner: another
            # workflow may load it. The same bytes are reused, anything else
            # lands beside it and the app puts the new name on the widget.
            name = _publish_without_replacing(
                src_path, input_dir, filename, same_as_existing, allow_suffix=overwrite)
            return None, name

        loop = asyncio.get_event_loop()
        # `result` is the final name.
        verdict, result = await loop.run_in_executor(None, _authorize_and_copy)
        if verdict == "denied":
            return web.json_response({"error": "Access denied"}, status=403)
        if verdict == "hidden":
            return web.json_response({"error": "Source not found"}, status=404)
        if result is None:
            return web.json_response({"error": "Destination already exists"}, status=409)
        return web.json_response({
            "name": result,
            "subfolder": "",
            "type": "input"
        })
    except Exception as e:
        return web.json_response({"error": error_text(e)}, status=500)


def register_routes(mobile_app):
    """Register the alias routes on the mobile sub-app."""
    mobile_app.router.add_post('/api/input-aliases', api_create_input_aliases)
    mobile_app.router.add_post('/api/input-aliases/resolve', api_resolve_input_aliases)
    mobile_app.router.add_post('/api/file-prefix-aliases', api_create_file_prefix_aliases)
    mobile_app.router.add_post('/api/file-prefix-aliases/resolve', api_resolve_file_prefix_aliases)
    mobile_app.router.add_post('/api/files/copy-to-input', api_copy_file_to_input)