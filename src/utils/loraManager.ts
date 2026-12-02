import type { WorkflowNode } from '@/api/types';

export interface LoraManagerEntry {
  name: string;
  strength: number | string;
  clipStrength?: number | string;
  active?: boolean;
  expanded?: boolean;
  locked?: boolean;
  [key: string]: unknown;
}

type LoraManagerRole = 'loader' | 'text' | 'chain' | 'direct' | 'cycler';

// Exact type names, plus the name fragments that pick up a "(LoraManager)" type
// the pack ships later.
const LORA_MANAGER_ROLES: Record<LoraManagerRole, { types: readonly string[]; hints: readonly string[] }> = {
  loader: { types: ['Lora Loader (LoraManager)'], hints: ['lora loader'] },
  text: { types: ['LoRA Text Loader (LoraManager)'], hints: ['lora text loader'] },
  chain: {
    types: ['Lora Stacker (LoraManager)', 'Lora Randomizer (LoraManager)', 'Lora Cycler (LoraManager)'],
    hints: ['lora stacker', 'lora randomizer', 'lora cycler'],
  },
  direct: {
    types: [
      'Lora Stacker (LoraManager)',
      'Lora Randomizer (LoraManager)',
      'Lora Cycler (LoraManager)',
      'WanVideo Lora Select (LoraManager)',
    ],
    hints: ['lora stacker', 'lora randomizer', 'lora cycler', 'wanvideo lora select'],
  },
  cycler: { types: ['Lora Cycler (LoraManager)'], hints: ['lora cycler'] },
};

function hasLoraManagerRole(nodeType: string, role: LoraManagerRole): boolean {
  const { types, hints } = LORA_MANAGER_ROLES[role];
  if (types.includes(nodeType)) return true;
  const lowered = nodeType.toLowerCase();
  return lowered.includes('(loramanager)') && hints.some((hint) => lowered.includes(hint));
}

const EPSILON = Number.EPSILON;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const LORA_PATTERN = /<lora:([^:>]+):([-\d.]+)(?::([-\d.]+))?>/g;
const MODEL_EXTENSION_PATTERN = /\.(safetensors|ckpt|pt|pth|bin)$/i;

export function isLoraManagerNodeType(nodeType: string): boolean {
  return (
    isLoraLoaderNodeType(nodeType) ||
    isLoraTextLoaderNodeType(nodeType) ||
    isLoraDirectProviderNodeType(nodeType)
  );
}

/** The rgthree "Power Lora Loader" node has dynamic lora widgets needing special handling. */
const POWER_LORA_LOADER_NODE_TYPE = 'Power Lora Loader (rgthree)';

export function isPowerLoraLoaderNodeType(nodeType: string | undefined | null): boolean {
  return nodeType === POWER_LORA_LOADER_NODE_TYPE;
}

export const isLoraLoaderNodeType = (nodeType: string): boolean => hasLoraManagerRole(nodeType, 'loader');
export const isLoraTextLoaderNodeType = (nodeType: string): boolean => hasLoraManagerRole(nodeType, 'text');
export const isLoraChainProviderNodeType = (nodeType: string): boolean => hasLoraManagerRole(nodeType, 'chain');
export const isLoraDirectProviderNodeType = (nodeType: string): boolean => hasLoraManagerRole(nodeType, 'direct');
export const isLoraCyclerNodeType = (nodeType: string): boolean => hasLoraManagerRole(nodeType, 'cycler');

export function normalizeLoraManagerName(name: string): string {
  const normalized = name.replace(/\\/g, '/').trim();
  if (!normalized) return '';
  const baseName = normalized.split('/').filter(Boolean).pop() ?? normalized;
  return baseName.replace(MODEL_EXTENSION_PATTERN, '');
}

export function isLoraList(value: unknown): value is LoraManagerEntry[] {
  if (!Array.isArray(value)) return false;
  if (value.length === 0) return true;
  return value.every((entry) =>
    isRecord(entry) && typeof entry.name === 'string' && 'strength' in entry
  );
}

export function extractLoraList(value: unknown): LoraManagerEntry[] | null {
  if (isLoraList(value)) return value;
  if (isRecord(value) && isLoraList(value.__value__)) {
    return value.__value__ as LoraManagerEntry[];
  }
  return null;
}

export function findLoraListIndex(
  node: WorkflowNode,
  textIndex?: number | null
): number | null {
  if (!Array.isArray(node.widgets_values)) return null;
  const values = node.widgets_values;

  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (isLoraList(value) && value.length > 0) {
      return i;
    }
  }

  if (textIndex !== null && textIndex !== undefined) {
    const candidateIndex = textIndex + 1;
    if (candidateIndex >= 0 && candidateIndex < values.length) {
      const candidate = values[candidateIndex];
      if (Array.isArray(candidate)) {
        return candidateIndex;
      }
    } else if (candidateIndex === values.length) {
      return candidateIndex;
    }
  }

  const emptyIndex = values.findIndex((value) => Array.isArray(value) && value.length === 0);
  return emptyIndex >= 0 ? emptyIndex : null;
}

function coerceNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return fallback;
}

export function normalizeLoraEntry(entry: LoraManagerEntry): LoraManagerEntry {
  const name = normalizeLoraManagerName(entry.name);
  const strength = coerceNumber(entry.strength, 1);
  const clipStrength = coerceNumber(entry.clipStrength ?? strength, strength);
  const active = entry.active !== undefined ? Boolean(entry.active) : true;
  const expanded = entry.expanded !== undefined
    ? Boolean(entry.expanded)
    : Math.abs(clipStrength - strength) > EPSILON;

  return {
    ...entry,
    name,
    strength,
    clipStrength,
    active,
    expanded
  };
}

export function createDefaultLoraEntry(choices?: unknown[]): LoraManagerEntry {
  const firstChoice = Array.isArray(choices) && choices.length > 0
    ? normalizeLoraManagerName(String(choices[0]))
    : '';
  const active = Boolean(firstChoice);
  return normalizeLoraEntry({
    name: firstChoice,
    strength: 1,
    clipStrength: 1,
    active,
    expanded: false
  });
}

export function mergeLoras(
  lorasText: string,
  lorasArr: LoraManagerEntry[]
): LoraManagerEntry[] {
  const parsedLoras: Record<string, { strength: number; clipStrength: number }> = {};
  let match: RegExpExecArray | null;
  LORA_PATTERN.lastIndex = 0;
  while ((match = LORA_PATTERN.exec(lorasText)) !== null) {
    const name = normalizeLoraManagerName(match[1]);
    if (!name) continue;
    const modelStrength = Number(match[2]);
    const clipStrength = match[3] ? Number(match[3]) : modelStrength;
    parsedLoras[name] = { strength: modelStrength, clipStrength };
  }

  const result: LoraManagerEntry[] = [];
  const usedNames = new Set<string>();

  for (const lora of lorasArr) {
    const name = lora ? normalizeLoraManagerName(lora.name) : '';
    if (!lora || !name || !parsedLoras[name]) continue;
    const parsed = parsedLoras[name];
    result.push({
      ...lora,
      name,
      strength: lora.strength !== undefined ? lora.strength : parsed.strength,
      clipStrength: lora.clipStrength !== undefined ? lora.clipStrength : parsed.clipStrength,
      active: lora.active !== undefined ? lora.active : true,
      expanded: lora.expanded !== undefined ? lora.expanded : false
    });
    usedNames.add(name);
  }

  for (const name of Object.keys(parsedLoras)) {
    if (usedNames.has(name)) continue;
    const parsed = parsedLoras[name];
    result.push({
      name,
      strength: parsed.strength,
      clipStrength: parsed.clipStrength,
      active: true
    });
  }

  return result;
}
