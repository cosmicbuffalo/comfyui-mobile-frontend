import { upperTypeName } from '@/utils/workflowInputs/typeName';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { mapScopeNodes } from '@/utils/workflowNodes';
import { isSubgraphPlaceholder, findSubgraph } from '@/utils/canonicalWorkflowOps';
import { applyPrimitiveToGraph } from '@/utils/primitiveWriteThrough';
import { DEFAULT_SPECIAL_SEED_RANGE, findSeedWidgetIndex } from '@/utils/seedUtils';
import { getComboOptions, isMultiSelectCombo } from '@/utils/workflowInputs/comboValues';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { snapStockFloatStep, snapStockInt, stockNumberWidgetOptions } from '@/utils/workflowInputs/numberWidgetOptions';
import { primitiveWidgetSpec } from './wiredNumbers';
import { getNodeWidgetIndexMap, valueControlSlotCount } from '@/utils/workflowInputs/widgetSlots';

// Stock's control_after_generate (core/graph/widgets/valueControl.ts, run from
// each control widget's afterQueued in app.queuePrompt) for every widget the
// seed pass does not own: non-seed INTs, FLOATs, COMBOs and PrimitiveNodes, on
// root nodes and on the nodes inside each subgraph definition. Promoted
// placeholder values stay with the seed pass (applyPromotedWidgetControl).

type InputDef = [string | unknown[], Record<string, unknown>?];
type Mode = 'increment' | 'increment-wrap' | 'decrement' | 'randomize';
const MODES = new Set<string>(['fixed', 'increment', 'increment-wrap', 'decrement', 'randomize']);
const SAFE_INTEGER_MAX = 1125899906842624;
const SAFE_INTEGER_MIN = -1125899906842624;

/** Stock's next number for a control, as its widget then holds it: a FLOAT snapped before the clamp, an INT after. */
export function nextStockNumber(
  type: 'INT' | 'FLOAT',
  inputOptions: Record<string, unknown> | undefined,
  mode: string,
  current: unknown,
  random: () => number = Math.random,
  maxCeiling = Infinity,
): number | undefined {
  if (mode === 'fixed' || !MODES.has(mode) || typeof current !== 'number') return undefined;
  const options = stockNumberWidgetOptions(type, inputOptions) as Record<string, unknown>;
  const step2 = typeof options.step === 'number' ? options.step : 1;
  const rawMin = typeof options.min === 'number' ? options.min : 0;
  const rawMax = typeof options.max === 'number' ? options.max : 1;
  const max = Math.min(SAFE_INTEGER_MAX, rawMax, maxCeiling);
  const min = Math.max(SAFE_INTEGER_MIN, rawMin);
  let next = current;
  switch (mode as Mode) {
    case 'increment':
    case 'increment-wrap': next += step2; break;
    case 'decrement': next -= step2; break;
    case 'randomize': next = Math.floor(random() * ((max - min) / step2)) * step2 + min; break;
  }
  if (type === 'FLOAT') next = snapStockFloatStep(next, inputOptions);
  next = Math.min(Math.max(next, min), max);
  if (type === 'FLOAT') return next;
  return snapStockInt(next, step2, rawMin);
}

function comboFilter(filter: unknown): ((item: string) => boolean) | undefined {
  if (typeof filter !== 'string' || !filter) return undefined;
  if (filter.startsWith('/') && filter.endsWith('/')) {
    try {
      const regex = new RegExp(filter.substring(1, filter.length - 1));
      return (item) => regex.test(item);
    } catch {
      // stock logs the bad pattern and falls back to a substring match
    }
  }
  const lower = filter.toLocaleLowerCase();
  return (item) => item.toLocaleLowerCase().includes(lower);
}

/** computeNextComboValue. */
export function nextStockCombo(
  options: unknown[],
  mode: string,
  current: unknown,
  filter: unknown,
  random: () => number = Math.random,
): string | number | undefined {
  if (mode === 'fixed' || !MODES.has(mode)) return undefined;
  const all = options.filter((value): value is string | number => typeof value === 'string' || typeof value === 'number');
  const check = comboFilter(filter);
  const values = check ? all.filter((value) => check(String(value))) : all;
  if (!values.length) return undefined;
  const exact = values.indexOf(current as string | number);
  let index = exact === -1 ? values.findIndex((value) => String(value) === String(current)) : exact;
  const length = values.length;
  switch (mode as Mode) {
    case 'increment': index += 1; break;
    case 'increment-wrap': index += 1; if (index >= length) index = 0; break;
    case 'decrement': index -= 1; break;
    case 'randomize': index = Math.floor(random() * length); break;
  }
  return values[Math.max(0, Math.min(length - 1, index))];
}

function nextForInput(inputDef: InputDef, mode: string, current: unknown, filter: unknown, ceiling?: number): unknown {
  const [typeOrOptions, inputOptions] = inputDef;
  const upper = upperTypeName(typeOrOptions);
  if (upper === 'INT' || upper === 'FLOAT') return nextStockNumber(upper, inputOptions, mode, current, Math.random, ceiling);
  // A remote combo's list lives on the server, and a multi-select is not a combo widget to stock.
  if (inputOptions?.remote || isMultiSelectCombo(inputOptions)) return undefined;
  return nextStockCombo(getComboOptions(typeOrOptions, inputOptions), mode, current, filter);
}

interface Scope { nodes: WorkflowNode[]; baseline: WorkflowNode[] | undefined }

function advanceNode(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, baseline: WorkflowNode | undefined): WorkflowNode {
  if (!Array.isArray(node.widgets_values) || isSubgraphPlaceholder(node, workflow)) return node;
  const typeDef = nodeTypes[node.type];
  if (!typeDef) return node;
  const saved = node.widgets_values;
  const definitions = getActiveNodeInputDefinitions(typeDef, node, getNodeWidgetIndexMap(workflow, node));
  const seedIndex = findSeedWidgetIndex(workflow, nodeTypes, node);
  const before = Array.isArray(baseline?.widgets_values) ? baseline.widgets_values : null;
  let values: unknown[] | null = null;
  for (const definition of definitions) {
    const index = definition.widgetIndex;
    if (index === null || index === seedIndex || definition.connected) continue;
    const [typeOrOptions, inputOptions] = definition.inputDef;
    const slots = valueControlSlotCount(node, definition.name, typeOrOptions, inputOptions, index + 1);
    if (!slots) continue;
    const current = values ?? saved;
    const mode = current[index + 1];
    if (typeof mode !== 'string') continue;
    const watched = slots === 2 ? [index, index + 1, index + 2] : [index, index + 1];
    // A value edited while the prompt was in flight is the user's, as with seeds.
    if (before && watched.some((slot) => !Object.is(before[slot], saved[slot]))) continue;
    const next = nextForInput(definition.inputDef, mode, current[index], slots === 2 ? current[index + 2] : undefined);
    if (next === undefined || Object.is(next, current[index])) continue;
    values ??= [...saved];
    values[index] = next;
  }
  return values ? { ...node, widgets_values: values } : node;
}

function advancePrimitive(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, baseline: WorkflowNode | undefined): WorkflowNode {
  const values = node.widgets_values;
  if (!Array.isArray(values) || typeof values[1] !== 'string') return node;
  const before = Array.isArray(baseline?.widgets_values) ? baseline.widgets_values : null;
  if (before && [0, 1, 2].some((slot) => !Object.is(before[slot], values[slot]))) return node;
  const spec = primitiveWidgetSpec(workflow, node, nodeTypes);
  if (!spec) return node;
  // A primitive's INT feeds consumers whose own seed max it cannot see (seed bounds rule).
  const ceiling = String(spec[0]).toUpperCase() === 'INT' && values[1] === 'randomize' ? DEFAULT_SPECIAL_SEED_RANGE : undefined;
  const next = nextForInput(spec, values[1], values[0], values[2], ceiling);
  if (next === undefined || Object.is(next, values[0])) return node;
  const updated = [...values];
  updated[0] = next;
  return { ...node, widgets_values: updated };
}

function advanceScope(workflow: Workflow, nodeTypes: NodeTypes, scope: Scope): WorkflowNode[] {
  return scope.nodes.map((node) => {
    const baseline = scope.baseline?.find((candidate) => candidate.id === node.id);
    return node.type === 'PrimitiveNode'
      ? advancePrimitive(workflow, nodeTypes, node, baseline)
      : advanceNode(workflow, nodeTypes, node, baseline);
  });
}

/**
 * Every value control the seed pass leaves, once a prompt was accepted.
 * `baseline` is the workflow that prompt was built from.
 */
export function advanceValueControls(
  workflow: Workflow,
  baseline: Workflow | null,
  nodeTypes: NodeTypes | null,
): Workflow {
  if (!nodeTypes) return workflow;
  let next = mapScopeNodes(workflow, (nodes, subgraphId) => advanceScope(workflow, nodeTypes, {
    nodes,
    baseline: subgraphId === null
      ? baseline?.nodes
      : findSubgraph(baseline, subgraphId)?.nodes,
  }));
  if (next === workflow) return workflow;
  // The control calls the primitive's widget callback, whose applyToGraph writes the value into its targets.
  const moved = (before: WorkflowNode[] | undefined, after: WorkflowNode[]) =>
    after.filter((node, index) => node.type === 'PrimitiveNode' && node !== before?.[index]).map((node) => node.id);
  for (const id of moved(workflow.nodes, next.nodes)) next = applyPrimitiveToGraph(next, null, id, nodeTypes);
  (next.definitions?.subgraphs ?? []).forEach((subgraph, index) => {
    for (const id of moved(workflow.definitions?.subgraphs?.[index]?.nodes, subgraph.nodes ?? [])) {
      next = applyPrimitiveToGraph(next, subgraph.id, id, nodeTypes);
    }
  });
  return next;
}
