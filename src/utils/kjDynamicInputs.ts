import type { NodeTypeDefinition, WorkflowNode } from '@/api/types';

// KJNodes' setupDynamicInputs (web/js/jsnodes.js): these nodes grow or shrink
// `<prefix>N` sockets to match their `inputcount` widget. Desktop applies the
// count from "Update inputs" and from a set made without a canvas (an API
// reload); mobile has no button, so it applies it as the count changes.
// `shape` is the pack's slotOptions, which addInput copies onto the input.
const KJ_DYNAMIC_INPUTS: Record<string, { type: string; prefix: string; shape?: number }> = {
  ConditioningMultiCombine: { type: 'CONDITIONING', prefix: 'conditioning_' },
  ImageBatchMulti: { type: 'IMAGE', prefix: 'image_', shape: 7 },
  ImageAddMulti: { type: 'IMAGE', prefix: 'image_', shape: 7 },
  CrossFadeImagesMulti: { type: 'IMAGE', prefix: 'image_', shape: 7 },
  TransitionImagesMulti: { type: 'IMAGE', prefix: 'image_', shape: 7 },
  ImageConcatMulti: { type: 'IMAGE,MASK', prefix: 'image_', shape: 7 },
  MaskBatchMulti: { type: 'MASK', prefix: 'mask_' },
  JoinStringMulti: { type: 'STRING', prefix: 'string_', shape: 7 },
};

/**
 * `node` with its dynamic sockets resized to `count`, plus the links the
 * removed sockets held, or null when `inputName` is not a KJ input count.
 */
export function resizeKjDynamicInputs(
  node: WorkflowNode,
  typeDef: NodeTypeDefinition,
  inputName: string,
  count: unknown,
): { node: WorkflowNode; removedLinkIds: number[] } | null {
  const spec = KJ_DYNAMIC_INPUTS[node.type];
  if (!spec || inputName !== 'inputcount' || !typeDef.category?.startsWith('KJNodes')) return null;
  const target = Number(count);
  if (!Number.isInteger(target) || target < 0) return null;
  const current = node.inputs.filter((input) => input.name.startsWith(spec.prefix)).length;
  if (target === current) return null;
  const removedLinkIds: number[] = [];
  const inputs = [...node.inputs];
  if (target < current) {
    // Upstream drops the last inputs; take them from the prefixed ones so a
    // widget converted to a socket after them survives.
    let toRemove = current - target;
    for (let index = inputs.length - 1; index >= 0 && toRemove > 0; index--) {
      if (!inputs[index].name.startsWith(spec.prefix)) continue;
      if (inputs[index].link != null) removedLinkIds.push(inputs[index].link as number);
      inputs.splice(index, 1);
      toRemove -= 1;
    }
  } else {
    for (let n = current + 1; n <= target; n++) {
      inputs.push({ name: `${spec.prefix}${n}`, type: spec.type, ...(spec.shape === undefined ? {} : { shape: spec.shape }), link: null });
    }
  }
  return { node: { ...node, inputs }, removedLinkIds };
}
