import type { Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import { maxLinkIdAcrossScopes } from '@/utils/canonicalWorkflowOps';

type Entity = { id: number; parentId?: number };
type Reroute = Entity & { linkIds?: number[] };

/** Fields of a definition that `WorkflowSubgraphDefinition` does not declare. */
type FullDefinition = Omit<WorkflowSubgraphDefinition, 'definitions'> & {
  floatingLinks?: Entity[];
  reroutes?: Reroute[];
  extra?: {
    linkExtensions?: Entity[];
    linkPresentation?: Record<string, unknown>;
  };
  definitions?: { subgraphs?: FullDefinition[] };
};

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** Stock's `remapNumericIds`: a taken id is reissued, a free one is kept. */
function idAllocator(reserved: number[], counter: number) {
  const used = new Set(reserved);
  let last = reserved.reduce((max, id) => Math.max(max, id), counter);
  return {
    remap(items: Entity[]): Map<number, number> {
      const remapped = new Map<number, number>();
      for (const item of items) {
        if (used.has(item.id)) {
          let next = last + 1;
          while (used.has(next)) next += 1;
          remapped.set(item.id, next);
          item.id = next;
        }
        used.add(item.id);
        last = Math.max(last, item.id);
      }
      return remapped;
    },
    last: () => last,
  };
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
    ...((def.links ?? []) as Entity[]),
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

  const rootFloatingLinks = list<Entity>((workflow as { floatingLinks?: unknown }).floatingLinks);
  const linkIds = idAllocator(
    [
      ...(workflow.links ?? []).map((link) => link[0]),
      ...rootFloatingLinks.map((link) => link.id),
      ...existing.flatMap((def) => [...((def.links ?? []) as Entity[]), ...(def.floatingLinks ?? [])])
        .map((link) => link.id),
    ],
    maxLinkIdAcrossScopes(workflow),
  );
  const rerouteIds = idAllocator(
    [
      ...list<Entity>(workflow.extra?.reroutes),
      ...list<Entity>((workflow as { reroutes?: unknown }).reroutes),
      ...existing.flatMap((def) => def.reroutes ?? []),
    ].map((reroute) => reroute.id),
    0,
  );

  const dedupe = (def: FullDefinition): void => {
    const links = linkIds.remap([...((def.links ?? []) as Entity[]), ...(def.floatingLinks ?? [])]);
    if (links.size > 0) remapLinkReferences(def, links);
    const reroutes = rerouteIds.remap(def.reroutes ?? []);
    if (reroutes.size > 0) remapRerouteReferences(def, reroutes);
    def.definitions?.subgraphs?.forEach(dedupe);
  };
  const clones = structuredClone(definitions) as FullDefinition[];
  clones.forEach(dedupe);

  return { definitions: clones as WorkflowSubgraphDefinition[], lastLinkId: linkIds.last() };
}
