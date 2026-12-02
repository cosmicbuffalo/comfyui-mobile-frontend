// Node replacements a server registers (GET /node_replacements, ComfyUI
// 0.45+: Load3DAnimation -> Load3D, ImageBatch -> BatchImagesNode, ...).
// A port of stock's useNodeReplacement (platform/nodeReplacement): a missing
// node with a registered replacement is offered as replaceable, and Replace
// swaps every node of that type for the new type, keeping its id, mode,
// flags, title and properties, carrying links and widget values over by the
// replacement's mappings (or by name when it has none).

import type { NodeTypes, Workflow, WorkflowInput, WorkflowLink, WorkflowNode, WorkflowOutput, WorkflowSubgraphLink } from '@/api/types';
import { buildDefaultConnectionInputs, buildDefaultWidgetValues } from '@/utils/workflowInputs';
import { nativeNewNode } from '@/utils/workflowInputs/nativeNewNode';
import { getActiveNodeInputDefinitions, rebuildDynamicComboNode } from '@/utils/workflowInputs/dynamicComboRebuild';
import { autogrowTemplate, editAutogrow, isAutogrow } from '@/utils/workflowInputs/autogrow';
import { initialSocketType } from '@/utils/matchType';
import { nodeTypeStripsSeedControl } from '@/utils/seedUtils';
import { getLinkId, getLinkOriginId, getLinkOriginSlot, getLinkTargetId, getLinkTargetSlot } from '@/utils/canonicalWorkflowOps';

export type InputMap = { new_id: string; old_id: string } | { new_id: string; set_value: unknown };
export interface OutputMap { new_idx: number; old_idx: number }

export interface NodeReplacement {
  new_node_id: string;
  old_node_id: string;
  old_widget_ids: string[] | null;
  input_mapping: InputMap[] | null;
  output_mapping: OutputMap[] | null;
}


type AnyLink = WorkflowLink | WorkflowSubgraphLink;

function withLinkSlots(link: AnyLink, originSlot: number, targetSlot: number): AnyLink {
  if (Array.isArray(link)) {
    const next = [...link] as WorkflowLink;
    next[2] = originSlot;
    next[4] = targetSlot;
    return next;
  }
  return { ...link, origin_slot: originSlot, target_slot: targetSlot };
}

/** The node LiteGraph.createNode would build for this type, with the app's shapes. */
function freshNode(type: string, nodeTypes: NodeTypes): WorkflowNode | null {
  const def = nodeTypes[type];
  if (!def) return null;
  const native = nativeNewNode(type, def, buildDefaultWidgetValues(def, { emitSeedControl: !nodeTypeStripsSeedControl(type) }));
  return {
    id: -1,
    type,
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: buildDefaultConnectionInputs(def).map((input) => ({ ...input, link: null })),
    outputs: (def.output ?? []).map((outputType, i) => ({
      name: def.output_name?.[i] ?? outputType,
      type: def.output_matchtypes?.[i] ? '*' : outputType,
      links: null as number[] | null,
      slot_index: i,
    })),
    properties: { 'Node name for S&R': type, ...native.properties },
    widgets_values: native.widgets_values,
  } as WorkflowNode;
}

/** generateDefaultMapping: identity by name, for a replacement registered without mappings. */
function defaultMapping(old: WorkflowNode, fresh: WorkflowNode, widgetNames: string[]): Pick<NodeReplacement, 'input_mapping' | 'output_mapping' | 'old_widget_ids'> {
  const oldInputNames = new Set((old.inputs ?? []).map((i) => i.name));
  const inputMapping: InputMap[] = [];
  for (const input of fresh.inputs ?? []) if (oldInputNames.has(input.name)) inputMapping.push({ old_id: input.name, new_id: input.name });
  for (const name of widgetNames) if (!oldInputNames.has(name)) inputMapping.push({ old_id: name, new_id: name });
  const outputMapping: OutputMap[] = [];
  (old.outputs ?? []).forEach((output, oldIdx) => {
    const newIdx = (fresh.outputs ?? []).findIndex((o) => o.name === output.name);
    if (newIdx !== -1) outputMapping.push({ old_idx: oldIdx, new_idx: newIdx });
  });
  return {
    input_mapping: inputMapping.length ? inputMapping : null,
    output_mapping: outputMapping.length ? outputMapping : null,
    old_widget_ids: widgetNames.length ? widgetNames : null,
  };
}

interface ScopeResult { nodes: WorkflowNode[]; links: AnyLink[]; replaced: number; failed: number; added: WorkflowNode[] }

function replaceInScope(nodes: WorkflowNode[], scopeLinks: AnyLink[], oldType: string, registered: NodeReplacement, nodeTypes: NodeTypes): ScopeResult {
  let replaced = 0;
  let failed = 0;
  let nextNodes = nodes;
  let nextLinks = scopeLinks;
  const added: WorkflowNode[] = [];
  for (const id of nodes.filter((n) => n.type === oldType).map((n) => n.id)) {
    // As the earlier replacements in this scope left it.
    const old = nextNodes.find((n) => n.id === id)!;
    const links = nextLinks;
    const initial = freshNode(registered.new_node_id, nodeTypes);
    if (!initial) { failed += 1; continue; }
    let fresh = initial;
    const def = nodeTypes[registered.new_node_id];
    const widgetNames = getActiveNodeInputDefinitions(def, fresh)
      .filter((input) => input.widgetIndex !== null).map((input) => input.qualifiedName);
    const replacement = registered.input_mapping != null || registered.output_mapping != null
      ? registered
      : { ...registered, ...defaultMapping(old, fresh, widgetNames) };

    const mappings = replacement.input_mapping ?? [];
    const oldValues = Array.isArray(old.widgets_values) ? old.widgets_values : null;
    // A branch selector must establish its widgets and sockets before a
    // qualified mapping inside that branch can be applied.
    const widgetsFirst = [...mappings].sort((a, b) => a.new_id.split('.').length - b.new_id.split('.').length);
    for (const map of widgetsFirst) {
      const at = getActiveNodeInputDefinitions(def, fresh).find((input) => input.qualifiedName === map.new_id);
      if (at?.widgetIndex == null || !Array.isArray(fresh.widgets_values)) continue;
      const sourceIndex = 'old_id' in map ? replacement.old_widget_ids?.indexOf(map.old_id) ?? -1 : -1;
      const value = 'old_id' in map ? oldValues?.[sourceIndex] : map.set_value;
      if ('old_id' in map && value === undefined) continue;
      const rebuilt = rebuildDynamicComboNode(fresh, def, at.qualifiedName, at.inputDef, at.widgetIndex, value);
      if (rebuilt) {
        fresh = rebuilt.node;
      } else {
        const values = [...fresh.widgets_values];
        values[at.widgetIndex] = value;
        fresh = { ...fresh, widgets_values: values };
      }
    }

    const linkedTargets = new Set(mappings.flatMap((map) => (
      'old_id' in map && old.inputs?.some((input) => input.name === map.old_id && input.link != null)
        ? [map.new_id] : []
    )));
    // Materialize requested sockets beyond the new node's initial Autogrow
    // count using the same ordering as editing an Autogrow group.
    const groups = getActiveNodeInputDefinitions(def, fresh).filter((input) => isAutogrow(input.inputDef[0]));
    for (const group of groups) {
      const options = group.inputDef[1];
      const names = autogrowTemplate(options).names;
      const targets = names.map((name) => `${group.qualifiedName}.${name}`).filter((name) => linkedTargets.has(name));
      while (targets.some((name) => !fresh.inputs.some((input) => input.name === name))) {
        const grown = editAutogrow(fresh, group.qualifiedName, options, { add: true });
        if (!grown) break;
        fresh = grown.node;
      }
    }

    const widgetDefs = getActiveNodeInputDefinitions(def, fresh).filter((d) => d.widgetIndex !== null);
    const inputs: WorkflowInput[] = (fresh.inputs ?? []).map((i) => ({ ...i }));
    const outputs: WorkflowOutput[] = (fresh.outputs ?? []).map((o) => ({ ...o, links: null }));
    // A linked old input mapped to one of the new node's widgets keeps its
    // link on that widget's input slot (stock nodes carry one per widget).
    const slotFor = (name: string) => {
      let at = inputs.findIndex((i) => i.name === name);
      if (at !== -1) return at;
      const widget = widgetDefs.find((d) => d.qualifiedName === name);
      if (!widget) return -1;
      inputs.push({ name, type: Array.isArray(widget.inputDef[0]) ? 'COMBO' : initialSocketType(widget.inputDef), widget: { name }, link: null });
      at = inputs.length - 1;
      return at;
    };

    // planReplacementTopology
    const targetSlot = new Map<number, number>();
    const originSlot = new Map<number, number>();
    let error = false;
    for (const map of mappings) {
      if (!('old_id' in map)) continue;
      const oldSlot = (old.inputs ?? []).findIndex((i) => i.name === map.old_id);
      const linkId = oldSlot === -1 ? null : old.inputs[oldSlot].link;
      if (linkId == null) continue;
      const newSlot = slotFor(map.new_id);
      if (newSlot === -1) {
        if (map.new_id.includes('.')) error = true;
        continue;
      }
      targetSlot.set(linkId, newSlot);
    }
    for (const map of replacement.output_mapping ?? []) {
      if (!outputs[map.new_idx]) continue;
      for (const link of links) {
        if (getLinkOriginId(link) === old.id && getLinkOriginSlot(link) === map.old_idx) originSlot.set(getLinkId(link), map.new_idx);
      }
    }
    const removed = new Set<number>();
    for (const link of links) {
      const id = getLinkId(link);
      const fromOld = getLinkOriginId(link) === old.id;
      const intoOld = getLinkTargetId(link) === old.id;
      if (fromOld && replacement.output_mapping == null && !outputs[getLinkOriginSlot(link)]) error = true;
      if (intoOld && replacement.input_mapping == null && !inputs[getLinkTargetSlot(link)]) error = true;
      const removesOrigin = fromOld && replacement.output_mapping != null && !originSlot.has(id);
      const removesTarget = intoOld && replacement.input_mapping != null && !targetSlot.has(id);
      if (removesOrigin || removesTarget) removed.add(id);
    }
    if (error) { failed += 1; continue; }

    // Links: retarget the kept ones, drop the rest at both ends.
    nextLinks = nextLinks.flatMap((link) => {
      const id = getLinkId(link);
      if (removed.has(id)) return [];
      const fromOld = getLinkOriginId(link) === old.id;
      const intoOld = getLinkTargetId(link) === old.id;
      if (!fromOld && !intoOld) return [link];
      const o = fromOld ? (originSlot.get(id) ?? getLinkOriginSlot(link)) : getLinkOriginSlot(link);
      const t = intoOld ? (targetSlot.get(id) ?? getLinkTargetSlot(link)) : getLinkTargetSlot(link);
      if (fromOld) { const out = outputs[o]; if (out) out.links = [...(out.links ?? []), id]; }
      if (intoOld && inputs[t]) inputs[t].link = id;
      return [withLinkSlots(link, o, t)];
    });

    const properties = { ...(fresh.properties ?? {}), ...(old.properties ?? {}) };
    if ('Node name for S&R' in properties) properties['Node name for S&R'] = registered.new_node_id;
    const node: WorkflowNode = {
      ...fresh,
      id: old.id,
      // The app's layout reads these; stock keeps the node where it was drawn.
      pos: old.pos,
      size: old.size,
      order: old.order,
      mode: old.mode,
      flags: { ...(old.flags ?? {}) },
      ...(old.title != null ? { title: old.title } : {}),
      ...(old.itemKey ? { itemKey: old.itemKey } : {}),
      inputs,
      outputs,
      properties,
    };
    // Links into or out of the old node that the other end still lists.
    const dropped = removed;
    nextNodes = nextNodes.map((n) => {
      if (n.id === old.id) return node;
      if (!dropped.size) return n;
      const ins = (n.inputs ?? []).map((i) => (i.link != null && dropped.has(i.link) ? { ...i, link: null } : i));
      const outs = (n.outputs ?? []).map((o) => (o.links?.some((l) => dropped.has(l)) ? { ...o, links: o.links.filter((l) => !dropped.has(l)) } : o));
      return { ...n, inputs: ins, outputs: outs };
    });
    added.push(node);
    replaced += 1;
  }
  return { nodes: nextNodes, links: nextLinks, replaced, failed, added };
}

/**
 * Replaces every node of `oldType`, root and subgraph definitions alike, as
 * stock's replaceNodesInPlace does for one swap group.
 */
export function replaceNodesOfType(
  workflow: Workflow,
  oldType: string,
  replacement: NodeReplacement,
  nodeTypes: NodeTypes,
): { workflow: Workflow; replaced: number; failed: number; added: Array<{ node: WorkflowNode; subgraphId: string | null }> } {
  let replaced = 0;
  let failed = 0;
  const root = replaceInScope(workflow.nodes ?? [], (workflow.links ?? []) as AnyLink[], oldType, replacement, nodeTypes);
  replaced += root.replaced; failed += root.failed;
  const added = root.added.map((node) => ({ node, subgraphId: null as string | null }));
  let next: Workflow = root.replaced ? { ...workflow, nodes: root.nodes, links: root.links as WorkflowLink[] } : workflow;
  const subgraphs = workflow.definitions?.subgraphs;
  if (subgraphs?.length) {
    let changed = false;
    const nextSubgraphs = subgraphs.map((sg) => {
      const result = replaceInScope(sg.nodes ?? [], (sg.links ?? []) as AnyLink[], oldType, replacement, nodeTypes);
      replaced += result.replaced; failed += result.failed;
      added.push(...result.added.map((node) => ({ node, subgraphId: sg.id })));
      if (!result.replaced) return sg;
      changed = true;
      return { ...sg, nodes: result.nodes, links: result.links as WorkflowSubgraphLink[] };
    });
    if (changed) next = { ...next, definitions: { ...(next.definitions ?? {}), subgraphs: nextSubgraphs } };
  }
  return { workflow: next, replaced, failed, added };
}
