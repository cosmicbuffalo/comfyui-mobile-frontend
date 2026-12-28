import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { replaceNodesOfType, type NodeReplacement } from '../nodeReplacement';

const types = {
  NewNode: {
    name: 'NewNode', display_name: 'New', description: '', category: 'test', python_module: 'nodes',
    input: { required: { image: ['IMAGE', {}], largest_size: ['INT', { default: 512 }], upscale_method: [['nearest', 'lanczos'], {}] } },
    input_order: { required: ['image', 'largest_size', 'upscale_method'] },
    output: ['IMAGE'], output_name: ['IMAGE'],
  },
  Same: {
    name: 'Same', display_name: 'Same', description: '', category: 'test', python_module: 'nodes',
    input: { required: { model: ['MODEL', {}], width: ['INT', { default: 1 }] } },
    input_order: { required: ['model', 'width'] },
    output: ['MODEL', 'INT'], output_name: ['MODEL', 'width'],
  },
} as unknown as NodeTypes;

const node = (id: number, extra: Partial<WorkflowNode>): WorkflowNode => ({
  id, type: 'Source', pos: [id * 10, 0], size: [200, 100], flags: {}, order: id, mode: 0,
  inputs: [], outputs: [], properties: {}, widgets_values: [], ...extra,
} as WorkflowNode);

describe('replaceNodesOfType', () => {
  it('maps inputs, widget values and set values as the registered replacement says, and drops unmapped links', () => {
    const replacement: NodeReplacement = {
      new_node_id: 'NewNode', old_node_id: 'OldNode', old_widget_ids: ['longer_edge'],
      input_mapping: [{ new_id: 'image', old_id: 'images' }, { new_id: 'largest_size', old_id: 'longer_edge' }, { new_id: 'upscale_method', set_value: 'lanczos' }],
      output_mapping: [{ new_idx: 0, old_idx: 0 }],
    };
    const workflow = {
      nodes: [
        node(1, { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1, 2] }] }),
        node(2, { type: 'OldNode', title: 'Kept title', mode: 4, properties: { 'Node name for S&R': 'OldNode', extra: 1 },
          inputs: [{ name: 'images', type: 'IMAGE', link: 1 }, { name: 'mask', type: 'MASK', link: 2 }],
          outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [3] }, { name: 'extra', type: 'INT', links: [4] }], widgets_values: [768] }),
        node(3, { type: 'Consumer', inputs: [{ name: 'image', type: 'IMAGE', link: 3 }, { name: 'n', type: 'INT', link: 4 }] }),
      ],
      links: [[1, 1, 0, 2, 0, 'IMAGE'], [2, 1, 0, 2, 1, 'MASK'], [3, 2, 0, 3, 0, 'IMAGE'], [4, 2, 1, 3, 1, 'INT']],
    } as unknown as Workflow;
    const { workflow: next, replaced, failed } = replaceNodesOfType(workflow, 'OldNode', replacement, types);
    expect([replaced, failed]).toEqual([1, 0]);
    const swapped = next.nodes.find((n) => n.id === 2)!;
    expect(swapped).toMatchObject({ type: 'NewNode', title: 'Kept title', mode: 4, pos: [20, 0], properties: { 'Node name for S&R': 'NewNode', extra: 1 } });
    expect(swapped.widgets_values).toEqual([768, 'lanczos']);
    expect(swapped.inputs.find((i) => i.name === 'image')!.link).toBe(1);
    expect(swapped.outputs[0].links).toEqual([3]);
    expect(next.links).toEqual([[1, 1, 0, 2, 0, 'IMAGE'], [3, 2, 0, 3, 0, 'IMAGE']]);
    expect(next.nodes[0].outputs[0].links).toEqual([1]);
    expect(next.nodes[2].inputs[1].link).toBeNull();
  });

  it('carries everything over by name for a replacement registered without mappings, as Load3DAnimation to Load3D is', () => {
    const replacement = { new_node_id: 'Same', old_node_id: 'Old', old_widget_ids: null, input_mapping: null, output_mapping: null };
    const workflow = {
      nodes: [
        node(1, { outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }] }),
        node(2, { type: 'Old', inputs: [{ name: 'model', type: 'MODEL', link: 1 }], outputs: [{ name: 'MODEL', type: 'MODEL', links: [2] }], widgets_values: [64] }),
        node(3, { type: 'Consumer', inputs: [{ name: 'model', type: 'MODEL', link: 2 }] }),
      ],
      links: [[1, 1, 0, 2, 0, 'MODEL'], [2, 2, 0, 3, 0, 'MODEL']],
    } as unknown as Workflow;
    const { workflow: next } = replaceNodesOfType(workflow, 'Old', replacement, types);
    const swapped = next.nodes.find((n) => n.id === 2)!;
    expect(swapped.type).toBe('Same');
    expect(swapped.widgets_values).toEqual([64]);
    expect(swapped.inputs[0].link).toBe(1);
    expect(swapped.outputs[0].links).toEqual([2]);
    expect(next.links).toEqual(workflow.links);
  });

  it('preserves the stock ImageBatch links when replacing it with Autogrow', () => {
    const replacement: NodeReplacement = {
      new_node_id: 'BatchImagesNode', old_node_id: 'ImageBatch', old_widget_ids: null, output_mapping: null,
      input_mapping: [
        { old_id: 'image1', new_id: 'images.image0' },
        { old_id: 'image2', new_id: 'images.image1' },
      ],
    };
    const stockTypes = { BatchImagesNode: {
      input: { required: { images: ['COMFY_AUTOGROW_V3', {
        template: { input: { required: { image: ['IMAGE', {}] } }, prefix: 'image', min: 2, max: 16 },
      }] } },
      output: ['IMAGE'],
    } } as unknown as NodeTypes;
    const workflow = {
      nodes: [
        node(1, { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1, 2] }] }),
        node(2, { type: 'ImageBatch', inputs: [
          { name: 'image1', type: 'IMAGE', link: 1 }, { name: 'image2', type: 'IMAGE', link: 2 },
        ], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [3] }] }),
        node(3, { inputs: [{ name: 'image', type: 'IMAGE', link: 3 }] }),
      ],
      links: [[1, 1, 0, 2, 0, 'IMAGE'], [2, 1, 0, 2, 1, 'IMAGE'], [3, 2, 0, 3, 0, 'IMAGE']],
    } as unknown as Workflow;
    const result = replaceNodesOfType(workflow, 'ImageBatch', replacement, stockTypes);
    expect(result.failed).toBe(0);
    // The group controller takes the first slot.
    expect(result.workflow.links).toEqual([[1, 1, 0, 2, 1, 'IMAGE'], [2, 1, 0, 2, 2, 'IMAGE'], [3, 2, 0, 3, 0, 'IMAGE']]);
    expect(result.workflow.nodes[1].inputs.slice(1, 3)).toMatchObject([
      { name: 'images.image0', link: 1 }, { name: 'images.image1', link: 2 },
    ]);
  });

  it('selects the DynamicCombo branch before mapping its widget and socket', () => {
    const replacement: NodeReplacement = {
      old_node_id: 'Old', new_node_id: 'Dynamic', old_widget_ids: ['strength'], output_mapping: null,
      input_mapping: [
        { new_id: 'mode.amount', old_id: 'strength' },
        { new_id: 'mode.image', old_id: 'image' },
        { new_id: 'mode', set_value: 'detailed' },
      ],
    };
    const dynamicTypes = { Dynamic: {
      input: { required: { mode: ['COMFY_DYNAMICCOMBO_V3', { options: [
        { key: 'simple', inputs: {} },
        { key: 'detailed', inputs: { required: { amount: ['FLOAT', { default: 1 }], image: ['IMAGE', {}] } } },
      ] }] } },
      output: [],
    } } as unknown as NodeTypes;
    const workflow = {
      nodes: [
        node(1, { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }] }),
        node(2, { type: 'Old', inputs: [{ name: 'image', type: 'IMAGE', link: 1 }], widgets_values: [2.5] }),
      ],
      links: [[1, 1, 0, 2, 0, 'IMAGE']],
    } as unknown as Workflow;
    const result = replaceNodesOfType(workflow, 'Old', replacement, dynamicTypes);
    expect(result.failed).toBe(0);
    const updated = result.workflow.nodes[1];
    expect(updated.widgets_values).toEqual(['detailed', 2.5]);
    expect(updated.inputs[result.workflow.links[0][4]]).toMatchObject({ name: 'mode.image', link: 1 });
  });
});
