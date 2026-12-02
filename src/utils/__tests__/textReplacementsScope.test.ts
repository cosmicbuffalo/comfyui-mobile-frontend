import { expect, it } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { applyTextReplacements } from '../workflowInputs/textReplacements';

const node = (id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts,
});

it('reads a %node.widget% value fed by a PrimitiveNode in the same subgraph, not a root link with the same id', () => {
  const consumer = (id: number, name: string) => node(id, 'Consumer', {
    properties: { 'Node name for S&R': name },
    inputs: [{ name: 'label', type: 'STRING', link: 5, widget: { name: 'label' } }],
    widgets_values: ['saved'],
  });
  const workflow = {
    last_node_id: 9, last_link_id: 9, groups: [], config: {}, version: 0.4,
    nodes: [node(1, 'PrimitiveNode', { widgets_values: ['root value'] }), consumer(2, 'Outer')],
    links: [[5, 1, 0, 2, 0, 'STRING']],
    definitions: { subgraphs: [{
      id: 'sub', name: 'Sub', inputs: [], outputs: [],
      nodes: [node(1, 'PrimitiveNode', { widgets_values: ['inner value'] }), consumer(2, 'Inner')],
      links: [{ id: 5, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: 'STRING' }],
    }] },
  } as unknown as Workflow;
  expect(applyTextReplacements(workflow, '%Inner.label%')).toBe('inner value');
  expect(applyTextReplacements(workflow, '%Outer.label%')).toBe('root value');
});
