import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

const nodeTypes = {
  Numbers: {
    name: 'Numbers', display_name: 'Numbers', category: 'test', description: '', output_node: true,
    input: { required: { steps: ['INT', { default: 20 }], cfg: ['FLOAT', { default: 8 }] } },
    input_order: { required: ['steps', 'cfg'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

describe('a null pad in a number widget', () => {
  it('sends the default', () => {
    const prompt = buildPromptFromWorkflow({
      nodes: [{ id: 1, type: 'Numbers', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, inputs: [], outputs: [], widgets_values: [null, 3] }],
      links: [], groups: [], config: {}, version: 0.4, last_node_id: 1, last_link_id: 0,
    } as unknown as Workflow, nodeTypes) as Record<string, { inputs: unknown }>;
    expect(prompt['1'].inputs).toEqual({ steps: 20, cfg: 3 });
  });
});
