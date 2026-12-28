import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphLink } from '@/api/types';
import { isAutogrow, restoreAutogrowGroup } from './workflowInputs/autogrow';
import { getActiveNodeInputDefinitions } from './workflowInputs/dynamicComboRebuild';
import { getLinkId, getLinkTargetId, getLinkTargetSlot } from './canonicalWorkflowOps';

type Link = Workflow['links'][number] | WorkflowSubgraphLink;
const linkType = (link: Link) => (Array.isArray(link) ? link[5] : link.type);

function restoreNode(node: WorkflowNode, nodeTypes: NodeTypes, links: Map<number, Link>): WorkflowNode {
  const def = nodeTypes[node.type];
  if (!def) return node;
  const definitions = getActiveNodeInputDefinitions(def, node);
  const order = new Map(definitions.map((field, index) => [field.qualifiedName, index]));
  let next = node;
  for (const [position, field] of definitions.entries()) {
    if (!isAutogrow(field.inputDef[0])) continue;
    const controller = next.inputs?.find(input => input.name === field.qualifiedName);
    const link = controller?.link == null ? undefined : links.get(controller.link);
    const later = (next.inputs ?? []).findIndex(input => (order.get(input.name) ?? -1) > position);
    next = restoreAutogrowGroup({ ...next, inputs: next.inputs ?? [] }, field.qualifiedName, field.inputDef[1], {
      connected: Boolean(link) && linkType(link!) === 'COMFY_AUTOGROW_V3',
      insertAt: later >= 0 ? later : (next.inputs ?? []).length,
    });
  }
  return next;
}

/** Restore every node's Autogrow sockets in one scope, links following their names. */
function restoreScope<L extends Link>(nodes: WorkflowNode[], links: L[], nodeTypes: NodeTypes) {
  const byId = new Map(links.map(link => [getLinkId(link), link]));
  const restored = nodes.map(node => restoreNode(node, nodeTypes, byId));
  const changed = restored.filter((node, index) => node !== nodes[index]);
  if (!changed.length) return null;
  const changedById = new Map(changed.map(node => [node.id, node]));
  const dead = new Set<number>();
  const nextLinks = links.flatMap(link => {
    const target = changedById.get(getLinkTargetId(link));
    if (!target) return [link];
    const id = getLinkId(link);
    const slot = target.inputs.findIndex(input => input.link === id);
    if (slot < 0) {
      // Only a connected group's members lose their links.
      if (nodes.find(node => node.id === target.id)!.inputs.some(input => input.link === id)) {
        dead.add(id);
        return [];
      }
      return [link];
    }
    if (slot === getLinkTargetSlot(link)) return [link];
    if (Array.isArray(link)) {
      const moved = [...link] as typeof link;
      moved[4] = slot;
      return [moved];
    }
    return [{ ...link, target_slot: slot }];
  });
  return {
    links: nextLinks,
    nodes: dead.size
      ? restored.map(node => (node.outputs?.some(output => output.links?.some(id => dead.has(id)))
        ? { ...node, outputs: node.outputs.map(output => ({ ...output, links: output.links?.filter(id => !dead.has(id)) ?? null })) }
        : node))
      : restored,
  };
}

/**
 * Stock's Autogrow handling while a graph configures (dynamicWidgets.ts): the
 * controller socket, the members the saved links ask for, one spare after them.
 * Links keep their member names.
 */
export function restoreAutogrowInputs(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  if (!nodeTypes) return workflow;
  const root = restoreScope(workflow.nodes, workflow.links, nodeTypes);
  let definitionsChanged = false;
  const subgraphs = workflow.definitions?.subgraphs?.map(definition => {
    const scope = restoreScope(definition.nodes ?? [], definition.links ?? [], nodeTypes);
    if (!scope) return definition;
    definitionsChanged = true;
    return { ...definition, ...scope };
  });
  if (!root && !definitionsChanged) return workflow;
  return {
    ...workflow,
    ...(root ?? {}),
    ...(definitionsChanged ? { definitions: { ...workflow.definitions, subgraphs } } : {}),
  };
}
