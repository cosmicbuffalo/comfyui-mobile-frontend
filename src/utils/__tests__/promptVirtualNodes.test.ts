import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

function graph(nodes: WorkflowNode[], links: WorkflowLink[], extra: Partial<Workflow> = {}): Workflow {
  return { last_node_id: 99, last_link_id: 99, nodes, links, groups: [], config: {}, version: 0.4, ...extra };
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
  ImageConsumer: def('ImageConsumer', { image: ['IMAGE', {}] }),
  TextConsumer: def('TextConsumer', { text: ['STRING', {}] }),
  VHS_SelectLatest: def('VHS_SelectLatest', { filename_prefix: ['STRING', {}], filename_postfix: ['STRING', {}] }, ['STRING']),
} as unknown as NodeTypes;

type Prompt = Record<string, { class_type?: string; inputs: Record<string, unknown> }>;
const build = (wf: Workflow) => buildPromptFromWorkflow(wf, nodeTypes) as Prompt;

describe('virtual pack nodes', () => {
  it.each(['Reroute (rgthree)', 'mxReroute'])('resolves a link through %s', (reroute) => {
    const wf = graph([
      node(1, 'Source', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }] }),
      node(2, reroute, { inputs: [{ name: '', type: '*', link: 1 }], outputs: [{ name: '', type: 'IMAGE', links: [2] }] }),
      node(3, 'ImageConsumer', { inputs: [{ name: 'image', type: 'IMAGE', link: 2 }] }),
    ], [[1, 1, 0, 2, 0, 'IMAGE'], [2, 2, 0, 3, 0, 'IMAGE']]);
    const prompt = build(wf);
    expect(Object.keys(prompt).sort()).toEqual(['1', '3']);
    expect(prompt['3'].inputs.image).toEqual(['1', 0]);
  });

  it('leaves VHS Select Latest out and lets its consumer send its own widget value', () => {
    const wf = graph([
      node(1, 'VHS_SelectLatest', { widgets_values: ['output/clip', '.mp4'], outputs: [{ name: 'Filename', type: 'STRING', links: [1] }] }),
      node(2, 'TextConsumer', { inputs: [{ name: 'text', type: 'STRING', link: 1, widget: { name: 'text' } }], widgets_values: ['own'] }),
    ], [[1, 1, 0, 2, 0, 'STRING']]);
    const prompt = build(wf);
    expect(Object.keys(prompt)).toEqual(['2']);
    expect(prompt['2'].inputs.text).toBe('own');
  });
});
