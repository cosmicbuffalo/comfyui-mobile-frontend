import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import definitions from '@/utils/__tests__/fixtures/branchDefinitions.json';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { getInputWidgetDefinitions, getWidgetDefinitions, resolveSubgraphPlaceholderInputWidgetDefs } from '@/utils/widgetDefinitions';
import { buildDefaultConnectionInputs, buildDefaultWidgetValues } from '@/utils/workflowInputs';
import { findCompatibleSourceNodes, findCompatibleNodeTypesForInput } from '@/utils/connectionUtils';
import { makeLocationPointer } from '@/utils/mobileLayout';

const types = {
  ...definitions,
  Image: { input: {}, output: ['IMAGE'], name: 'Image' },
  Mask: { input: {}, output: ['MASK'], name: 'Mask' },
  Text: { input: {}, output: ['STRING'], name: 'Text' },
  ImageSink: { input: { required: { image: ['IMAGE'] } }, output: [], name: 'ImageSink' },
} as unknown as NodeTypes;
const SG = 'branch-graph';
function node(id: number, type: string): WorkflowNode {
  return { id, type, itemKey: makeLocationPointer({ type: 'node', nodeId: id, subgraphId: null }), pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {},
    inputs: buildDefaultConnectionInputs(types[type]).map(input => ({ ...input, link: null })),
    outputs: types[type].output.map(type => ({ name: 'output', type, links: null })),
    widgets_values: buildDefaultWidgetValues(types[type]),
  };
}
function fixture(subgraph: boolean, desktop = false): Workflow {
  const branch = node(3, 'BranchNode');
  const image = node(1, 'Image');
  const nodes = [image, node(2, 'Mask'), branch, node(4, 'Image'), node(5, 'Text'), node(6, 'ImageSink')];
  const links: Workflow['links'] = [];
  if (desktop) {
    branch.inputs[1] = { name: 'autogrow.branch0', label: 'Photo', link: 1, type: '*' };
    branch.inputs[2] = { name: 'autogrow.branch1', link: null, type: 'IMAGE' };
    branch.outputs[0].type = 'IMAGE';
    branch.widgets_values = ['Photo', ['Photo']];
    image.outputs[0].links = [1];
    links.push([1, 1, 0, 3, 1, 'IMAGE']);
  }
  const workflow: Workflow = { nodes, links, groups: [], config: {}, version: 1, last_node_id: 6, last_link_id: links.length };
  if (!subgraph) return workflow;
  for (const node of nodes) node.itemKey = makeLocationPointer({ type: 'node', nodeId: node.id, subgraphId: SG });
  const def: WorkflowSubgraphDefinition = { id: SG, nodes, links: links.map(([id, origin_id, origin_slot, target_id, target_slot, type]) => ({ id, origin_id, origin_slot, target_id, target_slot, type })), inputs: [], outputs: [], groups: [] };
  return { ...workflow, nodes: [{ ...node(1, 'Image'), id: 10, type: SG, inputs: [], outputs: [] }], links: [], definitions: { subgraphs: [def] } };
}
for (const subgraph of [false, true]) {
  describe(subgraph ? 'Branch in subgraph' : 'Branch at root', () => {
    const key = (id: number) => makeLocationPointer({ type: 'node', nodeId: id, subgraphId: subgraph ? SG : null });
    const current = () => useWorkflowStore.getState().workflow!;
    const nodes = () => subgraph ? current().definitions!.subgraphs![0].nodes : current().nodes;
    const branch = () => nodes().find(node => node.id === 3)!;
    const state = () => useWorkflowStore.getState();
    const prompt = () => buildPromptFromWorkflow(current(), types) as Record<string, { inputs: Record<string, unknown> }>;
    const queued = () => prompt()[subgraph ? '10:3' : '3'].inputs;
    const choices = () => getInputWidgetDefinitions(types, branch())[0].options;
    // Slot 0 is the group controller; members follow it.
    const slot = (member: number) => member + 1;
    const connect = (source: number, member: number) => state().connectNodes(key(source), 0, key(3), slot(member), 'IMAGE');
    const start = (desktop = false) => useWorkflowStore.setState({ workflow: fixture(subgraph, desktop), nodeTypes: types,
      scopeStack: subgraph ? [{ type: 'root' }, { type: 'subgraph', id: SG, placeholderNodeId: 10 }] : [{ type: 'root' }],
      itemKeyByPointer: {}, pointerByHierarchicalKey: {} });
    beforeEach(() => start());

    it('creates a combo and hidden derived array with wildcard sockets', () => {
      const added = state().addNode('BranchNode', subgraph ? { inSubgraphId: SG } : undefined)!;
      const fresh = nodes().find(node => node.id === added)!;
      expect(fresh.widgets_values).toEqual(['', []]);
      expect(fresh.inputs[slot(0)].type).toBe('*');
      expect(fresh.outputs[0].type).toBe('*');
      expect(getWidgetDefinitions(types, fresh)).toEqual([]);
      expect(getInputWidgetDefinitions(types, fresh)[0]).toMatchObject({ name: 'branch', type: 'COMBO', options: { options: [] } });
    });

    it('renames and adds connected labels in socket order, without changing an invalid selection', () => {
      start(true);
      state().setWidgetLabel(key(3), 'autogrow.branch0', 'First');
      expect(branch().widgets_values).toEqual(['Photo', ['First']]);
      expect(queued()).toMatchObject({ branch: 'Photo', branch_names: { __value__: ['First'] } });
      connect(4, 1);
      state().setWidgetLabel(key(3), 'autogrow.branch1', 'Second');
      state().updateNodeWidget(key(3), 0, 'Second', 'branch');
      expect(choices()).toMatchObject({ options: ['First', 'Second'] });
      expect(queued()).toMatchObject({ branch: 'Second', branch_names: { __value__: ['First', 'Second'] }, 'autogrow.branch1': [subgraph ? '10:4' : '4', 0] });
    });

    it('compacts disconnected links into the receiving slot and retains its label', () => {
      start(true);
      connect(4, 1);
      state().setWidgetLabel(key(3), 'autogrow.branch1', 'Second');
      state().updateNodeWidget(key(3), 0, 'Second', 'branch');
      state().disconnectInput(key(3), slot(0));
      expect(branch().inputs.filter(input => input.name.startsWith('autogrow.'))).toHaveLength(2);
      expect(branch().widgets_values).toEqual(['Second', ['Photo']]);
      expect(queued()).toMatchObject({ branch: 'Second', branch_names: { __value__: ['Photo'] }, 'autogrow.branch0': [subgraph ? '10:4' : '4', 0] });
      state().disconnectInput(key(3), slot(0));
      expect(branch().outputs[0].type).toBe('*');
      expect(branch().widgets_values).toEqual(['Second', []]);
    });

    it('removes a source and recomputes names on edit, save and reopen', () => {
      start(true);
      state().deleteNode(key(1), false);
      expect(branch().widgets_values).toEqual(['Photo', []]);
      expect(queued()).toMatchObject({ branch_names: { __value__: [] } });
      const saved = getWorkflowForPersistence(current())!;
      useWorkflowStore.setState({ workflow: JSON.parse(JSON.stringify(saved)) as Workflow });
      expect(branch().widgets_values).toEqual(['Photo', []]);
      expect(choices()).toMatchObject({ options: [] });
    });

    it('preserves stale imported snapshots at save, derives at queue, and updates on edit', () => {
      start(true);
      branch().inputs[slot(0)].label = 'Renamed';
      expect(queued()).toMatchObject({ branch: 'Photo', branch_names: { __value__: ['Renamed'] } });
      const saved = getWorkflowForPersistence(current())!;
      const savedBranch = (subgraph ? saved.definitions!.subgraphs![0].nodes : saved.nodes).find(node => node.id === 3)!;
      expect(savedBranch.widgets_values).toEqual(['Photo', ['Photo']]);
      state().setWidgetLabel(key(3), 'autogrow.branch0', 'Edited');
      expect(branch().widgets_values).toEqual(['Photo', ['Edited']]);
    });

    it('propagates MatchType through connections and filters incompatible sources', () => {
      start(true);
      connect(4, 1);
      expect(branch().outputs[0].type).toBe('IMAGE');
      expect(branch().inputs.filter(input => input.name.startsWith('autogrow.')).map(input => input.type)).toEqual(['IMAGE', 'IMAGE', 'IMAGE']);
      const scope = { ...current(), nodes: nodes(), links: [] };
      expect(findCompatibleSourceNodes(scope, 3, slot(2)).map(match => match.node.id)).toEqual([1, 4]);
      state().disconnectInput(key(3), slot(1));
      state().disconnectInput(key(3), slot(0));
      connect(2, 0);
      expect(branch().outputs[0].type).toBe('MASK');
      expect(branch().inputs[slot(1)].type).toBe('MASK');
    });

    it('removes a connected autogrow row with the same compaction as disconnect', () => {
      start(true);
      connect(4, 1);
      state().setWidgetLabel(key(3), 'autogrow.branch1', 'Second');
      state().updateNodeWidget(key(3), 0, { remove: 'autogrow.branch0' }, 'autogrow');
      expect(branch().widgets_values).toEqual(['Photo', ['Photo']]);
      expect(queued()).toMatchObject({ branch_names: { __value__: ['Photo'] }, 'autogrow.branch0': [subgraph ? '10:4' : '4', 0] });
      expect(branch().inputs.filter(input => input.name.startsWith('autogrow.'))).toHaveLength(2);
    });

    it('keeps a linked selector while deriving branch names', () => {
      start(true);
      state().connectNodes(key(5), 0, key(3), slot(2), 'STRING');
      state().setWidgetLabel(key(3), 'autogrow.branch0', 'Renamed');
      expect(queued()).toMatchObject({ branch: [subgraph ? '10:5' : '5', 0], branch_names: { __value__: ['Renamed'] } });
    });

    it('disconnects an incompatible consumer after its MatchType output changes', () => {
      const added = state().addNode('BranchNode', subgraph ? { inSubgraphId: SG } : undefined)!;
      const fresh = () => nodes().find(node => node.id === added)!;
      state().connectNodes(fresh().itemKey!, 0, key(6), 0, '*');
      state().connectNodes(key(2), 0, fresh().itemKey!, slot(0), 'MASK');
      expect(fresh().outputs[0].type).toBe('MASK');
      expect(nodes().find(node => node.id === 6)!.inputs[0].link).toBeNull();
      expect(fresh().outputs[0].links ?? []).toEqual([]);
    });

    it('compacts a Branch when an upstream MatchType change disconnects its first input', () => {
      start(true);
      state().disconnectInput(key(3), slot(0));
      const added = state().addNode('ComfySwitchNode', subgraph ? { inSubgraphId: SG } : undefined)!;
      const upstream = () => nodes().find(node => node.id === added)!;
      state().connectNodes(upstream().itemKey!, 0, key(3), slot(0), '*');
      connect(4, 1);
      state().setWidgetLabel(key(3), 'autogrow.branch1', 'Second');
      state().connectNodes(key(2), 0, upstream().itemKey!, 1, 'MASK');
      expect(branch().widgets_values).toEqual(['Photo', ['Photo']]);
      expect(queued()).toMatchObject({ 'autogrow.branch0': [subgraph ? '10:4' : '4', 0], branch_names: { __value__: ['Photo'] } });
    });

    it('positive control: preserves an untouched desktop-saved Branch prompt', () => {
      start(true);
      expect(queued()).toEqual({ branch: 'Photo', branch_names: { __value__: ['Photo'] }, 'autogrow.branch0': [subgraph ? '10:1' : '1', 0] });
    });
  });
}

it('offers MatchType node outputs in both add-source pickers', () => {
  expect(findCompatibleNodeTypesForInput(types, 'IMAGE').some(match => match.typeName === 'BranchNode')).toBe(true);
});

it('intersects allowed types and propagates through multiple MatchType groups', () => {
  const limited = structuredClone(types);
  limited.Limited = {
    ...types.ComfySwitchNode, input_order: undefined,
    input: { optional: {
      a: ['COMFY_MATCHTYPE_V3', { template: { template_id: 'one', allowed_types: 'IMAGE,MASK' } }],
      b: ['COMFY_MATCHTYPE_V3', { template: { template_id: 'one', allowed_types: 'IMAGE,MASK' } }],
      other: ['COMFY_MATCHTYPE_V3', { template: { template_id: 'two', allowed_types: 'STRING' } }],
    } }, output: ['COMFY_MATCHTYPE_V3', 'COMFY_MATCHTYPE_V3'], output_matchtypes: ['one', 'two'],
  };
  useWorkflowStore.setState({ workflow: fixture(false), nodeTypes: limited });
  const state = () => useWorkflowStore.getState();
  const added = state().addNode('Limited')!;
  const target = () => state().workflow!.nodes.find(node => node.id === added)!;
  expect(target().inputs.map(input => input.type)).toEqual(['IMAGE,MASK', 'IMAGE,MASK', 'STRING']);
  const source = state().workflow!.nodes.find(node => node.id === 1)!;
  state().connectNodes(source.itemKey!, 0, target().itemKey!, 0, 'IMAGE');
  expect(target().inputs.map(input => input.type)).toEqual(['IMAGE,MASK', 'IMAGE', 'STRING']);
  expect(target().outputs.map(output => output.type)).toEqual(['IMAGE', '*']);
  const mask = state().workflow!.nodes.find(node => node.id === 2)!;
  state().connectNodes(mask.itemKey!, 0, target().itemKey!, 1, 'MASK');
  expect(target().inputs[1].link).toBeNull();
  const nextId = state().addNode('ComfySwitchNode')!;
  const next = () => state().workflow!.nodes.find(node => node.id === nextId)!;
  state().connectNodes(target().itemKey!, 0, next().itemKey!, 1, 'IMAGE');
  expect(next().outputs[0].type).toBe('IMAGE');
  state().disconnectInput(target().itemKey!, 0);
  expect(next().outputs[0].type).toBe('*');
});

it('promotes a Branch selector with live options and retains its value through save/reopen', () => {
  const workflow = fixture(true, true);
  const def = workflow.definitions!.subgraphs![0];
  const branch = def.nodes.find(node => node.id === 3)!;
  const selectorSlot = branch.inputs.findIndex(input => input.name === 'branch');
  branch.inputs[selectorSlot].link = 2;
  def.inputs = [{ name: 'choice', type: 'STRING', linkIds: [2] }];
  def.links!.push({ id: 2, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: selectorSlot, type: 'STRING' });
  const host = workflow.nodes[0];
  host.inputs = [{ name: 'choice', type: 'STRING', link: null, widget: { name: 'branch' } }];
  host.widgets_values = ['Missing'];
  useWorkflowStore.setState({ workflow, nodeTypes: types, scopeStack: [{ type: 'root' }] });
  const shown = resolveSubgraphPlaceholderInputWidgetDefs(host, workflow, types);
  expect(shown[0]).toMatchObject({ type: 'COMBO', value: 'Missing', options: { options: ['Photo'] } });
  const saved = getWorkflowForPersistence(workflow)!;
  const reopened = JSON.parse(JSON.stringify(saved)) as Workflow;
  const prompt = buildPromptFromWorkflow(reopened, types) as Record<string, { inputs: Record<string, unknown> }>;
  expect(prompt['10:3'].inputs).toMatchObject({ branch: 'Missing', branch_names: { __value__: ['Photo'] } });
});
