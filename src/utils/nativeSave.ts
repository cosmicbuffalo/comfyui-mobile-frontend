import { isInNativeApp } from '@/utils/nativeApp';
import { isModelFilename } from '@/utils/model3d';

/**
 * In the native iOS app, posts a Save-to-Photos request over the WebView's
 * `savePhoto` JS channel. The app fetches the bytes itself (URLSession with
 * the server's auth headers), prompts for camera-roll permission once, and
 * writes the asset to PHPhotoLibrary.
 *
 * Returns a Promise<boolean> when the request was posted — resolves to true
 * iff the native side reported a successful save, false on any failure or
 * the final cleanup ceiling. The host invokes
 * `window.__comfyuiMobileSavePhotoComplete(rid, ok)` on completion; we keep a
 * per-request callback map so concurrent downloads don't tangle.
 *
 * Returns null on the open web or when the bridge isn't present — callers
 * fall through to the standard web download path.
 */
type SavePhotoComplete = (requestId: number, ok: boolean) => void;

let nextRequestId = 0;
interface PendingSave {
  promise: Promise<boolean>;
  resolve: (ok: boolean) => void;
  absoluteUrl: string;
  slow: boolean;
  onSlow: Set<() => void>;
  slowTimeoutId: number;
  timeoutId: number;
}
const pending = new Map<number, PendingSave>();
const pendingByUrl = new Map<string, PendingSave>();

function finishSave(requestId: number, ok: boolean) {
  const entry = pending.get(requestId);
  if (!entry) return;
  pending.delete(requestId);
  pendingByUrl.delete(entry.absoluteUrl);
  window.clearTimeout(entry.slowTimeoutId);
  window.clearTimeout(entry.timeoutId);
  entry.onSlow.clear();
  entry.resolve(ok);
}

if (typeof window !== 'undefined') {
  (window as unknown as { __comfyuiMobileSavePhotoComplete?: SavePhotoComplete })
    .__comfyuiMobileSavePhotoComplete = finishSave;
}

// A slow download is still in flight. Keep accepting native completion until
// the final ceiling, which bounds retained requests if the bridge never answers.
const NATIVE_SAVE_SLOW_MS = 30_000;
const NATIVE_SAVE_TIMEOUT_MS = 5 * 60_000;

// The app exposes its bridge as `window.<name>.postMessage(string)`.
function savePhotoChannel(): { postMessage: (m: string) => void } | null {
  if (!isInNativeApp()) return null;
  if (typeof window === 'undefined') return null;
  const channel = (window as unknown as Record<string, unknown>).savePhoto;
  if (!channel || typeof (channel as { postMessage?: unknown }).postMessage !== 'function') {
    return null;
  }
  return channel as { postMessage: (m: string) => void };
}

/**
 * True only when a save really would land in Photos. The UA marker alone isn't
 * enough — a session can carry the marker without the `savePhoto` channel
 * being installed, and those saves fall through to the web download path. UI copy
 * ("Saving to Photos…") gates on this, not on `isInNativeApp()`.
 */
export function canSaveToPhotosInNativeApp(): boolean {
  return savePhotoChannel() !== null;
}

/**
 * Whether this surface can save the file at all. The native app saves only
 * into Photos, which takes images and videos; until it gains a Files export, a
 * 3D file there has nowhere to go, and a plain download link would navigate
 * the WebView away from the app.
 */
export function canSaveFile(filename: string): boolean {
  return !canSaveToPhotosInNativeApp() || !isModelFilename(filename);
}

export function saveToPhotosInNativeApp(
  src: string,
  filename: string,
  onSlow?: () => void,
): Promise<boolean> | null {
  const channel = savePhotoChannel();
  if (!channel) return null;
  let requestId: number | null = null;
  try {
    // Dedupe by the absolute URL across all native save callers, including
    // callers joining after the slow mark. The first request owns the filename.
    const absoluteUrl = new URL(src, window.location.origin).toString();
    const existing = pendingByUrl.get(absoluteUrl);
    if (existing) {
      if (onSlow) {
        if (existing.slow) queueMicrotask(onSlow);
        else existing.onSlow.add(onSlow);
      }
      return existing.promise;
    }
    const id = ++nextRequestId;
    requestId = id;
    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>((done) => { resolve = done; });
    const entry: PendingSave = {
      promise,
      resolve,
      absoluteUrl,
      slow: false,
      onSlow: new Set(onSlow ? [onSlow] : []),
      slowTimeoutId: window.setTimeout(() => {
        entry.slow = true;
        for (const notify of entry.onSlow) notify();
        entry.onSlow.clear();
      }, NATIVE_SAVE_SLOW_MS),
      timeoutId: window.setTimeout(() => finishSave(id, false), NATIVE_SAVE_TIMEOUT_MS),
    };
    pending.set(id, entry);
    pendingByUrl.set(absoluteUrl, entry);
    channel.postMessage(JSON.stringify({ url: absoluteUrl, filename, requestId: id }));
    return promise;
  } catch {
    // A failed post falls back to the web path. Release both timers and the
    // URL registration so a later attempt can post a fresh native request.
    if (requestId !== null) finishSave(requestId, false);
    return null;
  }
}
