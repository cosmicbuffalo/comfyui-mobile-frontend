import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

// An intentional, owner-approved difference from stock: a promoted widget's
// host value runs through the inner widget's own serialization (dynamic
// prompts, filename tokens), where stock sends the raw host value.

const SG = 'promoted-pipeline';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

function def(name: string, required: Record<string, unknown>, output: string[] = []) {
  return {
    name, display_name: name, category: 'test', output_node: output.length === 0, description: '',
    input: { required }, input_order: { required: Object.keys(required), optional: [] },
    output, output_name: output, output_is_list: output.map(() => false),
  };
}

const nodeTypes = {
  Consumer: def('Consumer', { text: ['STRING', { multiline: true, dynamicPrompts: true }] }),
  SaveImage: def('SaveImage', { filename_prefix: ['STRING', { default: 'ComfyUI' }] }),
} as unknown as NodeTypes;

function workflow(text: string, prefix: string): Workflow {
  const definition = {
    id: SG, name: 'Promoted', groups: [], outputs: [],
    inputs: [
      { id: 'in-text', name: 'text', type: 'STRING', linkIds: [1] },
      { id: 'in-prefix', name: 'filename_prefix', type: 'STRING', linkIds: [2] },
    ],
    nodes: [
      node(5, 'Consumer', { inputs: [{ name: 'text', type: 'STRING', link: 1, widget: { name: 'text' } }], widgets_values: ['inner text'] }),
      node(6, 'SaveImage', {
        inputs: [{ name: 'filename_prefix', type: 'STRING', link: 2, widget: { name: 'filename_prefix' } }],
        widgets_values: ['inner'],
      }),
    ],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 5, target_slot: 0, type: 'STRING' },
      { id: 2, origin_id: -10, origin_slot: 1, target_id: 6, target_slot: 0, type: 'STRING' },
    ],
  } as unknown as WorkflowSubgraphDefinition;
  return {
    last_node_id: 10, last_link_id: 2, groups: [], config: {}, version: 0.4, links: [],
    nodes: [node(10, SG, {
      inputs: [
        { name: 'text', type: 'STRING', link: null, widget: { name: 'text' } },
        { name: 'filename_prefix', type: 'STRING', link: null, widget: { name: 'filename_prefix' } },
      ],
      widgets_values: [text, prefix],
    })],
    definitions: { subgraphs: [definition] },
  } as unknown as Workflow;
}

describe('a promoted widget value goes through the inner widget\'s serialization (deliberately unlike stock)', () => {
  it('expands dynamic prompts and filename tokens in the host value', () => {
    const prompt = buildPromptFromWorkflow(workflow('a {red|red} cat // note', 'run_%date:yyyy%'), nodeTypes) as Record<string, { inputs: Record<string, unknown> }>;
    const inputs = (name: string) => Object.values(prompt).find((entry) => name in entry.inputs)!.inputs[name];
    // Stock would send 'a {red|red} cat // note' and 'run_%date:yyyy%'.
    expect(inputs('text')).toBe('a red cat ');
    expect(inputs('filename_prefix')).toBe(`run_${new Date().getFullYear()}`);
  });
});
