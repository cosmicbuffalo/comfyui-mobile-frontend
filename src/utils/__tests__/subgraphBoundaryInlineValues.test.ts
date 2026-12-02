import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

function def(name: string, required: Record<string, unknown>, optional: Record<string, unknown> = {}, output: string[] = []) {
  return {
    name, display_name: name, category: 'test', output_node: output.length === 0, description: '',
    input: { required, optional }, input_order: { required: Object.keys(required), optional: Object.keys(optional) },
    output, output_name: output, output_is_list: output.map(() => false),
  };
}

const nodeTypes = {
  Switch: def('Switch', { switch: ['BOOLEAN', {}] }, { on_false: ['STRING', { forceInput: true }] }, ['STRING']),
  TextGenerate: def('TextGenerate', { prompt: ['STRING', {}] }, {}, ['STRING']),
  Passthrough: def('Passthrough', {}, { text: ['STRING', { forceInput: true }] }, ['STRING']),
  TextSink: def('TextSink', {}, { text: ['STRING', { forceInput: true }] }),
} as unknown as NodeTypes;

type Prompt = Record<string, { class_type?: string; inputs: Record<string, unknown> }>;

function workflow(placeholder: WorkflowNode, subgraphs: WorkflowSubgraphDefinition[]): Workflow {
  return {
    last_node_id: 99, last_link_id: 99, nodes: [placeholder], links: [], groups: [], config: {}, version: 0.4,
    definitions: { subgraphs },
  } as Workflow;
}

// A boundary input that feeds a socket-only Switch input and a widget.
const fanOut = (id: string, extra: Partial<WorkflowNode> = {}): WorkflowSubgraphDefinition => ({
  id, name: 'Prompt', inputs: [{ id: 'a', name: 'prompt', type: 'STRING', linkIds: [1, 2] }], outputs: [],
  nodes: [
    node(10, 'Switch', { inputs: [{ name: 'on_false', type: 'STRING', link: 1 }], widgets_values: [false], ...extra }),
    node(11, 'TextGenerate', { inputs: [{ name: 'prompt', type: 'STRING', widget: { name: 'prompt' }, link: 2 }], widgets_values: ['old'] }),
  ],
  links: [
    { id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'STRING' },
    { id: 2, origin_id: -10, origin_slot: 0, target_id: 11, target_slot: 0, type: 'STRING' },
  ],
} as unknown as WorkflowSubgraphDefinition);

const host = (type: string, value: unknown) => node(50, type, {
  inputs: [{ name: 'prompt', type: 'STRING', widget: { name: 'prompt' }, link: null }],
  widgets_values: [value],
});

describe('an unlinked subgraph input with a host widget', () => {
  it.each(['red cube', '', false, 0])('sends %j to a socket-only inner input as well as to the widget it feeds', (value) => {
    const wf = workflow(host('sg', value), [fanOut('sg')]);
    const before = JSON.stringify(wf);
    const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Prompt;
    expect(prompt['50:10'].inputs.on_false).toBe(value);
    expect(prompt['50:11'].inputs.prompt).toBe(value);
    expect(Object.keys(prompt).sort()).toEqual(['50:10', '50:11']);
    expect(JSON.stringify(wf)).toBe(before);
  });

  it('reaches a nested subgraph\'s socket-only input', () => {
    const inner = fanOut('inner');
    const outer = {
      id: 'outer', name: 'Outer', inputs: [{ id: 'b', name: 'prompt', type: 'STRING', linkIds: [5] }], outputs: [],
      nodes: [node(20, 'inner', { inputs: [{ name: 'prompt', type: 'STRING', widget: { name: 'prompt' }, link: 5 }], widgets_values: ['stale'] })],
      links: [{ id: 5, origin_id: -10, origin_slot: 0, target_id: 20, target_slot: 0, type: 'STRING' }],
    } as unknown as WorkflowSubgraphDefinition;
    const prompt = buildPromptFromWorkflow(workflow(host('outer', 'nested'), [outer, inner]), nodeTypes) as Prompt;
    expect(prompt['50:20:10'].inputs.on_false).toBe('nested');
    expect(prompt['50:20:11'].inputs.prompt).toBe('nested');
  });

  it.each([
    { mode: 4, widget: false, label: 'passes through a bypassed inner target', expected: 'through' },
    { mode: 4, widget: true, label: 'passes through a bypassed inner target\'s widget input', expected: 'through' },
    { mode: 2, widget: false, label: 'stops at a muted inner target', expected: undefined },
  ])('$label', ({ mode, widget, expected }) => {
    const sg = {
      id: 'sg', name: 'Pass', inputs: [{ id: 'a', name: 'prompt', type: 'STRING', linkIds: [1, 2] }], outputs: [],
      nodes: [
        node(10, 'Passthrough', { mode, inputs: [{ name: 'text', type: 'STRING', link: 1, ...(widget ? { widget: { name: 'text' } } : {}) }], outputs: [{ name: 'STRING', type: 'STRING', links: [3] }] }),
        node(11, 'TextGenerate', { inputs: [{ name: 'prompt', type: 'STRING', widget: { name: 'prompt' }, link: 2 }], widgets_values: ['old'] }),
        node(12, 'TextSink', { inputs: [{ name: 'text', type: 'STRING', link: 3 }] }),
      ],
      links: [
        { id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'STRING' },
        { id: 2, origin_id: -10, origin_slot: 0, target_id: 11, target_slot: 0, type: 'STRING' },
        { id: 3, origin_id: 10, origin_slot: 0, target_id: 12, target_slot: 0, type: 'STRING' },
      ],
    } as unknown as WorkflowSubgraphDefinition;
    const prompt = buildPromptFromWorkflow(workflow(host('sg', 'through'), [sg]), nodeTypes) as Prompt;
    expect(prompt['50:12'].inputs.text).toBe(expected);
    expect(prompt['50:10']).toBeUndefined();
  });
});
