import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

const nodeTypes = {
  Writer: {
    name: 'Writer', display_name: 'Writer', category: 'test', description: '', output_node: true,
    input: { required: { mode: ['COMFY_DYNAMICCOMBO_V3', { options: [
      { key: 'write', inputs: { required: { text: ['STRING', { multiline: true, dynamicPrompts: true }] } } },
    ] }] } },
    input_order: { required: ['mode'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

describe('a string held by a promoted group', () => {
  it('is sent as the subgraph node holds it', () => {
    const text = 'a {red|red} cat // note';
    const workflow = {
      nodes: [{
        id: 50, type: 'sg', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
        inputs: [
          { name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', link: null, widget: { name: 'mode' } },
          { name: 'mode.text', type: 'STRING', link: null, widget: { name: 'mode.text' } },
        ],
        widgets_values: ['write', text],
      }],
      links: [], groups: [], config: {}, version: 0.4, last_node_id: 60, last_link_id: 10,
      definitions: { subgraphs: [{
        id: 'sg', name: 'Sub', outputs: [],
        inputs: [{ id: 'mode', name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', linkIds: [1] }],
        nodes: [{
          id: 1, type: 'Writer', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
          inputs: [
            { name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', link: 1, widget: { name: 'mode' } },
            { name: 'mode.text', type: 'STRING', link: null, widget: { name: 'mode.text' } },
          ],
          widgets_values: ['write', 'inner'],
        }],
        links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'COMFY_DYNAMICCOMBO_V3' }],
      }] },
    } as unknown as Workflow;
    const prompt = buildPromptFromWorkflow(workflow, nodeTypes) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['50:1'].inputs).toEqual({ mode: 'write', 'mode.text': text });
  });
});
