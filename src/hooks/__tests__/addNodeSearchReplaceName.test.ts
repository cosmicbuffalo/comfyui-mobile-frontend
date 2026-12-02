import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';

const TYPES = {
  Sampler: { input: { required: { steps: ['INT', { default: 20 }] } }, output: ['LATENT'], output_name: ['LATENT'] },
  SaveImage: { input: { required: { filename_prefix: ['STRING', { default: 'out' }] } }, output: [], output_name: [] },
} as unknown as NodeTypes;

function setup() {
  useWorkflowStore.setState({
    nodeTypes: TYPES,
    workflow: { nodes: [], links: [], groups: [], config: {}, version: 0.4, last_node_id: 0, last_link_id: 0 } as unknown as Workflow,
    scopeStack: [{ type: 'root' }], itemKeyByPointer: {}, pointerByHierarchicalKey: {},
  });
}
const added = (type: string) => useWorkflowStore.getState().workflow!.nodes.find((node) => node.type === type)!;

// Comfy.SaveImageExtraOutput's onNodeCreated: every node but the save nodes
// gets the alias `%Type.widget%` tokens look nodes up by.
describe('addNode', () => {
  it('gives a new node its Node name for S&R property', () => {
    setup();
    useWorkflowStore.getState().addNode('Sampler');
    expect(added('Sampler').properties).toEqual({ 'Node name for S&R': 'Sampler' });
  });

  it('leaves a save node without one', () => {
    setup();
    useWorkflowStore.getState().addNode('SaveImage');
    expect(added('SaveImage').properties).toEqual({});
  });
});
