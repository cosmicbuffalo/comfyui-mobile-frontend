import type { NodeTypes } from '../types';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { getImageCacheToken } from '@/utils/imageCacheBust';
import { markSelfValidatedInputs, type SelfValidatedAnswer } from '@/utils/selfValidatedInputs';

export { clientId, rotateClientId, forgetClientId, isClientIdInUse, reconnectDelayMs } from './clientIdentity';

export async function getNodeTypes(signal?: AbortSignal): Promise<NodeTypes> {
  const response = await fetch(`/api/object_info`, signal ? { signal } : undefined);
  if (!response.ok) throw new Error('Failed to fetch node types');
  const types = (await response.json()) as NodeTypes;
  return markSelfValidatedInputs(types, await getSelfValidatedInputs(Object.keys(types), signal));
}

/**
 * Which inputs each type checks in its own `VALIDATE_INPUTS`. Best effort: an
 * older backend without the route, or a failed request, answers nothing, and
 * the cards then judge those inputs by their option lists as before.
 */
async function getSelfValidatedInputs(types: string[], signal?: AbortSignal): Promise<SelfValidatedAnswer> {
  if (types.length === 0) return {};
  try {
    const response = await fetch('/mobile/api/self-validated-inputs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ types }),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) return {};
    const body = (await response.json()) as { inputs?: SelfValidatedAnswer };
    return body.inputs && typeof body.inputs === 'object' ? body.inputs : {};
  } catch (error) {
    if (signal?.aborted) throw error;
    return {};
  }
}

export function getImageUrl(
  filename: string,
  subfolder: string,
  type: string,
  explicitCacheToken?: string | number,
): string {
  const url = `/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}`;
  // Prefer a descriptor's per-execution identity. Fall back to the local token
  // bumped by in-app deletion, so either kind of filename reuse misses an older
  // browser cache entry.
  const token = explicitCacheToken ?? getImageCacheToken(filename, subfolder, type);
  return token === undefined || token === ''
    ? url
    : `${url}&cb=${encodeURIComponent(token)}`;
}

// Small still image for any output/input media item. For videos, the backend
// extracts and caches the video's first frame. Keeping this URL separate from `/view` is important:
// a video whose metadata sits at the end of the file may otherwise require an
// almost-complete download just to paint a tiny thumbnail.
export function getMediaThumbnailUrl(
  filename: string,
  subfolder: string,
  type: string,
  cacheToken: string | number | undefined = getImageCacheToken(filename, subfolder, type),
): string {
  const url = `/mobile/api/thumbnail?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&source=${encodeURIComponent(type)}`;
  return cacheToken === undefined || cacheToken === ''
    ? url
    : `${url}&cb=${encodeURIComponent(cacheToken)}`;
}

// Build a thumbnail URL from a `/view?...`-style asset URL. Returns undefined
// for non-file URLs such as live blob previews and third-party media URLs.
export function getMediaThumbnailUrlFromAssetUrl(assetUrl: string): string | undefined {
  try {
    const base = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
    const parsed = new URL(assetUrl, base);
    const filename = parsed.searchParams.get('filename');
    const type = parsed.searchParams.get('type') ?? parsed.searchParams.get('source');
    if (!filename || !type) return undefined;
    return getMediaThumbnailUrl(
      filename,
      parsed.searchParams.get('subfolder') ?? '',
      type,
      parsed.searchParams.get('cb') ?? undefined,
    );
  } catch {
    return undefined;
  }
}

// Route a local ComfyUI `/view` video through the mobile playback gateway. The
// gateway preserves the generated original for downloads and metadata, but
// gives the native browser player a consistently seekable MP4. Unknown/blob/
// third-party URLs remain untouched.
export function getPlayableVideoUrl(assetUrl: string): string {
  try {
    const base = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
    const parsed = new URL(assetUrl, base);
    if (parsed.origin !== base || parsed.pathname !== '/view') return assetUrl;

    const filename = parsed.searchParams.get('filename');
    const type = parsed.searchParams.get('type') ?? parsed.searchParams.get('source');
    if (!filename || !type) return assetUrl;

    let url = `/mobile/api/video/playable?filename=${encodeURIComponent(filename)}`
      + `&subfolder=${encodeURIComponent(parsed.searchParams.get('subfolder') ?? '')}`
      + `&type=${encodeURIComponent(type)}`;
    // Preserve the original URL's cache-bust identity when a deleted filename
    // is later reused, so the browser cannot pin the older prepared response.
    const cacheToken = parsed.searchParams.get('cb');
    if (cacheToken) url += `&cb=${encodeURIComponent(cacheToken)}`;
    return url;
  } catch {
    return assetUrl;
  }
}

// Display-only variant of getImageUrl. Asks ComfyUI's /view endpoint to
// render a bounded, cached WebP. Inline cards never need to decode a full-size
// generation just to display a small preview; downloads still use getImageUrl.
//
// Use for previews and thumbnails only. Do NOT use for: downloads/share (you
// want the original file), videos (this param is image-only), or anywhere a
// pixel-exact PNG is required. Metadata is unaffected — it's read server-side
// from the original file via a separate endpoint.
export function getImagePreviewUrl(
  filename: string,
  subfolder: string,
  type: string,
  explicitCacheToken?: string | number,
): string {
  return withMobilePreview(getImageUrl(filename, subfolder, type, explicitCacheToken), QUEUE_PREVIEW_MAX_EDGE);
}

// Queue cards can mount several previews while the rest of the application is
// bootstrapping. Route those through the mobile preview cache at a size that is
// sharp in the panel but substantially cheaper to transfer/decode than a full
// output. Unlike ComfyUI's `preview=webp`, the rendered result is cached on disk.
// Long-edge cap applied to queue card previews. Exported so consumers can tell
// a measured-from-preview dimension apart from a real one: the endpoint only
// downscales when max(w,h) exceeds this, so anything measuring smaller is the
// true size and anything at the cap may have been shrunk.
export const QUEUE_PREVIEW_MAX_EDGE = 1280;

export function getQueueImagePreviewUrl(
  filename: string,
  subfolder: string,
  type: string,
  explicitCacheToken?: string | number,
): string {
  return withMobilePreview(
    getImageUrl(filename, subfolder, type, explicitCacheToken),
    QUEUE_PREVIEW_MAX_EDGE,
  );
}

// Longest edge (in device pixels) worth loading for a fit-to-screen image. We
// cap it so a 14-megapixel original isn't downloaded/decoded on a phone that can
// only show ~2-4 MP. Capped at 2560 to bound memory; full-resolution detail is
// loaded lazily on zoom (Phase 2). SSR-safe fallback of 2048.
function screenMaxEdge(): number {
  if (useGenerationSettingsStore.getState().lowResourceMode) return 1024;
  if (typeof window === 'undefined') return 2048;
  const dpr = window.devicePixelRatio || 1;
  const longest = Math.max(window.screen?.width ?? 0, window.screen?.height ?? 0);
  const target = Math.round((longest || 1024) * dpr);
  return Math.max(1024, Math.min(2560, target));
}

// Full-screen viewer image src: a downscaled, screen-sized WebP from our mobile
// backend (`/mobile/api/preview`) instead of ComfyUI's full-resolution
// `&preview=webp`. Takes a `/view?...` URL (filename/subfolder/type) and routes
// it to the preview endpoint with a `maxedge` cap. Honors the user's
// `webpPreviewEnabled` preference: when opted out, returns the original URL so
// pixel-exact originals load everywhere. Images only — never videos.
export function getScreenPreviewUrl(viewUrl: string): string {
  return withMobilePreview(viewUrl, screenMaxEdge());
}

function withMobilePreview(viewUrl: string, maxEdge: number): string {
  const settings = useGenerationSettingsStore.getState();
  if (!settings.webpPreviewEnabled && !settings.lowResourceMode) return viewUrl;
  const queryStart = viewUrl.indexOf('?');
  if (queryStart < 0) return viewUrl;
  const query = viewUrl.slice(queryStart + 1);
  const edge = settings.lowResourceMode ? Math.min(maxEdge, 1024) : maxEdge;
  return `/mobile/api/preview?${query}&maxedge=${edge}`;
}

export function connectWebSocket(
  clientId: string,
  onMessage: (msg: unknown) => void,
  onOpen?: () => void,
  onClose?: () => void,
  onError?: (error: Event) => void,
  onBinaryMessage?: (data: ArrayBuffer) => void,
): WebSocket {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws?clientId=${encodeURIComponent(clientId)}`;

  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    onOpen?.();
  };

  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      try {
        const data = JSON.parse(event.data);
        onMessage(data);
      } catch (e) {
        console.error('[WS] Failed to parse message:', e);
      }
    } else if (event.data instanceof ArrayBuffer) {
      onBinaryMessage?.(event.data);
    }
  };

  ws.onclose = () => {
    onClose?.();
  };

  ws.onerror = (error) => {
    console.error('[WS] Error:', error);
    onError?.(error);
  };

  return ws;
}

/** Connect to the extension's cached-aware, whole-prompt progress stream. */
export function connectProgressWebSocket(
  onMessage: (msg: unknown) => void,
  onOpen?: () => void,
  onClose?: () => void,
  onError?: (error: Event) => void,
): WebSocket {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${protocol}//${window.location.host}/mobile/ws/progress`);

  ws.onopen = () => {
    // The registry is sampled every 100ms. A 200ms latest-value cadence keeps
    // rendering light while retaining the trailing/most-recent sampler tick.
    ws.send(JSON.stringify({ type: 'hello', min_interval_ms: 200 }));
    onOpen?.();
  };
  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') return;
    try {
      onMessage(JSON.parse(event.data));
    } catch (error) {
      console.error('[Progress WS] Failed to parse message:', error);
    }
  };
  ws.onclose = () => onClose?.();
  ws.onerror = (error) => {
    console.error('[Progress WS] Error:', error);
    onError?.(error);
  };
  return ws;
}
