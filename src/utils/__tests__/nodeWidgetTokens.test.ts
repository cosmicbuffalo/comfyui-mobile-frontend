import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import { buildWorkflowPromptInputs } from '../workflowInputs';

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

const year = String(new Date().getFullYear());

const primitive = (id: number, value: unknown, opts: Partial<WorkflowNode> = {}) => node(id, 'PrimitiveNode', {
  widgets_values: [value], outputs: [{ name: 'connect to widget input', type: 'STRING', links: [9] }], ...opts,
});

describe('%Node.widget% tokens', () => {
  const sampler = (opts: Partial<WorkflowNode> = {}) => node(1, 'Sampler', {
    properties: { 'Node name for S&R': 'Sampler' }, widgets_values: [1234, 'fixed', 20],
    outputs: [{ name: 'LATENT', type: 'LATENT', links: [] }], ...opts,
  });
  const save = node(2, 'SaveImage', {
    inputs: [{ name: 'images', type: 'IMAGE', link: null }],
    widgets_values: [`out_%Sampler.seed%_%Sampler.steps%_%date:yyyy%`],
  });

  it('resolve on a node saved with array widgets_values and no widget map', () => {
    const wf = graph([sampler(), save], []);
    expect(buildWorkflowPromptInputs(wf, nodeTypes, save, 'SaveImage', new Set([1, 2]), null).filename_prefix)
      .toBe(`out_1234_20_${year}`);
  });

  it('read the seed this run sends and a value a PrimitiveNode writes', () => {
    const wf = graph([
      sampler({ inputs: [{ name: 'steps', type: 'INT', link: 9, widget: { name: 'steps' } }] }),
      save,
      primitive(3, 33, { outputs: [{ name: 'connect to widget input', type: 'INT', links: [9] }] }),
    ], [[9, 3, 0, 1, 0, 'INT']]);
    expect(buildWorkflowPromptInputs(wf, nodeTypes, save, 'SaveImage', new Set([1, 2]), null, { 1: 99 }).filename_prefix)
      .toBe(`out_99_33_${year}`);
  });
});
