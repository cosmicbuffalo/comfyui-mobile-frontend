import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

function graph(nodes: WorkflowNode[], links: WorkflowLink[]): Workflow {
  return { last_node_id: 99, last_link_id: 99, nodes, links, groups: [], config: {}, version: 0.4 };
}

function def(name: string, required: Record<string, unknown>, output: string[] = []) {
  return {
    name, display_name: name, category: 'test', output_node: output.length === 0, description: '',
    input: { required }, input_order: { required: Object.keys(required), optional: [] },
    output, output_name: output, output_is_list: output.map(() => false),
  };
}

const nodeTypes = {
  Source: def('Source', {}, ['IMAGE']),
  SaveImage: def('SaveImage', { images: ['IMAGE', {}], filename_prefix: ['STRING', { default: 'ComfyUI' }] }),
  TextConsumer: def('TextConsumer', { text: ['STRING', {}] }),
  Sampler: def('Sampler', { seed: ['INT', { default: 0, control_after_generate: true }], steps: ['INT', { default: 20 }] }, ['LATENT']),
} as unknown as NodeTypes;

type Prompt = Record<string, { inputs: Record<string, unknown> }>;
const year = String(new Date().getFullYear());

const primitive = (id: number, value: unknown, opts: Partial<WorkflowNode> = {}) => node(id, 'PrimitiveNode', {
  widgets_values: [value], outputs: [{ name: 'connect to widget input', type: 'STRING', links: [9] }], ...opts,
});

describe('a PrimitiveNode value serializes through the widget it feeds', () => {
  it('expands a save node\'s filename tokens in the value', () => {
    const wf = graph([
      node(1, 'Source', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }] }),
      node(2, 'SaveImage', {
        inputs: [{ name: 'images', type: 'IMAGE', link: 1 }, { name: 'filename_prefix', type: 'STRING', link: 9, widget: { name: 'filename_prefix' } }],
        widgets_values: ['own'],
      }),
      primitive(3, 'run_%date:yyyy%'),
    ], [[1, 1, 0, 2, 0, 'IMAGE'], [9, 3, 0, 2, 1, 'STRING']]);
    expect((buildPromptFromWorkflow(wf, nodeTypes) as Prompt)['2'].inputs.filename_prefix).toBe(`run_${year}`);
  });

  it.each([
    { replace: true, expected: `v${year}` },
    { replace: false, expected: 'v%date:yyyy%' },
  ])('applies text replacements only when "Run widget replace on values" is $replace', ({ replace, expected }) => {
    const wf = graph([
      node(2, 'TextConsumer', { inputs: [{ name: 'text', type: 'STRING', link: 9, widget: { name: 'text' } }], widgets_values: ['own'] }),
      primitive(3, 'v%date:yyyy%', { properties: { 'Run widget replace on values': replace } }),
    ], [[9, 3, 0, 2, 0, 'STRING']]);
    expect((buildPromptFromWorkflow(wf, nodeTypes) as Prompt)['2'].inputs.text).toBe(expected);
  });

  it.each([2, 4])('still applies its value in mode %i', (mode) => {
    const wf = graph([
      node(2, 'Sampler', {
        inputs: [{ name: 'steps', type: 'INT', link: 9, widget: { name: 'steps' } }],
        widgets_values: [5, 'fixed', 20],
      }),
      primitive(3, 33, { mode, outputs: [{ name: 'connect to widget input', type: 'INT', links: [9] }] }),
    ], [[9, 3, 0, 2, 0, 'INT']]);
    expect((buildPromptFromWorkflow(wf, nodeTypes) as Prompt)['2'].inputs.steps).toBe(33);
  });

  it('reaches only a widget it is wired to directly; through a reroute the widget keeps its own value', () => {
    const wf = graph([
      node(2, 'Sampler', {
        inputs: [{ name: 'steps', type: 'INT', link: 8, widget: { name: 'steps' } }],
        widgets_values: [5, 'fixed', 20],
      }),
      node(4, 'Reroute', { inputs: [{ name: '', type: '*', link: 9 }], outputs: [{ name: '', type: 'INT', links: [8] }] }),
      primitive(3, 33, { outputs: [{ name: 'connect to widget input', type: 'INT', links: [9] }] }),
    ], [[9, 3, 0, 4, 0, 'INT'], [8, 4, 0, 2, 0, 'INT']]);
    expect((buildPromptFromWorkflow(wf, nodeTypes) as Prompt)['2'].inputs.steps).toBe(20);
  });
});
