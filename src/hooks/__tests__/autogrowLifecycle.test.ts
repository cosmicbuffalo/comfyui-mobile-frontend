import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore, isWorkflowModified } from '../useWorkflow';
import { useWorkflowUndoStore } from '../useWorkflowUndo';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { findCompatibleSourceNodes } from '@/utils/connectionUtils';
import { findIntegrityProblems, summarizeProblems } from '@/utils/__tests__/helpers/linkIntegrity';

const nodeTypes = {
  Source: {
    name: 'Source', display_name: 'Source', category: 'test', description: '', output_node: false,
    input: { required: {} }, output: ['IMAGE'], output_name: ['IMAGE'],
  },
  Batch: {
    name: 'Batch', display_name: 'Batch', category: 'test', description: '', output_node: true,
    input: { required: { images: ['COMFY_AUTOGROW_V3', { template: { input: { required: { image: ['IMAGE', {}] } }, prefix: 'image', min: 1, max: 6 } }] } },
    input_order: { required: ['images'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

/** `members` maps an ordinal to the source feeding it, or null for a spare socket. */
function workflow(members: Array<[number, number | null]>, { controller = false, subgraph = false } = {}): Workflow {
  const linked = members.filter((entry): entry is [number, number] => entry[1] !== null);
  const sources = linked.map(([, source], index): WorkflowNode => ({
    id: source, type: 'Source', pos: [0, source * 100], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [],
    inputs: [], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [index + 1] }],
  }));
  const offset = controller ? 1 : 0;
  const batch: WorkflowNode = {
    id: 9, type: 'Batch', pos: [300, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [], outputs: [],
    inputs: [
      ...(controller ? [{ name: 'images', type: 'COMFY_AUTOGROW_V3', link: null }] : []),
      ...members.map(([ordinal, source]) => ({
        name: `images.image${ordinal}`, type: 'IMAGE', link: source === null ? null : linked.findIndex(entry => entry[0] === ordinal) + 1,
      })),
    ],
  };
  const tuples = linked.map(([ordinal, source], index) =>
    [index + 1, source, 0, 9, offset + members.findIndex(entry => entry[0] === ordinal), 'IMAGE'] as const);
  const base = { nodes: [...sources, batch], links: tuples.map(tuple => [...tuple]), groups: [], config: {}, version: 0.4, last_node_id: 50, last_link_id: 20 };
  if (!subgraph) return base as unknown as Workflow;
  return {
    ...base,
    nodes: [{ id: 50, type: 'sg', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [], inputs: [], outputs: [] }],
    links: [],
    definitions: { subgraphs: [{
      id: 'sg', name: 'Sub', inputs: [], outputs: [], nodes: base.nodes,
      links: tuples.map(([id, origin_id, origin_slot, target_id, target_slot, type]) => ({ id, origin_id, origin_slot, target_id, target_slot, type })),
    }] },
  } as unknown as Workflow;
}

const store = () => useWorkflowStore.getState();
const scope = () => store().workflow!.definitions?.subgraphs?.[0] ?? store().workflow!;
const batch = () => scope().nodes.find(node => node.id === 9)!;
const names = () => batch().inputs.map(input => input.name);
/** Each member's source node, read from the link table and checked against its target slot. */
const sources = () => Object.fromEntries(batch().inputs.flatMap((input, slot) => {
  if (input.link == null) return [];
  const link = scope().links!.find(entry => (Array.isArray(entry) ? entry[0] : entry.id) === input.link)!;
  const [origin, target, targetSlot] = Array.isArray(link) ? [link[1], link[3], link[4]] : [link.origin_id, link.target_id, link.target_slot];
  expect([target, targetSlot]).toEqual([9, slot]);
  return [[input.name, origin]];
}));
const sent = () => Object.entries(buildPromptFromWorkflow(store().workflow!, nodeTypes) as Record<string, { class_type: string; inputs: Record<string, unknown> }>)
  .find(([, entry]) => entry.class_type === 'Batch')![1].inputs;
const load = (wf: Workflow) => store().loadWorkflow(wf, 'file.json', { fresh: true, replaceActive: true });
const members = (count: number) => Array.from({ length: count }, (_, i) => `images.image${i}`);

beforeEach(() => {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], activeSessionId: null, nodeTypes, savedWorkflowStates: {} });
  useWorkflowUndoStore.setState({ histories: {}, feedback: null });
});

for (const subgraph of [false, true]) {
  describe(`Autogrow groups ${subgraph ? 'in a subgraph' : 'at the root'}`, () => {
    it('restores the controller and the gaps up to a high linked member without renaming links', () => {
      load(workflow([[0, 1], [4, 2]], { subgraph }));
      expect(names()).toEqual(['images', ...members(6)]);
      expect(sources()).toEqual({ 'images.image0': 1, 'images.image4': 2 });
      expect(Object.keys(sent()).sort()).toEqual(['images.image0', 'images.image4']);
      expect(summarizeProblems(findIntegrityProblems(store().workflow!))).toBe('none');
      expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);
    });

    it('restores a missing input link before inserting the controller', () => {
      const file = workflow([[2, 1]], { subgraph });
      const graph = file.definitions?.subgraphs?.[0] ?? file;
      graph.nodes[1].inputs[0].link = null;
      load(file);
      expect(sources()).toEqual({ 'images.image2': 1 });
      expect(sent()).toEqual({ 'images.image2': [subgraph ? '50:1' : '1', 0] });
    });

    it('trims spare members past the first free one', () => {
      load(workflow([[0, 1], [1, null], [2, null], [3, null]], { controller: true, subgraph }));
      // The highest saved member is restored, then everything past the spare goes.
      expect(names()).toEqual(['images', ...members(2)]);
    });

    it('survives save and reload', () => {
      load(workflow([[2, 1]], { subgraph }));
      const saved = structuredClone(getWorkflowForPersistence(store().workflow)!);
      load(saved);
      expect(getWorkflowForPersistence(store().workflow)).toEqual(saved);
      expect(names()).toEqual(['images', ...members(4)]);
      expect(sources()).toEqual({ 'images.image2': 1 });
    });

    it('packs later links forward on disconnect, and undo puts them back', () => {
      load(workflow([[0, 1], [1, 2], [2, 3], [3, null]], { controller: true, subgraph }));
      store().disconnectInput(batch().itemKey!, names().indexOf('images.image1'));
      expect(sources()).toEqual({ 'images.image0': 1, 'images.image1': 3 });
      expect(names()).toEqual(['images', ...members(3)]);
      expect(sent()).toMatchObject({ 'images.image1': [subgraph ? '50:3' : '3', 0] });
      expect(sent()).not.toHaveProperty('images.image2');
      expect(summarizeProblems(findIntegrityProblems(store().workflow!))).toBe('none');

      useWorkflowUndoStore.getState().undo();
      expect(sources()).toEqual({ 'images.image0': 1, 'images.image1': 2, 'images.image2': 3 });
    });

    it('packs when the source of a member is deleted', () => {
      load(workflow([[0, 1], [1, 2], [2, null]], { controller: true, subgraph }));
      store().deleteNode(scope().nodes.find(node => node.id === 1)!.itemKey!, false);
      expect(sources()).toEqual({ 'images.image0': 2 });
      expect(names()).toEqual(['images', ...members(2)]);
    });
  });
}

describe('the group controller', () => {
  it('takes no node output', () => {
    load(workflow([[0, 1], [1, null]]));
    expect(findCompatibleSourceNodes(store().workflow!, 9, 0)).toEqual([]);
    store().connectNodes(scope().nodes[0].itemKey!, 0, batch().itemKey!, 0, 'IMAGE');
    expect(batch().inputs[0]).toMatchObject({ name: 'images', link: null });
    expect(store().workflow!.links).toHaveLength(1);
  });

  it('replaces the members while a subgraph input drives it', () => {
    const wf = workflow([[0, null]], { controller: true, subgraph: true });
    const definition = wf.definitions!.subgraphs![0]!;
    definition.inputs = [{ id: 'i', name: 'images', type: 'COMFY_AUTOGROW_V3', linkIds: [7] }];
    definition.links = [{ id: 7, origin_id: -10, origin_slot: 0, target_id: 9, target_slot: 0, type: 'COMFY_AUTOGROW_V3' }];
    definition.nodes[definition.nodes.length - 1].inputs[0].link = 7;
    load(wf);
    expect(names()).toEqual(['images']);
    expect(batch().inputs[0].link).toBe(7);
  });
});
