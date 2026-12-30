import { describe, expect, it } from 'vitest';
import type { Workflow } from '@/api/types';
import { dedupeDefinitionIds } from '@/utils/dedupeDefinitionIds';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { applyClipboardPaste, buildMultiNodeClipboardPayload } from '@/utils/workflowClipboard';
import { findIntegrityProblems, summarizeProblems } from './helpers/linkIntegrity';

// A pasted or forked definition is a new type whose interior ids came from the
// source. Stock reissues the ones already taken and keeps the rest.

const node = (id: number, type: string, input: number | null, outputs: number[]) => ({
  id,
  type,
  itemKey: `node-${id}`,
  pos: [id * 100, 0],
  size: [100, 50],
  flags: {},
  order: id,
  mode: 0,
  inputs: [{ name: 'in', type: 'INT', link: input }],
  outputs: [{ name: 'out', type: 'INT', links: outputs }],
  properties: {},
  widgets_values: [],
});
const link = (id: number, origin_id: number, target_id: number, parentId?: number) =>
  ({ id, origin_id, origin_slot: 0, target_id, target_slot: 0, type: 'INT', ...(parentId ? { parentId } : {}) });

const definition = () => ({
  id: 'a',
  name: 'A',
  inputs: [{ name: 'in', type: 'INT', linkIds: [1] }],
  outputs: [{ name: 'out', type: 'INT', linkIds: [30] }],
  nodes: [node(11, 'Any', 1, [2]), node(12, 'Any', 2, [30])],
  links: [link(1, -10, 11, 2), link(2, 11, 12), link(30, 12, -20)],
  floatingLinks: [{ id: 3, origin_id: 12, origin_slot: 0, target_id: -1, target_slot: -1, type: 'INT', parentId: 1 }],
  reroutes: [
    { id: 1, pos: [0, 0], linkIds: [] },
    { id: 2, parentId: 1, pos: [0, 0], linkIds: [1] },
  ],
  extra: { linkExtensions: [{ id: 2, parentId: 2 }], linkPresentation: { '2': { hidden: true } } },
});

const file = (extra: Partial<Record<string, unknown>> = {}) => ({
  last_node_id: 20,
  last_link_id: 3,
  nodes: [node(1, 'Any', null, [1]), node(2, 'Any', 1, [2]), node(3, 'Any', 2, []), node(5, 'a', null, [])],
  links: [[1, 1, 0, 2, 0, 'INT'], [2, 2, 0, 3, 0, 'INT']],
  groups: [],
  config: {},
  version: 0.4,
  extra: { reroutes: [{ id: 1, pos: [0, 0], linkIds: [2] }], linkExtensions: [{ id: 2, parentId: 1 }] },
  definitions: { subgraphs: [definition()] },
  ...extra,
}) as unknown as Workflow;

type Definition = ReturnType<typeof definition>;

function expectReissued(result: Workflow, cloneId: string) {
  const definitions = result.definitions!.subgraphs as unknown as Definition[];
  const clone = definitions.find((def) => def.id === cloneId)!;

  const ids = (def: Definition) => [...def.links, ...(def.floatingLinks ?? [])].map((l) => l.id);
  const others = definitions.filter((def) => def !== clone);
  const takenLinkIds = [...result.links.map((l) => l[0]), ...others.flatMap(ids)];
  expect(new Set(ids(clone)).size).toBe(ids(clone).length);
  expect(ids(clone).filter((id) => takenLinkIds.includes(id))).toEqual([]);
  expect(result.last_link_id).toBeGreaterThanOrEqual(Math.max(...takenLinkIds, ...ids(clone)));

  const rootReroutes = (result.extra!.reroutes as Array<{ id: number }>).map((r) => r.id);
  const takenRerouteIds = [...rootReroutes, ...others.flatMap((def) => (def.reroutes ?? []).map((r) => r.id))];
  expect(clone.reroutes.filter((r) => takenRerouteIds.includes(r.id))).toEqual([]);

  const problems = findIntegrityProblems(result).filter((p) => p.scope === clone.name);
  expect(summarizeProblems(problems)).toBe('none');

  const [first, second, last] = clone.links;
  expect(clone.inputs[0].linkIds).toEqual([first.id]);
  expect(clone.outputs[0].linkIds).toEqual([last.id]);
  const [outer, inner] = clone.reroutes;
  expect(inner.parentId).toBe(outer.id);
  expect(inner.linkIds).toEqual([first.id]);
  expect(first.parentId).toBe(inner.id);
  expect(clone.floatingLinks[0].parentId).toBe(outer.id);
  expect(clone.floatingLinks[0].origin_id).toBe(clone.nodes[1].id);
  expect(clone.extra.linkExtensions).toEqual([{ id: second.id, parentId: inner.id }]);
  expect(Object.keys(clone.extra.linkPresentation)).toEqual([String(second.id)]);
  return clone;
}

describe('ids of a cloned subgraph definition', () => {
  it('wraps to the first free safe id when the counter reaches the limit', () => {
    const target = file({ last_link_id: Number.MAX_SAFE_INTEGER, definitions: { subgraphs: [] } });
    const result = dedupeDefinitionIds(target, [{ id: 'b', nodes: [], links: [link(1, 1, 2)] }]);
    expect(result.definitions[0].links[0].id).toBe(3);
    expect(result.lastLinkId).toBe(3);
  });

  it('reserves each replacement after wrapping, including floating links and reroutes', () => {
    const target = file({ last_link_id: Number.MAX_SAFE_INTEGER, state: { lastRerouteId: Number.MAX_SAFE_INTEGER } });
    const { definitions: [copy] } = dedupeDefinitionIds(target, file().definitions!.subgraphs!);
    expect(copy.links.map(link => link.id)).toEqual([4, 5, 6]);
    expect(copy.floatingLinks?.[0].id).toBe(7);
    expect(copy.links[0].parentId).toBe(4);
    expect(copy.floatingLinks?.[0].parentId).toBe(3);
    expect(copy.inputs?.[0].linkIds).toEqual([4]);
    expect(copy.outputs?.[0].linkIds).toEqual([6]);
  });

  it('wraps mid-paste without reusing a root or interior id', () => {
    const payload = buildMultiNodeClipboardPayload(file(), null, [5])!;
    const target = file({ last_node_id: 2 ** 40 - 2 });
    target.definitions!.subgraphs![0].id = 'b';
    target.definitions!.subgraphs![0].nodes[0].id = 4;
    const result = applyClipboardPaste(target, payload, null)!.workflow;
    expect(result.nodes.at(-1)!.id).toBe(2 ** 40 - 1);
    expect(result.definitions!.subgraphs![1].nodes.map(n => n.id)).toEqual([6, 7]);
  });

  it('reissues the taken ones on paste into a workflow that lacks it', () => {
    const payload = buildMultiNodeClipboardPayload(file(), null, [5])!;
    const target = file({
      definitions: { subgraphs: [] },
      nodes: file().nodes.filter((n) => n.id !== 5),
    });

    const result = applyClipboardPaste(target, payload, null)!.workflow;
    const clone = expectReissued(result, result.definitions!.subgraphs![0].id);

    // Links 1 and 2 are taken by the root; 3 and 30 are free and stay.
    expect(clone.floatingLinks[0].id).toBe(3);
    expect(clone.links[2].id).toBe(30);
  });

  it('reissues all of them on fork, since the source keeps its own', () => {
    useWorkflowStore.setState({ workflow: file(), scopeStack: [{ type: 'root' }], nodeTypes: null });
    const newId = useWorkflowStore.getState().forkSubgraphType('a', [5], 'B')!;

    const result = useWorkflowStore.getState().workflow!;
    const clone = expectReissued(result, newId);
    expect(clone.links.map((l) => l.id)).not.toContain(30);
    expect(result.definitions!.subgraphs![0].links).toEqual(definition().links);
  });
});
