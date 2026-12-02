import type { Workflow, WorkflowInput, WorkflowLink, WorkflowNode, WorkflowOutput, WorkflowSubgraphLink } from '@/api/types';
import { getLinkId, getLinkOriginId, getLinkTargetId, type ScopeContext } from './canonicalWorkflowOps';

/**
 * A node's new slot list, in order. `from[j]` is the index the slot had
 * before the edit, or null for a slot that is new.
 */
export interface SlotPlan<S> {
  slots: S[];
  from: Array<number | null>;
}

/**
 * Replaces a node's inputs and/or outputs the way LiteGraph's addInput,
 * removeInput, addOutput and removeOutput leave the graph: a removed slot's
 * links are disconnected at both ends, and links of slots that moved follow
 * them to their new index. A kept slot keeps the links it had (the plan's
 * own link fields are ignored); a new slot starts unconnected. `disconnect`
 * lists further links to drop at both ends (disconnectInput/Output).
 */
export function applyNodeSlotEdit(
  workflow: Workflow,
  scope: ScopeContext,
  nodeId: number,
  inputs?: SlotPlan<WorkflowInput>,
  outputs?: SlotPlan<WorkflowOutput>,
  disconnect: number[] = [],
): Workflow {
  const node = scope.nodes.find((n) => n.id === nodeId);
  if (!node) return workflow;
  const dropped = new Set<number>(disconnect);
  const inputIndex = new Map<number, number>();
  const outputIndex = new Map<number, number>();
  const oldInputs = node.inputs ?? [];
  const oldOutputs = node.outputs ?? [];
  if (inputs) {
    inputs.from.forEach((k, j) => { if (k != null) inputIndex.set(k, j); });
    oldInputs.forEach((slot, k) => { if (!inputIndex.has(k) && slot.link != null) dropped.add(slot.link); });
  }
  if (outputs) {
    outputs.from.forEach((k, j) => { if (k != null) outputIndex.set(k, j); });
    oldOutputs.forEach((slot, k) => { if (!outputIndex.has(k)) for (const id of slot.links ?? []) dropped.add(id); });
  }
  const nextInputs = inputs
    ? inputs.slots.map((slot, j) => {
        const k = inputs.from[j];
        return { ...slot, link: k != null ? oldInputs[k]?.link ?? null : null };
      })
    : node.inputs;
  const nextOutputs = outputs
    ? outputs.slots.map((slot, j) => {
        const k = outputs.from[j];
        const links = k != null ? oldOutputs[k]?.links ?? null : null;
        const next: WorkflowOutput = { ...slot, links: links ? [...links] : null };
        if ('slot_index' in slot || (k != null && oldOutputs[k] && 'slot_index' in oldOutputs[k])) next.slot_index = j;
        return next;
      })
    : node.outputs;

  const links = scope.links
    .filter((link) => !dropped.has(getLinkId(link)))
    .map((link) => {
      let originSlot: number | undefined;
      let targetSlot: number | undefined;
      if (getLinkOriginId(link) === nodeId && outputs) originSlot = outputIndex.get(Array.isArray(link) ? link[2] : link.origin_slot);
      if (getLinkTargetId(link) === nodeId && inputs) targetSlot = inputIndex.get(Array.isArray(link) ? link[4] : link.target_slot);
      if (originSlot === undefined && targetSlot === undefined) return link;
      if (Array.isArray(link)) {
        const next = [...link] as WorkflowLink;
        if (originSlot !== undefined) next[2] = originSlot;
        if (targetSlot !== undefined) next[4] = targetSlot;
        return next;
      }
      return { ...link, ...(originSlot !== undefined ? { origin_slot: originSlot } : {}), ...(targetSlot !== undefined ? { target_slot: targetSlot } : {}) } as WorkflowSubgraphLink;
    });

  const unhook = (n: WorkflowNode): WorkflowNode => {
    if (!dropped.size) return n;
    const ins = n.inputs?.some((i) => i.link != null && dropped.has(i.link));
    const outs = n.outputs?.some((o) => o.links?.some((id) => dropped.has(id)));
    if (!ins && !outs) return n;
    return {
      ...n,
      ...(ins ? { inputs: n.inputs.map((i) => (i.link != null && dropped.has(i.link) ? { ...i, link: null } : i)) } : {}),
      ...(outs ? { outputs: n.outputs.map((o) => (o.links?.some((id) => dropped.has(id)) ? { ...o, links: o.links.filter((id) => !dropped.has(id)) } : o)) } : {}),
    };
  };
  const nodes = scope.nodes.map((n) => unhook(n.id === nodeId ? { ...n, inputs: nextInputs, outputs: nextOutputs } : n));
  let next = scope.applyPatch(workflow, { nodes, links: links as WorkflowLink[] | WorkflowSubgraphLink[] });

  // Links into a subgraph's own input/output nodes are listed on the definition too.
  if (dropped.size && scope.subgraphId != null) {
    const strip = <T extends { linkIds?: number[] }>(slot: T): T => (slot.linkIds?.some((id) => dropped.has(id)) ? { ...slot, linkIds: slot.linkIds.filter((id) => !dropped.has(id)) } : slot);
    next = {
      ...next,
      definitions: {
        ...(next.definitions ?? {}),
        subgraphs: (next.definitions?.subgraphs ?? []).map((sg) => (sg.id !== scope.subgraphId ? sg : {
          ...sg,
          ...(sg.inputs ? { inputs: sg.inputs.map((s) => strip(s as { linkIds?: number[] })) as typeof sg.inputs } : {}),
          ...(sg.outputs ? { outputs: sg.outputs.map((s) => strip(s as { linkIds?: number[] })) as typeof sg.outputs } : {}),
        })),
      },
    };
  }
  return next;
}
