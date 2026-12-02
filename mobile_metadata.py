import json
import os
import struct
import threading
from typing import Any

IMAGE_EXTENSIONS = ('.png', '.jpg', '.jpeg', '.webp', '.gif')
VIDEO_EXTENSIONS = ('.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi')
# Core SaveGLB embeds prompt/workflow in the GLB; other 3D formats carry none.
MODEL_METADATA_EXTENSIONS = ('.glb',)
# Inspect metadata without letting a model's declared chunk allocate arbitrary
# memory. Mesh buffers are never needed to determine workflow availability.
MAX_GLB_JSON_BYTES = 32 * 1024 * 1024


def loads_embedded_json(text):
    """Parse JSON embedded in a media file, reading NaN and Infinity as null.

    ComfyUI writes the executed prompt with Python's encoder, which emits a
    bare `NaN` for a node whose change check returned one. Python reads that
    back and would send it on unchanged, but it is not JSON: a browser refuses
    the whole response.
    """
    return json.loads(text, parse_constant=lambda _constant: None)


# Metadata requests run in ComfyUI's executor. Protect the shared bounded cache
# while keeping file/Pillow reads outside the lock so independent files still
# load in parallel.
_CACHE_LOCK = threading.RLock()


# In-memory cache for the prompt JSON text of a file, keyed by absolute path.
# Each entry stores (mtime, prompt_text_lower). Lookups verify the cached
# mtime against the file's current mtime so edits/replacements invalidate the
# entry transparently. Bounded by ComfyUI's process lifetime.
_PROMPT_TEXT_CACHE: dict[str, tuple[float, str]] = {}
# Cap the cache so repeated prompt searches over large output folders can't grow
# it without bound for the life of the process.
_PROMPT_TEXT_CACHE_MAX = 4096


def _read_prompt_text(full_path: str) -> str:
    """Read the embedded prompt JSON text from a PNG and return it lowercased.

    Returns an empty string for non-PNG files or for files that can't be read.
    PNGs from ComfyUI store the prompt under the `prompt` tEXt chunk; we read
    just that chunk via Pillow's Image.info, which doesn't decode pixels and
    keeps per-file cost low.
    """
    ext = os.path.splitext(full_path)[1].lower()
    if ext != '.png':
        return ''
    try:
        from PIL import Image
        with Image.open(full_path) as img:
            metadata = img.info
            prompt_value = metadata.get('prompt', '')
            if isinstance(prompt_value, bytes):
                prompt_value = prompt_value.decode('utf-8', errors='ignore')
            if not isinstance(prompt_value, str):
                prompt_value = str(prompt_value)
            return prompt_value.lower()
    except Exception:
        return ''


def get_cached_prompt_text(full_path: str) -> str:
    """Return the cached lowercased prompt JSON text for a file, refreshing
    the cache when the file's mtime has changed since the last read.
    """
    try:
        mtime = os.path.getmtime(full_path)
    except OSError:
        return ''
    with _CACHE_LOCK:
        cached = _PROMPT_TEXT_CACHE.get(full_path)
    if cached is not None and cached[0] == mtime:
        return cached[1]
    text = _read_prompt_text(full_path)
    with _CACHE_LOCK:
        cached = _PROMPT_TEXT_CACHE.get(full_path)
        if cached is not None and cached[0] == mtime:
            return cached[1]
        if (
            len(_PROMPT_TEXT_CACHE) >= _PROMPT_TEXT_CACHE_MAX
            and full_path not in _PROMPT_TEXT_CACHE
        ):
            # Coarse eviction: drop the oldest-inserted ~10% (dict preserves
            # order). pop(..., None) also stays safe if this later moves to
            # finer-grained locks.
            for key in list(_PROMPT_TEXT_CACHE)[: max(1, _PROMPT_TEXT_CACHE_MAX // 10)]:
                _PROMPT_TEXT_CACHE.pop(key, None)
        _PROMPT_TEXT_CACHE[full_path] = (mtime, text)
    return text


def clear_prompt_text_cache() -> None:
    """Drop the in-memory cache. Useful in tests."""
    with _CACHE_LOCK:
        _PROMPT_TEXT_CACHE.clear()


class MetadataPathError(ValueError):
    def __init__(self, message: str, status_code: int) -> None:
        super().__init__(message)
        self.status_code = status_code


def resolve_metadata_path(
    filepath: str,
    source: str,
    input_dir: str,
    output_dir: str,
    temp_dir: str | None = None,
) -> str:
    if not filepath:
        raise MetadataPathError("No path provided", 400)

    if source == 'input':
        base_dir = input_dir
    elif source == 'temp' and temp_dir is not None:
        base_dir = temp_dir
    else:
        base_dir = output_dir
    base_dir_real = os.path.realpath(base_dir)
    target_path = os.path.abspath(os.path.join(base_dir_real, filepath))

    # Separator-aware containment on realpath'd paths: rejects same-prefix sibling
    # dirs (e.g. output_secret vs output) and symlink escapes, which a bare
    # startswith on abspath would let through.
    target_real = os.path.realpath(target_path)
    if target_real != base_dir_real and not target_real.startswith(base_dir_real + os.sep):
        raise MetadataPathError("Access denied", 403)

    if not os.path.exists(target_path):
        raise MetadataPathError("File not found", 404)

    if os.path.isdir(target_path):
        raise MetadataPathError("Folder metadata not supported", 400)

    ext = os.path.splitext(target_path)[1].lower()
    if ext in VIDEO_EXTENSIONS:
        base_name = os.path.splitext(os.path.basename(target_path))[0]
        folder_path = os.path.dirname(target_path)
        for image_ext in IMAGE_EXTENSIONS:
            candidate = os.path.join(folder_path, base_name + image_ext)
            # The sidecar is a separate directory entry: a symlink here can
            # point outside the root even though the video itself is inside.
            candidate_real = os.path.realpath(candidate)
            if (candidate_real.startswith(base_dir_real + os.sep)
                    and os.path.isfile(candidate_real)):
                return candidate_real
        raise MetadataPathError("No image metadata found for video", 404)

    if ext not in IMAGE_EXTENSIONS and ext not in MODEL_METADATA_EXTENSIONS:
        raise MetadataPathError("Unsupported file type", 400)

    return target_path


def read_glb_metadata(path: str) -> dict[str, Any]:
    """Return a GLB's `asset.extras`, where core SaveGLB stores the same
    `prompt`/`workflow` JSON strings a ComfyUI PNG keeps in its text chunks.
    """
    with open(path, 'rb') as f:
        header = f.read(20)
        if len(header) < 20:
            return {}
        magic, version, length, json_length, chunk_type = struct.unpack('<4sIIII', header)
        if (magic != b'glTF' or version != 2 or chunk_type != 0x4E4F534A
                or json_length > MAX_GLB_JSON_BYTES or json_length % 4
                or length < 20 or json_length > length - 20
                or length > os.fstat(f.fileno()).st_size):
            return {}
        chunk = f.read(json_length)
        if len(chunk) != json_length:
            return {}
        try:
            gltf = loads_embedded_json(chunk)
        except (ValueError, UnicodeDecodeError):
            return {}
    asset = gltf.get('asset') if isinstance(gltf, dict) else None
    extras = asset.get('extras') if isinstance(asset, dict) else None
    return extras if isinstance(extras, dict) else {}


def extract_workflow_from_metadata(metadata: dict[str, Any]) -> Any | None:
    workflow_value = metadata.get('workflow') or metadata.get('Workflow')
    if isinstance(workflow_value, bytes):
        workflow_value = workflow_value.decode('utf-8', errors='ignore')
    if workflow_value:
        try:
            return loads_embedded_json(workflow_value) if isinstance(workflow_value, str) else workflow_value
        except Exception:
            pass

    prompt_data = extract_prompt_from_metadata(metadata)
    if not prompt_data:
        return None

    extra_pnginfo = prompt_data.get('extra_pnginfo', {})
    if isinstance(extra_pnginfo, str):
        try:
            extra_pnginfo = loads_embedded_json(extra_pnginfo)
        except Exception:
            extra_pnginfo = {}
    return (
        extra_pnginfo.get('workflow')
        or prompt_data.get('workflow')
        or prompt_data.get('workflow_v2')
    )


def extract_prompt_from_metadata(metadata: dict[str, Any]) -> dict[str, Any] | None:
    """Return parsed ComfyUI prompt metadata when it is a JSON object."""
    prompt_value = metadata.get('prompt') or metadata.get('Prompt')
    if isinstance(prompt_value, bytes):
        prompt_value = prompt_value.decode('utf-8', errors='ignore')
    if not prompt_value:
        return None

    try:
        prompt_data = loads_embedded_json(prompt_value) if isinstance(prompt_value, str) else prompt_value
    except Exception:
        return None
    return prompt_data if isinstance(prompt_data, dict) else None
