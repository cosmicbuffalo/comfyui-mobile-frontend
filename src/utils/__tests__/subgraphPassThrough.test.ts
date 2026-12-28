import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

function def(name: string, required: Record<string, unknown>, output: string[] = []) {
  return {
    name, display_name: name, category: 'test', output_node: output.length === 0, description: '',
    input: { required }, input_order: { required: Object.keys(required) },
    output, output_name: output, output_is_list: output.map(() => false),
  };
}

const nodeTypes = {
  Source: def('Source', {}, ['MODEL']),
  Sink: def('Sink', { model: ['MODEL', {}] }),
  TextSink: def('TextSink', { text: ['STRING', { forceInput: true }] }),
  Text: def('Text', { text: ['STRING', {}] }, ['STRING']),
} as unknown as NodeTypes;

type Prompt = Record<string, { inputs: Record<string, unknown> }>;

const input = (name: string, type: string, link: number | null, widget = false) =>
  ({ name, type, link, ...(widget ? { widget: { name } } : {}) });
const output = (type: string, links: number[]) => ({ name: type, type, links });

/** A definition whose output is wired straight to its input. */
const through = (type = 'MODEL'): WorkflowSubgraphDefinition => ({
  id: 'through', name: 'Through',
  inputs: [{ id: 'i', name: 'value', type, linkIds: [1] }],
  outputs: [{ id: 'o', name: 'value', type, linkIds: [1] }],
  nodes: [],
  links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: -20, target_slot: 0, type }],
});

const host = (id: number, type: string, inLink: number | null, outLinks: number[], slotType = 'MODEL') =>
  node(id, type, { inputs: [input('value', slotType, inLink)], outputs: [output(slotType, outLinks)] });

function workflow(nodes: WorkflowNode[], links: Workflow['links'], subgraphs: WorkflowSubgraphDefinition[]): Workflow {
  return {
    last_node_id: 99, last_link_id: 99, nodes, links, groups: [], config: {}, version: 0.4,
    definitions: { subgraphs },
  } as Workflow;
}

const build = (wf: Workflow) => {
  const before = JSON.stringify(wf);
  const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Prompt;
  expect(JSON.stringify(wf)).toBe(before);
  return prompt;
};

const source = node(1, 'Source', { outputs: [output('MODEL', [1])] });
const sink = (id: number, link: number) => node(id, 'Sink', { inputs: [input('model', 'MODEL', link)] });

describe('a subgraph output wired straight to a subgraph input', () => {
  it('feeds every consumer from whatever is connected to the host', () => {
    const prompt = build(workflow(
      [source, host(2, 'through', 1, [2, 3]), sink(3, 2), sink(4, 3)],
      [[1, 1, 0, 2, 0, 'MODEL'], [2, 2, 0, 3, 0, 'MODEL'], [3, 2, 0, 4, 0, 'MODEL']],
      [through()],
    ));
    expect(prompt['3'].inputs).toEqual({ model: ['1', 0] });
    expect(prompt['4'].inputs).toEqual({ model: ['1', 0] });
    expect(Object.keys(prompt).sort()).toEqual(['1', '3', '4']);
  });

  it('passes through two hosts in a row', () => {
    const prompt = build(workflow(
      [source, host(2, 'through', 1, [2]), host(5, 'through', 2, [3]), sink(3, 3)],
      [[1, 1, 0, 2, 0, 'MODEL'], [2, 2, 0, 5, 0, 'MODEL'], [3, 5, 0, 3, 0, 'MODEL']],
      [through()],
    ));
    expect(prompt['3'].inputs).toEqual({ model: ['1', 0] });
  });

  it('passes through a nested host', () => {
    const outer: WorkflowSubgraphDefinition = {
      id: 'outer', name: 'Outer',
      inputs: [{ id: 'i', name: 'value', type: 'MODEL', linkIds: [1] }],
      outputs: [{ id: 'o', name: 'value', type: 'MODEL', linkIds: [2] }],
      nodes: [host(7, 'through', 1, [2])],
      links: [
        { id: 1, origin_id: -10, origin_slot: 0, target_id: 7, target_slot: 0, type: 'MODEL' },
        { id: 2, origin_id: 7, origin_slot: 0, target_id: -20, target_slot: 0, type: 'MODEL' },
      ],
    };
    const prompt = build(workflow(
      [source, host(2, 'outer', 1, [2]), sink(3, 2)],
      [[1, 1, 0, 2, 0, 'MODEL'], [2, 2, 0, 3, 0, 'MODEL']],
      [outer, through()],
    ));
    expect(prompt['3'].inputs).toEqual({ model: ['1', 0] });
  });

  it('sends no leftover value for a wire that reaches no widget inside', () => {
    const wire = through('INT');
    const prompt = build(workflow(
      [
        node(2, 'through', { inputs: [input('value', 'INT', null, true)], outputs: [output('INT', [2])], widgets_values: [0] }),
        sink(3, 2),
      ],
      [[2, 2, 0, 3, 0, 'INT']],
      [wire],
    ));
    expect(prompt['3'].inputs).toEqual({});
  });

  it('sends nothing when the host input is disconnected', () => {
    const prompt = build(workflow(
      [host(2, 'through', null, [2]), sink(3, 2)],
      [[2, 2, 0, 3, 0, 'MODEL']],
      [through()],
    ));
    expect(prompt['3'].inputs).toEqual({});
  });
});

describe('a passed-through input that also drives a widget', () => {
  // The boundary input feeds an inner widget as well as the output.
  const both: WorkflowSubgraphDefinition = {
    id: 'both', name: 'Both',
    inputs: [{ id: 'i', name: 'text', type: 'STRING', linkIds: [1, 2] }],
    outputs: [{ id: 'o', name: 'text', type: 'STRING', linkIds: [2] }],
    nodes: [node(9, 'Text', { inputs: [input('text', 'STRING', 1, true)], widgets_values: ['inner'] })],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 9, target_slot: 0, type: 'STRING' },
      { id: 2, origin_id: -10, origin_slot: 0, target_id: -20, target_slot: 0, type: 'STRING' },
    ],
  };
  const run = (values: unknown[]) => build(workflow(
    [
      node(2, 'both', { inputs: [input('text', 'STRING', null, true)], outputs: [output('STRING', [2])], widgets_values: values }),
      node(3, 'TextSink', { inputs: [input('text', 'STRING', 2)] }),
    ],
    [[2, 2, 0, 3, 0, 'STRING']],
    [both],
  ));

  it('sends the host value', () => {
    expect(run(['host'])['3'].inputs).toEqual({ text: 'host' });
    expect(run(['host'])['2:9'].inputs).toEqual({ text: 'host' });
  });

  it('sends the interior value when the host holds none', () => {
    expect(run([])['3'].inputs).toEqual({ text: 'inner' });
  });
});
