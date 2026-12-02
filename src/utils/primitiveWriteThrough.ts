import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import {
  getLinkOriginId,
  getLinkOriginSlot,
  getLinkTargetId,
  getLinkTargetSlot,
  isSubgraphPlaceholder,
  resolveCurrentScope,
} from '@/utils/canonicalWorkflowOps';
import { getWidgetIndexForInput } from '@/utils/seedUtils';
import { getPlaceholderWidgetIndexForInput } from '@/utils/widgetDefinitions';
import { fillWidgetValueGap } from '@/utils/widgetValueGap';
import { applyTextReplacements } from '@/utils/workflowInputs/textReplacements';

const PRIMITIVE_NODE_TYPE = 'PrimitiveNode';
const REPLACE_PROPERTY = 'Run widget replace on values';

interface TargetEndpoint {
  targetId: number;
  targetSlot: number;
}

function writeWidgetValue(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
  widgetIndex: number,
  widgetName: string,
  value: unknown,
): WorkflowNode {
  const values = node.widgets_values;
  if (values && !Array.isArray(values) && typeof values === 'object') {
    const record = values as Record<string, unknown>;
    if (Object.is(record[widgetName], value)) return node;
    return { ...node, widgets_values: { ...record, [widgetName]: value } };
  }
  if (Array.isArray(values) && widgetIndex < values.length && Object.is(values[widgetIndex], value)) {
    return node;
  }
  const filled = fillWidgetValueGap(
    Array.isArray(values) ? node : { ...node, widgets_values: [] },
    widgetIndex,
    { workflow, nodeTypes },
  );
  const next = [...(filled.widgets_values as unknown[])];
  next[widgetIndex] = value;
  return { ...node, widgets_values: next };
}

/**
 * Stock's PrimitiveNode.applyToGraph (widgetInputs.ts) with
 * applyFirstWidgetValueToGraph: the primitive writes its value into every
 * widget its output feeds, after its replacement pass when the node asks for
 * one. Stock runs it when the value widget changes, when another target is
 * connected (`extraTargets`), and before every queue; the targets keep that
 * value when the primitive is later disconnected or deleted.
 */
export function applyPrimitiveToGraph(
  workflow: Workflow,
  subgraphId: string | null,
  primitiveId: number,
  nodeTypes: NodeTypes | null,
  extraTargets: TargetEndpoint[] = [],
): Workflow {
  const scope = resolveCurrentScope(
    subgraphId == null
      ? [{ type: 'root' }]
      : [{ type: 'root' }, { type: 'subgraph', id: subgraphId, placeholderNodeId: -1 }],
    workflow,
  );
  if (scope.subgraphId !== subgraphId) return workflow;
  const primitive = scope.nodes.find((node) => node.id === primitiveId);
  if (primitive?.type !== PRIMITIVE_NODE_TYPE) return workflow;
  if (!Array.isArray(primitive.widgets_values) || primitive.widgets_values.length === 0) return workflow;

  const linked = scope.links.filter(
    (link) => getLinkOriginId(link) === primitiveId && getLinkOriginSlot(link) === 0,
  );
  if (linked.length === 0) return workflow;

  let value = primitive.widgets_values[0];
  if (value && typeof value === 'string' && primitive.properties?.[REPLACE_PROPERTY]) {
    value = applyTextReplacements(workflow, value, { nodeTypes: nodeTypes ?? undefined });
  }

  const endpoints: TargetEndpoint[] = [
    ...linked.map((link) => ({ targetId: getLinkTargetId(link), targetSlot: getLinkTargetSlot(link) })),
    ...extraTargets,
  ];
  let nodes = scope.nodes;
  for (const { targetId, targetSlot } of endpoints) {
    const target = nodes.find((node) => node.id === targetId);
    const input = target?.inputs?.[targetSlot];
    const widgetName = input?.widget?.name;
    if (!target || !input || !widgetName) continue;
    const widgetIndex = isSubgraphPlaceholder(target, workflow)
      ? getPlaceholderWidgetIndexForInput(target, targetSlot, workflow, nodeTypes)
      : getWidgetIndexForInput(workflow, nodeTypes, target, input.name);
    if (widgetIndex == null) continue;
    const written = writeWidgetValue(workflow, nodeTypes, target, widgetIndex, widgetName, value);
    if (written !== target) nodes = nodes.map((node) => (node.id === targetId ? written : node));
  }
  return nodes === scope.nodes ? workflow : scope.applyPatch(workflow, { nodes });
}

/** The queue-time pass: graphToPrompt runs applyToGraph on every virtual node first. */
export function applyAllPrimitivesToGraph(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  let next = workflow;
  const scopes: Array<{ subgraphId: string | null; nodes: WorkflowNode[] }> = [
    { subgraphId: null, nodes: workflow.nodes ?? [] },
    ...(workflow.definitions?.subgraphs ?? []).map((sg) => ({ subgraphId: sg.id, nodes: sg.nodes ?? [] })),
  ];
  for (const { subgraphId, nodes } of scopes) {
    for (const node of nodes) {
      if (node.type === PRIMITIVE_NODE_TYPE) next = applyPrimitiveToGraph(next, subgraphId, node.id, nodeTypes);
    }
  }
  return next;
}
