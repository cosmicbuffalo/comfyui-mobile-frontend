import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, WorkflowNode } from '@/api/types';
import { resizeKjDynamicInputs } from '../kjDynamicInputs';

const def = { category: 'KJNodes/misc' } as NodeTypeDefinition;
const node = (type: string, prefix: string, slotType: string): WorkflowNode => ({
  id: 1, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
  inputs: [{ name: `${prefix}1`, type: slotType, link: null }], widgets_values: [1],
} as unknown as WorkflowNode);

describe('resizeKjDynamicInputs', () => {
  // setupDynamicInputs passes slotOptions {shape: 7} for these, which serialises on the input.
  it.each([
    ['ImageBatchMulti', 'image_', 'IMAGE'],
    ['ImageConcatMulti', 'image_', 'IMAGE,MASK'],
    ['JoinStringMulti', 'string_', 'STRING'],
  ])('adds %s sockets with the pack\'s optional shape', (type, prefix, slotType) => {
    const added = resizeKjDynamicInputs(node(type, prefix, slotType), def, 'inputcount', 2)!.node.inputs[1];
    expect(added).toEqual({ name: `${prefix}2`, type: slotType, shape: 7, link: null });
  });

  it.each([
    ['ConditioningMultiCombine', 'conditioning_', 'CONDITIONING'],
    ['MaskBatchMulti', 'mask_', 'MASK'],
  ])('adds %s sockets without a shape, as the pack does', (type, prefix, slotType) => {
    const added = resizeKjDynamicInputs(node(type, prefix, slotType), def, 'inputcount', 2)!.node.inputs[1];
    expect(added).toEqual({ name: `${prefix}2`, type: slotType, link: null });
  });
});
