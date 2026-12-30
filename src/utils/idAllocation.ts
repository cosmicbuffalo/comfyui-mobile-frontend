import type { Workflow, WorkflowSubgraphDefinition } from '@/api/types';

/** Stock's sequential mint and findNextAvailableId (litegraph/idAllocation.ts). */
export function createIdAllocator(counter = 0, max = Number.MAX_SAFE_INTEGER, used = new Set<number>()) {
  let last = counter;
  const observe = (id: number) => {
    if (Number.isSafeInteger(id) && id >= 0 && id <= max && id > last) last = id;
  };
  return {
    observe,
    get last() { return last; },
    /** Keep a free ID and advance the counter as stock's observeLinkId does. */
    reserve(id: number): boolean {
      if (used.has(id)) return false;
      used.add(id);
      observe(id);
      return true;
    },
    mint(): number {
      let id = last + 1;
      if (!Number.isSafeInteger(id) || id <= 0 || id > max) id = 1;
      while (used.has(id)) id = id === max ? 1 : id + 1;
      used.add(id);
      last = id;
      return id;
    },
  };
}

/** Stock reserves ids from 2 ** 40 upwards for its in-app agent. */
export const MAX_NODE_ID = 2 ** 40 - 1;

type NodeScope = Pick<Workflow, 'nodes' | 'definitions'>;

export function createNodeIdAllocator(workflow: NodeScope & { last_node_id?: number }) {
  const ids = createIdAllocator(0, MAX_NODE_ID);
  ids.observe(workflow.last_node_id ?? 0);
  const visit = (graph: NodeScope) => {
    for (const node of graph.nodes ?? []) ids.reserve(node.id);
    for (const def of graph.definitions?.subgraphs ?? []) visit(def);
  };
  visit(workflow);
  return ids;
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
