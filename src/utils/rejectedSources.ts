import type { AssetSource } from '@/api/client';
import { useOutputsStore } from '@/hooks/useOutputs';

export const REJECT_SOURCES: AssetSource[] = ['output', 'input', 'temp'];

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Rejected ids are `${source}/${path}`; count them per source. */
export function countRejectedBySource(ids: string[]): Record<AssetSource, number> {
  const counts: Record<AssetSource, number> = { output: 0, input: 0, temp: 0 };
  for (const id of ids) {
    const slash = id.indexOf('/');
    const prefix = slash >= 0 ? id.slice(0, slash) : 'output';
    const source = (prefix === 'input' || prefix === 'temp' ? prefix : 'output') as AssetSource;
    counts[source] += 1;
  }
  return counts;
}

/** What "Delete rejected" will remove, by source, for its confirmation. */
export function describeRejectedDeletion(ids: string[], t: Translate): string {
  const counts = countRejectedBySource(ids);
  const parts: string[] = [];
  if (counts.output > 0) parts.push(t('{count} from the output folder', { count: counts.output }));
  if (counts.input > 0) parts.push(t('{count} from the input folder', { count: counts.input }));
  if (counts.temp > 0) parts.push(t('{count} from the temp folder', { count: counts.temp }));
  const lead = t("This permanently deletes the files marked as rejected and removes them from the queue. This can't be undone.");
  const detail = parts.join('; ');
  return counts.input > 0
    ? `${lead} ${detail}. ${t('Input files may still be used by other workflows.')}`
    : `${lead} ${detail}.`;
}

/**
 * Read the reject index of every source (output, input, temp). The action
 * deletes across all three, so it must not count or run on a partial picture.
 * Resolves true only when every source loaded.
 */
export async function loadRejectedSources(): Promise<boolean> {
  const results = await Promise.all(
    REJECT_SOURCES.map((source) => useOutputsStore.getState().hydrateFileState(source)),
  );
  return results.every(Boolean);
}
