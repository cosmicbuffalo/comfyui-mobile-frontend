// LoRA Manager keeps a loader's `text` in step with its `loras` list: whenever
// the list is set (on load too), web/comfyui/lora_syntax_utils.js
// applyLoraValuesToText rewrites each <lora:...> tag from the list. Ported so
// the text mobile queues is the one desktop would.

export const LORA_TEXT_SYNC_TYPES = new Set([
  'Lora Loader (LoraManager)',
  'Lora Stacker (LoraManager)',
  'WanVideo Lora Select (LoraManager)',
  'Create Hook LoRA (LoraManager)',
]);

// web/comfyui/utils.js LORA_PATTERN.
const LORA_PATTERN = /<lora:([^:]+):([-\d.]+)(?::([-\d.]+))?>/g;

interface LoraEntry { name?: unknown; strength?: unknown; clipStrength?: unknown; expanded?: unknown }

function strength(value: unknown): string {
  const numeric = Number(value);
  return (Number.isFinite(numeric) ? numeric : 1).toFixed(2);
}

function includeClip(lora: LoraEntry, hadClipFromText: unknown): boolean {
  const clip = lora.clipStrength;
  if (clip === undefined || clip === null) return Boolean(hadClipFromText);
  const clipValue = Number(clip);
  const strengthValue = Number(lora.strength);
  if (!Number.isFinite(clipValue) || !Number.isFinite(strengthValue)) return Boolean(hadClipFromText);
  if (Math.abs(clipValue - strengthValue) > Number.EPSILON) return true;
  return Boolean(lora.expanded || hadClipFromText);
}

// A list entry the text has no tag for, appended as desktop does.
function tag(name: string, lora: LoraEntry): string {
  return includeClip(lora, null)
    ? `<lora:${name}:${strength(lora.strength)}:${strength(lora.clipStrength ?? lora.strength)}>`
    : `<lora:${name}:${strength(lora.strength)}>`;
}

// cleanupLoraSyntax: tidy commas and spaces without touching the tags, which
// sit behind NUL-delimited placeholders meanwhile (as upstream).
/* eslint-disable no-control-regex */
function cleanup(text: string): string {
  if (!text) return '';
  const tags: string[] = [];
  let cleaned = text.replace(LORA_PATTERN, (match) => `\u0000${tags.push(match) - 1}\u0000`)
    .replace(/\s+/g, ' ')
    .replace(/,\s*,+/g, ',')
    .replace(/\s*,\s*/g, ',')
    .trim();
  if (cleaned === ',') return '';
  cleaned = cleaned.replace(/(^,)|(,$)/g, '').replace(/,\s*/g, ', ');
  return cleaned.trim().replace(/\u0000(\d+)\u0000/g, (_, index) => tags[Number(index)]);
}
/* eslint-enable no-control-regex */

/** applyLoraValuesToText: the text with every tag rewritten from `loras`. */
export function applyLoraValuesToText(originalText: unknown, loras: unknown): string {
  const base = typeof originalText === 'string' ? originalText : '';
  const byName = new Map<string, LoraEntry>();
  for (const lora of Array.isArray(loras) ? loras as LoraEntry[] : []) {
    if (lora && typeof lora.name === 'string' && lora.name) byName.set(lora.name, lora);
  }
  const retained = new Set<string>();
  const updated = base.replace(LORA_PATTERN, (_match, name: string, textStrength: string, clipStrength: string | undefined) => {
    const lora = byName.get(name);
    if (!lora) return '';
    retained.add(name);
    const main = strength(lora.strength ?? textStrength);
    const clip = strength(lora.clipStrength ?? lora.strength ?? clipStrength);
    return includeClip(lora, clipStrength) ? `<lora:${name}:${main}:${clip}>` : `<lora:${name}:${main}>`;
  });
  const cleaned = cleanup(updated);
  const missing = [...byName].filter(([name]) => !retained.has(name)).map(([name, lora]) => tag(name, lora));
  if (missing.length === 0) return cleaned;
  return `${cleaned}${cleaned ? ' ' : ''}${missing.join(' ')}`.trim();
}
