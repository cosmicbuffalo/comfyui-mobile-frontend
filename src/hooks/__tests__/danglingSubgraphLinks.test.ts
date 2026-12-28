import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphLink } from '@/api/types';
import { useWorkflowStore, isWorkflowModified } from '../useWorkflow';
import { useWorkflowUndoStore } from '../useWorkflowUndo';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { findIntegrityProblems, summarizeProblems } from '@/utils/__tests__/helpers/linkIntegrity';

function def(name: string, required: Record<string, unknown>, output: string[] = []) {
  return {
    name, display_name: name, category: 'test', output_node: output.length === 0, description: '',
    input: { required }, input_order: { required: Object.keys(required) },
    output, output_name: output, output_is_list: output.map(() => false),
  };
}

const nodeTypes = {
  Source: def('Source', {}, ['MODEL']),
  Sink: def('Sink', { model: ['MODEL', {}], strength: ['FLOAT', { default: 1, min: 0, max: 10 }] }),
} as unknown as NodeTypes;

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [id * 100, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

const link = (id: number, origin_id: number, origin_slot: number, target_id: number, target_slot: number): WorkflowSubgraphLink =>
  ({ id, origin_id, origin_slot, target_id, target_slot, type: 'MODEL' });

/** A definition carrying the given extra links beside `Source → Sink → output`. */
function workflow(extra: WorkflowSubgraphLink[], sinkExtra: WorkflowNode['inputs'] = [], sinkType = 'Sink'): Workflow {
  const ids = (slot: (entry: WorkflowSubgraphLink) => boolean) => extra.filter(slot).map((entry) => entry.id);
  return {
    last_node_id: 50, last_link_id: 30, groups: [], config: {}, version: 0.4, links: [],
    nodes: [node(50, 'sg', { outputs: [{ name: 'out', type: 'MODEL', links: null }] })],
    definitions: { subgraphs: [{
      id: 'sg', name: 'Sub', inputs: [],
      outputs: [{ id: 'o', name: 'out', type: 'MODEL', linkIds: [2, ...ids((entry) => entry.target_id === -20)] }],
      nodes: [
        node(1, 'Source', { outputs: [{ name: 'MODEL', type: 'MODEL', links: [1, 2, ...ids((entry) => entry.origin_id === 1)] }] }),
        node(2, sinkType, { inputs: [{ name: 'model', type: 'MODEL', link: 1 }, ...sinkExtra], widgets_values: [1] }),
      ],
      links: [link(1, 1, 0, 2, 0), link(2, 1, 0, -20, 0), ...extra],
    }] },
  } as unknown as Workflow;
}

const stored = () => useWorkflowStore.getState().workflow!;
const definition = () => stored().definitions!.subgraphs![0]!;
const linkIds = () => definition().links!.map((entry) => entry.id);

beforeEach(() => {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], activeSessionId: null, nodeTypes, savedWorkflowStates: {} });
  useWorkflowUndoStore.setState({ histories: {}, feedback: null });
});

const load = (wf: Workflow) => useWorkflowStore.getState().loadWorkflow(wf, 'file.json', { fresh: true, replaceActive: true });

describe('unresolvable subgraph links on load', () => {
  // absent origin, absent target, boundary slot out of range both sides, unset slot
  const dead = [
    link(10, 99, 0, 2, 5), link(11, 1, 0, 98, 0), link(12, -10, 3, 2, 6),
    link(13, 1, 0, -20, 4), link(14, 1, 0, 2, -1),
  ];

  it('drops them with their slot caches and boundary references, without dirtying the file', () => {
    load(workflow(dead));
    expect(linkIds()).toEqual([1, 2]);
    expect(definition().nodes[0].outputs[0].links).toEqual([1, 2]);
    expect(definition().outputs![0].linkIds).toEqual([2]);
    expect(summarizeProblems(findIntegrityProblems(stored()))).toBe('none');
    expect(isWorkflowModified(stored(), useWorkflowStore.getState().originalWorkflow)).toBe(false);
  });

  it('survives save and reload, and undo returns to the pruned graph', () => {
    load(workflow(dead));
    const saved = structuredClone(getWorkflowForPersistence(stored())!);
    expect(saved.definitions!.subgraphs![0]!.links!.map((entry) => entry.id)).toEqual([1, 2]);
    load(saved);
    expect(getWorkflowForPersistence(stored())).toEqual(saved);
    expect((buildPromptFromWorkflow(stored(), nodeTypes) as Record<string, { inputs: unknown }>)['50:2'].inputs)
      .toEqual({ model: ['50:1', 0], strength: 1 });

    useWorkflowStore.getState().updateNodeWidget(definition().nodes[1].itemKey!, 0, 2);
    expect(definition().nodes[1].widgets_values).toEqual([2]);
    useWorkflowUndoStore.getState().undo();
    expect(definition().nodes[1].widgets_values).toEqual([1]);
    expect(linkIds()).toEqual([1, 2]);
  });

  // Stock drops these; mobile gives one the number of the output that lists it.
  const unnumbered = (names: number[], origin = 1, slot = -1) => {
    const wf = workflow([]);
    wf.nodes[0]!.outputs[0]!.links = [30];
    wf.nodes.push(node(60, 'Sink', { inputs: [{ name: 'model', type: 'MODEL', link: 30 }], widgets_values: [1] }));
    wf.links = [[30, 50, 0, 60, 0, 'MODEL']];
    const sg = wf.definitions!.subgraphs![0]!;
    sg.links![1] = link(2, origin, 0, -20, slot);
    sg.outputs = names.map((count, index) => ({ id: `o${index}`, name: index ? `out${index}` : 'out', type: 'MODEL', linkIds: count ? [2] : [] }));
    return wf;
  };
  const sinkInputs = () => (buildPromptFromWorkflow(stored(), nodeTypes) as Record<string, { inputs: unknown }>)['60'].inputs;

  it.each([
    ['unset', [1], -1, 0],
    ['past the last output', [1], 9, 0],
    ['unset, on the second output', [0, 1], -1, 1],
  ])('numbers an output link whose slot is %s, through save and reload', (_label, names, saved, slot) => {
    const wf = unnumbered(names, 1, saved);
    wf.nodes[0]!.outputs = names.map((_, index) => ({ name: index ? `out${index}` : 'out', type: 'MODEL', links: index === slot ? [30] : null }));
    wf.links = [[30, 50, slot, 60, 0, 'MODEL']];
    load(wf);
    for (let pass = 0; pass < 2; pass += 1) {
      expect(definition().links!.find((entry) => entry.id === 2)).toMatchObject({ origin_id: 1, target_id: -20, target_slot: slot });
      expect(definition().outputs![slot].linkIds).toEqual([2]);
      expect(sinkInputs()).toEqual({ model: ['50:1', 0], strength: 1 });
      expect(isWorkflowModified(stored(), useWorkflowStore.getState().originalWorkflow)).toBe(false);
      load(structuredClone(getWorkflowForPersistence(stored())!));
    }
  });

  it.each([
    ['no output names it', [0], 1],
    ['two outputs name it', [1, 1], 1],
    ['its origin is gone', [1], 99],
  ])('prunes an unnumbered output link when %s', (_label, names, origin) => {
    load(unnumbered(names, origin));
    expect(linkIds()).toEqual([1]);
    expect(definition().outputs!.map((output) => output.linkIds)).toEqual(names.map(() => []));
  });

  it('keeps the first link an output lists, and none beside a numbered one', () => {
    const wf = unnumbered([1]);
    const sg = wf.definitions!.subgraphs![0]!;
    sg.links!.unshift(link(3, 1, 0, -20, -1));
    sg.outputs![0].linkIds = [2, 3, 2];
    load(wf);
    expect(linkIds()).toEqual([1, 2]);
    expect(definition().outputs![0].linkIds).not.toContain(3);

    load(workflow([link(3, 1, 0, -20, -1)]));
    expect(linkIds()).toEqual([1, 2]);
    expect(definition().outputs![0].linkIds).toEqual([2]);
  });

  it('keeps what stock keeps: a missing output slot, and a missing input of a class the server defines', () => {
    load(workflow([link(10, 1, 7, 2, 1), link(11, 1, 0, 2, 9)], [{ name: 'later', type: 'MODEL', link: null }]));
    expect(linkIds()).toEqual([1, 2, 10, 11]);
  });

  it('follows an input that moved, rather than dropping its link', () => {
    load(workflow([link(10, 1, 0, 2, 9)], [{ name: 'other', type: 'MODEL', link: 10 }]));
    expect(definition().links!.find((entry) => entry.id === 10)!.target_slot).toBe(1);
  });

  it('drops a link to an input a class the server does not define has lost', () => {
    load(workflow([link(10, 1, 0, 2, 9)], [{ name: 'other', type: 'MODEL', link: null }], 'Uninstalled'));
    expect(linkIds()).toEqual([1, 2, 10]);
    const gone = workflow([link(10, 1, 0, 2, 9)], [], 'Uninstalled');
    // The saved name that referenced the link is on no input that could hold it.
    gone.definitions!.subgraphs![0]!.nodes.push(
      node(3, 'Uninstalled', { inputs: [{ name: 'elsewhere', type: 'MODEL', link: 10 }] }));
    load(gone);
    expect(linkIds()).toEqual([1, 2]);
  });
});
