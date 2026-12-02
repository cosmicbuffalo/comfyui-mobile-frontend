import type { NodeTypes } from '@/api/types';
import { splitPathAnnotation } from '@/utils/annotatedPath';
import { hasDotHiddenPathSegment } from '@/utils/hiddenPath';

/**
 * Does the prompt being queued load a file the account has hidden?
 *
 * The pick-time mark (`consumedHiddenInput`) is exact but only sees picks. A
 * path typed by hand, one that arrived inside a loaded workflow, or a file
 * hidden after it was picked never goes through the picker, so the run is also
 * checked here, at queue time.
 *
 * Deliberately narrow, unlike the prompt-wide scan 822c56f3 removed: only the
 * inputs a node type declares as file pickers (LoadImage-style image, video,
 * audio and file combos) are read, and each value is resolved against the ONE
 * source that input loads from (its `image_folder`, or its own `[input]` /
 * `[output]` / `[temp]` annotation), never all three. A text widget that
 * happens to contain a hidden file's name names no file and is never read, and
 * a hidden OUTPUT folder cannot match a same-named INPUT path.
 *
 * Folder marks inherit downwards within that source, mirroring the server: a
 * hidden `input/private` hides `input/private/a.png`.
 */

const UPLOAD_FLAGS = ['image_upload', 'video_upload', 'audio_upload', 'file_upload', 'upload'] as const;
/** Combo names LoadImage-style loaders use for the file they read. */
const FILE_INPUT_NAMES = new Set(['image', 'video', 'audio', 'file']);
const SOURCES = new Set(['input', 'output', 'temp']);

type InputSpec = readonly unknown[] | undefined;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * The source a file-picker input loads from, or null when the input is not a
 * file picker at all.
 */
function fileInputSource(name: string, spec: InputSpec): string | null {
  if (!Array.isArray(spec)) return null;
  const [type, rawConfig] = spec;
  const config = asRecord(rawConfig);
  // A combo is either the legacy option array or the V3 'COMBO' type name.
  const isCombo = Array.isArray(type) || type === 'COMBO';
  if (!isCombo) return null;
  const flagged = UPLOAD_FLAGS.some((flag) => Boolean(config?.[flag]));
  if (!flagged && !FILE_INPUT_NAMES.has(name.toLowerCase())) return null;
  const folder = typeof config?.image_folder === 'string' ? config.image_folder : 'input';
  return SOURCES.has(folder) ? folder : 'input';
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function isHiddenFile(source: string, value: string, hidden: ReadonlySet<string>): boolean {
  const { path, type } = splitPathAnnotation(value.trim());
  const normalized = normalizePath(path);
  if (!normalized || normalized.split('/').includes('..')) return false;
  // Dot-named files and folders are hidden structurally; the server stores no
  // mark for them.
  if (hasDotHiddenPathSegment(normalized)) return true;
  if (hidden.size === 0) return false;
  let id = `${type ?? source}/${normalized}`;
  const floor = (type ?? source).length;
  for (;;) {
    if (hidden.has(id)) return true;
    const cut = id.lastIndexOf('/');
    if (cut <= floor) return false;
    id = id.slice(0, cut);
  }
}

export function promptLoadsHiddenFile(
  prompt: Record<string, unknown>,
  nodeTypes: NodeTypes | null | undefined,
  hiddenIds: Iterable<string>,
): boolean {
  if (!nodeTypes) return false;
  const hidden = hiddenIds instanceof Set ? hiddenIds as ReadonlySet<string> : new Set(hiddenIds);
  for (const node of Object.values(prompt)) {
    const record = asRecord(node);
    const classType = typeof record?.class_type === 'string' ? record.class_type : null;
    const inputs = asRecord(record?.inputs);
    if (!classType || !inputs) continue;
    const definition = nodeTypes[classType];
    if (!definition) continue;
    const specs = {
      ...(definition.input?.optional ?? {}),
      ...(definition.input?.required ?? {}),
    } as Record<string, InputSpec>;
    for (const [name, value] of Object.entries(inputs)) {
      // A link is `[nodeId, slot]`; only a literal widget value names a file.
      if (typeof value !== 'string') continue;
      const source = fileInputSource(name, specs[name]);
      if (source && isHiddenFile(source, value, hidden)) return true;
    }
  }
  return false;
}
