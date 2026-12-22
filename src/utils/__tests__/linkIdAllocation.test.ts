import { describe, expect, it } from 'vitest';
import type { Workflow } from '@/api/types';
import { resolveCurrentScope } from '@/utils/canonicalWorkflowOps';
import { validateAndNormalizeWorkflow } from '@/utils/workflowValidator';

// Stock mints every link id from one counter held by the root graph, skipping
// ids live anywhere in the file.
function makeWorkflow(ids: { root: number; first: number; second: number; counter: number }): Workflow {
  const definition = (id: string, linkId: number) => ({
    id,
    nodes: [],
    links: [{ id: linkId, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: 'INT' }],
  });
  return {
    last_node_id: 2,
    last_link_id: ids.counter,
    nodes: [],
    links: [[ids.root, 1, 0, 2, 0, 'INT']],
    groups: [],
    config: {},
    version: 0.4,
    definitions: { subgraphs: [definition('a', ids.first), definition('b', ids.second)] },
  } as unknown as Workflow;
}

const rootScope = (workflow: Workflow) => resolveCurrentScope([{ type: 'root' }], workflow);
const subgraphScope = (workflow: Workflow, id: string) =>
  resolveCurrentScope([{ type: 'root' }, { type: 'subgraph', id, placeholderNodeId: 1 }], workflow);

describe('link id allocation across scopes', () => {
  it('mints above the ids of the root and of every other definition', () => {
    const workflow = makeWorkflow({ root: 9, first: 3, second: 14, counter: 9 });

    expect(rootScope(workflow).linkIdBase).toBe(14);
    expect(subgraphScope(workflow, 'a').linkIdBase).toBe(14);
  });

  it('mints above the root counter inside a definition', () => {
    const workflow = makeWorkflow({ root: 2, first: 3, second: 4, counter: 20 });

    expect(subgraphScope(workflow, 'a').linkIdBase).toBe(20);
  });

  it('advances the root counter for a link added inside a definition, so its id is not reissued', () => {
    const workflow = makeWorkflow({ root: 9, first: 3, second: 4, counter: 9 });
    const scope = subgraphScope(workflow, 'a');
    const added = { id: scope.linkIdBase + 1, origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0, type: 'INT' };

    const patched = scope.applyPatch(workflow, { links: [...(scope.links as typeof added[]), added] });
    expect(patched.last_link_id).toBe(10);

    const removed = subgraphScope(patched, 'a').applyPatch(patched, { links: [] });
    expect(removed.last_link_id).toBe(10);
    expect(rootScope(removed).linkIdBase).toBe(10);
  });

  // Stock 1.63.0 mints links of an agent-document graph from a random range
  // above 2^41 and leaves the counter behind.
  it('loads ids from stock\'s disjoint range without reusing one', () => {
    const big = 2 ** 51 + 12345;
    const loaded = validateAndNormalizeWorkflow(makeWorkflow({ root: 2, first: big, second: 4, counter: 4 }));

    expect(loaded.last_link_id).toBe(big);
    expect(rootScope(loaded).linkIdBase).toBe(big);
    expect(subgraphScope(loaded, 'b').linkIdBase).toBe(big);
    expect(Number.isSafeInteger(big + 1)).toBe(true);
  });
});
