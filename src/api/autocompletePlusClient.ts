// Client for the ComfyUI-Autocomplete-Plus custom node's HTTP API.
//
// That node registers routes at the ComfyUI server root (`/autocomplete-plus/*`)
// — the same origin this app is served from — and owns the tag data lifecycle
// (download from HuggingFace, updates, etc.). We consume it read-only: probe for
// installation, then pull the tag CSV plus lora/embedding name lists. If the
// node isn't installed every call here fails and the feature stays dark.

import type { TagEntry } from '@/utils/autocompleteSearch';
import { parseCsvLine } from '@/api/csv';

const BASE = '/autocomplete-plus';

interface CsvStatus {
  base_tags: boolean;
  extra_tags: string[];
  base_cooccurrence: boolean;
  extra_cooccurrence: string[];
}

interface CsvListResponse {
  danbooru?: CsvStatus;
  e621?: CsvStatus;
}

/**
 * Detect whether Autocomplete-Plus is installed and has usable tag data.
 * Resolves false on any error (route absent → node not installed).
 */
export async function isAutocompletePlusAvailable(): Promise<boolean> {
  try {
    const response = await fetch(`${BASE}/csv`);
    if (!response.ok) return false;
    const data = (await response.json()) as CsvListResponse;
    return Boolean(data?.danbooru?.base_tags || data?.e621?.base_tags);
  } catch {
    return false;
  }
}

/**
 * Fetch and parse the base danbooru tag table, sorted by post count descending
 * (so search can collect best-first). Header row: `tag,category,count,alias`.
 */
export async function fetchDanbooruTags(): Promise<TagEntry[]> {
  const response = await fetch(`${BASE}/csv/danbooru/tags/base`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Failed to fetch tags: ${response.status}`);
  const text = await response.text();
  const lines = text.split('\n');

  const entries: TagEntry[] = [];
  const start = lines[0]?.toLowerCase().startsWith('tag,category,count') ? 1 : 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cols = parseCsvLine(line);
    if (cols.length < 4) continue;
    const tag = cols[0].trim();
    const count = parseInt(cols[2].trim(), 10);
    if (!tag || Number.isNaN(count)) continue;
    const aliasStr = cols[3].trim();
    entries.push({
      tag,
      category: parseInt(cols[1].trim(), 10) || 0,
      count,
      aliases: aliasStr ? aliasStr.split(',').map((a) => a.trim()).filter(Boolean) : [],
    });
  }

  entries.sort((a, b) => b.count - a.count);
  return entries;
}

/** A JSON array of names from `url`; empty on any failure. */
export async function fetchNameList(url: string): Promise<string[]> {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return [];
    const data = await response.json();
    return Array.isArray(data) ? data.filter((n): n is string => typeof n === 'string') : [];
  } catch {
    return [];
  }
}

export function fetchLoraNames(): Promise<string[]> {
  return fetchNameList(`${BASE}/loras`);
}

export function fetchEmbeddingNames(): Promise<string[]> {
  return fetchNameList(`${BASE}/embeddings`);
}
