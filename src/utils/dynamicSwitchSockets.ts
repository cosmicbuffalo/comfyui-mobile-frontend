import type { WorkflowNode } from '@/api/types';

// Nodes whose JS grows an input socket as you wire their last one. Impact
// Pack's list / switch nodes (impact-pack.js onConnectionsChange) renumber
// their `<prefix>N` sockets and add the next on every connect, taking the
// first wired type; rgthree's Any Switch (any_switch.ts stabilize) trims
// trailing empty `any_NN` sockets down to four and adds one, all on one type.
// Removing a socket on disconnect is left to desktop: it would renumber the
// slots of every later link.

const IMPACT_PREFIXES: Record<string, string> = {
  ImpactMakeImageList: 'image',
  ImpactMakeImageBatch: 'image',
  ImpactMakeMaskList: 'mask',
  ImpactMakeMaskBatch: 'mask',
  ImpactMakeAnyList: 'value',
  ImpactSEGSConcat: 'segs',
  CombineRegionalPrompts: 'regional_prompts',
  ImpactCombineConditionings: 'conditioning',
  ImpactConcatConditionings: 'conditioning',
  ImpactSwitch: 'input',
  LatentSwitch: 'input',
  SEGSSwitch: 'input',
};
const ANY_SWITCH = 'Any Switch (rgthree)';
const isControl = (name: string) => name === 'select' || name === 'sel_mode';

/** `node` after a link of `type` was connected to input `slot`. */
export function growSwitchSockets(node: WorkflowNode, slot: number, type: string): WorkflowNode {
  const prefix = IMPACT_PREFIXES[node.type];
  if (prefix) {
    if (isControl(node.inputs[slot]?.name ?? '')) return node;
    const firstData = node.inputs.find((input) => !isControl(input.name));
    const typed = firstData?.type === '*' && type !== '*' ? type : null;
    let n = 1;
    const inputs = node.inputs.map((input) => (isControl(input.name)
      ? input
      : { ...input, name: `${prefix}${n++}`, ...(typed ? { type: typed } : {}) }));
    const outputType = typed ?? String(node.outputs[0]?.type ?? '*');
    inputs.push({ name: `${prefix}${n}`, type: outputType, link: null });
    const outputs = typed && node.outputs[0]
      ? [{ ...node.outputs[0], type: typed, name: typed, label: typed }, ...node.outputs.slice(1)]
      : node.outputs;
    return { ...node, inputs, outputs };
  }
  if (node.type === ANY_SWITCH) {
    const inputs = [...node.inputs];
    for (let i = inputs.length - 1; i >= 4 && inputs[i].link == null; i--) inputs.pop();
    const wiredType = type !== '*' ? type : (inputs.find((input) => input.link != null && input.type !== '*')?.type ?? '*');
    inputs.push({ name: `any_${String(inputs.length + 1).padStart(2, '0')}`, type: wiredType, link: null });
    return {
      ...node,
      inputs: inputs.map((input) => ({ ...input, type: wiredType })),
      outputs: node.outputs.map((output) => ({ ...output, type: wiredType })),
    };
  }
  return node;
}
