import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { mapScopeNodes } from '@/utils/workflowNodes';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { getNodeWidgetIndexMap } from '@/utils/workflowInputs/widgetSlots';
import { findSubgraph } from '@/utils/canonicalWorkflowOps';

// Packs' widget `afterQueued` hooks, which stock's app.queuePrompt runs on
// every widget of every node (whatever its mode) once a prompt was accepted:
// - comfyui-videohelpersuite web/js/VHS.core.js: Batch Manager's `count`
//   widget counts up, so each queued run's prompt differs and the node is not
//   served from the cache;
// - comfy-mtb web/mtb_widgets.js: Get Batch From History's `internal_count`
//   counts up; Animation Builder's `raw_iteration` counts up and `raw_loop`
//   follows it;

const VHS_BATCH_MANAGER = 'VHS_BatchManager';

function slotOf(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, name: string): number | null {
  const typeDef = nodeTypes[node.type];
  if (!typeDef) return null;
  return getActiveNodeInputDefinitions(typeDef, node, getNodeWidgetIndexMap(workflow, node))
    .find((definition) => definition.name === name)?.widgetIndex ?? null;
}

/** Where Batch Manager's `count` is saved: VHS pushes it after the schema widgets. */
function vhsCountSlot(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode): number | null {
  const typeDef = nodeTypes[node.type];
  if (!typeDef) return null;
  const slots = getActiveNodeInputDefinitions(typeDef, node, getNodeWidgetIndexMap(workflow, node))
    .map((definition) => definition.widgetIndex)
    .filter((index): index is number => index !== null);
  return slots.length ? Math.max(...slots) + 1 : 0;
}

const asNumber = (value: unknown, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);

/** Batch Manager's `count`, sent with its prompt as stock serializes every widget by name. */
export function appendVhsBatchManagerInputs(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, classType: string, inputs: Record<string, unknown>) {
  if (classType !== VHS_BATCH_MANAGER || 'count' in inputs) return;
  // VHS saves its nodes' values by name.
  const saved = node.widgets_values as unknown;
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    inputs.count = asNumber((saved as Record<string, unknown>).count);
    return;
  }
  const slot = vhsCountSlot(workflow, nodeTypes, node);
  const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
  inputs.count = slot === null ? 0 : asNumber(values[slot]);
}

type Get = (name: string) => unknown;

/** A node's saved widget values by name: VHS saves a dict, the rest an array in slot order. */
function accessors(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode) {
  const saved = node.widgets_values as unknown;
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    const dict = saved as Record<string, unknown>;
    return { has: () => true, get: (name: string) => dict[name], write: (updates: Record<string, unknown>) => ({ ...dict, ...updates }) };
  }
  if (!Array.isArray(saved)) return null;
  const slot = (name: string) => (node.type === VHS_BATCH_MANAGER && name === 'count' ? vhsCountSlot(workflow, nodeTypes, node) : slotOf(workflow, nodeTypes, node, name));
  return {
    has: (name: string) => slot(name) !== null,
    get: (name: string) => saved[slot(name) ?? -1],
    write: (updates: Record<string, unknown>) => {
      const values = [...saved];
      for (const [name, value] of Object.entries(updates)) {
        const index = slot(name);
        if (index !== null) values[index] = value;
      }
      return values;
    },
  };
}

// --- after a prompt was accepted --------------------------------------------

interface AfterQueued {
  widget: string;
  /** The widget names to set after a run, from the widget's current value; null leaves the node alone. */
  action: (value: unknown, get: Get) => { values: Record<string, unknown> } | null;
}

const countUp = (widget: string): AfterQueued => ({ widget, action: (value) => ({ values: { [widget]: asNumber(value) + 1 } }) });

const BATCH_FROM_HISTORY = countUp('internal_count');

const AFTER_QUEUED: Record<string, AfterQueued> = {
  [VHS_BATCH_MANAGER]: countUp('count'),
  'Get Batch From History (mtb)': BATCH_FROM_HISTORY,
  'Get Batch From History V2 (mtb)': BATCH_FROM_HISTORY,
  'Animation Builder (mtb)': {
    widget: 'raw_iteration',
    action: (value, get) => {
      const iteration = asNumber(value) + 1;
      const total = asNumber(get('total_frames'));
      return { values: total > 0 ? { raw_iteration: iteration, raw_loop: Math.floor(iteration / total) } : { raw_iteration: iteration } };
    },
  },
};

/**
 * The packs' afterQueued steps for every node of theirs in the graph, once a
 * prompt was accepted. `baseline` is the workflow that prompt was built from;
 * `include` limits the nodes it runs on. As in stock, a node's mode is not
 * looked at.
 */
export function afterPackWidgetsQueued(
  workflow: Workflow,
  baseline: Workflow | null,
  nodeTypes: NodeTypes | null,
): Workflow {
  if (!nodeTypes) return workflow;
  const step = (node: WorkflowNode, baselineNodes: WorkflowNode[] | undefined) => {
    const row = AFTER_QUEUED[node.type];
    if (!row || !nodeTypes[node.type]) return node;
    const now = accessors(workflow, nodeTypes, node);
    if (!now?.has(row.widget)) return node;
    const value = now.get(row.widget);
    // A value edited while the prompt was in flight is the user's, as with seeds.
    const before = baselineNodes?.find((n) => n.id === node.id);
    const queued = before && accessors(workflow, nodeTypes, before);
    if (queued && !Object.is(queued.get(row.widget), value)) return node;
    const result = row.action(value, now.get);
    if (!result) return node;
    return {
      ...node,
      widgets_values: now.write(result.values) as WorkflowNode['widgets_values'],
    };
  };
  return mapScopeNodes(workflow, (nodes, subgraphId) => {
    const baselineNodes = subgraphId === null
      ? baseline?.nodes
      : findSubgraph(baseline, subgraphId)?.nodes;
    return nodes.map((node) => step(node, baselineNodes));
  });
}
