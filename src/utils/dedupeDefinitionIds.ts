import type { Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import { createIdAllocator, createLinkIdAllocator } from '@/utils/idAllocation';

type Entity = { id: number; parentId?: number };
type Reroute = Entity & { linkIds?: number[] };

/** Fields of a definition that `WorkflowSubgraphDefinition` does not declare. */
type FullDefinition = Omit<WorkflowSubgraphDefinition, 'definitions'> & {
  reroutes?: Reroute[];
  extra?: {
    linkExtensions?: Entity[];
    linkPresentation?: Record<string, unknown>;
  };
  definitions?: { subgraphs?: FullDefinition[] };
};

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** Stock's `remapNumericIds`: a taken id is reissued, a free one is kept. */
function remapNumericIds(items: Entity[], ids: ReturnType<typeof createIdAllocator>) {
  const remapped = new Map<number, number>();
  for (const item of items) {
    if (ids.reserve(item.id)) continue;
    const next = ids.mint();
    remapped.set(item.id, next);
    item.id = next;
  }
  return remapped;
}

/** Stock's `remapLinkReferences` (linkDeduplication.ts). */
function remapLinkReferences(def: FullDefinition, remapped: Map<number, number>): void {
  const remap = (id: number) => remapped.get(id) ?? id;
  const nodes = def.nodes ?? [];

  for (const input of nodes.flatMap((node) => node.inputs ?? [])) {
    if (input.link != null) input.link = remap(input.link);
  }

  const linkIdLists = [
    ...nodes.flatMap((node) => (node.outputs ?? []).map((output) => output.links)),
    ...(def.inputs ?? []).map((slot) => slot.linkIds),
    ...(def.outputs ?? []).map((slot) => slot.linkIds),
    ...(def.reroutes ?? []).map((reroute) => reroute.linkIds),
  ];
  for (const ids of linkIdLists) {
    if (ids) ids.splice(0, ids.length, ...new Set(ids.map(remap)));
  }

  for (const extension of def.extra?.linkExtensions ?? []) {
    extension.id = remap(extension.id);
  }

  const presentation = def.extra?.linkPresentation;
  if (!presentation) return;
  // Rebuilt, not moved key by key: a new id can be another entry's old one.
  def.extra!.linkPresentation = Object.fromEntries(
    Object.entries(presentation).map(([key, value]) => [String(remap(Number(key))), value]),
  );
}

/** Stock's `patchRerouteReferences`, plus the parents kept in `extra`. */
function remapRerouteReferences(def: FullDefinition, remapped: Map<number, number>): void {
  for (const item of [
    ...(def.reroutes ?? []),
    ...(def.links ?? []),
    ...(def.floatingLinks ?? []),
    ...(def.extra?.linkExtensions ?? []),
  ]) {
    if (item.parentId !== undefined) item.parentId = remapped.get(item.parentId) ?? item.parentId;
  }
}

/**
 * Give definitions about to be added to `workflow` link and reroute ids nothing
 * else in it holds, as stock's `createSubgraphs` does for pasted ones. The
 * returned `lastLinkId` is the workflow's new link counter.
 */
export function dedupeDefinitionIds(
  workflow: Workflow,
  definitions: WorkflowSubgraphDefinition[],
): { definitions: WorkflowSubgraphDefinition[]; lastLinkId: number } {
  const existing: FullDefinition[] = [];
  const collect = (defs: FullDefinition[] | undefined) => {
    for (const def of defs ?? []) {
      existing.push(def);
      collect(def.definitions?.subgraphs);
    }
  };
  collect(workflow.definitions?.subgraphs as FullDefinition[] | undefined);

  const linkIds = createLinkIdAllocator(workflow);
  const rerouteIds = createIdAllocator(workflow.state?.lastRerouteId);
  for (const reroute of [
    ...list<Entity>(workflow.extra?.reroutes),
    ...list<Entity>((workflow as { reroutes?: unknown }).reroutes),
    ...existing.flatMap((def) => def.reroutes ?? []),
  ]) rerouteIds.reserve(reroute.id);

  const dedupe = (def: FullDefinition): void => {
    const links = remapNumericIds([...(def.links ?? []), ...(def.floatingLinks ?? [])], linkIds);
    if (links.size > 0) remapLinkReferences(def, links);
    const reroutes = remapNumericIds(def.reroutes ?? [], rerouteIds);
    if (reroutes.size > 0) remapRerouteReferences(def, reroutes);
    def.definitions?.subgraphs?.forEach(dedupe);
  };
  const clones = structuredClone(definitions) as FullDefinition[];
  clones.forEach(dedupe);

  return { definitions: clones as WorkflowSubgraphDefinition[], lastLinkId: linkIds.last };
}
