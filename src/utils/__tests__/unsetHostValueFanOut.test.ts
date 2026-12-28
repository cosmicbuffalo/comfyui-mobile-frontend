import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

const def = (name: string, type: string) => ({
  name, display_name: name, category: 'test', description: '', output_node: true,
  input: { required: { value: [type, {}] } }, input_order: { required: ['value'] }, output: [], output_name: [],
});
const nodeTypes = { Size: def('Size', 'INT'), Show: def('Show', '*') } as unknown as NodeTypes;

const node = (id: number, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode =>
  ({ id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, inputs: [], outputs: [], widgets_values: [], ...extra });
const widgetNode = (id: number, link: number, value: number) =>
  node(id, 'Size', { inputs: [{ name: 'value', type: 'INT', link, widget: { name: 'value' } }], widgets_values: [value] });

/** One boundary input, feeding `second` and a widget; the instance holds no value. */
const workflow = (second: WorkflowNode, order: number[] = [1, 2]): Workflow => ({
  nodes: [node(50, 'sg', { inputs: [{ name: 'value', type: 'INT', link: null, widget: { name: 'value' } }] })],
  links: [], groups: [], config: {}, version: 0.4, last_node_id: 60, last_link_id: 10,
  definitions: { subgraphs: [{
    id: 'sg', name: 'Sub', outputs: [],
    inputs: [{ id: 'value', name: 'value', type: 'INT', linkIds: order }],
    nodes: [widgetNode(1, 1, 640), second],
    links: [1, 2].map((id) => ({ id, origin_id: -10, origin_slot: 0, target_id: id, target_slot: 0, type: 'INT' })),
  }] },
} as unknown as Workflow);

const sent = (input: Workflow) => {
  const prompt = buildPromptFromWorkflow(input, nodeTypes) as Record<string, { inputs: Record<string, unknown> }>;
  return [prompt['50:1'].inputs.value, prompt['50:2'].inputs.value];
};

describe('a boundary input feeding several inputs with no value on the instance', () => {
  it('sends the widget value to a socket input', () => {
    expect(sent(workflow(node(2, 'Show', { inputs: [{ name: 'value', type: '*', link: 2 }] })))).toEqual([640, 640]);
  });

  it('finds that widget when the socket is linked first', () => {
    const socket = node(2, 'Show', { inputs: [{ name: 'value', type: '*', link: 2 }] });
    expect(sent(workflow(socket, [2, 1]))).toEqual([640, 640]);
  });

  it('sends every widget the value of the first one linked', () => {
    expect(sent(workflow(widgetNode(2, 2, 512)))).toEqual([640, 640]);
    expect(sent(workflow(widgetNode(2, 2, 512), [2, 1]))).toEqual([512, 512]);
  });
});
