import type {
  NodeTypes,
  Workflow,
  WorkflowGroup,
  WorkflowLink,
  WorkflowNode,
  WorkflowSubgraphDefinition,
  WorkflowSubgraphLink,
} from '@/api/types';
import {
  applyPromotedValueToTarget,
  buildOutputSlotMap,
  buildSlotMap,
  resolvePromotedInlineValue,
} from '@/utils/expandWorkflowSubgraphs';
import { getPlaceholderValueIndexForBoundarySlot } from '@/utils/widgetDefinitions';
import {
  getLinkId,
  getLinkOriginId,
  getLinkOriginSlot,
  getLinkTargetId,
  getLinkTargetSlot,
  getLinkType,
  makeScopeLink,
  maxNodeIdAcrossScopes,
} from '@/utils/canonicalWorkflowOps';

type ScopeLink = WorkflowLink | WorkflowSubgraphLink;

interface RawEndpointLink {
  origin_id: number;
  origin_slot: number;
  target_id: number;
  target_slot: number;
  type: string;
  /** Reroute ids (parent scope) the new link passes through, nearest the target first. */
  chain: number[];
}

interface RerouteRecord {
  id: number;
  pos?: [number, number];
  linkIds?: number[];
  floatingLinkIds?: number[];
  parentId?: number;
  [key: string]: unknown;
}

interface RerouteSegment {
  segment: number[];
  complete: boolean;
}

interface ChainHop {
  emit: number;
  next: number | undefined;
}

/** Port of stock LGraph's walkSegment: follow parentId hops, stop on a loop or a broken id. */
function walkRerouteSegment(
  start: number | undefined,
  step: (id: number) => ChainHop | undefined,
): RerouteSegment {
  const segment: number[] = [];
  const visited = new Set<number>();
  let id = start;
  while (id !== undefined) {
    if (visited.has(id)) return { segment, complete: false };
    visited.add(id);
    const hop = step(id);
    if (!hop) return { segment, complete: false };
    segment.push(hop.emit);
    id = hop.next;
  }
  return { segment, complete: true };
}

/** Concatenate segments in order; an incomplete one ends the chain (stock stitches the same way). */
function stitchSegments(segments: RerouteSegment[]): number[] {
  const chain: number[] = [];
  for (const part of segments) {
    chain.push(...part.segment);
    if (!part.complete) break;
  }
  return chain;
}

const EMPTY_SEGMENT: RerouteSegment = { segment: [], complete: true };

export interface DissolveSubgraphResult {
  workflow: Workflow;
  /** Inner group id → promoted group id (last dissolved instance wins). */
  groupIdMap: Map<number, number>;
}

/**
 * Port of stock's unpack offset: the interior's bounds (nodes, reroutes, groups)
 * are centred on the placeholder, so promoted content lands where the placeholder was.
 */
function computeUnpackOffset(
  target: WorkflowSubgraphDefinition,
  innerReroutes: Iterable<RerouteRecord>,
  placeholder: WorkflowNode,
): [number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number, w: number, h: number) => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + w);
    maxY = Math.max(maxY, y + h);
  };
  for (const node of target.nodes ?? []) {
    include(node.pos?.[0] ?? 0, node.pos?.[1] ?? 0, node.size?.[0] ?? 0, node.size?.[1] ?? 0);
  }
  for (const reroute of innerReroutes) include(reroute.pos?.[0] ?? 0, reroute.pos?.[1] ?? 0, 0, 0);
  for (const group of target.groups ?? []) {
    include(group.bounding[0], group.bounding[1], group.bounding[2], group.bounding[3]);
  }
  if (!Number.isFinite(minX + minY + maxX + maxY)) {
    minX = minY = maxX = maxY = 0;
  }
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  return [
    (placeholder.pos?.[0] ?? 0) - centerX + (placeholder.size?.[0] ?? 0) / 2,
    (placeholder.pos?.[1] ?? 0) - centerY + (placeholder.size?.[1] ?? 0) / 2,
  ];
}

function cloneInnerNode(
  node: WorkflowNode,
  id: number,
  bypass: boolean,
  offset: [number, number],
): WorkflowNode {
  return {
    ...node,
    id,
    pos: [(node.pos?.[0] ?? 0) + offset[0], (node.pos?.[1] ?? 0) + offset[1]],
    // The old key points into the dissolved subgraph scope; the store's
    // hierarchical-key annotation pass assigns a fresh parent-scope key.
    itemKey: undefined,
    inputs: (node.inputs ?? []).map((input) => ({ ...input, link: null })),
    outputs: (node.outputs ?? []).map((output) => ({ ...output, links: [] })),
    properties: { ...(node.properties ?? {}) },
    mode: bypass ? 4 : (node.mode ?? 0),
  };
}

/** Recompute every node's inputs[].link / outputs[].links from the scope's links. */
function rebuildScopeNodeLinkRefs(nodes: WorkflowNode[], links: ScopeLink[]): WorkflowNode[] {
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number[]>();
  for (const link of links) {
    const id = getLinkId(link);
    incoming.set(`${getLinkTargetId(link)}:${getLinkTargetSlot(link)}`, id);
    const outKey = `${getLinkOriginId(link)}:${getLinkOriginSlot(link)}`;
    const list = outgoing.get(outKey) ?? [];
    list.push(id);
    outgoing.set(outKey, list);
  }
  return nodes.map((node) => ({
    ...node,
    inputs: (node.inputs ?? []).map((input, index) => ({
      ...input,
      link: incoming.get(`${node.id}:${index}`) ?? null,
    })),
    outputs: (node.outputs ?? []).map((output, index) => {
      const list = outgoing.get(`${node.id}:${index}`) ?? [];
      return { ...output, links: list.length > 0 ? list : null };
    }),
  }));
}

/**
 * Dissolve every placeholder instance of `subgraphId` in the given parent
 * scope: promote the definition's inner nodes (fresh IDs per instance),
 * convert inner links to the parent scope's format with fresh link IDs,
 * bridge boundary connections (parent link → placeholder slot → inner node,
 * and the reverse for outputs), bake promoted widget values into the promoted
 * nodes, and clone the definition's groups with fresh IDs.
 *
 * The definition itself is removed only when no placeholder of it remains in
 * any other scope. Returns null when the subgraph or its placeholders are not
 * found in the parent scope.
 */
export function dissolveSubgraph(
  workflow: Workflow,
  subgraphId: string,
  parentSubgraphId: string | null,
  nodeTypes: NodeTypes | null,
): DissolveSubgraphResult | null {
  const defs = workflow.definitions?.subgraphs ?? [];
  const target = defs.find((sg) => sg.id === subgraphId);
  if (!target) return null;
  const parentDef =
    parentSubgraphId == null ? null : defs.find((sg) => sg.id === parentSubgraphId);
  if (parentSubgraphId != null && !parentDef) return null;

  const parentNodes: WorkflowNode[] =
    parentSubgraphId == null ? (workflow.nodes ?? []) : (parentDef!.nodes ?? []);
  const parentLinks: ScopeLink[] =
    parentSubgraphId == null ? (workflow.links ?? []) : (parentDef!.links ?? []);
  const parentGroups: WorkflowGroup[] =
    parentSubgraphId == null ? (workflow.groups ?? []) : (parentDef!.groups ?? []);

  const placeholders = parentNodes.filter((n) => n.type === subgraphId);
  if (placeholders.length === 0) return null;
  const placeholderIds = new Set(placeholders.map((n) => n.id));

  const subgraphMap = new Map<string, WorkflowSubgraphDefinition>(
    defs.map((sg) => [sg.id, sg]),
  );

  let nextNodeId = maxNodeIdAcrossScopes(workflow) + 1;
  let nextLinkId =
    (parentSubgraphId == null
      ? Math.max(
          workflow.last_link_id ?? 0,
          ...(workflow.links ?? []).map((l) => l[0]),
          0,
        )
      : Math.max(0, ...(parentDef!.links ?? []).map((l) => l.id))) + 1;
  let nextGroupId = Math.max(0, ...parentGroups.map((g) => g.id)) + 1;

  const promotedNodes: WorkflowNode[] = [];
  const promotedGroups: WorkflowGroup[] = [];
  const groupIdMap = new Map<number, number>();
  const rawNewLinks: RawEndpointLink[] = [];

  // Native reroutes: the root keeps them in extra.reroutes / extra.linkExtensions
  // (its links are tuples); a subgraph scope keeps reroutes on the definition and
  // parentId on its link objects.
  const rootReroutes = Array.isArray(workflow.extra?.reroutes)
    ? (workflow.extra.reroutes as RerouteRecord[])
    : [];
  const defReroutes = (sg: WorkflowSubgraphDefinition): RerouteRecord[] => {
    const list = (sg as { reroutes?: unknown }).reroutes;
    return Array.isArray(list) ? (list as RerouteRecord[]) : [];
  };
  const parentReroutes = new Map<number, RerouteRecord>(
    (parentSubgraphId == null ? rootReroutes : defReroutes(parentDef!)).map((r) => [r.id, { ...r }]),
  );
  const rootLinkExtensions = new Map<number, number>();
  if (parentSubgraphId == null && Array.isArray(workflow.extra?.linkExtensions)) {
    for (const ext of workflow.extra.linkExtensions as Array<{ id: number; parentId?: number }>) {
      if (ext.parentId !== undefined) rootLinkExtensions.set(ext.id, ext.parentId);
    }
  }
  const linkParentId = (link: ScopeLink): number | undefined =>
    parentSubgraphId == null
      ? rootLinkExtensions.get(getLinkId(link))
      : (link as WorkflowSubgraphLink & { parentId?: number }).parentId;
  const innerReroutes = new Map<number, RerouteRecord>(defReroutes(target).map((r) => [r.id, r]));
  // Reroute ids are unique across the root and every subgraph, like node ids.
  let nextRerouteId =
    Math.max(0, ...rootReroutes.map((r) => r.id), ...defs.flatMap((sg) => defReroutes(sg).map((r) => r.id))) + 1;
  const promotedReroutes: RerouteRecord[] = [];

  interface InstanceData {
    inputSlotMap: Map<number, number>;
    outputSlotMap: Map<number, number>;
    /** def input slot → inner endpoints (remapped node ids) */
    inputTargets: Map<number, Array<{ nodeId: number; slot: number; type: string; chain: RerouteSegment }>>;
    /** def output slot → inner endpoints (remapped node ids) */
    outputSources: Map<number, Array<{ nodeId: number; slot: number; type: string; chain: RerouteSegment }>>;
    /** def output slot → boundary inputs wired straight through to it */
    passThroughs: Map<number, Array<{ inputSlot: number; chain: RerouteSegment }>>;
  }
  const instanceData = new Map<number, InstanceData>();

  for (const placeholder of placeholders) {
    const bypass = placeholder.mode === 4;
    const nodeIdMap = new Map<number, number>();
    const offset = computeUnpackOffset(target, innerReroutes.values(), placeholder);
    const clonesById = new Map<number, WorkflowNode>();

    for (const inner of target.nodes ?? []) {
      const mappedId = nextNodeId++;
      nodeIdMap.set(inner.id, mappedId);
      const clone = cloneInnerNode(inner, mappedId, bypass, offset);
      clonesById.set(mappedId, clone);
      promotedNodes.push(clone);
    }

    const rerouteIdMap = new Map<number, number>();
    for (const reroute of innerReroutes.values()) {
      const mintedId = nextRerouteId++;
      rerouteIdMap.set(reroute.id, mintedId);
      promotedReroutes.push({
        ...reroute,
        id: mintedId,
        pos: [(reroute.pos?.[0] ?? 0) + offset[0], (reroute.pos?.[1] ?? 0) + offset[1]],
        linkIds: [],
        parentId: undefined,
      });
    }
    const innerChain = (link: WorkflowSubgraphLink) =>
      walkRerouteSegment((link as WorkflowSubgraphLink & { parentId?: number }).parentId, (id) => {
        const emit = rerouteIdMap.get(id);
        return emit === undefined ? undefined : { emit, next: innerReroutes.get(id)?.parentId };
      });

    const inputSlotMap = buildSlotMap(placeholder.inputs ?? [], target.inputs ?? []);
    const outputSlotMap = buildOutputSlotMap(placeholder.outputs ?? [], target.outputs ?? []);
    const inputTargets: InstanceData['inputTargets'] = new Map();
    const outputSources: InstanceData['outputSources'] = new Map();
    const passThroughs: InstanceData['passThroughs'] = new Map();

    // A valid saved slot wins (same precedence as the queue validator); the
    // slot's linkIds only recover a missing, -1 or out-of-range slot.
    const slotOf = (slots: Array<{ linkIds?: number[] }> | undefined, link: WorkflowSubgraphLink, raw: number) => {
      if (raw >= 0 && raw < (slots ?? []).length) return raw;
      const claimed = (slots ?? []).findIndex((slot) => slot.linkIds?.includes(link.id));
      return claimed >= 0 ? claimed : raw;
    };
    for (const link of target.links ?? []) {
      const inputSlot = link.origin_id === -10 ? slotOf(target.inputs, link, link.origin_slot) : link.origin_slot;
      const outputSlot = link.target_id === -20 ? slotOf(target.outputs, link, link.target_slot) : link.target_slot;
      if (link.origin_id === -10 && link.target_id === -20) {
        const list = passThroughs.get(outputSlot) ?? [];
        list.push({ inputSlot, chain: innerChain(link) });
        passThroughs.set(outputSlot, list);
        continue;
      }
      if (link.origin_id === -10) {
        const mappedTarget = nodeIdMap.get(link.target_id);
        if (mappedTarget === undefined) continue;
        const list = inputTargets.get(inputSlot) ?? [];
        list.push({ nodeId: mappedTarget, slot: link.target_slot, type: link.type, chain: innerChain(link) });
        inputTargets.set(inputSlot, list);
        continue;
      }
      if (link.target_id === -20) {
        const mappedOrigin = nodeIdMap.get(link.origin_id);
        if (mappedOrigin === undefined) continue;
        const list = outputSources.get(outputSlot) ?? [];
        list.push({ nodeId: mappedOrigin, slot: link.origin_slot, type: link.type, chain: innerChain(link) });
        outputSources.set(outputSlot, list);
        continue;
      }
      const mappedOrigin = nodeIdMap.get(link.origin_id);
      const mappedTarget = nodeIdMap.get(link.target_id);
      if (mappedOrigin === undefined || mappedTarget === undefined) continue;
      rawNewLinks.push({
        origin_id: mappedOrigin,
        origin_slot: link.origin_slot,
        target_id: mappedTarget,
        target_slot: link.target_slot,
        type: link.type,
        chain: stitchSegments([innerChain(link)]),
      });
    }

    // Bake every widget-typed boundary value into the promoted nodes — including
    // values whose boundary inputs are absent from the placeholder's inputs[].
    const parentSlotByBoundarySlot = new Map<number, number>();
    for (const [parentSlot, boundarySlot] of inputSlotMap) {
      parentSlotByBoundarySlot.set(boundarySlot, parentSlot);
    }
    (target.inputs ?? []).forEach((boundaryInput, boundarySlot) => {
      const widgetIndex = getPlaceholderValueIndexForBoundarySlot(placeholder, target, boundarySlot, nodeTypes, subgraphMap);
      if (widgetIndex === null || !boundaryInput.name) return;
      const parentSlot = parentSlotByBoundarySlot.get(boundarySlot);
      const parentInput = parentSlot === undefined ? undefined : placeholder.inputs?.[parentSlot];
      if (parentInput?.link != null) return;
      const valueInput = parentInput ?? {
        name: boundaryInput.name,
        type: String(boundaryInput.type ?? ''),
        link: null,
        label: boundaryInput.label,
        localized_name: boundaryInput.localized_name,
      };
      const value = resolvePromotedInlineValue(placeholder, valueInput, widgetIndex);
      if (value === undefined) return;
      for (const endpoint of inputTargets.get(boundarySlot) ?? []) {
        applyPromotedValueToTarget(
          clonesById.get(endpoint.nodeId),
          endpoint.slot,
          parentInput?.widget?.name ?? boundaryInput.name,
          value,
          subgraphMap,
          nodeTypes,
        );
      }
    });

    for (const group of target.groups ?? []) {
      const mappedId = nextGroupId++;
      groupIdMap.set(group.id, mappedId);
      promotedGroups.push({
        ...group,
        id: mappedId,
        itemKey: undefined,
        bounding: [
          group.bounding[0] + offset[0],
          group.bounding[1] + offset[1],
          group.bounding[2],
          group.bounding[3],
        ],
      });
    }

    instanceData.set(placeholder.id, {
      inputSlotMap,
      outputSlotMap,
      inputTargets,
      outputSources,
      passThroughs,
    });
  }

  type Endpoint = { nodeId: number; slot: number; type: string; chain: RerouteSegment };
  // Stock reconnects a boundary input wired straight to a boundary output from the
  // outer source feeding the placeholder; the input side's own reroutes are dropped.
  const resolveSources = (
    originId: number,
    originSlot: number,
    type: string,
    seen: Set<string>,
  ): Endpoint[] => {
    const data = placeholderIds.has(originId) ? instanceData.get(originId) : null;
    if (!data) return [{ nodeId: originId, slot: originSlot, type, chain: EMPTY_SEGMENT }];
    const mappedSlot = data.outputSlotMap.get(originSlot);
    if (mappedSlot === undefined) return [];
    const sources = [...(data.outputSources.get(mappedSlot) ?? [])];
    for (const pass of data.passThroughs.get(mappedSlot) ?? []) {
      const key = `${originId}:${pass.inputSlot}`;
      if (seen.has(key)) continue;
      const parentSlot = [...data.inputSlotMap].find(([, boundary]) => boundary === pass.inputSlot)?.[0];
      const feeder =
        parentSlot === undefined
          ? undefined
          : parentLinks.find(
              (l) => getLinkTargetId(l) === originId && getLinkTargetSlot(l) === parentSlot,
            );
      if (!feeder) continue;
      const upstream = resolveSources(
        getLinkOriginId(feeder),
        getLinkOriginSlot(feeder),
        getLinkType(feeder),
        new Set(seen).add(key),
      );
      for (const source of upstream) {
        sources.push({
          ...source,
          chain: {
            segment: stitchSegments([pass.chain, source.chain]),
            complete: pass.chain.complete && source.chain.complete,
          },
        });
      }
    }
    return sources;
  };

  // Re-route parent links that touch a dissolved placeholder.
  const retainedLinks: ScopeLink[] = [];
  const removedLinkParents: number[] = [];
  for (const link of parentLinks) {
    const originId = getLinkOriginId(link);
    const targetId = getLinkTargetId(link);
    const originData = placeholderIds.has(originId) ? instanceData.get(originId) : null;
    const targetData = placeholderIds.has(targetId) ? instanceData.get(targetId) : null;

    if (!originData && !targetData) {
      retainedLinks.push(link);
      continue;
    }
    if (linkParentId(link) !== undefined) removedLinkParents.push(linkParentId(link)!);

    const sources = resolveSources(originId, getLinkOriginSlot(link), getLinkType(link), new Set());
    const targets = targetData
      ? (() => {
          const mappedSlot = targetData.inputSlotMap.get(getLinkTargetSlot(link));
          return mappedSlot === undefined
            ? []
            : (targetData.inputTargets.get(mappedSlot) ?? []);
        })()
      : [{ nodeId: targetId, slot: getLinkTargetSlot(link), type: getLinkType(link), chain: EMPTY_SEGMENT }];

    const external = walkRerouteSegment(linkParentId(link), (id) => {
      const reroute = parentReroutes.get(id);
      return reroute && { emit: id, next: reroute.parentId };
    });
    // Nearest the target first: the target-side inner run, the parent wire's own
    // reroutes, then the origin-side inner run.
    for (const source of sources) {
      for (const targetEnd of targets) {
        rawNewLinks.push({
          origin_id: source.nodeId,
          origin_slot: source.slot,
          target_id: targetEnd.nodeId,
          target_slot: targetEnd.slot,
          type: source.type,
          chain: stitchSegments([targetEnd.chain, external, source.chain]),
        });
      }
    }
  }

  const newLinkChains = new Map<number, number[]>();
  const finalLinks: ScopeLink[] = [
    ...retainedLinks,
    ...rawNewLinks.map((raw) => {
      const id = nextLinkId++;
      if (raw.chain.length > 0) newLinkChains.set(id, raw.chain);
      return makeScopeLink(
        id,
        raw.origin_id,
        raw.origin_slot,
        raw.target_id,
        raw.target_slot,
        raw.type,
        parentSubgraphId,
      );
    }),
  ];

  // Stitch each new link's chain (stock sets link.parentId, then each reroute's
  // parentId to the next hop), then rebuild reroute linkIds from the final links.
  const linkParents = new Map<number, number>();
  for (const link of retainedLinks) {
    const parent = linkParentId(link);
    if (parent !== undefined) linkParents.set(getLinkId(link), parent);
  }
  for (const reroute of promotedReroutes) parentReroutes.set(reroute.id, reroute);
  for (const [linkId, chain] of newLinkChains) {
    linkParents.set(linkId, chain[0]);
    chain.forEach((id, index) => {
      const reroute = parentReroutes.get(id);
      if (reroute) reroute.parentId = chain[index + 1];
    });
  }
  const linkIdsByReroute = new Map<number, number[]>();
  for (const [linkId, parent] of linkParents) {
    const visited = new Set<number>();
    for (let id: number | undefined = parent; id !== undefined && !visited.has(id); id = parentReroutes.get(id)?.parentId) {
      visited.add(id);
      linkIdsByReroute.set(id, [...(linkIdsByReroute.get(id) ?? []), linkId]);
    }
  }
  // A reroute left with no wire (its wire went through the dissolved placeholder) goes too.
  const orphaned = new Set<number>();
  for (const start of removedLinkParents) {
    const visited = new Set<number>();
    for (let id: number | undefined = start; id !== undefined && !visited.has(id); id = parentReroutes.get(id)?.parentId) {
      visited.add(id);
      if (!linkIdsByReroute.has(id) && !parentReroutes.get(id)?.floatingLinkIds?.length) orphaned.add(id);
    }
  }
  const nextReroutes: RerouteRecord[] = [...parentReroutes.values()]
    .filter((r) => !orphaned.has(r.id))
    .map((r) => ({ ...r, linkIds: linkIdsByReroute.get(r.id) ?? [] }));
  const touchesReroutes = nextReroutes.length > 0 || parentReroutes.size > 0;

  const nextParentNodes = rebuildScopeNodeLinkRefs(
    [...parentNodes.filter((n) => !placeholderIds.has(n.id)), ...promotedNodes],
    finalLinks,
  );
  const nextParentGroups = [...parentGroups, ...promotedGroups];

  // Drop the definition only when no other scope still references it.
  const stillReferenced =
    (parentSubgraphId != null &&
      (workflow.nodes ?? []).some((n) => n.type === subgraphId)) ||
    defs.some(
      (sg) =>
        sg.id !== subgraphId &&
        sg.id !== parentSubgraphId &&
        (sg.nodes ?? []).some((n) => n.type === subgraphId),
    ) ||
    // Nested placeholders just promoted into the parent scope keep their own
    // defs; a promoted placeholder of subgraphId itself (self-nesting) cannot
    // exist, so only sibling scopes matter — checked above.
    false;

  const nextDefs = defs
    .filter((sg) => stillReferenced || sg.id !== subgraphId)
    .map((sg) =>
      parentSubgraphId != null && sg.id === parentSubgraphId
        ? {
            ...sg,
            nodes: nextParentNodes,
            links: (touchesReroutes
              ? finalLinks.map((link) => {
                  const rest = { ...(link as WorkflowSubgraphLink & { parentId?: number }) };
                  delete rest.parentId;
                  const parentId = linkParents.get(rest.id);
                  return parentId === undefined ? rest : { ...rest, parentId };
                })
              : finalLinks) as WorkflowSubgraphLink[],
            groups: nextParentGroups,
            ...(touchesReroutes ? { reroutes: nextReroutes } : {}),
          }
        : sg,
    );

  const nextWorkflow: Workflow = {
    ...workflow,
    ...(parentSubgraphId == null
      ? {
          nodes: nextParentNodes,
          links: finalLinks as WorkflowLink[],
          groups: nextParentGroups,
          last_link_id: Math.max(workflow.last_link_id ?? 0, nextLinkId - 1),
          ...(touchesReroutes
            ? {
                extra: {
                  ...(workflow.extra ?? {}),
                  reroutes: nextReroutes,
                  linkExtensions: [...linkParents].map(([id, parentId]) => ({ id, parentId })),
                },
              }
            : {}),
        }
      : {}),
    last_node_id: Math.max(workflow.last_node_id ?? 0, nextNodeId - 1),
    definitions: {
      ...(workflow.definitions ?? {}),
      subgraphs: nextDefs,
    },
  };

  return { workflow: nextWorkflow, groupIdMap };
}
