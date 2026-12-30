import { createNodeIdAllocator } from '@/utils/idAllocation';
import type { HostFedNode } from '@/utils/workflowInputs/promptInputs';
import type { FedGroupNode } from '@/utils/fedGroupSlots';
import { migrateProxyWidgets } from '@/utils/migrateProxyWidgets';
import { normalizeSubgraphPlaceholders } from '@/utils/normalizeSubgraphPlaceholders';
import type {
  NodeTypes,
  Workflow,
  WorkflowNode,
  WorkflowLink,
  WorkflowSubgraphDefinition,
  WorkflowSubgraphLink
} from '@/api/types';
import { DYNAMIC_COMBO_V3, getNodePropertyWidgetIndexMap } from '@/utils/workflowInputs';
import { BOUNDARY_VALUE_NODE, getBoundaryLinkType, setBoundaryLinkType } from '@/utils/boundaryLinkTypes';
import {
  getWidgetDefinitions,
  getDynamicGroupFieldDefinitions,
  getInputWidgetDefinitions,
  getPlaceholderValueIndexForBoundarySlot,
  resolveInnerBoundaryValue,
} from '@/utils/widgetDefinitions';
import { hostGroupLayout } from '@/utils/hostGroupLayout';
import { groupOwnerName, type HostGroupNode, type SuppressedGroupNode } from '@/utils/hostGroups';
import { getActiveNodeInputDefinitions, rebuildDynamicComboNode } from '@/utils/workflowInputs/dynamicComboRebuild';

type RawLink = Omit<WorkflowSubgraphLink, 'id'> & { boundaryType?: string };
const MOBILE_SUBGRAPH_GROUP_MAP_KEY = '__mobile_subgraph_group_map';

/** LGraphEventMode.NEVER (mute) and .BYPASS — neither reaches the prompt. */
export const MODE_MUTED = 2;
export const MODE_BYPASS = 4;

export function isInertMode(mode: number | undefined): boolean {
  return mode === MODE_MUTED || mode === MODE_BYPASS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read a promoted input's value from the placeholder's own widgets_values.
 * Array form stores values in full widget-typed subgraph-boundary order; record
 * form stores them by widget name.
 *
 * `null` reads as "this instance holds no value here", the same as a missing
 * entry. Every write path that has to land a value at a fixed index pads the
 * gap below it (`updateNodeWidgetValues`, `applyPrimitiveToGraph`,
 * `addPromotedValueToInstances`, `reconcileInstanceWidgetValues`), because the
 * index IS the widget's identity and appending would retarget the write. Those
 * pads are placeholders, not values — a template ships `widgets_values: []` and
 * keeps the real values on its inner nodes, so editing ANY promoted widget
 * above index 0 fills every slot beneath it with null. Returning those nulls
 * pushed them into the inner nodes and overwrote real values: editing `steps`
 * on a stock Text-to-Image subgraph blanked the sampler's seed, and ComfyUI
 * rejected the branch with "Failed to convert an input value to a INT value:
 * seed, None". null is not a legal widget value anywhere (litegraph's
 * `isWidgetValue` rejects it), so nothing legitimate is lost by skipping it.
 */
export function resolvePromotedInlineValue(
  placeholder: WorkflowNode,
  input: WorkflowNode['inputs'][number],
  widgetIndex: number,
): unknown {
  const values = placeholder.widgets_values;
  if (Array.isArray(values)) {
    const value = widgetIndex >= 0 && widgetIndex < values.length
      ? values[widgetIndex]
      : undefined;
    return value === null ? undefined : value;
  }
  if (isRecord(values)) {
    const widgetName = input.widget?.name;
    if (widgetName && values[widgetName] != null) return values[widgetName];
    if (values[input.name] != null) return values[input.name];
    if (input.localized_name && values[input.localized_name] != null) {
      return values[input.localized_name];
    }
  }
  return undefined;
}

/**
 * A widget by the name a promotion targets. A DynamicCombo child is promoted
 * under its qualified name (`sampling_mode.seed`), which is its definition's
 * inputName, so that is matched before a bare name that two branches can share.
 */
function findWidgetDefinition<T extends { name: string; inputName?: string }>(definitions: T[], widgetName: string): T | undefined {
  return definitions.find((def) => def.inputName === widgetName) ?? definitions.find((def) => def.name === widgetName);
}

/**
 * Lay a cloned node's DynamicCombo out for the branch its host selects, so the
 * branch's widgets exist to take the host's child values. Links into the node
 * follow their inputs by name.
 */
function selectHostBranch(
  inner: WorkflowNode,
  targetSlot: number,
  selections: [suffix: string, value: unknown][],
  links: RawLink[],
  nodeTypes: NodeTypes | null,
): WorkflowNode | undefined {
  const typeDef = nodeTypes?.[inner.type];
  const name = inner.inputs?.[targetSlot]?.widget?.name;
  if (!typeDef || !name) return;
  let next = inner;
  for (const [suffix, value] of selections) {
    const qualifiedName = name + suffix;
    const definition = getActiveNodeInputDefinitions(typeDef, next).find((entry) => entry.qualifiedName === qualifiedName);
    if (definition?.inputDef[0] !== DYNAMIC_COMBO_V3 || definition.widgetIndex === null) continue;
    const rebuilt = rebuildDynamicComboNode(next, typeDef, qualifiedName, definition.inputDef, definition.widgetIndex, value);
    if (rebuilt) next = rebuilt.node;
  }
  if (next === inner) return;
  const names = inner.inputs.map((input) => input.name);
  for (const link of links) {
    if (link.target_id !== inner.id) continue;
    // A link into an input the branch does not have points at no slot.
    link.target_slot = next.inputs.findIndex((input) => input.name === names[link.target_slot]);
  }
  // A new object: widget definitions are cached per node.
  return next;
}

/**
 * Write a promoted value into a cloned inner node's widgets_values.
 * When the target is itself a nested subgraph placeholder, the value lands in
 * its promoted-input slot and the next expansion pass pushes it further down.
 */
export function applyPromotedValueToTarget(
  innerNode: WorkflowNode | undefined,
  targetSlot: number,
  fallbackWidgetName: string | undefined,
  value: unknown,
  subgraphMap: Map<string, WorkflowSubgraphDefinition>,
  nodeTypes: NodeTypes | null,
): void {
  if (!innerNode) return;
  const targetInput = innerNode.inputs?.[targetSlot];
  const widgetName = targetInput?.widget?.name ?? fallbackWidgetName;
  if (!widgetName) return;

  const values = innerNode.widgets_values;
  if (isRecord(values)) {
    innerNode.widgets_values = { ...values, [widgetName]: value };
    return;
  }
  if (!Array.isArray(values)) return;

  let index: number | undefined;
  if (subgraphMap.has(innerNode.type)) {
    if (!targetInput) return;
    const nestedSubgraph = subgraphMap.get(innerNode.type);
    const promoted = (innerNode.inputs ?? []).filter((inp) => inp.widget != null);
    const promotedIndex = promoted.indexOf(targetInput);
    const boundaryInputIndex = (nestedSubgraph?.inputs ?? []).findIndex(
      (input) => input.name === targetInput.name,
    );
    const boundaryWidgetIndex = getPlaceholderValueIndexForBoundarySlot(
      innerNode,
      nestedSubgraph,
      boundaryInputIndex,
      nodeTypes,
      subgraphMap,
    );
    index = boundaryWidgetIndex ?? ((nestedSubgraph && nodeTypes) || promotedIndex === -1 ? undefined : promotedIndex);
  } else {
    index =
      getNodePropertyWidgetIndexMap(innerNode)?.[widgetName] ??
      findWidgetDefinition(
        [...getWidgetDefinitions(nodeTypes, innerNode), ...getInputWidgetDefinitions(nodeTypes, innerNode), ...getDynamicGroupFieldDefinitions(nodeTypes, innerNode)],
        widgetName,
      )?.widgetIndex;
  }
  if (index === undefined || index < 0) return;
  // Grow rather than bail when the index is past the end. A nested placeholder
  // usually serializes `widgets_values: []` (its values live on the inner
  // nodes), so bailing would drop every value promoted from an outer boundary
  // before the next expansion pass could push it further down. The gap is left
  // sparse, not null-filled: the next pass reads `undefined` as "no promoted
  // value here" and leaves the inner node's own default alone.
  const next = [...values];
  if (next.length <= index) next.length = index + 1;
  next[index] = value;
  innerNode.widgets_values = next;
}

function cloneNode(node: WorkflowNode, id: number): WorkflowNode {
  return {
    ...node,
    id,
    inputs: (node.inputs ?? []).map((input) => ({ ...input, link: null })),
    outputs: (node.outputs ?? []).map((output) => ({ ...output, links: [] })),
    widgets_values: node.widgets_values ?? [],
    flags: node.flags ?? {},
    properties: { ...(node.properties ?? {}) },
    mode: node.mode ?? 0,
    order: node.order ?? 0
  };
}

function getGroupIdForNode(
  node: WorkflowNode,
  groups: Workflow['groups']
): number | null {
  if (!groups || groups.length === 0) return null;
  const sortedGroups = [...groups].sort((a, b) => a.id - b.id);
  const [nodeX, nodeY] = node.pos;
  const [nodeWidth, nodeHeight] = node.size;
  const centerX = nodeX + nodeWidth / 2;
  const centerY = nodeY + nodeHeight / 2;

  for (const group of sortedGroups) {
    const [groupX, groupY, groupWidth, groupHeight] = group.bounding;
    if (
      centerX >= groupX &&
      centerX <= groupX + groupWidth &&
      centerY >= groupY &&
      centerY <= groupY + groupHeight
    ) {
      return group.id;
    }
  }
  return null;
}

/**
 * Map a placeholder's own slot indices onto the subgraph definition's boundary
 * slot indices.
 *
 * The placeholder's serialized `inputs[]`/`outputs[]` can be a shorter, stale
 * subset of the definition's boundary list, so the two are NOT positionally
 * aligned. ComfyUI reconciles them in `SubgraphNode._rebindInputSubgraphSlots`:
 * each slot claims the first still-unclaimed boundary slot matching its
 * `name:type` signature, falling back to a name-only match, and a slot that
 * matches neither is dropped along with its link.
 *
 * The claim bookkeeping is the part that matters: without it two placeholder
 * slots can map onto one boundary slot and duplicate its wiring.
 */
export function buildSlotMap(
  parentEntries: Array<{ name?: string; type?: unknown }>,
  subgraphEntries: Array<{ name?: string; type?: unknown }>
): Map<number, number> {
  const slotMap = new Map<number, number>();
  const claimed = new Set<number>();

  const bySignature = new Map<string, number[]>();
  const byName = new Map<string, number[]>();
  const push = (index: Map<string, number[]>, key: string, slot: number) => {
    const existing = index.get(key);
    if (existing) existing.push(slot);
    else index.set(key, [slot]);
  };
  subgraphEntries.forEach((entry, index) => {
    if (typeof entry?.name !== 'string') return;
    push(bySignature, `${entry.name}:${String(entry.type ?? '')}`, index);
    push(byName, entry.name, index);
  });

  const takeUnclaimed = (candidates: number[] | undefined): number | undefined =>
    candidates?.find((index) => !claimed.has(index));

  parentEntries.forEach((entry, index) => {
    const name = entry?.name;
    const signature = name === undefined ? undefined : `${name}:${String(entry?.type ?? '')}`;
    const matched =
      (signature === undefined ? undefined : takeUnclaimed(bySignature.get(signature))) ??
      (name === undefined ? undefined : takeUnclaimed(byName.get(name)));
    if (matched === undefined) return;
    claimed.add(matched);
    slotMap.set(index, matched);
  });

  return slotMap;
}

/**
 * Outputs keep their serialized index: SubgraphNode.configure copies the saved
 * outputs over the definition's by position, and execution resolves output
 * `slot` through `subgraph.outputNode.slots[slot]`.
 */
export function buildOutputSlotMap(
  parentEntries: ArrayLike<unknown>,
  subgraphEntries: ArrayLike<unknown>,
): Map<number, number> {
  const slotMap = new Map<number, number>();
  for (let index = 0; index < Math.min(parentEntries.length, subgraphEntries.length); index += 1) slotMap.set(index, index);
  return slotMap;
}

function rebuildNodeLinks(nodes: WorkflowNode[], links: WorkflowLink[]): WorkflowNode[] {
  const nodeMap = new Map<number, WorkflowNode>();
  for (const node of nodes) {
    node.inputs = (node.inputs ?? []).map((input) => ({ ...input, link: null }));
    node.outputs = (node.outputs ?? []).map((output) => ({
      ...output,
      links: []
    }));
    nodeMap.set(node.id, node);
  }

  for (const link of links) {
    const [linkId, originId, originSlot, targetId, targetSlot] = link;
    const originNode = nodeMap.get(originId);
    const targetNode = nodeMap.get(targetId);
    const originOutput = originNode?.outputs?.[originSlot];
    const targetInput = targetNode?.inputs?.[targetSlot];

    if (originOutput) {
      if (!originOutput.links) {
        originOutput.links = [];
      }
      originOutput.links.push(linkId);
    }
    if (targetInput) {
      targetInput.link = linkId;
    }
  }

  return nodes;
}

/** A bypassed or muted subgraph node whose interior is already in the expansion. */
interface OpenedNode extends WorkflowNode {
  interior_expanded?: true;
}

/** Record that the widget behind an input is sent the subgraph node's value. */
function markHostFed(inner: WorkflowNode | undefined, widgetName: string | undefined) {
  if (!inner || !widgetName) return;
  const fed = inner as HostFedNode;
  fed.host_fed_widgets = [...(fed.host_fed_widgets ?? []), widgetName];
}

function expandWorkflowSubgraphsOnce(
  workflow: Workflow,
  subgraphMap: Map<string, WorkflowSubgraphDefinition>,
  previousPromptKeyMap: Map<number, string>,
  nodeTypes: NodeTypes | null
): { workflow: Workflow; changed: boolean; promptKeyMap: Map<number, string> } {
  // A bypassed or muted subgraph placeholder at the root is never expanded. ComfyUI
  // skips it in graphToPrompt before `getInnerNodes()` runs, so none of its inner
  // nodes reach the prompt; a bypassed one instead passes values through at its OWN
  // boundary, matching an output slot to an input slot on the placeholder card
  // (ExecutableNodeDTO._getBypassSlotIndex). Leaving the placeholder in place as
  // an unexpanded mode-4/mode-2 node gives exactly that: resolveSource applies
  // the same slot matching to it, and the prompt builder drops it. One inside
  // another subgraph passes values through the same way, but `getInnerNodes()`
  // reads no modes on its way down, so its inner nodes are sent as well.
  const isNested = (node: WorkflowNode) => previousPromptKeyMap.get(node.id)?.includes(':') ?? false;
  const placeholderNodes = workflow.nodes.filter(
    (node) => subgraphMap.has(node.type)
      && (!isInertMode(node.mode) || (isNested(node) && !(node as OpenedNode).interior_expanded)),
  );
  if (placeholderNodes.length === 0) {
    return { workflow, changed: false, promptKeyMap: previousPromptKeyMap };
  }

  const placeholderIds = new Set(placeholderNodes.map((node) => node.id));
  const keptIds = new Set(placeholderNodes.filter((node) => isInertMode(node.mode)).map((node) => node.id));
  const nodeIds = createNodeIdAllocator({ nodes: workflow.nodes });
  const newNodes: WorkflowNode[] = [];
  const promptKeyMap = new Map<number, string>();
  const groups = workflow.groups ?? [];
  const extra = (workflow.extra ?? {}) as Record<string, unknown>;
  const previousGroupMap =
    typeof extra[MOBILE_SUBGRAPH_GROUP_MAP_KEY] === 'object' &&
    extra[MOBILE_SUBGRAPH_GROUP_MAP_KEY] !== null
      ? (extra[MOBILE_SUBGRAPH_GROUP_MAP_KEY] as Record<string, unknown>)
      : {};
  const subgraphGroupMap: Record<string, number | null> = {};
  for (const [key, value] of Object.entries(previousGroupMap)) {
    if (typeof value === 'number' || value === null) {
      subgraphGroupMap[key] = value;
    }
  }

  const placeholderData = new Map<
    number,
    {
      inputSlotMap: Map<number, number>;
      outputSlotMap: Map<number, number>;
      inputTargets: Map<number, Array<RawLink>>;
      outputSources: Map<number, Array<RawLink>>;
      /** Output slot -> the boundary input slot wired straight to it. */
      passThroughs: Map<number, number>;
      internalLinks: RawLink[];
    }
  >();

  const addValueSource = (
    boundaryInput: NonNullable<WorkflowSubgraphDefinition['inputs']>[number],
    value: unknown,
  ): WorkflowNode => {
    const source: WorkflowNode = {
      id: nodeIds.mint(), type: BOUNDARY_VALUE_NODE, pos: [0, 0], size: [0, 0], flags: {}, order: 0, mode: 0,
      inputs: [], outputs: [{ name: boundaryInput.name ?? '', type: String(boundaryInput.type ?? ''), links: [] }],
      properties: {}, widgets_values: [value],
    };
    newNodes.push(source);
    return source;
  };

  for (const node of workflow.nodes) {
    if (!placeholderIds.has(node.id)) {
      newNodes.push(cloneNode(node, node.id));
      // Carry forward existing prompt key or default to the node's own ID
      promptKeyMap.set(node.id, previousPromptKeyMap.get(node.id) ?? String(node.id));
      continue;
    }

    const subgraph = subgraphMap.get(node.type);
    if (!subgraph) {
      newNodes.push(cloneNode(node, node.id));
      promptKeyMap.set(node.id, previousPromptKeyMap.get(node.id) ?? String(node.id));
      continue;
    }
    if (keptIds.has(node.id)) {
      const kept: OpenedNode = { ...cloneNode(node, node.id), interior_expanded: true };
      newNodes.push(kept);
      promptKeyMap.set(node.id, previousPromptKeyMap.get(node.id)!);
    }
    const groupId = getGroupIdForNode(node, groups);
    subgraphGroupMap[subgraph.id] = groupId ?? null;

    const inputSlotMap = buildSlotMap(node.inputs ?? [], subgraph.inputs ?? []);
    const outputSlotMap = buildOutputSlotMap(node.outputs ?? [], subgraph.outputs ?? []);
    const nodeIdMap = new Map<number, number>();
    const inputTargets = new Map<number, Array<RawLink>>();
    const outputSources = new Map<number, Array<RawLink>>();
    const passThroughs = new Map<number, number>();
    const internalLinks: RawLink[] = [];

    // The placeholder's prompt key prefix for its children
    const placeholderPromptKey = previousPromptKeyMap.get(node.id) ?? String(node.id);

    const clonedById = new Map<number, WorkflowNode>();
    for (const subNode of subgraph.nodes ?? []) {
      const mappedId = nodeIds.mint();
      nodeIdMap.set(subNode.id, mappedId);
      const expandedNode = cloneNode(subNode, mappedId);
      // Here the subgraph node's values arrive in the slots stock leaves out.
      delete (expandedNode as FedGroupNode).absent_group_slots;
      newNodes.push(expandedNode);
      clonedById.set(mappedId, expandedNode);
      // Hierarchical key: placeholderKey:innerNodeId
      promptKeyMap.set(mappedId, `${placeholderPromptKey}:${subNode.id}`);
    }

    for (const subLink of subgraph.links ?? []) {
      const originId = subLink.origin_id;
      const targetId = subLink.target_id;

      if (originId === -10) {
        if (targetId === -20) passThroughs.set(subLink.target_slot, subLink.origin_slot);
        const mappedTarget = nodeIdMap.get(targetId);
        if (mappedTarget !== undefined) {
          const targets = inputTargets.get(subLink.origin_slot) ?? [];
          targets.push({
            origin_id: -10,
            origin_slot: subLink.origin_slot,
            target_id: mappedTarget,
            target_slot: subLink.target_slot,
            type: subLink.type
          });
          inputTargets.set(subLink.origin_slot, targets);
        }
        continue;
      }

      if (targetId === -20) {
        const mappedOrigin = nodeIdMap.get(originId);
        if (mappedOrigin !== undefined) {
          const sources = outputSources.get(subLink.target_slot) ?? [];
          sources.push({
            origin_id: mappedOrigin,
            origin_slot: subLink.origin_slot,
            target_id: -20,
            target_slot: subLink.target_slot,
            type: subLink.type
          });
          outputSources.set(subLink.target_slot, sources);
        }
        continue;
      }

      const mappedOrigin = nodeIdMap.get(originId);
      const mappedTarget = nodeIdMap.get(targetId);
      if (mappedOrigin !== undefined && mappedTarget !== undefined) {
        internalLinks.push({
          origin_id: mappedOrigin,
          origin_slot: subLink.origin_slot,
          target_id: mappedTarget,
          target_slot: subLink.target_slot,
          type: subLink.type
        });
      }
    }

    // Stock reads an output through its slot's first linkId
    // (SubgraphNode.resolveSubgraphOutputLink), not the link's target_slot,
    // which some saved files carry as -1.
    (subgraph.outputs ?? []).forEach((output, slot) => {
      const link = (subgraph.links ?? []).find((entry) => entry.id === output.linkIds?.[0]);
      if (link?.origin_id === -10) {
        passThroughs.set(slot, link.origin_slot);
        return;
      }
      if (link) passThroughs.delete(slot);
      const mappedOrigin = link ? nodeIdMap.get(link.origin_id) : undefined;
      if (!link || mappedOrigin === undefined) return;
      outputSources.set(slot, [{ origin_id: mappedOrigin, origin_slot: link.origin_slot, target_id: -20, target_slot: slot, type: link.type }]);
    });

    const valueSlots = (subgraph.inputs ?? []).map((_input, boundarySlot) =>
      getPlaceholderValueIndexForBoundarySlot(node, subgraph, boundarySlot, nodeTypes, subgraphMap));
    const layout = nodeTypes && (node as HostGroupNode).host_group_values
      ? hostGroupLayout(node, subgraph, nodeTypes, subgraphMap)
      : null;
    const selectors = layout?.children.filter((child) => child.spec[0] === DYNAMIC_COMBO_V3 && child.value != null
      && !node.inputs.some((input) => input.name === child.name && input.link != null)) ?? [];
    valueSlots.forEach((widgetIndex, boundarySlot) => {
      const value = widgetIndex === null || !Array.isArray(node.widgets_values) ? undefined : node.widgets_values[widgetIndex];
      const owner = subgraph.inputs![boundarySlot].name;
      // The layout walks parents before children. Each selector's index
      // depends on the branch its parent just created.
      const selections: [string, unknown][] = [];
      if (value != null) selections.push(['', value]);
      for (const child of selectors) {
        if (owner && groupOwnerName(child.name, subgraph) === owner) {
          selections.push([child.name.slice(owner.length), child.value]);
        }
      }
      if (!selections.length) return;
      for (const target of inputTargets.get(boundarySlot) ?? []) {
        const inner = clonedById.get(target.target_id);
        if (!inner) continue;
        const rebuilt = selectHostBranch(inner, target.target_slot, selections, [...internalLinks, ...[...inputTargets.values()].flat()], nodeTypes);
        if (!rebuilt) continue;
        clonedById.set(rebuilt.id, rebuilt);
        newNodes[newNodes.indexOf(inner)] = rebuilt;
      }
    });

    // The placeholder's widgets_values are authoritative for every widget-typed
    // boundary input, including inputs omitted from the placeholder's shorter
    // inputs[] list. Push the complete boundary set into this instance's cloned
    // inner nodes. A visible boundary input with a live link is the exception:
    // expansion rewires that link below, so its stale inline value must not win.
    const parentSlotByBoundarySlot = new Map<number, number>();
    for (const [parentSlot, boundarySlot] of inputSlotMap) {
      parentSlotByBoundarySlot.set(boundarySlot, parentSlot);
    }
    (subgraph.inputs ?? []).forEach((boundaryInput, boundarySlot) => {
      const widgetIndex = getPlaceholderValueIndexForBoundarySlot(node, subgraph, boundarySlot, nodeTypes, subgraphMap);
      if (widgetIndex === null || !boundaryInput.name) return;
      const parentSlot = parentSlotByBoundarySlot.get(boundarySlot);
      const parentInput = parentSlot === undefined ? undefined : node.inputs?.[parentSlot];
      if (parentInput?.link != null) return;
      const valueInput = parentInput ?? {
        name: boundaryInput.name,
        type: String(boundaryInput.type ?? ''),
        link: null,
        label: boundaryInput.label,
        localized_name: boundaryInput.localized_name,
      };
      const held = resolvePromotedInlineValue(node, valueInput, widgetIndex);
      // With no value of its own the host widget shows the interior widget it
      // was made from, and every input the boundary feeds is sent that.
      const value = held ?? resolveInnerBoundaryValue(node, boundaryInput.name, workflow, nodeTypes);
      if (value === undefined) return;
      const shared = held !== undefined || (inputTargets.get(boundarySlot)?.length ?? 0) > 1;
      let valueSource: WorkflowNode | undefined;
      for (const target of inputTargets.get(boundarySlot) ?? []) {
        // The widget write below covers an active widget target, and a nested
        // placeholder passes the value on when it is expanded; a socket, or a
        // bypassed node passing the value through, reads it from a link.
        const innerNode = clonedById.get(target.target_id);
        const nested = innerNode && subgraphMap.get(innerNode.type);
        const linked = innerNode && (nested
          // A nested input no widget backs has nowhere to hold the value.
          ? getPlaceholderValueIndexForBoundarySlot(innerNode, nested,
            buildSlotMap(innerNode.inputs ?? [], nested.inputs ?? []).get(target.target_slot) ?? -1,
            nodeTypes, subgraphMap) === null
          : !innerNode.inputs?.[target.target_slot]?.widget || innerNode.mode === MODE_BYPASS);
        if (linked) {
          valueSource ??= addValueSource(boundaryInput, value);
          internalLinks.push({
            origin_id: valueSource.id, origin_slot: 0,
            target_id: target.target_id, target_slot: target.target_slot, type: target.type,
          });
        }
        // Stock sends the host's value as it is, over what the inner widget
        // serialized: dynamic prompts, comments and filename tokens reach the
        // server unprocessed.
        else if (!nested) markHostFed(innerNode, innerNode?.inputs?.[target.target_slot]?.widget?.name);
        if (shared) applyPromotedValueToTarget(
          clonedById.get(target.target_id),
          target.target_slot,
          parentInput?.widget?.name ?? boundaryInput.name,
          value,
          subgraphMap,
          nodeTypes,
        );
      }
    });

    // A promoted group's children belong to the host. Each one feeds the input
    // of the same suffix on the interior node, over whatever that node holds
    // (ExecutableNodeDTO._ownedInputs).
    (node.inputs ?? []).forEach((child, parentSlot) => {
      const owner = groupOwnerName(child.name, subgraph);
      if (owner === undefined) return;
      const boundarySlot = subgraph.inputs!.findIndex((input) => input.name === owner);
      const relayed: RawLink[] = [];
      for (const target of inputTargets.get(boundarySlot) ?? []) {
        const inner = clonedById.get(target.target_id);
        const interiorName = inner?.inputs?.[target.target_slot]?.name;
        // Stock hands children down one level only, to a node that runs.
        if (!inner || !interiorName || subgraphMap.has(inner.type)) continue;
        const name = interiorName + child.name.slice(owner.length);
        const value = (node as HostGroupNode).host_group_values?.[child.name] ?? undefined;
        if (child.link == null && value === undefined) continue;
        let slot = inner.inputs.findIndex((input) => input.name === name);
        if (slot < 0 && child.link != null) {
          slot = inner.inputs.length;
          inner.inputs = [...inner.inputs, { name, type: child.type, link: null, ...(child.widget ? { widget: { name } } : {}) }];
        }
        if (child.link != null) {
          relayed.push({ ...target, target_slot: slot, type: child.type });
        } else {
          applyPromotedValueToTarget(inner, -1, name, value, subgraphMap, nodeTypes);
          markHostFed(inner, name);
        }
        // Whatever the host holds replaces a link made inside the subgraph.
        for (let i = internalLinks.length - 1; i >= 0; i--) {
          if (internalLinks[i].target_id === inner.id && internalLinks[i].target_slot === slot) internalLinks.splice(i, 1);
        }
      }
      if (relayed.length) {
        const key = (subgraph.inputs?.length ?? 0) + parentSlot;
        inputSlotMap.set(parentSlot, key);
        inputTargets.set(key, relayed);
      }
    });

    // A group whose selector is fed from outside, with no child linked here, is
    // one this host does not own: stock removes the children of a node whose
    // selector is connected (dynamicWidgets ownsChildren), so none are sent.
    // A subgraph node inside remembers which of its inputs this level feeds,
    // since no link remains to show it when that node is expanded in turn.
    for (const targets of inputTargets.values()) {
      for (const target of targets) {
        const inner = clonedById.get(target.target_id) as SuppressedGroupNode | undefined;
        const name = inner?.inputs?.[target.target_slot]?.name;
        if (inner && name && subgraphMap.has(inner.type)) inner.fed_inputs = [...(inner.fed_inputs ?? []), name];
      }
    }
    const fed = (node as SuppressedGroupNode).fed_inputs ?? [];
    (node.inputs ?? []).forEach((input) => {
      if ((input.link == null && !fed.includes(input.name)) || (node.inputs ?? []).some((child) => child.link != null && child.name.startsWith(`${input.name}.`))) return;
      const boundarySlot = subgraph.inputs?.findIndex((entry) => entry.name === input.name) ?? -1;
      for (const target of inputTargets.get(boundarySlot) ?? []) {
        const inner = clonedById.get(target.target_id) as SuppressedGroupNode | undefined;
        const name = inner?.inputs?.[target.target_slot]?.name;
        if (!inner || !name || subgraphMap.has(inner.type)) continue;
        if (inner.inputs.some((child) => child.link != null && child.name.startsWith(`${name}.`))) continue;
        inner.unowned_groups = [...(inner.unowned_groups ?? []), name];
      }
    });

    placeholderData.set(node.id, {
      inputSlotMap,
      outputSlotMap,
      inputTargets,
      outputSources,
      passThroughs,
      internalLinks
    });
  }

  const rawLinks: RawLink[] = [];
  const baseLinks = workflow.links ?? [];

  // The type at the outermost boundary a link enters is the one stock matches
  // its source against; a later pass into a nested subgraph keeps it.
  const placeholderInputType = (placeholderId: number, slot: number) =>
    String(placeholderNodes.find((node) => node.id === placeholderId)?.inputs?.[slot]?.type ?? '');

  type Source = { origin_id: number; origin_slot: number; type: string };

  /**
   * The nodes of this level that feed a link leaving `originId`. An output
   * wired straight to an input resolves through the host's own input: whatever
   * is connected to it, else the value of its widget
   * (ExecutableNodeDTO.resolvePassThroughOutput).
   */
  const resolveSources = (originId: number, originSlot: number, type: string, seen = new Set<string>()): Source[] => {
    if (!placeholderIds.has(originId) || keptIds.has(originId)) return [{ origin_id: originId, origin_slot: originSlot, type }];
    const data = placeholderData.get(originId);
    const outputSlot = data?.outputSlotMap.get(originSlot);
    if (!data || outputSlot === undefined) return [];
    const inputSlot = data.passThroughs.get(outputSlot);
    if (inputSlot === undefined) return data.outputSources.get(outputSlot) ?? [];

    const key = `${originId}:${outputSlot}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const node = placeholderNodes.find((entry) => entry.id === originId)!;
    const subgraph = subgraphMap.get(node.type)!;
    const boundaryInput = subgraph.inputs?.[inputSlot];
    if (!boundaryInput) return [];
    const hostSlot = [...data.inputSlotMap].find(([, boundarySlot]) => boundarySlot === inputSlot)?.[0];
    const hostInput = hostSlot === undefined ? undefined : node.inputs?.[hostSlot];
    if (hostInput?.link != null) {
      const link = baseLinks.find((entry) => entry[0] === hostInput.link);
      return link ? resolveSources(link[1], link[2], link[5], seen) : [];
    }
    const widgetIndex = getPlaceholderValueIndexForBoundarySlot(node, subgraph, inputSlot, nodeTypes, subgraphMap);
    if (widgetIndex === null || !boundaryInput.name) return [];
    // The host input has a widget, and so a value, only when the boundary input
    // also reaches a widget inside; a bare wire through sends nothing, whatever
    // the file holds for it.
    const interior = resolveInnerBoundaryValue(node, boundaryInput.name, workflow, nodeTypes);
    if (interior === undefined) return [];
    const value = resolvePromotedInlineValue(node, hostInput ?? {
      name: boundaryInput.name, type: String(boundaryInput.type ?? ''), link: null,
      localized_name: boundaryInput.localized_name,
    }, widgetIndex) ?? interior;
    return [{ origin_id: addValueSource(boundaryInput, value).id, origin_slot: 0, type: String(boundaryInput.type ?? '') }];
  };

  for (const link of baseLinks) {
    const [, originId, originSlot, targetId, targetSlot, type] = link;
    const originIsPlaceholder = placeholderIds.has(originId);
    const targetIsPlaceholder = placeholderIds.has(targetId);
    const carriedType = getBoundaryLinkType(link);

    let targets: Array<{ target_id: number; target_slot: number; type?: string }> = [
      { target_id: targetId, target_slot: targetSlot },
    ];
    if (targetIsPlaceholder) {
      const targetData = placeholderData.get(targetId);
      const mappedSlot = targetData?.inputSlotMap.get(targetSlot);
      targets = [
        ...(keptIds.has(targetId) ? targets : []),
        ...(mappedSlot === undefined ? [] : targetData?.inputTargets.get(mappedSlot) ?? []),
      ];
    }
    if (targets.length === 0) continue;

    for (const source of resolveSources(originId, originSlot, type)) {
      for (const target of targets) {
        rawLinks.push({
          origin_id: source.origin_id,
          origin_slot: source.origin_slot,
          target_id: target.target_id,
          target_slot: target.target_slot,
          type: originIsPlaceholder ? source.type : target.type ?? type,
          boundaryType: carriedType ?? (targetIsPlaceholder ? placeholderInputType(targetId, targetSlot) : undefined),
        });
      }
    }
  }

  for (const data of placeholderData.values()) {
    rawLinks.push(...data.internalLinks);
  }

  const links: WorkflowLink[] = rawLinks.map((link, index) => {
    const tuple: WorkflowLink = [
      index + 1,
      link.origin_id,
      link.origin_slot,
      link.target_id,
      link.target_slot,
      link.type
    ];
    if (link.boundaryType !== undefined) setBoundaryLinkType(tuple, link.boundaryType);
    return tuple;
  });

  rebuildNodeLinks(newNodes, links);

  return {
    workflow: {
      ...workflow,
      extra: {
        ...extra,
        [MOBILE_SUBGRAPH_GROUP_MAP_KEY]: subgraphGroupMap
      },
      nodes: newNodes,
      links,
      last_node_id: Math.max(0, ...newNodes.map((node) => node.id)),
      last_link_id: links.length
    },
    changed: true,
    promptKeyMap
  };
}

export interface ExpandedWorkflowResult {
  workflow: Workflow;
  /** Maps each expanded node's numeric ID to its hierarchical prompt key (e.g. "50:7" for inner node 7 inside placeholder 50). */
  promptKeyMap: Map<number, string>;
}

export function expandWorkflowSubgraphs(
  workflow: Workflow,
  nodeTypes: NodeTypes | null = null
): ExpandedWorkflowResult {
  // A legacy promoted-widget list a load could not classify is settled here.
  if (nodeTypes) {
    const migrated = migrateProxyWidgets(workflow, nodeTypes).workflow;
    if (migrated !== workflow) workflow = normalizeSubgraphPlaceholders(migrated, nodeTypes);
  }
  const subgraphs = workflow.definitions?.subgraphs ?? [];
  if (subgraphs.length === 0) return { workflow, promptKeyMap: new Map() };

  const subgraphMap = new Map<string, WorkflowSubgraphDefinition>();
  for (const subgraph of subgraphs) {
    if (subgraph?.id) {
      subgraphMap.set(subgraph.id, subgraph);
    }
  }

  let current = workflow;
  let currentPromptKeyMap = new Map<number, string>();
  for (let i = 0; i < subgraphs.length + 4; i += 1) {
    const { workflow: next, changed, promptKeyMap } = expandWorkflowSubgraphsOnce(current, subgraphMap, currentPromptKeyMap, nodeTypes);
    if (!changed) break;
    current = next;
    currentPromptKeyMap = promptKeyMap;
  }

  return { workflow: current, promptKeyMap: currentPromptKeyMap };
}
