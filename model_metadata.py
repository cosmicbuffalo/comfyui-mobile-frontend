"""Standalone model-metadata provider for the mobile frontend.

This gives the mobile frontend the same rich model-picker data (preview image,
display name + version, base-model badge) that ComfyUI Lora Manager provides —
but without depending on Lora Manager being installed.

Interoperability is by design: we read and write the *same*
``<model>.metadata.json`` sidecar files (and sibling preview files) that Lora
Manager uses. So the two coexist:

  * LM installed  -> the frontend prefers LM's own API (this module is dormant).
  * LM absent     -> we read any sidecars LM previously wrote, and for models
                     with no sidecar we hash the file, query Civitai by hash,
                     download a preview, and write a sidecar in LM's format.
  * Either way    -> the on-disk sidecars are shared, so installing/uninstalling
                     LM later loses nothing.

Only the on-disk conventions are shared with Lora Manager; there is no code
dependency on it.

Design notes / safety:
  * The ``list`` path only reads sidecars + stats files — it never hashes, so it
    is fast and cannot stall or empty its result mid-run.
  * Hashing runs in a thread executor (off the event loop) and Civitai requests
    are concurrency-limited, so a populate pass won't peg the server.
  * Population is idempotent: a model that isn't on Civitai is recorded as
    checked (``from_civitai: false``) so we don't re-hash it on every pass.
"""

import asyncio
import hashlib
import io
import json
import logging
import os
import stat
import threading
import time
import urllib.parse
import uuid

import folder_paths

try:
    import mobile_app_prefs as _app_prefs
except Exception:  # pragma: no cover - only absent in stripped-down test setups
    _app_prefs = None

logger = logging.getLogger("mobile_frontend.model_metadata")

CIVITAI_BY_HASH = "https://civitai.com/api/v1/model-versions/by-hash/{}"
PREVIEW_ROUTE = "/mobile/api/models/previews"

# Model file extensions we treat as selectable models.
MODEL_EXTENSIONS = {
    ".safetensors", ".ckpt", ".pt", ".pt2", ".pth",
    ".bin", ".sft", ".gguf", ".pkl",
}

# Sibling preview file extensions, in priority order (mirrors Lora Manager).
PREVIEW_EXTENSIONS = [
    ".webp", ".preview.webp", ".preview.png", ".preview.jpeg", ".preview.jpg",
    ".preview.mp4", ".png", ".jpeg", ".jpg", ".mp4", ".gif", ".webm",
]

# prefix -> list of (folder_paths key, default sub_type)
PREFIX_FOLDER_KEYS = {
    "loras": [("loras", "lora")],
    "checkpoints": [
        ("checkpoints", "checkpoint"),
        ("diffusion_models", "diffusion_model"),
        ("unet", "diffusion_model"),
    ],
    "embeddings": [("embeddings", "embedding")],
}

# Ported from Lora Manager's model_utils.BASE_MODEL_MAPPING so our badges match.
BASE_MODEL_MAPPING = {
    "sd_1.5": "SD 1.5",
    "sd-v1-5": "SD 1.5",
    "sd-v2-1": "SD 2.1",
    "sdxl": "SDXL 1.0",
    "sd-v2": "SD 2.0",
    "flux1": "Flux.1 D",
    "flux.1 d": "Flux.1 D",
    "illustrious": "Illustrious",
    "il": "Illustrious",
    "pony": "Pony",
    "hunyuan video": "Hunyuan Video",
}

# Civitai baseModel values that are really diffusion models (unet), not
# checkpoints — ported from Lora Manager's constants.DIFFUSION_MODEL_BASE_MODELS.
DIFFUSION_MODEL_BASE_MODELS = frozenset([
    "ZImageTurbo",
    "Wan Video 1.3B t2v",
    "Wan Video 14B t2v",
    "Wan Video 14B i2v 480p",
    "Wan Video 14B i2v 720p",
    "Wan Video 2.2 TI2V-5B",
    "Wan Video 2.2 I2V-A14B",
    "Wan Video 2.2 T2V-A14B",
    "Wan Video 2.5 T2V",
    "Wan Video 2.5 I2V",
    "Qwen",
])

HASH_CHUNK_BYTES = 4 * 1024 * 1024
PREVIEW_WIDTH = 480
PREVIEW_QUALITY = 85
CIVITAI_CONCURRENCY = 4

# Per-prefix populate progress, surfaced via the fetch-status endpoint.
_fetch_state = {}

# One lock per model shared by bulk and automatic population. The reference
# count includes waiters, so a finishing request cannot remove a lock that
# another request is about to acquire. All access is on the server event loop.
_populate_locks = {}


# --------------------------------------------------------------------------- #
# The CivitAI switch
# --------------------------------------------------------------------------- #

ENV_ENABLE = "COMFYUI_MOBILE_CIVITAI_METADATA"
PREF_KEY = "civitaiMetadataEnabled"


def env_override():
    """True/False when the environment decides, None when it leaves it to the
    preference."""
    value = os.environ.get(ENV_ENABLE)
    if value is None:
        return None
    value = value.strip().lower()
    if value in ("1", "true", "yes", "on"):
        return True
    if value in ("0", "false", "no", "off"):
        return False
    return None


def civitai_enabled():
    """Whether this node may look models up on CivitAI. On by default."""
    forced = env_override()
    if forced is not None:
        return forced
    if _app_prefs is None:
        return True
    try:
        return _app_prefs.get_prefs().get(PREF_KEY, True) is not False
    except Exception:
        # Can't tell whether the operator turned it off, so don't ask CivitAI.
        return False


def civitai_status():
    """For the settings UI: whether lookups are on, and whether the environment
    decided that (in which case the toggle is not the operator's to flip)."""
    return {
        "enabled": civitai_enabled(),
        "forcedByEnvironment": env_override() is not None,
    }


def determine_base_model(version_string):
    """Map a Civitai baseModel string to a normalized label (LM-compatible)."""
    if not version_string:
        return "Unknown"
    low = version_string.lower()
    for key, value in BASE_MODEL_MAPPING.items():
        if key in low:
            return value
    return version_string


# --------------------------------------------------------------------------- #
# Filesystem enumeration
# --------------------------------------------------------------------------- #

def _folder_roots(prefix):
    """Yield (root_dir, default_sub_type) for a prefix, de-duplicated."""
    seen = set()
    for key, sub_type in PREFIX_FOLDER_KEYS.get(prefix, []):
        try:
            roots = folder_paths.get_folder_paths(key)
        except Exception:
            roots = []
        for root in roots or []:
            real = os.path.realpath(root)
            if real in seen or not os.path.isdir(real):
                continue
            seen.add(real)
            yield root, sub_type


def _iter_model_files(prefix):
    """Yield (model_path, root_dir, default_sub_type) for every model file."""
    seen = set()
    seen_dirs = set()
    for root, sub_type in _folder_roots(prefix):
        for dirpath, dirnames, filenames in os.walk(root, followlinks=True):
            # followlinks=True can loop forever on a symlink cycle; track real
            # dir paths and prune ones we've already descended into.
            real_dir = os.path.realpath(dirpath)
            if real_dir in seen_dirs:
                dirnames[:] = []
                continue
            seen_dirs.add(real_dir)
            dirnames[:] = [
                d for d in dirnames
                if os.path.realpath(os.path.join(dirpath, d)) not in seen_dirs
            ]
            for name in filenames:
                ext = os.path.splitext(name)[1].lower()
                if ext not in MODEL_EXTENSIONS:
                    continue
                abs_path = os.path.join(dirpath, name)
                real = os.path.realpath(abs_path)
                if real in seen:
                    continue
                seen.add(real)
                yield abs_path, root, sub_type


def _all_model_roots():
    roots = []
    for prefix in PREFIX_FOLDER_KEYS:
        for root, _sub_type in _folder_roots(prefix):
            roots.append(os.path.realpath(root))
    return roots


def is_within_model_roots(abs_path):
    real = os.path.realpath(abs_path)
    for root in _all_model_roots():
        if real == root or real.startswith(root + os.sep):
            return True
    return False


# --------------------------------------------------------------------------- #
# Sidecar + preview helpers
# --------------------------------------------------------------------------- #

def _sidecar_path(model_path):
    return os.path.splitext(model_path)[0] + ".metadata.json"


def _load_sidecar(model_path):
    path = _sidecar_path(model_path)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def _save_sidecar(model_path, sidecar):
    path = _sidecar_path(model_path)
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(sidecar, handle, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        # The scanned-list cache now has stale metadata for this model — drop
        # only its prefix's entries (other model types stay cached).
        # A file under none of them (a vae, a text encoder) is in no cached
        # list, so there is nothing to drop.
        prefix = _prefix_for_model_path(model_path)
        if prefix is not None:
            invalidate_list_cache(prefix)
    except OSError as exc:
        logger.warning("Failed to write sidecar %s: %s", path, exc)
        try:
            os.remove(tmp)
        except OSError:
            pass


def _find_preview(model_path):
    stem = os.path.splitext(model_path)[0]
    for ext in PREVIEW_EXTENSIONS:
        candidate = stem + ext
        if os.path.isfile(candidate):
            return candidate
    return None


def _preview_ref(preview_path):
    """`(<folder key>/<path in that folder>, index of the folder)` for a
    preview, or None when it is in no model folder (the route would refuse it)."""
    keys = [key for entries in PREFIX_FOLDER_KEYS.values() for key, _sub in entries]
    for resolve in (os.path.abspath, os.path.realpath):
        path = resolve(preview_path)
        for key in keys:
            try:
                roots = folder_paths.get_folder_paths(key)
            except Exception:
                continue
            for index, root in enumerate(roots or []):
                root = resolve(root)
                if path.startswith(root + os.sep):
                    return key + "/" + os.path.relpath(path, root).replace(os.sep, "/"), index
    return None


def _preview_url(preview_path):
    # Named relative to its model folder, so the URL does not tell the client
    # where that folder is on the server's disk.
    ref = _preview_ref(preview_path) if preview_path else None
    if ref is None:
        return ""
    path, root_index = ref
    url = PREVIEW_ROUTE + "?path=" + urllib.parse.quote(path, safe="")
    if root_index:
        url += "&root=" + str(root_index)
    # The file's mtime as a version: a refreshed lookup rewrites the preview
    # under the same name, and a standalone server lets browsers keep a
    # preview for a day, so without this the old picture would stay.
    try:
        url += "&v=" + str(int(os.path.getmtime(preview_path)))
    except OSError:
        pass
    return url


def _build_item(model_path, root, default_sub_type, sidecar):
    """Build one LM-compatible list item from a model file (+ optional sidecar)."""
    abs_path = os.path.abspath(model_path).replace("\\", "/")
    stem = os.path.splitext(os.path.basename(model_path))[0]
    # Resolve both sides to realpaths so a symlinked root doesn't yield a
    # relpath full of ``..`` segments.
    rel_dir = os.path.relpath(
        os.path.realpath(os.path.dirname(model_path)), os.path.realpath(root)
    )
    rel_dir = rel_dir.replace("\\", "/")
    folder = "" if rel_dir in (".", "") or rel_dir.startswith("..") else rel_dir
    try:
        file_size = os.path.getsize(model_path)
    except OSError:
        file_size = 0

    preview_path = _find_preview(model_path)

    item = {
        "model_name": stem,
        "file_name": stem,
        "preview_url": _preview_url(preview_path),
        "preview_nsfw_level": 0,
        "base_model": "Unknown",
        "folder": folder,
        "sha256": "",
        "file_path": abs_path,
        "file_size": file_size,
        "sub_type": default_sub_type,
        "favorite": False,
        "civitai": None,
        # Not yet looked up. False once CivitAI has said it doesn't know the
        # file, so the frontend stops asking about it.
        "from_civitai": None,
        # civitai | not_on_civitai | local | missing — see metadata_state().
        "metadata_state": "missing",
    }

    if sidecar:
        item["model_name"] = sidecar.get("model_name") or stem
        item["base_model"] = sidecar.get("base_model") or "Unknown"
        item["preview_nsfw_level"] = sidecar.get("preview_nsfw_level") or 0
        item["sha256"] = sidecar.get("sha256") or ""
        item["sub_type"] = sidecar.get("sub_type") or default_sub_type
        item["favorite"] = bool(sidecar.get("favorite"))
        civ = sidecar.get("civitai")
        item["civitai"] = civ if (isinstance(civ, dict) and civ) else None
        if isinstance(sidecar.get("from_civitai"), bool):
            item["from_civitai"] = sidecar["from_civitai"]
        # Prefer a sibling preview we can serve; otherwise fall back to a sidecar
        # preview_url that points at an on-disk file (LM stores an absolute path).
        if not preview_path:
            stored = (sidecar.get("preview_url") or "").strip()
            if (
                stored
                and not stored.startswith("/api/")
                and not stored.startswith("/mobile/")
                and os.path.isfile(stored)
            ):
                item["preview_url"] = _preview_url(stored)
        item["metadata_state"] = metadata_state(model_path, sidecar)

    return item


# --------------------------------------------------------------------------- #
# Listing
# --------------------------------------------------------------------------- #

# Cache of fully-scanned (walk + sidecar read + sort) item lists per prefix. The
# scan recursively walks every model root and opens a JSON sidecar per file, so
# without this every paginated `list` request (and every populate-progress
# reload) re-did the whole thing on the event loop. Invalidated on a short TTL
# (catches manually-added model files) and explicitly when a sidecar is written
# (so the populate live-fill reflects new metadata immediately).
# Keyed by (prefix, resolved-root-paths) so a folder_paths config change (or a
# test pointing the same prefix at a fresh dir) misses instead of serving stale.
_LIST_CACHE: dict[tuple, tuple[float, list]] = {}
_LIST_CACHE_TTL = 60.0
_LIST_CACHE_LOCK = threading.Lock()


def _scan_model_items(prefix):
    items = []
    for model_path, root, sub_type in _iter_model_files(prefix):
        sidecar = _load_sidecar(model_path)
        items.append(_build_item(model_path, root, sub_type, sidecar))
    items.sort(key=lambda entry: entry["file_name"].lower())
    return items


def _get_model_items(prefix):
    # Cheap (no walk): just resolves the configured root dirs for the key.
    roots_key = tuple(sorted(os.path.realpath(r) for r, _ in _folder_roots(prefix)))
    key = (prefix, roots_key)
    now = time.monotonic()
    with _LIST_CACHE_LOCK:
        cached = _LIST_CACHE.get(key)
        if cached is not None and now - cached[0] < _LIST_CACHE_TTL:
            return cached[1]
    # Scan outside the lock so concurrent prefixes don't serialize; a rare
    # double-scan is harmless (last writer wins, same data).
    items = _scan_model_items(prefix)
    with _LIST_CACHE_LOCK:
        _LIST_CACHE[key] = (time.monotonic(), items)
    return items


def _prefix_for_model_path(model_path):
    """Which model prefix (loras/checkpoints/embeddings) a file lives under, or
    None if it's not under any configured root."""
    real = os.path.realpath(model_path)
    for prefix in PREFIX_FOLDER_KEYS:
        for root, _sub_type in _folder_roots(prefix):
            root_real = os.path.realpath(root)
            if real == root_real or real.startswith(root_real + os.sep):
                return prefix
    return None


def invalidate_list_cache(prefix=None):
    """Drop the scanned-list cache (e.g. after writing a sidecar) so the next
    `list` request reflects the change. When a prefix is given, only that
    prefix's entries are dropped — so populating one model type doesn't force a
    full re-walk of the others on their next list request."""
    with _LIST_CACHE_LOCK:
        if prefix is None:
            _LIST_CACHE.clear()
        else:
            for key in [k for k in _LIST_CACHE if k[0] == prefix]:
                del _LIST_CACHE[key]


def list_models(prefix, page=1, page_size=500):
    if prefix not in PREFIX_FOLDER_KEYS:
        return {"items": [], "total": 0, "page": page,
                "page_size": page_size, "total_pages": 0}

    items = _get_model_items(prefix)

    total = len(items)
    page = max(1, int(page or 1))
    page_size = max(1, int(page_size or 500))
    start = (page - 1) * page_size
    # Shallow-copy each item so a caller reassigning a top-level key can't corrupt
    # the cached `items` list. (Cheap — a deepcopy here would traverse the whole
    # nested `civitai` payload per item on every paginated request; nested values
    # are treated as read-only.)
    page_items = [dict(item) for item in items[start:start + page_size]]
    total_pages = (total + page_size - 1) // page_size if page_size else 0
    return {
        "items": page_items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": total_pages,
    }


def rescan_models(prefix):
    """Discover new local files even within the list-cache TTL. No lookups."""
    invalidate_list_cache(prefix)
    return list_models(prefix, page_size=1)["total"]


# --------------------------------------------------------------------------- #
# Population (hash -> Civitai -> sidecar + preview)
# --------------------------------------------------------------------------- #

def _sha256_sync(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(HASH_CHUNK_BYTES), b""):
            digest.update(chunk)
    return digest.hexdigest()


async def _compute_sha256(path):
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(None, _sha256_sync, path)


def _has_usable_preview(model_path, sidecar):
    """Whether the model already has a preview we can display — a sibling preview
    file, or a sidecar preview_url that points at an on-disk file (LM stores an
    absolute path). Mirrors the preview resolution in _build_item."""
    if _find_preview(model_path):
        return True
    stored = (sidecar.get("preview_url") or "").strip()
    return bool(
        stored
        and not stored.startswith("/api/")
        and not stored.startswith("/mobile/")
        and os.path.isfile(stored)
    )


def metadata_state(model_path, sidecar):
    """What is known about a model's metadata, from its sidecar.

    * ``civitai``: identified on CivitAI.
    * ``not_on_civitai``: looked up, and CivitAI said it has no such file.
    * ``local``: enriched from another source (e.g. a Lora Manager sidecar
      with a known base model and a preview it can show).
    * ``missing``: never looked up. The only state an automatic or "fetch
      missing" pass hashes; the others need an explicit forced lookup.
    """
    if not sidecar:
        return "missing"
    civ = sidecar.get("civitai")
    if isinstance(civ, dict) and civ.get("id"):
        return "civitai"
    # Checked and confirmed absent from Civitai — don't keep re-hashing.
    if sidecar.get("from_civitai") is False:
        return "not_on_civitai"
    # Already enriched from another source (e.g. a Lora Manager sidecar): a known
    # base model plus a resolvable preview. Re-hashing (full SHA-256) and
    # re-querying Civitai for these is what makes the force=False refresh slow on
    # libraries that already have metadata — and re-downloading the preview can
    # clobber a good one on a transient/failed lookup. Treat them as done.
    base_model = (sidecar.get("base_model") or "").strip()
    if base_model and base_model != "Unknown" and _has_usable_preview(model_path, sidecar):
        return "local"
    return "missing"


def _needs_fetch(model_path):
    return metadata_state(model_path, _load_sidecar(model_path)) == "missing"


def _reusable_sha256(model_path, sidecar):
    """A hash already on record for this exact file, or None.

    The sidecar's own hash counts only when the size and mtime it recorded
    still match the file. Anything else means hashing again.
    """
    try:
        st = os.stat(model_path)
    except OSError:
        return None
    stored = (sidecar or {}).get("sha256")
    if isinstance(stored, str) and len(stored) == 64:
        size = (sidecar or {}).get("size")
        modified = (sidecar or {}).get("modified")
        if (isinstance(size, int) and size == st.st_size
                and isinstance(modified, (int, float))
                and abs(float(modified) - st.st_mtime) < 1e-3):
            return stored.lower()
    return None


# CivitAI answered that it has no model with this hash. Distinct from None,
# which means the lookup itself failed (offline, rate-limited, a 5xx, a
# timeout) and says nothing about the model.
NOT_ON_CIVITAI = object()


async def _civitai_by_hash(session, sha256):
    """The model version CivitAI has for this hash, NOT_ON_CIVITAI when it
    says it has none (404), or None when the lookup failed."""
    import aiohttp
    url = CIVITAI_BY_HASH.format(sha256)
    try:
        async with session.get(
            url, timeout=aiohttp.ClientTimeout(total=30)
        ) as resp:
            if resp.status == 404:
                return NOT_ON_CIVITAI
            if resp.status != 200:
                logger.warning("Civitai lookup for %s returned HTTP %s", sha256, resp.status)
                return None
            return await resp.json()
    except Exception as exc:
        logger.warning("Civitai lookup failed for %s: %s", sha256, exc)
        return None


def _select_preview(images):
    """Pick the showcase image (Civitai's first). Returns (url, type, nsfw)."""
    if not images:
        return None
    chosen = images[0]
    return (
        chosen.get("url"),
        chosen.get("type") or "image",
        int(chosen.get("nsfwLevel") or 0),
    )


def _optimize_image_to_webp(raw, out_file):
    from PIL import Image, ImageOps
    image = Image.open(io.BytesIO(raw))
    image = ImageOps.exif_transpose(image)
    if image.mode not in ("RGB", "RGBA"):
        image = image.convert("RGBA" if "A" in image.getbands() else "RGB")
    if image.width > PREVIEW_WIDTH:
        height = int(image.height * PREVIEW_WIDTH / image.width)
        image = image.resize((PREVIEW_WIDTH, height), Image.LANCZOS)
    image.save(out_file, format="WEBP", quality=PREVIEW_QUALITY)


class _DecodeError(Exception):
    """The response bytes are not a usable image (as opposed to a failed write)."""


def _decode_to_webp(raw, handle):
    try:
        _optimize_image_to_webp(raw, handle)
    except OSError as exc:
        # Pillow's decode failures are OSErrors with no errno; one with an
        # errno came from writing the file.
        if exc.errno is not None:
            raise
        raise _DecodeError(str(exc)) from exc


def _may_write_preview(out):
    """A preview is only ever written under a known preview extension, and
    never through a symlink."""
    if os.path.splitext(out)[1].lower() not in PREVIEW_EXTENSIONS:
        return False
    if os.path.islink(out):
        logger.warning("Preview target %s is a symlink; skipped", out)
        return False
    return True


def _write_preview(out, write):
    """Write through a fresh temp file beside `out` and swap it in.

    Opening `out` itself would truncate the inode it shares with any hard link
    to it, changing that other copy too. Replacing the directory entry leaves
    the old inode, and every other name for it, untouched.
    """
    # A short fixed-length name: one built from `out` would overflow the
    # filesystem's component limit for a long, but valid, preview name.
    # Not mkstemp: its 0600 file would make the preview unreadable to the
    # other accounts and tools that could read the one it replaces.
    tmp = os.path.join(os.path.dirname(out), f".preview-{uuid.uuid4().hex}.tmp")
    handle = open(tmp, "xb")  # a failed create is not ours to clean up
    try:
        with handle:
            write(handle)
        # Re-checked at the write itself, not only when the work was scheduled.
        if not _may_write_preview(out):
            raise OSError("preview target is no longer writable")
        try:
            # The replacement keeps the access restrictions of what it
            # replaces; a first preview keeps the umask's.
            os.chmod(tmp, stat.S_IMODE(os.lstat(out).st_mode))
        except FileNotFoundError:
            pass
        os.replace(tmp, out)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


async def _download_preview(session, url, media_type, model_path, sidecar):
    import aiohttp
    stem = os.path.splitext(model_path)[0]
    try:
        async with session.get(
            url, timeout=aiohttp.ClientTimeout(total=60)
        ) as resp:
            if resp.status != 200:
                return
            raw = await resp.read()
    except Exception as exc:
        logger.warning("Preview download failed (%s): %s", url, exc)
        return

    bare = url.lower().split("?", 1)[0]
    is_video = media_type == "video" or bare.endswith((".mp4", ".webm"))

    if is_video:
        ext = ".webm" if bare.endswith(".webm") else ".mp4"
        out = stem + ext
        if not _may_write_preview(out):
            return
        try:
            _write_preview(out, lambda handle: handle.write(raw))
            sidecar["preview_url"] = out.replace("\\", "/")
        except OSError as exc:
            logger.warning("Failed to save video preview %s: %s", out, exc)
        return

    out = stem + ".webp"
    if not _may_write_preview(out):
        return
    try:
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(
            None, _write_preview, out, lambda handle: _decode_to_webp(raw, handle)
        )
        sidecar["preview_url"] = out.replace("\\", "/")
    except Exception as exc:
        # An undecodable response is not a preview, and its bytes are not
        # written anywhere: the remote URL's extension is not ours to trust.
        if isinstance(exc, OSError):
            logger.warning("Failed to save preview %s: %s", out, exc)
            return
        logger.warning("Preview from %s is not a decodable image (%s); skipped", url, exc)


def _note_lookup_failed(model_path):
    """Stamp a failed lookup on the model's sidecar, when it has one. A model
    without one gets none: a sidecar would read as a lookup that answered."""
    sidecar = _load_sidecar(model_path)
    if isinstance(sidecar, dict):
        sidecar["last_lookup_failed_at"] = time.time()
        _save_sidecar(model_path, sidecar)


async def _populate_model(session, model_path, default_sub_type, sem):
    async with sem:
        # Work queued before the switch went off must not hash or send.
        if not civitai_enabled():
            return False
        sha256 = _reusable_sha256(model_path, _load_sidecar(model_path))
        if sha256 is None:
            try:
                sha256 = await _compute_sha256(model_path)
            except OSError as exc:
                logger.warning("Hash failed for %s: %s", model_path, exc)
                _note_lookup_failed(model_path)
                return False

        if not civitai_enabled():
            return False
        data = await _civitai_by_hash(session, sha256)
        if data is None:
            # A failed lookup is not an answer. Recording it as a miss would
            # stop every later pass, and the app, from ever asking again.
            _note_lookup_failed(model_path)
            return False

        stem = os.path.splitext(os.path.basename(model_path))[0]
        sidecar = _load_sidecar(model_path) or {}
        sidecar.setdefault("file_name", stem)
        sidecar["file_path"] = os.path.abspath(model_path).replace("\\", "/")
        try:
            sidecar["size"] = os.path.getsize(model_path)
            sidecar["modified"] = os.path.getmtime(model_path)
        except OSError:
            pass
        sidecar["sha256"] = sha256
        sidecar["sub_type"] = sidecar.get("sub_type") or default_sub_type
        sidecar["last_checked_at"] = time.time()

        if data is NOT_ON_CIVITAI or not data:
            # Not on Civitai — record the attempt so future passes skip it.
            sidecar.setdefault("model_name", stem)
            sidecar.setdefault("base_model", "Unknown")
            sidecar.setdefault("preview_url", "")
            sidecar.setdefault("preview_nsfw_level", 0)
            sidecar["from_civitai"] = False
            sidecar.setdefault("civitai", None)
            _save_sidecar(model_path, sidecar)
            return False

        model = data.get("model") or {}
        base_raw = data.get("baseModel")
        sidecar["model_name"] = model.get("name") or stem
        sidecar["base_model"] = determine_base_model(base_raw)
        if (
            default_sub_type in ("checkpoint", "diffusion_model")
            and base_raw in DIFFUSION_MODEL_BASE_MODELS
        ):
            sidecar["sub_type"] = "diffusion_model"
        sidecar["from_civitai"] = True
        sidecar["civitai"] = data
        preview = _select_preview(data.get("images") or [])
        if preview and preview[0]:
            url, media_type, nsfw_level = preview
            if not civitai_enabled():
                return False
            await _download_preview(session, url, media_type, model_path, sidecar)
            sidecar["preview_nsfw_level"] = nsfw_level

        _save_sidecar(model_path, sidecar)
        return True


async def _populate_model_once(session, model_path, sub_type, sem, force=False):
    """Serialize population of this file across both lookup paths.

    Recheck the sidecar after acquiring the lock: another request may have
    identified the file (or recorded a CivitAI miss) while this one waited.
    """
    real = os.path.realpath(model_path)
    lock, users = _populate_locks.get(real, (asyncio.Lock(), 0))
    _populate_locks[real] = (lock, users + 1)
    try:
        async with lock:
            if not force and not _needs_fetch(model_path):
                return False
            return await _populate_model(session, model_path, sub_type, sem)
    finally:
        _lock, users = _populate_locks[real]
        if users == 1:
            del _populate_locks[real]
        else:
            _populate_locks[real] = (lock, users - 1)


def _public_state(state):
    return {
        "running": bool(state.get("running")),
        "total": int(state.get("total", 0)),
        "processed": int(state.get("processed", 0)),
        "updated": int(state.get("updated", 0)),
    }


def get_fetch_status(prefix):
    return _public_state(_fetch_state.get(prefix, {}))


def mark_running(prefix):
    """Synchronously flag a prefix as running so the launching route can return
    immediately and dedupe concurrent starts before the task is scheduled."""
    state = _fetch_state.setdefault(prefix, {})
    state.update({"running": True, "total": 0, "processed": 0, "updated": 0})


async def fetch_all_civitai(prefix, force=False, may_include=None):
    """Hash + look up every model that needs metadata; write LM-style sidecars.

    Concurrency-limited and runs hashing off the event loop. Idempotent: only
    models without Civitai metadata (or, with ``force``, all of them) are
    processed. Intended to be launched as a background task — callers poll
    ``get_fetch_status`` for progress.

    ``may_include(model_path)`` keeps the pass to the models the account that
    started it may see; the rest are neither hashed, looked up nor counted.
    """
    import aiohttp

    if prefix not in PREFIX_FOLDER_KEYS:
        return {"error": "unknown prefix"}

    state = _fetch_state.setdefault(prefix, {})
    if not civitai_enabled():
        # The route checks first; this covers a switch flipped in between.
        state["running"] = False
        return {"error": "disabled"}
    state["running"] = True

    # Walk the library once and set `total` to the file count up front, so the
    # progress indicator shows a real denominator immediately and animates as
    # each file is examined — rather than sitting at 0/0 while the "which models
    # need fetching" scan runs (which reads every sidecar + preview and can be
    # slow on a large library). Files that already have metadata are skipped
    # cheaply by _needs_fetch; only the few that need it pay the hash + lookup.
    all_files = [entry for entry in _iter_model_files(prefix)
                 if may_include is None or may_include(entry[0])]
    state.update({"running": True, "total": len(all_files),
                  "processed": 0, "updated": 0})

    sem = asyncio.Semaphore(CIVITAI_CONCURRENCY)
    headers = {"User-Agent": "comfyui-mobile-frontend"}

    try:
        async with aiohttp.ClientSession(headers=headers) as session:
            async def worker(model_path, sub_type):
                # Yield first so the event loop can serve fetch-status polls
                # between files (the _needs_fetch sidecar/preview reads are sync).
                await asyncio.sleep(0)
                ok = False
                try:
                    if force or _needs_fetch(model_path):
                        ok = await _populate_model_once(session, model_path, sub_type, sem, force=force)
                except Exception as exc:
                    logger.warning("Populate failed for %s: %s", model_path, exc)
                state["processed"] += 1
                if ok:
                    state["updated"] = int(state.get("updated", 0)) + 1
                return ok

            await asyncio.gather(
                *(worker(path, sub_type)
                  for path, _root, sub_type in all_files)
            )
    finally:
        state["running"] = False

    return {
        "success": True,
        "processed": state["processed"],
        "updated": state["updated"],
        "total": len(all_files),
    }


def resolve_model_value(prefix, value):
    """Map a combo widget value (``sub/dir/name.safetensors``, either slash) to
    the model file it names, or None. Only files under one of the prefix's
    configured roots, with a model extension, resolve."""
    if not isinstance(value, str) or not value.strip():
        return None
    relative = value.strip().replace("\\", "/").lstrip("/")
    if os.path.splitext(relative)[1].lower() not in MODEL_EXTENSIONS:
        return None
    for root, sub_type in _folder_roots(prefix):
        root_real = os.path.realpath(root)
        candidate = os.path.join(root, *relative.split("/"))
        real = os.path.realpath(candidate)
        if not (real == root_real or real.startswith(root_real + os.sep)):
            continue
        if os.path.isfile(real):
            return candidate, sub_type
    return None


# Automatic lookups waiting or in flight, per queue (a prefix): {"pending":
# {realpath: entry}, "task": the drain task}, where an entry is {"path",
# "sub_type"}. The request that asks only queues; hashing a multi-GB
# checkpoint must not hold an HTTP request open.
_missing_state = {}

def _missing(queue):
    return _missing_state.setdefault(queue, {"pending": {}, "task": None})


def _enqueue(queue, model_path, sub_type):
    """Add one model to a queue; True when it was not already waiting.

    A model already waiting keeps its place.
    """
    state = _missing(queue)
    real = os.path.realpath(model_path)
    entry = state["pending"].get(real)
    added = entry is None
    if added:
        entry = {"path": model_path, "sub_type": sub_type}
        state["pending"][real] = entry
    return added


def _start_drain(queue):
    state = _missing(queue)
    if state["pending"] and (state["task"] is None or state["task"].done()):
        state["task"] = asyncio.get_running_loop().create_task(_drain_missing(queue))


async def fetch_missing(prefix, values):
    """Queue lookups for just the named models (widget values) that have no
    metadata yet, and return without waiting for them.

    This is the automatic path: the frontend calls it for models a workflow uses
    that the picker has nothing on, then polls missing_status() until nothing is
    pending. Values that don't name a model file, or name one that already has
    metadata (or that CivitAI is known not to have), are skipped without
    hashing. Returns ``{"queued": n, "pending": n}``.
    """
    if prefix not in PREFIX_FOLDER_KEYS:
        return {"error": "unknown prefix"}
    if not civitai_enabled():
        return {"error": "disabled"}

    state = _missing(prefix)
    queued = 0
    resolved_any = False
    for value in values or []:
        resolved = resolve_model_value(prefix, value)
        if resolved is None:
            continue
        resolved_any = True
        model_path, sub_type = resolved
        real = os.path.realpath(model_path)
        if real in state["pending"] or not _needs_fetch(model_path):
            continue
        _enqueue(prefix, model_path, sub_type)
        queued += 1

    if resolved_any:
        # The frontend asks because its list lacks these files, and the scanned
        # list may predate them by up to the TTL; rescan on the next list call.
        invalidate_list_cache(prefix)
    _start_drain(prefix)
    return {"queued": queued, "pending": len(state["pending"])}


def missing_status(prefix):
    """How many automatic lookups for this prefix are still waiting or running."""
    if prefix not in PREFIX_FOLDER_KEYS:
        return {"error": "unknown prefix"}
    return {"pending": len(_missing(prefix)["pending"])}


def missing_task(queue):
    """The running drain for this queue, or None. For tests to await."""
    return _missing(queue)["task"]


async def _drain_missing(queue):
    """Work through the queue's pending lookups, including any queued while
    earlier ones ran. Each leaves the queue when it finishes, whatever happened."""
    import aiohttp

    state = _missing(queue)
    sem = asyncio.Semaphore(CIVITAI_CONCURRENCY)
    headers = {"User-Agent": "comfyui-mobile-frontend"}

    async def worker(real, entry, session):
        try:
            # The switch can be turned off while the queue is working through.
            if civitai_enabled():
                await _populate_model_once(
                    session, entry["path"], entry["sub_type"], sem)
        except Exception as exc:
            logger.warning("Populate failed for %s: %s", entry["path"], exc)
        finally:
            state["pending"].pop(real, None)

    try:
        async with aiohttp.ClientSession(headers=headers) as session:
            started = set()
            while True:
                batch = [(real, entry) for real, entry in state["pending"].items()
                         if real not in started]
                if not batch:
                    break
                for real, entry in batch:
                    started.add(real)
                await asyncio.gather(*(
                    worker(real, entry, session) for real, entry in batch
                ))
    finally:
        state["pending"].clear()
