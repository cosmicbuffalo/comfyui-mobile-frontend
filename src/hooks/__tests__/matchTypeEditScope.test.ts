import type { NodeTypes, Workflow } from '@/api/types';
import { beforeEach, describe, expect, it } from 'vitest';
import fixtures from '@/utils/__tests__/fixtures/matchTypeSavedScopes.json';
import { useWorkflowStore, stripWorkflowClientMetadata } from '@/hooks/useWorkflow';
import { isWorkflowModified } from '@/hooks/useWorkflow/signature';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { stripNamedWidgetValues } from '@/utils/restoreWidgetValues';
import { syncBranchAndMatchTypes } from '@/utils/branchNode';

for (const [index, fixture] of fixtures.entries()) {
  describe(`saved MatchType scope ${index + 1}`, () => {
    const workflow = fixture.workflow as unknown as Workflow;
    const types = fixture.types as unknown as NodeTypes;
    beforeEach(() => useWorkflowStore.setState({ workflow: null, originalWorkflow: null, nodeTypes: null,
      sessions: [], parkedSessions: {}, activeSessionId: null, scopeStack: [{ type: 'root' }],
      itemKeyByPointer: {}, pointerByHierarchicalKey: {} }));

    for (const typesFirst of [false, true]) {
      it(`opens and saves unchanged with node types arriving ${typesFirst ? 'before' : 'after'} load`, () => {
        const state = () => useWorkflowStore.getState();
        if (typesFirst) state().setNodeTypes(types);
        state().loadWorkflow(structuredClone(workflow));
        expect(isWorkflowModified(state().workflow, state().originalWorkflow)).toBe(false);
        const loaded = structuredClone(state().workflow!);
        state().setNodeTypes(types);
        expect(state().workflow).toEqual(loaded);
        expect(isWorkflowModified(state().workflow, state().originalWorkflow)).toBe(false);
        // The saved copy adds the name-keyed values, as stock does.
        expect(stripNamedWidgetValues(getWorkflowForPersistence(state().workflow)!, state().nodeTypes)).toEqual(stripWorkflowClientMetadata(loaded));
        expect(state().workflow!.nodes.map(node => [node.inputs, node.outputs]))
          .toEqual(workflow.nodes.map(node => [node.inputs, node.outputs]));
      });
    }

    it('preserves every saved type when a disconnected, unrelated node is edited', () => {
      const state = () => useWorkflowStore.getState();
      state().setNodeTypes(types);
      state().loadWorkflow(structuredClone(workflow));
      const restored = { ...state().workflow!, nodes: state().workflow!.nodes.map(node => {
        const saved = workflow.nodes.find(saved => saved.id === node.id)!;
        return { ...node, inputs: structuredClone(saved.inputs), outputs: structuredClone(saved.outputs) };
      }) };
      const originalNodes = structuredClone(restored.nodes);
      const extraTypes = { ...types, Source: { input: {}, output: ['IMAGE'], name: 'Source' },
        Sink: { input: { required: { image: ['COMFY_MATCHTYPE_V3', { template: { template_id: 'event', allowed_types: '*' } }] } }, output: ['COMFY_MATCHTYPE_V3'], output_matchtypes: ['event'], name: 'Sink' } } as unknown as NodeTypes;
      useWorkflowStore.setState({ workflow: restored, nodeTypes: extraTypes });
      const sourceId = state().addNode('Source')!;
      const sinkId = state().addNode('Sink')!;
      const key = (id: number) => state().workflow!.nodes.find(node => node.id === id)!.itemKey!;
      state().connectNodes(key(sourceId), 0, key(sinkId), 0, 'IMAGE');
      state().disconnectInput(key(sinkId), 0);
      expect(state().workflow!.nodes.filter(node => originalNodes.some(original => original.id === node.id))).toEqual(originalNodes);
    });

    it('does nothing without a connection or Branch-label event', () => {
      expect(syncBranchAndMatchTypes(workflow, types, structuredClone(workflow))).toBe(workflow);
    });
  });
}

it('updates only the touched Branch hidden array and never its MatchType types on a label edit', () => {
  const type = {
    input: { required: { autogrow: ['COMFY_AUTOGROW_V3', { template: { prefix: 'branch', min: 1, max: 32,
      input: { optional: { branch: ['COMFY_MATCHTYPE_V3', { template: { template_id: 'switch', allowed_types: '*' } }] } } } }],
      branch: ['STRING', { widgetType: 'COMFY_BRANCH_SELECTOR' }],
      branch_names: ['ARRAY', { widgetType: 'COMFY_BRANCH_INPUT_NAMES', socketless: true }] } },
    output: ['COMFY_MATCHTYPE_V3'], output_matchtypes: ['switch'], name: 'BranchNode',
  } as unknown as NodeTypes[string];
  const input = structuredClone(fixtures[0].workflow) as unknown as Workflow;
  const branch = { id: input.last_node_id + 1, type: 'BranchNode', itemKey: 'branch', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [{ name: 'autogrow.branch0', type: 'IMAGE', link: null, label: 'Old' }], outputs: [{ name: 'output', type: 'IMAGE', links: null }],
    widgets_values: ['Old', ['stale']], properties: {} } as Workflow['nodes'][number];
  input.nodes.push(branch, { ...structuredClone(branch), id: branch.id + 1, itemKey: 'other-branch' });
  useWorkflowStore.setState({ workflow: input, originalWorkflow: structuredClone(input), nodeTypes: { ...fixtures[0].types, BranchNode: type } as unknown as NodeTypes });
  useWorkflowStore.getState().setWidgetLabel('branch', 'autogrow.branch0', 'New');
  const current = useWorkflowStore.getState().workflow!;
  expect(current.nodes.at(-2)).toMatchObject({ widgets_values: ['Old', []], inputs: [{ type: 'IMAGE', label: 'New' }], outputs: [{ type: 'IMAGE' }] });
  expect(current.nodes.at(-1)).toEqual(input.nodes.at(-1));
});

it('delivers boundary move/remove events only to linked MatchType nodes', () => {
  const type = { input: { required: { value: ['COMFY_MATCHTYPE_V3', { template: { template_id: 'type', allowed_types: '*' } }] } },
    output: ['COMFY_MATCHTYPE_V3'], output_matchtypes: ['type'], name: 'Match' } as unknown as NodeTypes[string];
  const inner = { id: 1, itemKey: 'inner', type: 'Match', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [],
    inputs: [{ name: 'value', type: 'IMAGE', link: 1 }], outputs: [{ name: 'value', type: '*', links: [] }] } as Workflow['nodes'][number];
  const dormant = { ...structuredClone(inner), id: 2, itemKey: 'dormant', inputs: [{ name: 'value', type: 'IMAGE', link: null }] };
  const host = { ...structuredClone(inner), id: 10, itemKey: 'host', type: 'scope', inputs: [{ name: 'first', type: 'IMAGE', link: null }, { name: 'second', type: 'MASK', link: null }], outputs: [] };
  const workflow: Workflow = { nodes: [host], links: [], groups: [], config: {}, version: 1, last_node_id: 10, last_link_id: 1,
    definitions: { subgraphs: [{ id: 'scope', nodes: [inner, dormant], groups: [],
      inputs: [{ name: 'first', type: 'IMAGE', linkIds: [1] }, { name: 'second', type: 'MASK', linkIds: [] }], outputs: [],
      links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'IMAGE' }] }] } };
  useWorkflowStore.setState({ workflow, nodeTypes: { Match: type }, scopeStack: [{ type: 'root' }, { type: 'subgraph', id: 'scope', placeholderNodeId: 10 }] });
  const state = () => useWorkflowStore.getState();
  const nodes = () => state().workflow!.definitions!.subgraphs![0].nodes;
  expect(state().moveBoundarySlot('input', 0, 1)).toBe(true);
  expect(nodes()[0].outputs[0].type).toBe('IMAGE');
  expect(nodes()[1]).toEqual(dormant);
  state().removeBoundarySlot('input', 1);
  expect(nodes()[0].outputs[0].type).toBe('*');
  expect(nodes()[0].inputs[0]).toMatchObject({ type: '*', link: null });
  expect(nodes()[1]).toEqual(dormant);
});

it('propagates only the MatchType group receiving a connection event', () => {
  const template = (id: string) => ['COMFY_MATCHTYPE_V3', { template: { template_id: id, allowed_types: '*' } }];
  const types = { Match: { input: { required: { a: template('a'), b: template('b') } }, output: ['COMFY_MATCHTYPE_V3', 'COMFY_MATCHTYPE_V3'], output_matchtypes: ['a', 'b'] } } as unknown as NodeTypes;
  const source = { id: 1, type: 'Source', inputs: [], outputs: [{ name: 'image', type: 'IMAGE', links: [] }], properties: {}, widgets_values: [] } as unknown as Workflow['nodes'][number];
  const match = { id: 2, type: 'Match', inputs: [{ name: 'a', type: '*', link: null }, { name: 'b', type: 'MASK', link: null }],
    outputs: [{ name: 'a', type: '*', links: [] }, { name: 'b', type: 'MASK', links: [] }], properties: {}, widgets_values: [] } as unknown as Workflow['nodes'][number];
  const previous = { nodes: [source, match], links: [], groups: [], config: {}, version: 1, last_node_id: 2, last_link_id: 0 } as Workflow;
  const next = structuredClone(previous);
  next.nodes[1].inputs[0].link = 1;
  next.nodes[0].outputs[0].links = [1];
  next.links.push([1, 1, 0, 2, 0, 'IMAGE']);
  const result = syncBranchAndMatchTypes(next, types, previous);
  expect(result.nodes[1].outputs.map(output => output.type)).toEqual(['IMAGE', 'MASK']);
  expect(result.nodes[1].inputs[1]).toEqual(match.inputs[1]);
});
