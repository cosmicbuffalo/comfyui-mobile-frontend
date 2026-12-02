import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';

const TYPES = {
  PaidImage: { input: { required: {} }, output: ['IMAGE'], output_name: ['IMAGE'], api_node: true },
  Local: { input: { required: {} }, output: ['IMAGE'], output_name: ['IMAGE'] },
} as unknown as NodeTypes;

function setup() {
  useWorkflowStore.setState({
    nodeTypes: TYPES,
    workflow: { nodes: [], links: [], groups: [], config: {}, version: 0.4, last_node_id: 0, last_link_id: 0 } as unknown as Workflow,
    scopeStack: [{ type: 'root' }], itemKeyByPointer: {}, pointerByHierarchicalKey: {},
  });
}
const added = (type: string) => useWorkflowStore.getState().workflow!.nodes.find((node) => node.type === type)!;

// Stock's node constructor (litegraphService.ts): "Mark API Nodes yellow by
// default", LGraphCanvas.node_colors.yellow.
describe('addNode for an API node', () => {
  it('gives it stock\'s yellow', () => {
    setup();
    useWorkflowStore.getState().addNode('PaidImage');
    expect(added('PaidImage')).toMatchObject({ color: '#432', bgcolor: '#653' });
  });

  it('leaves other nodes uncoloured', () => {
    setup();
    useWorkflowStore.getState().addNode('Local');
    expect(added('Local').color).toBeUndefined();
    expect(added('Local').bgcolor).toBeUndefined();
  });
});
