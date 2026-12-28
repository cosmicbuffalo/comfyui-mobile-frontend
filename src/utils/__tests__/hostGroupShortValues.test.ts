import { describe, expect, it } from 'vitest';
import type { NodeTypes, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { hostGroupLayout } from '../hostGroupLayout';

const nodeTypes = {
  Resize: { name: 'Resize', input: { required: { mode: ['COMFY_DYNAMICCOMBO_V3', { options: [
    { key: 'size', inputs: { required: { width: ['INT', { default: 512 }], height: ['INT', { default: 512 }] } } },
  ] }] } }, input_order: { required: ['mode'] }, output: [], output_name: [] },
  Steps: { name: 'Steps', input: { required: { steps: ['INT', { default: 20 }] } }, input_order: { required: ['steps'] }, output: [], output_name: [] },
} as unknown as NodeTypes;
const widget = (name: string, link: number | null) => ({ name, type: 'INT', link, widget: { name } });
const definition = {
  id: 'sg', name: 'sg', outputs: [],
  inputs: [{ id: 'm', name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', linkIds: [1] }, { id: 's', name: 'steps', type: 'INT', linkIds: [2] }],
  nodes: [
    { id: 1, type: 'Resize', inputs: [widget('mode', 1)], widgets_values: ['size'] },
    { id: 2, type: 'Steps', inputs: [widget('steps', 2)], widgets_values: [20] },
  ],
  links: [
    { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'COMFY_DYNAMICCOMBO_V3' },
    { id: 2, origin_id: -10, origin_slot: 1, target_id: 2, target_slot: 0, type: 'INT' },
  ],
} as unknown as WorkflowSubgraphDefinition;
const layoutOf = (inputs: string[]) => hostGroupLayout(
  { id: 9, type: 'sg', inputs: inputs.map((name) => widget(name, null)), widgets_values: ['size', 111] } as unknown as WorkflowNode,
  definition, nodeTypes, new Map([['sg', definition]]),
)!;

describe('a subgraph node saved with fewer values than widgets', () => {
  it('fills a promoted group\'s children first when it lists them, as stock does', () => {
    const layout = layoutOf(['mode', 'mode.width', 'mode.height', 'steps']);
    expect(layout.children.map((child) => child.value)).toEqual([111, undefined]);
    expect(layout.own).toEqual(['size']);
  });

  it('holds the boundary\'s own values when it lists none, as released versions of this app saved it', () => {
    const layout = layoutOf(['mode', 'steps']);
    expect(layout.children.map((child) => child.value)).toEqual([undefined, undefined]);
    expect(layout.own).toEqual(['size', 111]);
  });
});
