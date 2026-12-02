import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode, WorkflowSubgraphLink } from '@/api/types';
import type { WorkflowSet } from '@/hooks/useWorkflow/state';
import { getActiveNodeInputDefinitions, growAutogrowNode } from './workflowInputs/dynamicComboRebuild';
import { commonMatchType, matchTypeTemplate } from './matchType';
import { getLinkId, getLinkOriginId, getLinkOriginSlot, getLinkTargetId, getLinkTargetSlot } from './canonicalWorkflowOps';
import { findSubgraph } from '@/utils/canonicalWorkflowOps';

export function branchInputNames(node: WorkflowNode): string[] {
  return node.inputs.filter(input => input.name.startsWith('autogrow.') && input.link != null)
    .map(input => input.label ?? input.localized_name ?? input.name);
}

function syncBranchWidgets(node: WorkflowNode, types: NodeTypes): WorkflowNode {
  const def = types[node.type];
  if (!def) return node;
  let values = node.widgets_values;
  for (const field of getActiveNodeInputDefinitions(def, node)) {
    if (field.inputDef[1]?.widgetType !== 'COMFY_BRANCH_INPUT_NAMES') continue;
    const names = branchInputNames(node);
    if (Array.isArray(values)) {
      const index = field.widgetIndex;
      if (index == null || JSON.stringify(values[index]) === JSON.stringify(names)) continue;
      values = [...values];
      values[index] = names;
    } else {
      if (JSON.stringify(values?.[field.qualifiedName]) === JSON.stringify(names)) continue;
      values = { ...values, [field.qualifiedName]: names };
    }
  }
  return values === node.widgets_values ? node : { ...node, widgets_values: values };
}

type Link = WorkflowLink | WorkflowSubgraphLink;
function updateLink(link: Link, slot: number, type: string): Link {
  if (Array.isArray(link)) return [link[0], link[1], link[2], link[3], slot, type];
  return { ...link, target_slot: slot, type };
}

function isBranch(node: WorkflowNode, types: NodeTypes): boolean {
  return Object.values({ ...types[node.type]?.input.required, ...types[node.type]?.input.optional })
    .some(field => field[1]?.widgetType === 'COMFY_BRANCH_INPUT_NAMES');
}

function compactBranchInputs(node: WorkflowNode, disconnected: Set<string>) {
  const group = node.inputs.filter(input => input.name.startsWith('autogrow.'));
  for (let i = 0; i < group.length; i++) {
    if (group[i].link != null || !disconnected.has(group[i].name)) continue;
    for (let j = i; j + 1 < group.length; j++) group[j].link = group[j + 1].link;
    group.at(-1)!.link = null;
    while (group.length > 1 && group.at(-1)!.link == null && group.at(-2)!.link == null) {
      const removed = group.pop()!;
      node.inputs = node.inputs.filter(input => input !== removed);
    }
  }
}

function remapBranchLinks(nodes: WorkflowNode[], links: Link[], types: NodeTypes): Link[] {
  return links.map(link => {
    const target = nodes.find(node => node.id === getLinkTargetId(link));
    if (!target || !isBranch(target, types)) return link;
    const slot = target.inputs.findIndex(input => input.link === getLinkId(link));
    return slot < 0 ? link : updateLink(link, slot, Array.isArray(link) ? link[5] : link.type);
  });
}

/** Connection-event adapter for edit actions only; loading and saving never use it. */
export function withBranchConnectionEdits(set: WorkflowSet): WorkflowSet {
  return patch => set(state => {
    const next = typeof patch === 'function' ? patch(state) : patch;
    if (!next.workflow || !state.workflow || !state.nodeTypes || next.workflow === state.workflow) return next;
    return { ...next, workflow: syncBranchAndMatchTypes(next.workflow, state.nodeTypes, state.workflow) };
  });
}

/** Stock customWidgets.ts:175 and dynamicWidgets.ts:358,645. No selector coercion. */
export function syncBranchAndMatchTypes(workflow: Workflow, types: NodeTypes, previous: Workflow): Workflow {
  const syncScope = (originalNodes: WorkflowNode[], originalLinks: Link[], previousNodes: WorkflowNode[], previousLinks: Link[], boundaryInputs: Array<{ type?: string }> = [], boundaryOutputs: Array<{ type?: string }> = [], previousBoundaryInputs: Array<{ type?: string }> = []) => {
    const pending = new Set<number>();
    const eventInputs = new Map<number, Set<string>>();
    const enqueue = (nodeId: number, name: string | undefined) => {
      if (!name) return;
      pending.add(nodeId);
      const names = eventInputs.get(nodeId) ?? new Set<string>();
      names.add(name);
      eventInputs.set(nodeId, names);
    };
    const enqueueLink = (link: Link, nodes: WorkflowNode[]) => enqueue(getLinkTargetId(link), nodes.find(node => node.id === getLinkTargetId(link))?.inputs[getLinkTargetSlot(link)]?.name);
    const branchEdits = new Set<number>();
    const oldLinks = new Map(previousLinks.map(link => [getLinkId(link), link]));
    const newLinks = new Map(originalLinks.map(link => [getLinkId(link), link]));
    for (const link of [...previousLinks, ...originalLinks]) {
      if (JSON.stringify(oldLinks.get(getLinkId(link))) !== JSON.stringify(newLinks.get(getLinkId(link)))) {
        enqueueLink(link, oldLinks.get(getLinkId(link)) === link ? previousNodes : originalNodes);
      }
    }
    for (const node of originalNodes) {
      const old = previousNodes.find(old => old.id === node.id);
      if (isBranch(node, types) && JSON.stringify(old?.inputs) !== JSON.stringify(node.inputs)) branchEdits.add(node.id);
      for (const input of [...old?.inputs ?? [], ...node.inputs]) {
        const prior = old?.inputs.find(prior => prior.name === input.name);
        const next = node.inputs.find(next => next.name === input.name);
        if ((prior?.link ?? null) !== (next?.link ?? null) || (old?.type !== node.type && next?.link != null)) enqueue(node.id, input.name);
      }
      for (const link of originalLinks.filter(link => getLinkOriginId(link) === node.id)) {
        const slot = getLinkOriginSlot(link);
        if (old?.type !== node.type || old?.outputs[slot]?.type !== node.outputs[slot]?.type) enqueueLink(link, originalNodes);
      }
    }
    for (const link of originalLinks) {
      if (getLinkOriginId(link) === -10 && boundaryInputs[getLinkOriginSlot(link)]?.type !== previousBoundaryInputs[getLinkOriginSlot(link)]?.type) enqueueLink(link, originalNodes);
    }
    if (!pending.size && !branchEdits.size) return { nodes: originalNodes, links: originalLinks };
    let nodes = originalNodes.map(node => ({ ...node, inputs: node.inputs.map(input => ({ ...input })), outputs: node.outputs.map(output => ({ ...output })) }));
    let links = [...originalLinks];
    for (const node of nodes) {
      if (!isBranch(node, types) || !pending.has(node.id)) continue;
      branchEdits.add(node.id);
      const old = previousNodes.find(old => old.id === node.id && old.itemKey === node.itemKey);
      const removedNames = new Set(old?.inputs.filter(input => input.name.startsWith('autogrow.') && !node.inputs.some(next => next.name === input.name)).map(input => input.name));
      for (const prior of old?.inputs ?? []) {
        if (removedNames.has(prior.name)) node.inputs.splice(old!.inputs.indexOf(prior), 0, { ...prior, link: null });
      }
      const disconnected = new Set(old?.inputs.filter(input => input.link != null && node.inputs.some(next => next.name === input.name && next.link == null)).map(input => input.name));
      compactBranchInputs(node, new Set([...disconnected, ...removedNames]));
      Object.assign(node, growAutogrowNode(node, types[node.type]));
    }
    links = remapBranchLinks(nodes.filter(node => pending.has(node.id)), links, types);
    // Only input events enter the queue. Changed outputs notify their consumers,
    // exactly as stock's changeOutputType; unrelated nodes retain saved types.
    const maxEvents = (nodes.length + 1) * (links.length + 1);
    for (let event = 0; pending.size && event < maxEvents; event++) {
      const nodeId = pending.values().next().value!;
      pending.delete(nodeId);
      const changedInputs = eventInputs.get(nodeId)!;
      eventInputs.delete(nodeId);
      const node = nodes.find(node => node.id === nodeId);
      const def = node && types[node.type];
      if (!node || !def) continue;
      const groups = new Map<string, Array<{ index: number; allowed: string }>>();
      for (const field of getActiveNodeInputDefinitions(def, node)) {
        const template = matchTypeTemplate(field.inputDef);
        if (!template || field.inputIndex < 0) continue;
        const group = groups.get(template.id) ?? [];
        group.push({ index: field.inputIndex, allowed: template.type });
        groups.set(template.id, group);
      }
      for (const [id, group] of groups) {
        if (!group.some(({ index }) => changedInputs.has(node.inputs[index].name))) continue;
        const connected = group.map(({ index }) => {
          const link = links.find(link => getLinkId(link) === node.inputs[index].link);
          if (!link) return '*';
          const type = nodes.find(source => source.id === getLinkOriginId(link))?.outputs[getLinkOriginSlot(link)]?.type
            ?? (getLinkOriginId(link) === -10 ? boundaryInputs[getLinkOriginSlot(link)]?.type : undefined) ?? '*';
          links = links.map(candidate => candidate === link ? updateLink(link, index, type) : candidate);
          return type;
        });
        group.forEach(({ index, allowed }, i) => {
          const type = commonMatchType([...connected.filter((_, j) => i !== j), allowed]);
          if (type) node.inputs[index].type = type;
        });
        const outputType = commonMatchType(connected);
        node.outputs.forEach((output, index) => {
          if (def.output_matchtypes?.[index] !== id || !outputType || output.type === outputType) return;
          output.type = outputType;
          for (const link of links.filter(link => getLinkOriginId(link) === node.id && getLinkOriginSlot(link) === index)) {
            const target = nodes.find(node => node.id === getLinkTargetId(link));
            const input = target?.inputs[getLinkTargetSlot(link)]
              ?? (getLinkTargetId(link) === -20 ? boundaryOutputs[getLinkTargetSlot(link)] : undefined);
            if (input?.type && !commonMatchType([outputType, input.type])) {
              const linkId = getLinkId(link);
              links = links.filter(link => getLinkId(link) !== linkId);
              output.links = output.links?.filter(id => id !== linkId) ?? null;
              if (target) {
                const targetInput = target.inputs[getLinkTargetSlot(link)];
                targetInput.link = null;
                if (isBranch(target, types)) {
                  compactBranchInputs(target, new Set([targetInput.name]));
                  links = remapBranchLinks([target], links, types);
                  branchEdits.add(target.id);
                }
              }
            }
            if (target) enqueue(target.id, input && 'name' in input ? String(input.name) : undefined);
          }
        });
      }
    }
    nodes = nodes.map((node, index) => {
      const next = branchEdits.has(node.id) ? syncBranchWidgets(node, types) : node;
      return JSON.stringify(next) === JSON.stringify(originalNodes[index]) ? originalNodes[index] : next;
    });
    return { nodes: nodes.every((node, i) => node === originalNodes[i]) ? originalNodes : nodes,
      links: JSON.stringify(links) === JSON.stringify(originalLinks) ? originalLinks : links };
  };
  const root = syncScope(workflow.nodes, workflow.links, previous.nodes, previous.links);
  const subgraphs = workflow.definitions?.subgraphs?.map(def => {
    const old = findSubgraph(previous, def.id);
    const scope = syncScope(def.nodes, def.links ?? [], old?.nodes ?? [], old?.links ?? [], def.inputs, def.outputs, old?.inputs);
    if (scope.nodes === def.nodes && scope.links === def.links) return def;
    const linkIds = new Set(scope.links.map(getLinkId));
    return { ...def, nodes: scope.nodes, links: scope.links as WorkflowSubgraphLink[],
      inputs: def.inputs?.map(input => ({ ...input, ...(input.linkIds ? { linkIds: input.linkIds.filter(id => linkIds.has(id)) } : {}) })),
      outputs: def.outputs?.map(output => ({ ...output, ...(output.linkIds ? { linkIds: output.linkIds.filter(id => linkIds.has(id)) } : {}) })) };
  });
  if (root.nodes === workflow.nodes && root.links === workflow.links && (!subgraphs || subgraphs.every((def, i) => def === workflow.definitions?.subgraphs?.[i]))) return workflow;
  return { ...workflow, ...root, links: root.links as WorkflowLink[], ...(subgraphs ? { definitions: { ...workflow.definitions, subgraphs } } : {}) };
}
