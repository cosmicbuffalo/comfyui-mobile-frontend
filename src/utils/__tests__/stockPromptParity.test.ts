import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { dedupeSubgraphNodeIds } from '../dedupeSubgraphNodeIds';

type Prompt = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

const def = (name: string, required: Record<string, unknown>, output: string[] = []) => ({
  name, display_name: name, category: 'test', description: '', output_node: !output.length,
  input: { required }, input_order: { required: Object.keys(required) },
  output, output_name: output, output_is_list: output.map(() => false),
});

const node = (id: number, type: string, opts: Partial<WorkflowNode> = {}) => ({
  id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts,
}) as WorkflowNode;

const workflow = (nodes: WorkflowNode[], opts: Record<string, unknown> = {}) => ({
  nodes, links: [], groups: [], config: {}, version: 0.4, last_node_id: 0, last_link_id: 0, ...opts,
}) as unknown as Workflow;

const nodeTypes = {
  Source: def('Source', { text: ['STRING', {}] }, ['STRING']),
  Sink: def('Sink', { text: ['STRING', { forceInput: true }] }),
  SaveGLB: def('SaveGLB', { mesh: ['MESH', {}], filename_prefix: ['STRING', { default: 'mesh' }] }),
  Preview3D: def('Preview3D', { model_file: ['STRING', { default: '' }] }),
  Sampler: def('Sampler', { seed: ['INT', { default: 0 }], steps: ['INT', { default: 20 }], cfg: ['FLOAT', { default: 8 }] }),
} as unknown as NodeTypes;
const build = (value: Workflow) => buildPromptFromWorkflow(value, nodeTypes) as Prompt;

describe('the image widget stock adds to 3D nodes', () => {
  it.each(['SaveGLB', 'Preview3D'])('%s sends it empty, whatever was saved', (type) => {
    expect(build(workflow([node(1, type, { widgets_values: ['a'] })]))['1'].inputs.image).toBe('');
    expect(build(workflow([node(1, type, { widgets_values: ['a', '3d/b.glb'] })]))['1'].inputs.image).toBe('');
  });
});

describe('a primitive feeding a node that is not installed', () => {
  it('writes no input: the stand-in has no widget', () => {
    const prompt = build(workflow([
      node(1, 'PrimitiveNode', { outputs: [{ name: 'STRING', type: 'STRING', links: [1], widget: { name: 'size' } }] as never, widgets_values: ['x'] }),
      node(2, 'NotInstalled', { inputs: [{ name: 'size', type: 'STRING', link: 1, widget: { name: 'size' } }], widgets_values: ['y'] }),
    ], { links: [[1, 1, 0, 2, 0, 'STRING']] }));
    expect(prompt['2'].inputs).not.toHaveProperty('size');
  });
});

describe('a core save without the control after a seed', () => {
  it('is read by position, as stock does', () => {
    const input = [7, 11, 3.5];
    const prompt = build(workflow([node(1, 'Sampler', { widgets_values: input })]));
    // The 11 lands on the control, 3.5 on steps, and cfg keeps its default.
    expect(prompt['1'].inputs).toMatchObject({ seed: 7, steps: 3.5, cfg: 8 });
    expect(input).toEqual([7, 11, 3.5]);
  });
});

/** Root host 10 of `outer`, which holds host 20 of `inner`, which feeds a sink beside it. */
const nested = (innerMode: number, outerMode = 0) => workflow([node(10, 'outer', { mode: outerMode })], {
  definitions: { subgraphs: [
    { id: 'outer', name: 'outer', inputs: [], outputs: [],
      nodes: [
        node(20, 'inner', { mode: innerMode, outputs: [{ name: 'text', type: 'STRING', links: [1] }] }),
        node(21, 'Sink', { inputs: [{ name: 'text', type: 'STRING', link: 1 }] }),
      ],
      links: [{ id: 1, origin_id: 20, origin_slot: 0, target_id: 21, target_slot: 0, type: 'STRING' }] },
    { id: 'inner', name: 'inner', inputs: [], outputs: [{ id: 'o', name: 'text', type: 'STRING', linkIds: [2] }],
      nodes: [node(30, 'Source', { outputs: [{ name: 'STRING', type: 'STRING', links: [2] }], widgets_values: ['hi'] })],
      links: [{ id: 2, origin_id: 30, origin_slot: 0, target_id: -20, target_slot: 0, type: 'STRING' }] },
  ] },
});

describe('an inert subgraph node', () => {
  it.each([2, 4])('inside another subgraph still sends its inner nodes (mode %i)', (mode) => {
    const prompt = build(nested(mode));
    expect(Object.keys(prompt).sort()).toEqual(['10:20:30', '10:21']);
    expect(prompt['10:20:30'].inputs).toEqual({ text: 'hi' });
    expect(prompt['10:21'].inputs).toEqual({});
  });

  it('at the root sends none', () => {
    expect(build(nested(0, 4))).toEqual({});
  });

  it('that is active feeds what its output feeds', () => {
    expect(build(nested(0))['10:21'].inputs).toEqual({ text: ['10:20:30', 0] });
  });
});

describe('node ids shared between graphs', () => {
  const shared = () => workflow([node(1, 'one', { properties: { proxyWidgets: [['2', 'text'], ['5', 'text']] } }), node(2, 'two')], {
    last_node_id: 6,
    definitions: { subgraphs: [
      { id: 'one', name: 'one', inputs: [], outputs: [],
        nodes: [node(2, 'Source', { widgets_values: ['a'] }), node(5, 'Sink')],
        links: [{ id: 1, origin_id: 2, origin_slot: 0, target_id: 5, target_slot: 0, type: 'STRING' }] },
      { id: 'two', name: 'two', inputs: [], outputs: [], nodes: [node(5, 'Source'), node(9, 'Source'), node(1, 'Source')], links: [] },
    ] },
  });

  it('are reissued in definition order, after the highest seen', () => {
    const result = dedupeSubgraphNodeIds(shared());
    const [one, two] = result.definitions!.subgraphs!;
    expect(result.nodes.map((entry) => entry.id)).toEqual([1, 2]);
    expect(one.nodes!.map((entry) => entry.id)).toEqual([7, 5]);
    expect(two.nodes!.map((entry) => entry.id)).toEqual([8, 9, 10]);
    expect(one.links![0]).toMatchObject({ origin_id: 7, target_id: 5 });
    expect(result.nodes[0].properties!.proxyWidgets).toEqual([['7', 'text'], ['5', 'text']]);
    expect(result.last_node_id).toBe(10);
  });

  const ids = (value: Workflow) => value.definitions!.subgraphs!.map((entry) => entry.nodes!.map(({ id }) => id));
  const two = (first: number[], second: number[], last_node_id: number) => workflow([node(1, 'one'), node(2, 'two')], {
    last_node_id,
    definitions: { subgraphs: [['one', first], ['two', second]].map(([id, nodes]) => ({
      id, name: id, inputs: [], outputs: [], links: [], nodes: (nodes as number[]).map((entry) => node(entry, 'Source')),
    })) },
  });

  it('never take a number a later subgraph uses', () => {
    expect(ids(dedupeSubgraphNodeIds(two([1], [6], 5)))).toEqual([[7], [6]]);
  });

  it('are found below the highest numbers when the counter is at its limit', () => {
    expect(ids(dedupeSubgraphNodeIds(two([1, 2], [1, 3], Number.MAX_SAFE_INTEGER)))).toEqual([[4, 5], [6, 3]]);
    expect(ids(dedupeSubgraphNodeIds(two([1], [3], 2 ** 40 - 1)))).toEqual([[4], [3]]);
  });

  it('leave a file without any alone, and settle in one pass', () => {
    const result = dedupeSubgraphNodeIds(shared());
    expect(dedupeSubgraphNodeIds(result)).toBe(result);
  });
});
