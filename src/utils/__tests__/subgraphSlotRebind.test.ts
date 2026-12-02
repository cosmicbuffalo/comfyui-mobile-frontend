import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { buildOutputSlotMap, buildSlotMap } from '@/utils/expandWorkflowSubgraphs';

// Stock SubgraphNode.configure: inputs rebind to the definition by name:type,
// then name, and an input matching neither is dropped (_rebindInputSubgraphSlots);
// outputs keep their serialized index (configureCanonicalField), and execution
// reads subgraph.outputNode.slots[slot].
const SG = 'aa333333-3333-3333-3333-333333333333';
const types = {
  Source: { name: 'Source', input: {}, output: ['IMAGE', 'MASK'], output_name: ['IMAGE', 'MASK'] },
  Consumer: { name: 'Consumer', input: { optional: { image: ['IMAGE'], latent: ['LATENT'] } }, output: ['IMAGE'], output_name: ['IMAGE'] },
  Sink: { name: 'Sink', input: { required: { value: ['*'] } }, output: [], output_name: [], output_node: true },
} as unknown as NodeTypes;
const node = (id: number, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id, type, pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...extra,
} as WorkflowNode);

describe('subgraph placeholder slot rebinding', () => {
  it('drops an input that matches no boundary slot instead of taking its index', () => {
    const map = buildSlotMap([{ name: 'image', type: 'IMAGE' }, { name: 'mask', type: 'MASK' }], [{ name: 'image', type: 'IMAGE' }, { name: 'latent', type: 'LATENT' }]);
    expect([...map]).toEqual([[0, 0]]);
  });

  it('maps outputs by index', () => {
    const map = buildOutputSlotMap([{ name: 'second' }, { name: 'first' }, { name: 'extra' }], [{ name: 'first' }, { name: 'second' }]);
    expect([...map]).toEqual([[0, 0], [1, 1]]);
  });

  it('sends neither a stale input link nor a name-matched output to the wrong inner slot', () => {
    const inner = node(1, 'Consumer', { inputs: [{ name: 'image', type: 'IMAGE', link: 11 }, { name: 'latent', type: 'LATENT', link: 12 }], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [13] }] });
    const other = node(5, 'Consumer', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [14] }] });
    const def = {
      id: SG, name: 'Group', nodes: [inner, other],
      inputs: [{ id: 'i0', name: 'image', type: 'IMAGE' }, { id: 'i1', name: 'latent', type: 'LATENT' }],
      outputs: [{ id: 'o0', name: 'first', type: 'IMAGE' }, { id: 'o1', name: 'second', type: 'IMAGE' }],
      links: [
        { id: 11, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'IMAGE' },
        { id: 12, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1, type: 'LATENT' },
        { id: 13, origin_id: 1, origin_slot: 0, target_id: -20, target_slot: 0, type: 'IMAGE' },
        { id: 14, origin_id: 5, origin_slot: 0, target_id: -20, target_slot: 1, type: 'IMAGE' },
      ],
    } as unknown as WorkflowSubgraphDefinition;
    const source = node(2, 'Source', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }, { name: 'MASK', type: 'MASK', links: [2] }] });
    const placeholder = node(3, SG, {
      inputs: [{ name: 'image', type: 'IMAGE', link: 1 }, { name: 'mask', type: 'MASK', link: 2 }],
      outputs: [{ name: 'second', type: 'IMAGE', links: [3] }, { name: 'first', type: 'IMAGE', links: [] }],
    });
    const sink = node(4, 'Sink', { inputs: [{ name: 'value', type: '*', link: 3 }] });
    const workflow = {
      nodes: [source, placeholder, sink], groups: [], config: {}, version: 0.4, last_node_id: 4, last_link_id: 3,
      links: [[1, 2, 0, 3, 0, 'IMAGE'], [2, 2, 1, 3, 1, 'MASK'], [3, 3, 0, 4, 0, 'IMAGE']],
      definitions: { subgraphs: [def] },
    } as unknown as Workflow;
    const prompt = buildPromptFromWorkflow(workflow, types) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['3:1'].inputs).toEqual({ image: ['2', 0] });
    expect(prompt['4'].inputs.value).toEqual(['3:1', 0]);
  });
});
