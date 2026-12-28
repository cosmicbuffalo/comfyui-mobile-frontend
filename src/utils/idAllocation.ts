import type { Workflow, WorkflowSubgraphDefinition } from '@/api/types';

/** Stock's sequential mint and findNextAvailableId (litegraph/idAllocation.ts). */
export function createIdAllocator(counter = 0) {
  const used = new Set<number>();
  let last = counter;
  return {
    get last() { return last; },
    /** Keep a free ID and advance the counter as stock's observeLinkId does. */
    reserve(id: number): boolean {
      if (used.has(id)) return false;
      used.add(id);
      if (Number.isSafeInteger(id) && id >= 0 && id > last) last = id;
      return true;
    },
    mint(): number {
      let id = last + 1;
      if (!Number.isSafeInteger(id) || id <= 0) id = 1;
      while (used.has(id)) id = id === Number.MAX_SAFE_INTEGER ? 1 : id + 1;
      used.add(id);
      last = id;
      return id;
    },
  };
}

/** One reservation set for the entire file, including unfinished connections. */
export function createLinkIdAllocator(workflow: Workflow) {
  const ids = createIdAllocator(Math.max(workflow.last_link_id ?? 0, workflow.state?.lastLinkId ?? 0));
  const visit = (graph: Workflow | WorkflowSubgraphDefinition) => {
    for (const link of graph.links ?? []) ids.reserve(Array.isArray(link) ? link[0] : link.id);
    for (const link of graph.floatingLinks ?? []) ids.reserve(link.id);
    for (const def of graph.definitions?.subgraphs ?? []) {
      // Repaired files can still name a boundary link missing from the table.
      for (const slot of [...(def.inputs ?? []), ...(def.outputs ?? [])]) {
        for (const id of slot.linkIds ?? []) ids.reserve(id);
      }
      visit(def);
    }
  };
  visit(workflow);
  return ids;
}
