import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { mapScopeNodes } from '@/utils/workflowNodes';
import { buildSubgraphSeedWidgetDescriptors, resolveSeedWidgetIndices } from '@/hooks/useWorkflow/seedExpansion';
import { isSubgraphPlaceholder } from '@/utils/canonicalWorkflowOps';
import { resolvePromotedSeedControls } from '@/utils/promotedSeedControls';
import { getInputWidgetDefinitions, getWidgetDefinitions } from '@/utils/widgetDefinitions';

// Seeds across undo and redo. The values undo capture ignores as seed-only
// (`resolveSeedWidgetIndices`) are not history, so a restore keeps the ones on screen.
// They are matched by node and widget name, never by slot: a restore that
// re-slots a node's widgets must not put a seed in another widget's place.

/** One seed widget on one node, as the undo history names it. */
export function seedWidgetKey(subgraphId: string | null, nodeId: number, widget: string): string {
  return `${subgraphId ?? 'root'}:${nodeId}:${widget}`;
}

interface NodeSeeds {
  /** Widget name -> slot, for every seed slot whose name is unambiguous. */
  slots: Map<string, number>;
}

function nodeSeeds(workflow: Workflow, nodeTypes: NodeTypes | null, node: WorkflowNode): NodeSeeds {
  const indices = resolveSeedWidgetIndices(workflow, nodeTypes, node);
  const slots = new Map<string, number>();
  if (indices.size === 0) return { slots };
  const placeholder = isSubgraphPlaceholder(node, workflow);
  const descriptors: Array<{ name: string; inputName?: string; widgetIndex: number }> = placeholder
    ? buildSubgraphSeedWidgetDescriptors(workflow, nodeTypes, node)
    : [...getWidgetDefinitions(nodeTypes, node), ...getInputWidgetDefinitions(nodeTypes, node)];
  const promoted = placeholder ? resolvePromotedSeedControls(workflow, nodeTypes, node) : [];
  const ambiguous = new Set<string>();
  for (const index of indices) {
    const descriptor = descriptors.find((entry) => entry.widgetIndex === index);
    const control = promoted.find((entry) => entry.valueIndex === index);
    const name = descriptor
      ? descriptor.inputName ?? descriptor.name
      : control ? `${control.subgraphId}:${control.node.id}:${control.widgetName}` : null;
    // No name, no safe match: the snapshot keeps its own value.
    if (name === null) continue;
    if (slots.has(name)) ambiguous.add(name);
    slots.set(name, index);
  }
  for (const name of ambiguous) slots.delete(name);
  return { slots };
}

function valuesOf(node: WorkflowNode): unknown[] | null {
  return Array.isArray(node.widgets_values) ? node.widgets_values : null;
}

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** The seed widgets whose value differs between two copies of one node. */
export function changedSeedWidgets(
  prevWorkflow: Workflow,
  prevNode: WorkflowNode,
  nextWorkflow: Workflow,
  nextNode: WorkflowNode,
  nodeTypes: NodeTypes | null,
): Array<{ widget: string; widgetIndex: number }> {
  const a = valuesOf(prevNode);
  const b = valuesOf(nextNode);
  if (!a || !b || prevNode.type !== nextNode.type) return [];
  const before = nodeSeeds(prevWorkflow, nodeTypes, prevNode);
  const after = nodeSeeds(nextWorkflow, nodeTypes, nextNode);
  const changed: Array<{ widget: string; widgetIndex: number }> = [];
  for (const [name, index] of after.slots) {
    const prevIndex = before.slots.get(name);
    if (prevIndex !== undefined && !same(a[prevIndex], b[index])) changed.push({ widget: name, widgetIndex: index });
  }
  return changed;
}

function preserveNode(
  restoredWorkflow: Workflow,
  restoredNode: WorkflowNode,
  currentWorkflow: Workflow,
  currentNode: WorkflowNode,
  nodeTypes: NodeTypes | null,
  skip: (widget: string) => boolean,
): WorkflowNode | null {
  const values = valuesOf(restoredNode);
  const live = valuesOf(currentNode);
  if (!values || !live || restoredNode.type !== currentNode.type) return null;
  const target = nodeSeeds(restoredWorkflow, nodeTypes, restoredNode);
  const source = nodeSeeds(currentWorkflow, nodeTypes, currentNode);
  let next: unknown[] | null = null;
  const write = (index: number, value: unknown) => {
    if (same(values[index], value)) return;
    next ??= [...values];
    next[index] = value;
  };
  for (const [name, index] of target.slots) {
    const sourceIndex = source.slots.get(name);
    if (sourceIndex === undefined || skip(name)) continue;
    write(index, structuredClone(live[sourceIndex]));
  }
  return next ? { ...restoredNode, widgets_values: next } : null;
}

/**
 * `restored` with every seed value capture ignores taken from `current`,
 * except the seeds named in `keep` (the ones the step being undone or redone
 * set by hand). A node only the snapshot has keeps the snapshot's seed.
 */
export function preserveCurrentSeeds(
  restored: Workflow,
  current: Workflow,
  nodeTypes: NodeTypes | null,
  keep: ReadonlySet<string> = new Set(),
): Workflow {
  const currentScopes = new Map<string, Map<number, WorkflowNode>>();
  currentScopes.set('root', new Map((current.nodes ?? []).map((node) => [node.id, node])));
  for (const definition of current.definitions?.subgraphs ?? []) {
    currentScopes.set(definition.id, new Map((definition.nodes ?? []).map((node) => [node.id, node])));
  }
  // Resolved against the snapshot as it was restored: a placeholder's seed
  // slots depend on its definition, which this pass also edits.
  const patch = (scope: string, nodes: WorkflowNode[]): WorkflowNode[] | null => {
    const live = currentScopes.get(scope);
    if (!live) return null;
    let changed = false;
    const out = nodes.map((node) => {
      const counterpart = live.get(node.id);
      if (!counterpart) return node;
      const subgraphId = scope === 'root' ? null : scope;
      const next = preserveNode(restored, node, current, counterpart, nodeTypes,
        (widget) => keep.has(seedWidgetKey(subgraphId, node.id, widget)));
      if (!next) return node;
      changed = true;
      return next;
    });
    return changed ? out : null;
  };
  return mapScopeNodes(restored, (nodes, subgraphId) => patch(subgraphId ?? 'root', nodes));
}
