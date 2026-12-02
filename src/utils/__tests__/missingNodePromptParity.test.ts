import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

function node(id: number, type: string, widgets: unknown[], extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: widgets, ...extra };
}

const types = {
  Loader: { input: { required: { name: [['a.safetensors'], {}] } }, output: ['MODEL'], output_node: false, name: 'Loader' },
} as unknown as NodeTypes;

describe('a node whose type the server lacks', () => {
  it('is sent as stock sends it, with no class_type, so the server rejects the prompt', () => {
    const workflow = {
      nodes: [
        node(1, 'Loader', ['a.safetensors'], { outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }] }),
        node(2, 'MissingSampler', [5, 'fixed', [1, 2], null, { a: 1 }, true], { inputs: [{ name: 'model', type: 'MODEL', link: 1 }], properties: { aux_id: 'someone/missing-pack' } }),
        node(3, 'MissingSampler', [1], { mode: 4 }),
        node(4, 'Note', ['text']),
        node(5, 'easy bookmark', ['1', 1]),
      ],
      links: [[1, 1, 0, 2, 0, 'MODEL']],
      groups: [], config: {}, version: 1, last_node_id: 5, last_link_id: 1,
    } as unknown as Workflow;
    const prompt = buildPromptFromWorkflow(workflow, types);
    expect(Object.keys(prompt).sort()).toEqual(['1', '2']);
    expect(prompt['2']).toEqual({
      // errorNodeWidgets.ts: anything but a string, number or boolean is JSON text.
      inputs: { UNKNOWN: 5, UNKNOWN_1: 'fixed', UNKNOWN_2: '[1,2]', UNKNOWN_3: 'null', UNKNOWN_4: '{"a":1}', UNKNOWN_5: true, model: ['1', 0] },
      _meta: { title: '', aux_id: 'someone/missing-pack' },
    });
  });
});
