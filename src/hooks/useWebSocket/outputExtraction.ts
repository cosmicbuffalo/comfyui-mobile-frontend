import type { HistoryOutputImage } from '@/api/types';
import { model3dMetadata, standardize3dOutput } from '@/utils/model3d';

export function extractTextPreviewFromOutput(output: Record<string, unknown>): string | null {
  // Preview 3D reports its model path under `result`: the model itself is shown, not that text.
  if ('3d' in standardize3dOutput(output)) return null;
  const preferredKeys = ['text', 'string', 'strings', 'result', 'value', '__value__', 'ui'];
  const mediaContainerKeys = new Set([
    'images',
    'image',
    'videos',
    'video',
    'gifs',
    'audio',
    'filename',
    'filenames',
    'subfolder',
    'type',
  ]);

  const findString = (
    value: unknown,
    depth: number,
    contextKey?: string
  ): string | null => {
    if (depth > 5 || value == null) return null;
    if (contextKey && mediaContainerKeys.has(contextKey)) return null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed ? trimmed : null;
    }
    // Display Int (rgthree) reports its value as `text: [<int>]`.
    if (typeof value === 'number' && contextKey === 'text' && Number.isFinite(value)) {
      return String(value);
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = findString(entry, depth + 1, contextKey);
        if (found) return found;
      }
      return null;
    }
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const key of preferredKeys) {
        if (!(key in record)) continue;
        const found = findString(record[key], depth + 1, key);
        if (found) return found;
      }
    }
    return null;
  };

  return findString(output, 0);
}

/**
 * Standard ComfyUI video producers are not consistent about the UI bucket they
 * use: core SaveVideo currently publishes MP4 under `images`, VideoHelperSuite
 * uses `gifs`, and other nodes use `videos`. Normalize all three in their wire
 * order and de-duplicate descriptors before the workflow/queue consumers see
 * them. Filename classification happens at render time, where the actual media
 * extension is more reliable than the bucket name.
 */
export function collectExecutedMediaOutputs(
  output: Record<string, unknown> | null | undefined,
  executionCacheToken?: string | number,
): HistoryOutputImage[] {
  const media: HistoryOutputImage[] = [];
  const seen = new Set<string>();
  // An `executed` message can carry a null output — a node that ran with
  // nothing to show. Indexing it threw out of the whole message handler, and
  // the socket's catch reported that as a parse failure, so a run went on with
  // the rest of that message's work silently skipped.
  if (!output || typeof output !== 'object') return media;
  output = standardize3dOutput(output);
  for (const key of ['images', 'gifs', 'videos', 'deno_video_preview', '3d'] as const) {
    const candidates = output[key];
    if (!Array.isArray(candidates)) continue;
    for (const [index, candidate] of candidates.entries()) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      const descriptor = candidate as Partial<HistoryOutputImage>;
      if (
        typeof descriptor.filename !== 'string' ||
        typeof descriptor.subfolder !== 'string' ||
        typeof descriptor.type !== 'string'
      ) continue;
      const normalized: HistoryOutputImage = {
        ...(descriptor as HistoryOutputImage),
        ...(key === '3d' ? { model3d: model3dMetadata(output, index) } : {}),
        // Every execution gets its own browser-cache identity. This matters for
        // ordinary outputs too: ComfyUI may reuse a path whose previous file
        // was moved outside the app, where our delete invalidation cannot run.
        ...(executionCacheToken !== undefined && descriptor.cacheToken === undefined
          ? { cacheToken: executionCacheToken }
          : {}),
      };
      const identity = `${descriptor.type}/${descriptor.subfolder}/${descriptor.filename}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      media.push(normalized);
    }
  }
  return media;
}

export function finiteNumber(value: unknown, fallback = 0): number {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
