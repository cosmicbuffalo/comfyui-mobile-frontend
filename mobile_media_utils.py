"""Media and small parsing helpers shared by the route modules.

Split out of mobile_common so the policy module (mobile_viewer_scope) holds
nothing but scoping decisions. Everything here is synchronous file/PIL work:
call it via run_in_executor.
"""

from PIL import Image

import mobile_video_thumbs as _mobile_video_thumbs


def safe_int(value, default):
    """Parse an int from a query param, falling back to default on junk input so
    a malformed ?limit=abc degrades gracefully instead of raising a 500."""
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def read_pnginfo_metadata(path):
    """Open an image and return its merged info/text metadata dict, closing the
    file handle. Synchronous (PIL parse + file I/O) — call via run_in_executor
    so it doesn't block the aiohttp event loop, and use `with` so the handle
    isn't leaked until GC.
    """
    with Image.open(path) as img:
        metadata = dict(img.info)
        text = getattr(img, 'text', None)
        if isinstance(text, dict):
            metadata.update(text)
    return metadata


def render_image_thumbnail(path):
    """Open + downscale/encode an image thumbnail, closing the file handle.
    Synchronous (decode + resize + re-encode) — call via run_in_executor.
    Returns (body_bytes, content_type).
    """
    with Image.open(path) as img:
        return _mobile_video_thumbs.encode_thumbnail(img)


def render_preview_thumbnail(path, width):
    """Downscale a still-image model preview to fit ~`width` px, for the model
    dropdown rows (which show a tiny thumbnail — serving the full-res file there
    wastes bandwidth/decode). Synchronous — call via run_in_executor.
    Returns (body_bytes, content_type).
    """
    with Image.open(path) as img:
        return _mobile_video_thumbs.encode_thumbnail(img, size=(width, width))
