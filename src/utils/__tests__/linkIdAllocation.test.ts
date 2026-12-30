import { describe, expect, it } from 'vitest';
import type { Workflow } from '@/api/types';
import { resolveCurrentScope } from '@/utils/canonicalWorkflowOps';
import { createSubgraphFromSelection } from '@/utils/createSubgraphFromSelection';
import { dissolveSubgraph } from '@/utils/dissolveSubgraph';
import { moveNodesIntoSubgraph } from '@/utils/moveIntoSubgraph';
import { popNodeOutOfSubgraph } from '@/utils/popNodeOutOfSubgraph';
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
  it.each(['root', 'nested'])('reserves %s floating links even with a stale counter', (where) => {
    const workflow = makeWorkflow({ root: 2, first: 3, second: 4, counter: 8 });
    const owner = where === 'root' ? workflow : workflow.definitions!.subgraphs![0];
    Object.assign(owner, { floatingLinks: [
      { id: 9, origin_id: 1, origin_slot: 0, target_id: -1, target_slot: -1, type: 'INT' },
    ] });
    expect(rootScope(workflow).linkIds.mint()).toBe(10);
    expect(subgraphScope(workflow, 'b').linkIds.mint()).toBe(10);
    expect(validateAndNormalizeWorkflow(workflow).last_link_id).toBe(9);
  });

  it('wraps in the middle of a batch and skips occupied ids in other scopes', () => {
    const workflow = makeWorkflow({ root: 1, first: 2, second: 4, counter: Number.MAX_SAFE_INTEGER - 1 });
    const { linkIds } = subgraphScope(workflow, 'a');
    expect([linkIds.mint(), linkIds.mint(), linkIds.mint()]).toEqual([Number.MAX_SAFE_INTEGER, 3, 5]);
  });

  it('mints above the ids of the root and of every other definition', () => {
    const workflow = makeWorkflow({ root: 9, first: 3, second: 14, counter: 9 });

    expect(rootScope(workflow).linkIds.last).toBe(14);
    expect(subgraphScope(workflow, 'a').linkIds.last).toBe(14);
  });

  it('mints above the root counter inside a definition', () => {
    const workflow = makeWorkflow({ root: 2, first: 3, second: 4, counter: 20 });

    expect(subgraphScope(workflow, 'a').linkIds.last).toBe(20);
  });

  it('advances the root counter for a link added inside a definition, so its id is not reissued', () => {
    const workflow = makeWorkflow({ root: 9, first: 3, second: 4, counter: 9 });
    const scope = subgraphScope(workflow, 'a');
    const added = { id: scope.linkIds.mint(), origin_id: 1, origin_slot: 0, target_id: 3, target_slot: 0, type: 'INT' };

    const patched = scope.applyPatch(workflow, { links: [...(scope.links as typeof added[]), added] });
    expect(patched.last_link_id).toBe(10);

    const removed = subgraphScope(patched, 'a').applyPatch(patched, { links: [] });
    expect(removed.last_link_id).toBe(10);
    expect(rootScope(removed).linkIds.last).toBe(10);
  });

  // Stock 1.63.0 mints links of an agent-document graph from a random range
  // above 2^41 and leaves the counter behind.
  it('loads ids from stock\'s disjoint range without reusing one', () => {
    const big = 2 ** 51 + 12345;
    const loaded = validateAndNormalizeWorkflow(makeWorkflow({ root: 2, first: big, second: 4, counter: 4 }));

    expect(loaded.last_link_id).toBe(big);
    expect(rootScope(loaded).linkIds.last).toBe(big);
    expect(subgraphScope(loaded, 'b').linkIds.last).toBe(big);
    expect(Number.isSafeInteger(big + 1)).toBe(true);
  });
});

// Root links 1..5 and another definition's interior links 6..8 are taken, so any
// operation numbering from one scope alone would collide.
describe('link ids written by subgraph edits', () => {
  const slot = (name: string, link: number | null) => ({ name, type: 'INT', link });
  const node = (id: number, input: number | null, outputs: number[]) => ({
    id,
    type: 'Any',
    pos: [id * 200, 0],
    size: [100, 50],
    flags: {},
    order: id,
    mode: 0,
    inputs: [slot('in', input)],
    outputs: [{ name: 'out', type: 'INT', links: outputs }],
    properties: {},
    widgets_values: [],
  });
  const link = (id: number, origin_id: number, target_id: number) =>
    ({ id, origin_id, origin_slot: 0, target_id, target_slot: 0, type: 'INT' });

  // Root: 1 -> 2 -> 3 -> 4. Definition "a": input -> 11 -> 12 -> output.
  const workflow = () => ({
    last_node_id: 20,
    last_link_id: 8,
    nodes: [
      node(1, null, [1]),
      node(2, 1, [2]),
      node(3, 2, [3]),
      node(4, 3, []),
      { ...node(5, null, []), type: 'a' },
    ],
    links: [[1, 1, 0, 2, 0, 'INT'], [2, 2, 0, 3, 0, 'INT'], [3, 3, 0, 4, 0, 'INT']],
    groups: [],
    config: {},
    version: 0.4,
    definitions: {
      subgraphs: [
        {
          id: 'a',
          name: 'A',
          inputs: [{ name: 'in', type: 'INT', linkIds: [6] }],
          outputs: [{ name: 'out', type: 'INT', linkIds: [8] }],
          nodes: [node(11, 6, [7]), node(12, 7, [8])],
          links: [link(6, -10, 11), link(7, 11, 12), link(8, 12, -20)],
        },
      ],
    },
  }) as unknown as Workflow;

  const expectUniqueAndCounted = (result: Workflow) => {
    const ids = [
      ...result.links.map((l) => l[0]),
      ...(result.definitions?.subgraphs ?? []).flatMap((sg) => (sg.links ?? []).map((l) => l.id)),
    ];
    expect(ids).toEqual([...new Set(ids)]);
    expect(result.last_link_id).toBeGreaterThanOrEqual(Math.max(...ids));
  };

  it('wraps node ids across scopes when grouping, moving and dissolving', () => {
    const file = workflow();
    file.last_node_id = 2 ** 40 - 1;
    expect(createSubgraphFromSelection(file, null, { nodeIds: [2, 3], groupIds: [] }, 'B')!.placeholderNodeId).toBe(6);
    expect(moveNodesIntoSubgraph(file, null, 5, [2, 3])!.movedInnerNodeIds).toEqual([6, 7]);
    const result = dissolveSubgraph(file, 'a', null, null)!.workflow;
    expect(result.nodes.map(n => n.id)).toContain(7);
  });

  it('creating a subgraph from a selection', () => {
    const result = createSubgraphFromSelection(workflow(), null, { nodeIds: [2, 3], groupIds: [] }, 'B');

    expectUniqueAndCounted(result!.workflow);
  });

  it('moving nodes into a subgraph', () => {
    const result = moveNodesIntoSubgraph(workflow(), null, 5, [2, 3]);

    expectUniqueAndCounted(result!.workflow);
  });

  it('popping a node out of a subgraph', () => {
    const start = workflow();
    // With no output link, the node is a sink and can leave the definition.
    const definition = start.definitions!.subgraphs![0];
    definition.links = definition.links!.filter((l) => l.id !== 8);
    definition.outputs![0].linkIds = [];
    start.definitions!.subgraphs!.push({ id: 'b', nodes: [], links: [8, 9, 10].map((id) => link(id, -10, 30 + id)) });
    const result = popNodeOutOfSubgraph(start, 'a', 12);

    expectUniqueAndCounted(result!.workflow);
  });

  it('dissolving a subgraph', () => {
    const start = workflow();
    // The dissolved links move to the root, past another definition's ids.
    start.links = [];
    start.definitions!.subgraphs!.push({ id: 'b', nodes: [], links: [link(1, -10, 30), link(9, 30, -20)] });
    start.last_link_id = 8;
    const result = dissolveSubgraph(start, 'a', null, null);

    expectUniqueAndCounted(result!.workflow);
  });
});
