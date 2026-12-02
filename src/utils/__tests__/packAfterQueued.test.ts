import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { afterQueuePrompt } from '@/utils/buildPromptFromWorkflow';
import { appendVhsBatchManagerInputs } from '../packAfterQueued';

const def = (name: string, required: Record<string, unknown>) => ({
  name, display_name: name, description: '', category: 'test', python_module: 'custom_nodes.test',
  input: { required }, input_order: { required: Object.keys(required) }, output: [], output_name: [],
});

const types = {
  VHS_BatchManager: def('VHS_BatchManager', { frames_per_batch: ['INT', { default: 16 }] }),
  'Get Batch From History (mtb)': def('Get Batch From History (mtb)', { enable: ['BOOLEAN', {}], count: ['INT', {}], offset: ['INT', {}], internal_count: ['INT', {}] }),
  'Animation Builder (mtb)': def('Animation Builder (mtb)', { total_frames: ['INT', {}], scale_float: ['FLOAT', {}], loop_count: ['INT', {}], raw_iteration: ['INT', {}], raw_loop: ['INT', {}] }),
} as unknown as NodeTypes;

const node = (id: number, type: string, widgets_values: unknown, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id, type, pos: [0, 0], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values, ...extra,
} as WorkflowNode);

const workflowOf = (...nodes: WorkflowNode[]) => ({ nodes, links: [] } as unknown as Workflow);
const valuesOf = (workflow: Workflow, id: number) => workflow.nodes.find((n) => n.id === id)!.widgets_values;

describe('packs\' afterQueued widget steps', () => {
  it('counts Batch Manager\'s count up, by name as VHS saves it, and sends it', () => {
    const before = workflowOf(node(1, 'VHS_BatchManager', { frames_per_batch: 16, count: 2 }));
    const after = afterQueuePrompt(before, before, types);
    expect(valuesOf(after, 1)).toEqual({ frames_per_batch: 16, count: 3 });
    const inputs: Record<string, unknown> = { frames_per_batch: 16 };
    appendVhsBatchManagerInputs(after, types, after.nodes[0], 'VHS_BatchManager', inputs);
    expect(inputs).toEqual({ frames_per_batch: 16, count: 3 });
  });

  it('counts mtb\'s internal_count and Animation Builder\'s iteration up, with the loop following', () => {
    const before = workflowOf(
      node(1, 'Get Batch From History (mtb)', [true, 1, 0, 4]),
      node(2, 'Animation Builder (mtb)', [10, 1, 2, 9, 0]),
    );
    const after = afterQueuePrompt(before, before, types);
    expect(valuesOf(after, 1)).toEqual([true, 1, 0, 5]);
    expect(valuesOf(after, 2)).toEqual([10, 1, 2, 10, 1]);
  });

  it('leaves a value the user changed while the prompt was in flight', () => {
    const queued = workflowOf(node(1, 'Get Batch From History (mtb)', [true, 1, 0, 4]));
    const live = workflowOf(node(1, 'Get Batch From History (mtb)', [true, 1, 0, 0]));
    expect(valuesOf(afterQueuePrompt(live, queued, types), 1)).toEqual([true, 1, 0, 0]);
  });

  it('steps muted and bypassed nodes too, as stock runs afterQueued on every node whatever its mode', () => {
    const before = workflowOf(
      node(1, 'Get Batch From History (mtb)', [true, 1, 0, 4], { mode: 4 }),
      node(2, 'VHS_BatchManager', { frames_per_batch: 16, count: 2 }, { mode: 2 }),
    );
    const after = afterQueuePrompt(before, before, types);
    expect(valuesOf(after, 1)).toEqual([true, 1, 0, 5]);
    expect(valuesOf(after, 2)).toEqual({ frames_per_batch: 16, count: 3 });
  });
});
