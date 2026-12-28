import { HOST_CHILD_INDEX } from '@/utils/hostGroups';
import type { Workflow, WorkflowNode, NodeTypes, NodeTypeDefinition } from '@/api/types';
import {
  getNodeWidgetIndexMap,
  getActiveNodeInputDefinitions,
} from '@/utils/workflowInputs';
import { RGTHREE_SEED_NODE_TYPE, nodeTypeStripsSeedControl } from '@/utils/workflowInputs/widgetSlots';
import { snapStockInt, stockNumberWidgetOptions } from '@/utils/workflowInputs/numberWidgetOptions';

// Seed mode type
export type SeedMode = 'fixed' | 'randomize' | 'increment' | 'decrement';
export interface SeedWidgetDescriptor {
  name: string;
  /** Canonical widget/input identity when `name` is only a display label. */
  inputName?: string;
  type: string;
  widgetIndex: number;
}

// Special seed values used by ComfyUI
export const SPECIAL_SEED_RANDOM = -1;
export const SPECIAL_SEED_INCREMENT = -2;
export const SPECIAL_SEED_DECREMENT = -3;
// Default ceiling for a generated random seed: 2^32-1. A node's own seed widget
// is further clamped to its declared max (see clampSeedToNodeBounds), but a seed
// PROVIDER (Seed (rgthree), a primitive) feeds its value to consumers by
// connection, where the consumer's max isn't known at generation time. Many
// nodes cap the seed at 2^32-1 (e.g. Qwen-VL); generating beyond that made
// ComfyUI reject the consumer's whole branch at validation. 2^32-1 is accepted
// by ~every node (those allowing 2^64 still accept anything <= 2^32-1), so it's
// the safe universal ceiling.
export const DEFAULT_SPECIAL_SEED_RANGE = 4294967295;

export { RGTHREE_SEED_NODE_TYPE, nodeTypeStripsSeedControl };

const SEED_CONTROL_MODES: ReadonlySet<string> = new Set<SeedMode>(['fixed', 'randomize', 'increment', 'decrement']);

// An API-prompt input name holds a seed when it is exactly "seed" or ends in
// "_seed" ("noise_seed", "rand_seed"). Deliberately narrow: "seed_mode" and
// "seed_offset" are not the value that produced the image. Use this to decide
// which prompt-input VALUE is a seed (metadata display, queue-seed reporting).
// For widget-SLOT detection use `mentionsSeed` — the two predicates give
// different answers and are both correct at their own call sites.
const SEED_INPUT_NAME_RE = /^(?:.*_)?seed$/i;

export function isSeedInputName(name: string): boolean {
  return SEED_INPUT_NAME_RE.test(name);
}

/**
 * Broad widget-slot seed matcher: any name that mentions "seed" at all —
 * "seed", "noise_seed", but also "seed_value", "seed_2nd", and relabeled
 * display names like "Noise Seed". This is the predicate the queue-time
 * randomizer uses to pick which widget slot to write (see the descriptor
 * fallback and walkWidgetSlots match in `findSeedWidgetIndex` below), so any
 * code that must find the slots that write path may have touched — seed
 * restore's -1 sentinel scan, workflowDiff's seed-slot blanking — must use
 * this SAME predicate or it silently falls out of lockstep.
 *
 * It also matches names that do NOT hold a seed value ("seed_mode",
 * "seed_offset"), so it must never decide which API-prompt input holds the
 * executed seed (use `isSeedInputName`), and it must never gate a widget
 * WRITE by itself — writers either resolve one index via findSeedWidgetIndex
 * or, in seed restore, additionally require the -1 sentinel plus a concrete
 * non-special prompt value before touching a slot.
 */
export function mentionsSeed(name: string): boolean {
  return name.toLowerCase().includes('seed');
}

/**
 * True when the value at widgets_values[seedIndex + 1] represents a real
 * control_after_generate widget driving the seed mode. False for nodes that
 * explicitly remove that widget (e.g. rgthree's Seed) and for any value that
 * isn't a control mode (blank, missing, or another widget's string).
 */
export function hasSeedControlWidget(
  node: WorkflowNode,
  controlWidgetValue: unknown,
): boolean {
  if (nodeTypeStripsSeedControl(node.type)) return false;
  // Only stock's modes: the slot after a seed-named widget can be the node's own
  // string input.
  return typeof controlWidgetValue === 'string' && SEED_CONTROL_MODES.has(controlWidgetValue);
}

const SPECIAL_SEED_VALUES = new Set([
  SPECIAL_SEED_RANDOM,
  SPECIAL_SEED_INCREMENT,
  SPECIAL_SEED_DECREMENT
]);

export function isSpecialSeedValue(value: number): boolean {
  return SPECIAL_SEED_VALUES.has(value);
}

export function getSpecialSeedMode(value: number): SeedMode | null {
  if (value === SPECIAL_SEED_RANDOM) return 'randomize';
  if (value === SPECIAL_SEED_INCREMENT) return 'increment';
  if (value === SPECIAL_SEED_DECREMENT) return 'decrement';
  return null;
}

export function getSpecialSeedValueForMode(mode: SeedMode): number | null {
  if (mode === 'randomize') return SPECIAL_SEED_RANDOM;
  if (mode === 'increment') return SPECIAL_SEED_INCREMENT;
  if (mode === 'decrement') return SPECIAL_SEED_DECREMENT;
  return null;
}

/**
 * Find a genuinely-promoted control_after_generate widget in a resolved
 * descriptor list. Used for subgraph placeholders, where the widget
 * immediately after a promoted seed is NOT guaranteed to be its control
 * companion — subgraphs never promote that pairing implicitly the way stock
 * ComfyUI nodes do; only an explicit `proxyWidgets` entry can surface it (see
 * resolveAllSubgraphProxyWidgetDefs's control_after_generate synthesis in
 * widgetDefinitions.ts). Guessing via seedIndex + 1 for a placeholder can land
 * on an unrelated widget (e.g. a model combo) that also happens to hold a
 * non-empty string.
 */
export function findSeedControlWidgetIndex(
  widgetDescriptors: SeedWidgetDescriptor[] | undefined,
): number | null {
  const entry = widgetDescriptors?.find((descriptor) => {
    const base = descriptor.name.includes(': ')
      ? descriptor.name.split(': ').pop()!
      : descriptor.name;
    return base === 'control_after_generate';
  });
  return entry ? entry.widgetIndex : null;
}

/**
 * Walk a node's inputs in widgets_values order, calling `visit` for each input
 * that occupies a widget slot. Walking stops at the first `visit` that returns
 * a value other than undefined, which becomes the result.
 *
 * This mirrors the slot arithmetic in widgetDefinitions.collectWidgetDefinitions
 * — including the implicit control_after_generate slot after an INT seed and the
 * conditional sub-inputs a COMFY_DYNAMICCOMBO_V3 contributes right after itself.
 * The two must stay in agreement: widgetDefinitions decides which widget the UI
 * renders at an index, while the callers here decide which index gets WRITTEN.
 * A mismatch silently writes to a different widget than the one on screen.
 * See widgetIndexAgreement.test.ts, which pins both against a known layout.
 */
function walkWidgetSlots(
  node: WorkflowNode,
  typeDef: NodeTypeDefinition,
  visit: (
    name: string,
    qualifiedName: string,
    typeOrOptions: string | unknown[],
    widgetIndex: number
  ) => number | null | undefined
): number | null {
  for (const definition of getActiveNodeInputDefinitions(typeDef, node)) {
    if (definition.widgetIndex === null) continue;
    const [typeOrOptions] = definition.inputDef;
    const visited = visit(
      definition.name,
      definition.qualifiedName,
      typeOrOptions,
      definition.widgetIndex,
    );
    if (visited !== undefined) {
      return visited;
    }
  }
  return null;
}

export function getWidgetIndexForInput(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
  inputName: string
): number | null {
  if (!nodeTypes) return null;

  const widgetIndexMap = getNodeWidgetIndexMap(workflow, node);
  const mappedIndex = widgetIndexMap?.[inputName];
  if (mappedIndex !== undefined) {
    return mappedIndex;
  }

  const typeDef = nodeTypes[node.type];
  if (!typeDef?.input) return null;

  const active = getActiveNodeInputDefinitions(typeDef, node, widgetIndexMap)
    .filter((definition) => definition.widgetIndex !== null);
  const exact = active.find((definition) => definition.qualifiedName === inputName);
  if (exact?.widgetIndex != null) return exact.widgetIndex;

  // Preserve the long-standing bare-name API when it is unambiguous. Callers
  // that edit nested DynamicCombos use qualified names, so duplicate child
  // names never silently select the first branch.
  const bareMatches = active.filter((definition) => definition.name === inputName);
  return bareMatches.length === 1 ? bareMatches[0].widgetIndex : null;
}

// Find seed widget index by looking for any INT input containing 'seed' in its name
export function findSeedWidgetIndex(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
  options?: {
    widgetDescriptors?: SeedWidgetDescriptor[];
  }
): number | null {
  // Stock gives a host's group child no seed control.
  const descriptors = options?.widgetDescriptors?.filter(
    (entry) => String(entry.type).toUpperCase() === 'INT' && (entry.widgetIndex ?? 0) < HOST_CHILD_INDEX,
  );
  // A promoted widget's `name` is its editable display label. Keep seed
  // recognition tied to its canonical input identity so renaming it neither
  // hides the specialized controls nor makes an unrelated "...seed..." label
  // win first. The broad name match remains as a legacy fallback for
  // descriptors that predate inputName.
  const descriptorSeed = descriptors?.find((entry) => {
    const identity = entry.inputName ?? entry.name;
    return identity === 'seed' || identity === 'noise_seed';
  }) ?? descriptors?.find((entry) => mentionsSeed(entry.name));
  const descriptorSeedIndex = descriptorSeed?.widgetIndex;
  if (typeof descriptorSeedIndex === 'number') {
    return descriptorSeedIndex;
  }

  // First try the standard names
  const standardIndex = getWidgetIndexForInput(workflow, nodeTypes, node, 'seed') ??
    getWidgetIndexForInput(workflow, nodeTypes, node, 'noise_seed');
  if (standardIndex !== null) return standardIndex;

  if (!nodeTypes) {
    const hasSeedOutput = node.outputs?.some((output) =>
      mentionsSeed(String(output.name || '')) &&
      String(output.type || '').toUpperCase().includes('INT')
    );
    if (hasSeedOutput && Array.isArray(node.widgets_values) && node.widgets_values.length > 0) {
      return 0;
    }
    return null;
  }
  const typeDef = nodeTypes[node.type];
  if (!typeDef?.input) {
    const hasSeedOutput = node.outputs?.some((output) =>
      mentionsSeed(String(output.name || '')) &&
      String(output.type || '').toUpperCase().includes('INT')
    );
    if (hasSeedOutput && Array.isArray(node.widgets_values) && node.widgets_values.length > 0) {
      return 0;
    }
    return null;
  }

  const widgetIndexMap = getNodeWidgetIndexMap(workflow, node);

  return walkWidgetSlots(node, typeDef, (name, qualifiedName, typeOrOptions, widgetIndex) => {
    // Any INT input with 'seed' in its name (case-insensitive).
    if (String(typeOrOptions) === 'INT' && mentionsSeed(name)) {
      return widgetIndexMap?.[qualifiedName] ?? widgetIndexMap?.[name] ?? widgetIndex;
    }
    return undefined;
  });
}

export function getSeedStep(nodeTypes: NodeTypes, node: WorkflowNode): number {
  const typeDef = nodeTypes[node.type];
  if (!typeDef?.input) return 1;
  const inputDef = typeDef.input.required?.seed || typeDef.input.optional?.seed;
  const options = inputDef?.[1];
  const step = typeof options?.step === 'number' ? options.step : 1;
  return step > 0 ? step : 1;
}

/**
 * Stock's increment/decrement of a number widget (computeNextNumberValue, then
 * useIntWidget's snap to the step): one declared step, not one. `options` are
 * the seed input's schema options. Ceiling and bounds are the caller's.
 */
export function stepSeedValue(
  options: Record<string, unknown> | undefined,
  current: number,
  direction: 1 | -1,
): number {
  const stock = stockNumberWidgetOptions('INT', options) as Record<string, unknown>;
  const step = typeof stock.step === 'number' && stock.step > 0 ? stock.step : 1;
  const min = typeof stock.min === 'number' ? stock.min : 0;
  const max = typeof stock.max === 'number' ? stock.max : Infinity;
  // Stock clamps the candidate first, then the int widget snaps it to the grid.
  return snapStockInt(Math.min(Math.max(current + direction * step, min), max), step, min);
}

/** The schema options of a node's seed input, for stepSeedValue. */
export function getSeedInputOptions(nodeTypes: NodeTypes, node: WorkflowNode): Record<string, unknown> | undefined {
  const input = nodeTypes[node.type]?.input;
  return (input?.required?.seed || input?.optional?.seed || input?.required?.noise_seed || input?.optional?.noise_seed)?.[1];
}

export function getSeedRandomBounds(node: WorkflowNode): { min: number; max: number } {
  const rawMin = Number(node.properties?.randomMin ?? 0);
  const rawMax = Number(node.properties?.randomMax ?? DEFAULT_SPECIAL_SEED_RANGE);
  const min = Number.isFinite(rawMin) ? Math.max(-DEFAULT_SPECIAL_SEED_RANGE, rawMin) : 0;
  const max = Number.isFinite(rawMax) ? Math.min(DEFAULT_SPECIAL_SEED_RANGE, rawMax) : DEFAULT_SPECIAL_SEED_RANGE;
  return min <= max ? { min, max } : { min: max, max: min };
}

/**
 * The min/max the node's seed INPUT actually accepts, read from object_info.
 * Many samplers allow a huge range (2^64), but some custom nodes cap the seed at
 * 2^32-1 (e.g. SeedVR2). Generating outside this range makes ComfyUI silently
 * reject that node's whole branch at validation, so the random seed must respect
 * it. Returns null when the node has no seed input to read bounds from.
 */
function getSeedInputTypeBounds(
  nodeTypes: NodeTypes,
  node: WorkflowNode,
): { min?: number; max?: number } | null {
  const typeDef = nodeTypes[node.type];
  if (!typeDef?.input) return null;
  const inputDef =
    typeDef.input.required?.seed ||
    typeDef.input.optional?.seed ||
    typeDef.input.required?.noise_seed ||
    typeDef.input.optional?.noise_seed;
  const options = inputDef?.[1];
  // A schema INT seed without bounds gets the widget's 0..2048 (useIntWidget),
  // which stock's randomize/increment then stay inside.
  const stock = stockNumberWidgetOptions(inputDef?.[0], options);
  const min = typeof stock?.min === 'number' ? stock.min : undefined;
  const max = typeof stock?.max === 'number' ? stock.max : undefined;
  if (min === undefined && max === undefined) return null;
  return { min, max };
}

/**
 * Clamp a machine-produced seed (randomize/increment/decrement result) into
 * the node's declared seed-input range, and under the universal 2^32-1
 * ceiling (except FeiHou's pack-owned RandomSeedNoise range). The ceiling
 * matters for seed PROVIDERS whose own declared max is huge (rgthree Seed:
 * 2^64) but whose CONSUMERS may cap at 2^32-1 —
 * without it, a legacy over-max seed set to increment stayed over-max forever
 * and kept silently killing the consumer's branch at validation. Callers only
 * pass generated/stepped seeds, never a user's explicit fixed value, so the
 * ceiling can't rewrite a deliberate out-of-range choice.
 */
export function clampSeedToNodeBounds(
  seed: number,
  nodeTypes: NodeTypes,
  node: WorkflowNode,
): number {
  // FeiHou outputs NOISE directly; its pack owns a signed 2^50 range.
  const ceiling = node.type === 'RandomSeedNoise' ? 2 ** 50 : DEFAULT_SPECIAL_SEED_RANGE;
  let clamped = Math.min(seed, ceiling);
  const bounds = getSeedInputTypeBounds(nodeTypes, node);
  if (!bounds) return clamped;
  if (bounds.max !== undefined && clamped > bounds.max) clamped = bounds.max;
  if (bounds.min !== undefined && clamped < bounds.min) clamped = bounds.min;
  return clamped;
}

export function generateSeedFromNode(nodeTypes: NodeTypes, node: WorkflowNode): number {
  // feihou-toolbox/js/random_seed_noise.js randomSeed(), not a seed provider.
  if (node.type === 'RandomSeedNoise') return Math.floor(Math.random() * 2 ** 50) + 1;
  const step = getSeedStep(nodeTypes, node);
  const bounds = getSeedRandomBounds(node);
  // Intersect the (properties-based) random range with what the seed input
  // actually accepts, so we never generate a value the node will reject.
  const typeBounds = getSeedInputTypeBounds(nodeTypes, node);
  const min = typeBounds?.min !== undefined ? Math.max(bounds.min, typeBounds.min) : bounds.min;
  const max = typeBounds?.max !== undefined ? Math.min(bounds.max, typeBounds.max) : bounds.max;
  // object_info carries the input's REAL step (the ×10 litegraph scaling is a
  // desktop widget-layer convention that never reaches the API). Dividing by
  // 10 here turned the default step of 1 into 0.1 and queued fractional seeds
  // like 1370518175.6 — the server's int() coercion hid it, but the widget
  // displayed it and increment kept the fraction forever.
  const scaledStep = step > 0 ? step : 1;
  const range = Math.max(0, max - min);
  let seed = min + Math.random() * range;
  seed = Math.round((seed - min) / scaledStep) * scaledStep + min;
  if (seed > max) seed = max;
  if (seed < min) seed = min;
  if (SPECIAL_SEED_VALUES.has(seed)) {
    seed = 0;
  }
  return seed;
}

export function resolveSpecialSeedToUse(
  inputSeed: number,
  lastSeed: number | null,
  nodeTypes: NodeTypes,
  node: WorkflowNode
): number {
  if (SPECIAL_SEED_VALUES.has(inputSeed)) {
    if (typeof lastSeed === 'number' && !SPECIAL_SEED_VALUES.has(lastSeed)) {
      if (inputSeed === SPECIAL_SEED_INCREMENT) {
        if (node.type !== 'RandomSeedNoise' || lastSeed + 1 <= 2 ** 50) return lastSeed + 1;
      }
      if (inputSeed === SPECIAL_SEED_DECREMENT) {
        if (node.type !== 'RandomSeedNoise' || lastSeed - 1 >= -(2 ** 50)) return lastSeed - 1;
      }
    }
    return generateSeedFromNode(nodeTypes, node);
  }
  return Number.isFinite(inputSeed) ? inputSeed : 0;
}
