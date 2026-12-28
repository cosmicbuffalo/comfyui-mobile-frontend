import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '../useWorkflow';

const nodeTypes = {
  Text: {
    name: 'Text', display_name: 'Text', category: 'test', description: '', output_node: true,
    input: { required: { strength: ['FLOAT', { default: 1 }], text: ['STRING', { default: '' }] } },
    input_order: { required: ['strength', 'text'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

const NAMES = ['strength', 'text'];
const workflow = (): Workflow => ({
  nodes: [{
    id: 50, type: 'sg', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
    inputs: NAMES.map((name) => ({ name, type: name === 'text' ? 'STRING' : 'FLOAT', link: null, widget: { name } })),
    widgets_values: [0.5, 'kept'],
  }],
  links: [], groups: [], config: {}, version: 0.4, last_node_id: 60, last_link_id: 200,
  definitions: { subgraphs: [{
    id: 'sg', name: 'Sub', outputs: [],
    inputs: NAMES.map((name, slot) => ({ id: name, name, type: name === 'text' ? 'STRING' : 'FLOAT', linkIds: [100 + slot] })),
    nodes: [{
      id: 1, type: 'Text', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
      inputs: NAMES.map((name, slot) => ({ name, type: name === 'text' ? 'STRING' : 'FLOAT', link: 100 + slot, widget: { name } })),
      widgets_values: [1, ''],
    }],
    links: NAMES.map((name, slot) => ({ id: 100 + slot, origin_id: -10, origin_slot: slot, target_id: 1, target_slot: slot, type: name === 'text' ? 'STRING' : 'FLOAT' })),
  }] },
} as unknown as Workflow);

const store = () => useWorkflowStore.getState();
const inner = () => store().workflow!.definitions!.subgraphs![0]!.nodes[0]!;
const hostValues = () => store().workflow!.nodes[0]!.widgets_values;

beforeEach(() => {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], activeSessionId: null, nodeTypes, savedWorkflowStates: {}, scopeStack: [{ type: 'root' }] });
  store().loadWorkflow(workflow(), 'file.json', { fresh: true, replaceActive: true });
  store().enterSubgraph(50);
  store().setPromotedWidgetForm({ nodeKey: inner().itemKey!, inputName: 'strength' }, 'input');
});

describe('demoting a socket-form promotion', () => {
  it('keeps the other host values when the slot is demoted from outside', () => {
    store().exitSubgraph();
    expect(store().demoteWidget({ boundarySlot: 0, subgraphId: 'sg', instanceNodeId: 50 })).toBe(true);
    expect(hostValues()).toEqual(['kept']);
    expect(inner().inputs[0]).toMatchObject({ link: null, widget: { name: 'strength' } });
  });

  it('keeps them when it is demoted from inside', () => {
    expect(store().demoteWidget({ nodeKey: inner().itemKey!, inputName: 'strength' })).toBe(true);
    expect(hostValues()).toEqual(['kept']);
    expect(inner().inputs[0]).toMatchObject({ link: null, widget: { name: 'strength' } });
  });
});
