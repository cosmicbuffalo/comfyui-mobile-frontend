import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { mapScopeNodes } from '@/utils/workflowNodes';

const node = (id: number): WorkflowNode => ({ id, type: 'X', pos: [0, 0], size: [1, 1], inputs: [], outputs: [], properties: {}, widgets_values: [] }) as unknown as WorkflowNode;
const workflow = {
  nodes: [node(1)],
  links: [],
  definitions: { subgraphs: [{ id: 'a', nodes: [node(2)] }, { id: 'b', nodes: [node(3)] }] },
} as unknown as Workflow;

describe('mapScopeNodes', () => {
  it('returns the same workflow when no scope changed', () => {
    expect(mapScopeNodes(workflow, () => null)).toBe(workflow);
    expect(mapScopeNodes(workflow, (nodes) => nodes.map((n) => n))).toBe(workflow);
  });

  it('replaces only the scope that changed', () => {
    const next = mapScopeNodes(workflow, (nodes, id) => (id === 'a' ? nodes.map((n) => ({ ...n, mode: 4 })) : null));
    expect(next).not.toBe(workflow);
    expect(next.nodes).toBe(workflow.nodes);
    const [a, b] = next.definitions!.subgraphs!;
    expect(a.nodes![0].mode).toBe(4);
    expect(b).toBe(workflow.definitions!.subgraphs![1]);
  });

  it('keeps the definitions object when only the root changed', () => {
    const next = mapScopeNodes(workflow, (nodes, id) => (id === null ? nodes.map((n) => ({ ...n, mode: 2 })) : null));
    expect(next.nodes[0].mode).toBe(2);
    expect(next.definitions).toBe(workflow.definitions);
  });
});
