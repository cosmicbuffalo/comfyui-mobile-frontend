import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition, WorkflowSubgraphLink } from '@/api/types';
import { SUBGRAPH_INPUT_NODE_ID, SUBGRAPH_OUTPUT_NODE_ID } from '@/utils/canonicalWorkflowOps';

/**
 * Stock's `lib/litegraph/src/subgraph/pruneDanglingSubgraphLinks.ts` (1.61.21),
 * run over every definition once its nodes' slots have settled, as
 * `Subgraph.configure` does. Only links that can never resolve are dropped; one
 * that names a missing output, or a missing input of a node that may still lay
 * it out, is kept. One class is repaired that stock drops: see
 * `numberOutputLinks`.
 *
 * Returns the workflow it was given when nothing had to change.
 */
export function pruneDanglingSubgraphLinks(
  workflow: Workflow,
  serialised: Workflow,
  nodeTypes: NodeTypes | null,
): Workflow {
  const definitions = workflow.definitions?.subgraphs;
  if (!definitions?.length) return workflow;
  const definitionIds = new Set(definitions.map((definition) => definition.id));
  const saved = new Map(serialised.definitions?.subgraphs?.map((definition) => [definition.id, definition]));
  const next = definitions.map((definition) =>
    pruneDefinition(definition, inputNamesByLink(saved.get(definition.id)), nodeTypes, definitionIds));
  if (next.every((definition, index) => definition === definitions[index])) return workflow;
  return { ...workflow, definitions: { ...workflow.definitions, subgraphs: next } };
}

/** Each link id's serialised input names (captureSerialisedInputLinks). */
function inputNamesByLink(definition: WorkflowSubgraphDefinition | undefined): Map<number, string[]> {
  const names = new Map<number, string[]>();
  for (const node of definition?.nodes ?? []) {
    for (const input of node.inputs ?? []) {
      if (input.link == null) continue;
      names.set(input.link, [...(names.get(input.link) ?? []), input.name]);
    }
  }
  return names;
}

const isSlotInRange = (slot: number, count: number) => Number.isInteger(slot) && slot >= 0 && slot < count;

// Stock keeps a lost input for a node with a graph-configuration hook, which its
// WidgetInputs extension gives every class the server defines; these two
// frontend-only types bring their own.
const HOOKED_VIRTUAL_TYPES = new Set(['Reroute', 'PrimitiveNode']);

/**
 * A deliberate difference from stock, which drops a link to a boundary output
 * whose slot number names no output. The output still lists such a link, and
 * stock before 1.59.1 ran it from there, so it gets the number of the output
 * that lists it, which also makes a saved copy load in current stock. Left to be
 * dropped when several outputs list it or the output already has a link.
 */
function numberOutputLinks(
  links: WorkflowSubgraphLink[],
  outputs: Array<{ linkIds?: number[] }>,
  hasOrigin: (link: WorkflowSubgraphLink) => boolean,
): WorkflowSubgraphLink[] {
  const usable = links.filter((link) => link.target_id === SUBGRAPH_OUTPUT_NODE_ID && hasOrigin(link));
  const unnumbered = new Map(usable
    .filter((link) => !isSlotInRange(link.target_slot, outputs.length))
    .map((link) => [link.id, link]));
  if (!unnumbered.size) return links;

  const slotOf = new Map<number, number>();
  outputs.forEach((output, slot) => {
    if (usable.some((link) => link.target_slot === slot)) return;
    const listed = output.linkIds?.find((id) => unnumbered.has(id)
      && outputs.every((other) => other === output || !other.linkIds?.includes(id)));
    if (listed !== undefined) slotOf.set(listed, slot);
  });
  if (!slotOf.size) return links;
  return links.map((link) => {
    const slot = unnumbered.has(link.id) ? slotOf.get(link.id) : undefined;
    return slot === undefined ? link : { ...link, target_slot: slot };
  });
}

function pruneDefinition(
  definition: WorkflowSubgraphDefinition,
  savedNames: Map<number, string[]>,
  nodeTypes: NodeTypes | null,
  definitionIds: Set<string>,
): WorkflowSubgraphDefinition {
  const nodes = definition.nodes ?? [];
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const boundaryInputs = definition.inputs?.length ?? 0;
  const boundaryOutputs = definition.outputs?.length ?? 0;
  let changed = false;

  // Stock first re-points each link at the input that holds it
  // (realignInputLinkSlots), so a stale slot number alone never condemns one.
  const realigned = (definition.links ?? []).map((link) => {
    const slots = (nodesById.get(link.target_id)?.inputs ?? [])
      .flatMap((input, slot) => (input.link === link.id ? [slot] : []));
    if (!slots.length || slots.includes(link.target_slot)) return link;
    changed = true;
    return { ...link, target_slot: slots[0] };
  });

  const hasOrigin = (link: WorkflowSubgraphLink) => (link.origin_id === SUBGRAPH_INPUT_NODE_ID
    ? isSlotInRange(link.origin_slot, boundaryInputs)
    : nodesById.get(link.origin_id)?.outputs?.[link.origin_slot] !== undefined);
  const numbered = numberOutputLinks(realigned, definition.outputs ?? [], hasOrigin);
  if (numbered !== realigned) changed = true;

  const mayLayOutInputs = (node: WorkflowNode) => !definitionIds.has(node.type)
    && (!nodeTypes || Boolean(nodeTypes[node.type]) || HOOKED_VIRTUAL_TYPES.has(node.type));

  const isDangling = (link: WorkflowSubgraphLink): boolean => {
    const origin = nodesById.get(link.origin_id);
    const target = nodesById.get(link.target_id);
    const originOk = link.origin_id === -1 || hasOrigin(link);
    const targetOk = link.target_id === -1
      || (link.target_id === SUBGRAPH_OUTPUT_NODE_ID
        ? isSlotInRange(link.target_slot, boundaryOutputs)
        : target?.inputs?.[link.target_slot] !== undefined);
    if (originOk && targetOk) return false;

    if (link.origin_id !== -1 && link.origin_id !== SUBGRAPH_INPUT_NODE_ID && !origin) return true;
    if (link.target_id !== -1 && link.target_id !== SUBGRAPH_OUTPUT_NODE_ID && !target) return true;
    if (link.origin_id === SUBGRAPH_INPUT_NODE_ID && !isSlotInRange(link.origin_slot, boundaryInputs)) return true;
    if (link.target_id === SUBGRAPH_OUTPUT_NODE_ID && !isSlotInRange(link.target_slot, boundaryOutputs)) return true;
    if (!target) return false;
    const inputs = target.inputs ?? [];
    if (Number.isInteger(link.target_slot) && link.target_slot < 0 && !inputs.some((input) => input.link === link.id)) return true;

    const names = savedNames.get(link.id);
    if (!names?.length || isSlotInRange(link.target_slot, inputs.length) || mayLayOutInputs(target)) return false;
    return !inputs.some((input) => names.includes(input.name)
      && (input.link == null || input.link === link.id || !savedNames.has(input.link)));
  };

  const pruned = new Set(numbered.filter(isDangling).map((link) => link.id));
  if (!pruned.size) return changed ? { ...definition, links: numbered } : definition;

  const links = numbered.filter((link) => !pruned.has(link.id));
  const live = new Set(links.map((link) => link.id));
  const boundary = <T extends { linkIds?: number[] }>(slots: T[] | undefined) =>
    slots?.map((slot) => (slot.linkIds?.some((id) => !live.has(id))
      ? { ...slot, linkIds: slot.linkIds.filter((id) => live.has(id)) }
      : slot));
  // A reroute no remaining link passes through goes with them.
  const reroutes = (definition as { reroutes?: Array<{ linkIds?: number[]; floating?: unknown }> }).reroutes;

  return {
    ...definition,
    links,
    nodes: nodes.map((node) => {
      const staleInput = node.inputs?.some((input) => input.link != null && pruned.has(input.link));
      const staleOutput = node.outputs?.some((output) => output.links?.some((id) => pruned.has(id)));
      if (!staleInput && !staleOutput) return node;
      return {
        ...node,
        inputs: node.inputs?.map((input) =>
          (input.link != null && pruned.has(input.link) ? { ...input, link: null } : input)),
        outputs: node.outputs?.map((output) =>
          (output.links?.some((id) => pruned.has(id))
            ? { ...output, links: output.links.filter((id) => !pruned.has(id)) }
            : output)),
      };
    }),
    ...(definition.inputs ? { inputs: boundary(definition.inputs) } : {}),
    ...(definition.outputs ? { outputs: boundary(definition.outputs) } : {}),
    ...(reroutes ? {
      reroutes: reroutes
        .map((reroute) => (reroute.linkIds?.some((id) => pruned.has(id))
          ? { ...reroute, linkIds: reroute.linkIds.filter((id) => !pruned.has(id)) }
          : reroute))
        .filter((reroute) => !reroute.linkIds || reroute.linkIds.length > 0 || reroute.floating),
    } : {}),
  };
}
