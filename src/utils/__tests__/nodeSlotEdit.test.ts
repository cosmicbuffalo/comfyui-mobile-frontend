import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { resolveScopeForHierarchicalKey } from '../canonicalWorkflowOps';
import { applyNodeSlotEdit } from '../nodeSlotEdit';

// 1 ─out0─▶ 2.in0 ; 1 ─out0─▶ 2.in2 ; 2.out1 ─▶ 3.in0
function graph(): Workflow {
  const n = (id: number, inputs: WorkflowNode['inputs'], outputs: WorkflowNode['outputs']) =>
    ({ id, type: 'T', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs, outputs, properties: {} }) as WorkflowNode;
  return {
    nodes: [
      n(1, [], [{ name: 'out', type: 'IMAGE', links: [10, 11] }]),
      n(2, [
        { name: 'a', type: 'IMAGE', link: 10 },
        { name: 'b', type: 'IMAGE', link: null },
        { name: 'c', type: 'IMAGE', link: 11 },
      ], [
        { name: 'x', type: 'INT', links: null },
        { name: 'y', type: 'INT', links: [12] },
      ]),
      n(3, [{ name: 'in', type: 'INT', link: 12 }], []),
    ],
    links: [[10, 1, 0, 2, 0, 'IMAGE'], [11, 1, 0, 2, 2, 'IMAGE'], [12, 2, 1, 3, 0, 'INT']],
    groups: [], config: {}, version: 0.4, last_node_id: 3, last_link_id: 12,
  } as unknown as Workflow;
}

const at = (w: Workflow, id: number) => w.nodes.find((n) => n.id === id)!;
const edit = (w: Workflow, ...rest: Parameters<typeof applyNodeSlotEdit> extends [unknown, unknown, unknown, ...infer R] ? R : never) =>
  applyNodeSlotEdit(w, resolveScopeForHierarchicalKey(w, 'root/node:2'), 2, ...rest);

describe('applyNodeSlotEdit', () => {
  it('drops a removed input\'s link at both ends and moves later links down', () => {
    const w = graph();
    const [a, , c] = at(w, 2).inputs;
    const next = edit(w, { slots: [a, c], from: [0, 2] });
    expect(at(next, 2).inputs.map((i) => [i.name, i.link])).toEqual([['a', 10], ['c', 11]]);
    expect(next.links).toEqual([[10, 1, 0, 2, 0, 'IMAGE'], [11, 1, 0, 2, 1, 'IMAGE'], [12, 2, 1, 3, 0, 'INT']]);
    // Removing the connected first input instead.
    const dropped = edit(w, { slots: [at(w, 2).inputs[1], c], from: [1, 2] });
    expect(dropped.links.map((l) => l[0])).toEqual([11, 12]);
    expect(at(dropped, 1).outputs[0].links).toEqual([11]);
    expect(dropped.links[0]).toEqual([11, 1, 0, 2, 1, 'IMAGE']);
  });

  it('drops a removed output\'s links and clears the inputs they fed', () => {
    const w = graph();
    const next = edit(w, undefined, { slots: [at(w, 2).outputs[0]], from: [0] });
    expect(next.links.map((l) => l[0])).toEqual([10, 11]);
    expect(at(next, 3).inputs[0].link).toBeNull();
  });

  it('moves an output\'s links with it and starts new slots unconnected', () => {
    const w = graph();
    const [x, y] = at(w, 2).outputs;
    const next = edit(w, undefined, { slots: [y, { name: 'z', type: 'INT', links: [99] }, x], from: [1, null, 0] });
    expect(at(next, 2).outputs.map((o) => [o.name, o.links])).toEqual([['y', [12]], ['z', null], ['x', null]]);
    expect(next.links[2]).toEqual([12, 2, 0, 3, 0, 'INT']);
  });

  it('disconnects a link without touching the slots', () => {
    const next = edit(graph(), undefined, undefined, [12]);
    expect(at(next, 2).outputs[1].links).toEqual([]);
    expect(at(next, 3).inputs[0].link).toBeNull();
    expect(next.links.map((l) => l[0])).toEqual([10, 11]);
  });

  it('edits a node inside a subgraph, links and definition slots included', () => {
    const root = graph();
    const inner = { ...at(root, 2), inputs: [{ name: 'a', type: 'IMAGE', link: 5 }, { name: 'b', type: 'IMAGE', link: 6 }] };
    const w = {
      ...root,
      definitions: { subgraphs: [{
        id: 'sg', nodes: [inner], inputs: [{ name: 'img', linkIds: [5] }], outputs: [],
        links: [{ id: 5, origin_id: -10, origin_slot: 0, target_id: 2, target_slot: 0, type: 'IMAGE' }, { id: 6, origin_id: -10, origin_slot: 0, target_id: 2, target_slot: 1, type: 'IMAGE' }],
      }] },
    } as unknown as Workflow;
    const next = applyNodeSlotEdit(w, resolveScopeForHierarchicalKey(w, 'root/subgraph:sg/node:2'), 2, { slots: [inner.inputs[1]], from: [1] });
    const sg = next.definitions!.subgraphs![0];
    expect(sg.links).toEqual([{ id: 6, origin_id: -10, origin_slot: 0, target_id: 2, target_slot: 0, type: 'IMAGE' }]);
    expect((sg.inputs as Array<{ linkIds: number[] }>)[0].linkIds).toEqual([]);
    expect(next.links).toBe(root.links);
  });
});
