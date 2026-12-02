import { beforeEach, describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';

const key = (nodeId: number, subgraphId: string | null = null) => makeLocationPointer({ type: 'node', nodeId, subgraphId });

function node(id: number, subgraphId: string | null = null): WorkflowNode {
  return {
    id, itemKey: key(id, subgraphId), type: 'ExampleNode', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [], outputs: [], properties: { historyProp: ['draft'], castProp: {}, keep: 1 }, widgets_values: ['a', 'old', 5],
  };
}

const workflow = (): Workflow => ({
  last_node_id: 2, last_link_id: 0, nodes: [node(1)], links: [], groups: [], config: {}, version: 0.4,
  definitions: { subgraphs: [{ id: 'sg-1', name: 'inner', nodes: [node(2, 'sg-1')], links: [] }] },
} as unknown as Workflow);

describe('applyNodeEdit', () => {
  beforeEach(() => useWorkflowStore.setState({ workflow: workflow() }));

  it('writes every widget and drops the listed properties in one set()', () => {
    let writes = 0;
    const unsubscribe = useWorkflowStore.subscribe((s, prev) => { if (s.workflow !== prev.workflow) writes++; });
    useWorkflowStore.getState().applyNodeEdit(key(1), { 0: 'b', 1: 'new' }, ['historyProp', 'castProp']);
    unsubscribe();
    const updated = useWorkflowStore.getState().workflow!.nodes[0];
    expect(writes).toBe(1);
    expect(updated.widgets_values).toEqual(['b', 'new', 5]);
    expect(updated.properties).toEqual({ keep: 1 });
  });

  it('sets properties with the widgets in the same set()', () => {
    useWorkflowStore.getState().applyNodeEdit(key(1), { 1: 'drafted' }, [], { historyProp: ['a', 'b'] });
    const updated = useWorkflowStore.getState().workflow!.nodes[0];
    expect(updated.widgets_values).toEqual(['a', 'drafted', 5]);
    expect(updated.properties).toEqual({ historyProp: ['a', 'b'], castProp: {}, keep: 1 });
  });

  it('edits a node inside a subgraph definition', () => {
    useWorkflowStore.getState().applyNodeEdit(key(2, 'sg-1'), { 2: 9 });
    const inner = useWorkflowStore.getState().workflow!.definitions!.subgraphs![0].nodes![0];
    expect(inner.widgets_values).toEqual(['a', 'old', 9]);
    expect(inner.properties).toEqual(node(2).properties);
  });

  it('is a no-op when there is nothing to write', () => {
    const before = useWorkflowStore.getState().workflow;
    useWorkflowStore.getState().applyNodeEdit(key(1), {});
    useWorkflowStore.getState().applyNodeEdit(key(1), {}, []);
    expect(useWorkflowStore.getState().workflow).toBe(before);
  });
});
