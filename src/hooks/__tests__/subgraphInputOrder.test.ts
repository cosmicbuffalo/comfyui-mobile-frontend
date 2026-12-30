import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import { useWorkflowStore, isWorkflowModified } from '../useWorkflow';
import { useWorkflowUndoStore } from '../useWorkflowUndo';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { findIntegrityProblems, summarizeProblems } from '@/utils/__tests__/helpers/linkIntegrity';

const nodeTypes = {
  Source: {
    name: 'Source', display_name: 'Source', category: 'test', description: '', output_node: false,
    input: { required: {} }, output: ['*'], output_name: ['out'],
  },
  Sampler: {
    name: 'Sampler', display_name: 'Sampler', category: 'test', description: '', output_node: true,
    input: { required: {
      strength: ['FLOAT', { default: 1 }], model: ['MODEL'], text: ['STRING', { default: '' }], image: ['INT', { forceInput: true }],
      extra: ['INT', { default: 7 }],
    } },
    input_order: { required: ['strength', 'model', 'text', 'image', 'extra'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

const NAMES = ['strength', 'model', 'text', 'image'] as const;
const TYPES = ['FLOAT', 'MODEL', 'STRING', 'INT'];
const WIDGETS = new Set(['strength', 'text']);
const HOSTS = [50, 60];

/** Inputs saved with widgets and sockets interleaved, and two populated instances. */
function workflow({ named = false } = {}): Workflow {
  const links: unknown[] = [];
  const hosts = HOSTS.map((id, host) => {
    const values = [host + 0.25, `prompt ${host}`];
    return {
      id, type: 'sg', pos: [0, id], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
      inputs: NAMES.map((name, slot) => {
        let link: number | null = null;
        if (!WIDGETS.has(name)) {
          link = links.length + 1;
          links.push([link, id + slot, 0, id, slot, TYPES[slot]]);
        }
        return { name, type: TYPES[slot], link, ...(WIDGETS.has(name) ? { widget: { name } } : {}) };
      }),
      widgets_values: values,
      ...(named ? { widgets_values_named: { strength: values[0], text: values[1] } } : {}),
    };
  });
  const sources = HOSTS.flatMap((id) => [1, 3].map((slot) => ({
    id: id + slot, type: 'Source', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [], inputs: [],
    outputs: [{ name: 'out', type: '*', links: links.filter((l) => (l as number[])[1] === id + slot).map((l) => (l as number[])[0]) }],
  })));
  const inner = NAMES.map((name, slot) => ({ id: 100 + slot, origin_id: -10, origin_slot: slot, target_id: 1, target_slot: slot, type: TYPES[slot] }));
  return {
    nodes: [...sources, ...hosts], links, groups: [], config: {}, version: 0.4, last_node_id: 80, last_link_id: 200,
    definitions: { subgraphs: [{
      id: 'sg', name: 'Sub', outputs: [],
      inputs: NAMES.map((name, slot) => ({ id: `id-${name}`, name, type: TYPES[slot], linkIds: [100 + slot] })),
      nodes: [{
        id: 1, type: 'Sampler', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
        inputs: [
          ...NAMES.map((name, slot) => ({ name, type: TYPES[slot], link: 100 + slot, ...(WIDGETS.has(name) ? { widget: { name } } : {}) })),
          { name: 'extra', type: 'INT', link: null, widget: { name: 'extra' } },
        ],
        widgets_values: [1, '', 7],
      }],
      links: inner,
    }] },
  } as unknown as Workflow;
}

const store = () => useWorkflowStore.getState();
const definition = (): WorkflowSubgraphDefinition => store().workflow!.definitions!.subgraphs![0]!;
const order = () => definition().inputs!.map((input) => input.name);
const host = (id: number) => store().workflow!.nodes.find((node) => node.id === id)!;
/** Each instance's values by name, and the source each linked input is fed from. */
const state = () => HOSTS.map((id) => {
  const widgets = host(id).inputs.filter((input) => input.widget).map((input) => input.name);
  const values = host(id).widgets_values as unknown[];
  return {
    values: Object.fromEntries(widgets.map((name, index) => [name, values[index]])),
    sources: Object.fromEntries(host(id).inputs.flatMap((input, slot) => {
      if (input.link == null) return [];
      const link = store().workflow!.links.find((entry) => entry[0] === input.link)!;
      expect([link[3], link[4]]).toEqual([id, slot]);
      return [[input.name, link[1]]];
    })),
  };
});
const sent = (wf: Workflow) => Object.fromEntries(Object.entries(buildPromptFromWorkflow(wf, nodeTypes) as Record<string, { class_type: string; inputs: object }>)
  .filter(([, entry]) => entry.class_type === 'Sampler').map(([key, entry]) => [key, entry.inputs]));
const load = (wf: Workflow) => store().loadWorkflow(wf, 'file.json', { fresh: true, replaceActive: true });
const expected = (id: number, index: number) => ({
  values: { strength: index + 0.25, text: `prompt ${index}` },
  sources: { model: id + 1, image: id + 3 },
});
const sound = () => expect(summarizeProblems(findIntegrityProblems(store().workflow!))).toBe('none');

function enter() {
  store().enterSubgraph(50);
}
const innerKey = () => definition().nodes[0]!.itemKey!;

beforeEach(() => {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], activeSessionId: null, nodeTypes, savedWorkflowStates: {}, scopeStack: [{ type: 'root' }] });
  useWorkflowUndoStore.setState({ histories: {}, feedback: null });
});

describe('widgetless-first subgraph inputs', () => {
  it.each([false, true])('reorders a loaded boundary with every instance (named values: %s)', (named) => {
    const before = sent(workflow({ named }));
    load(workflow({ named }));
    expect(order()).toEqual(['model', 'image', 'strength', 'text']);
    expect(host(50).inputs.map((input) => input.name)).toEqual(order());
    expect(state()).toEqual([expected(50, 0), expected(60, 1)]);
    expect(sent(store().workflow!)).toEqual(before);
    expect(definition().links!.map((link) => [link.origin_slot, link.target_slot])).toEqual([[2, 0], [0, 1], [3, 2], [1, 3]]);
    sound();
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);

    const saved = structuredClone(getWorkflowForPersistence(store().workflow)!);
    expect((saved.nodes.find((node) => node.id === 60) as unknown as { widgets_values_named: object }).widgets_values_named)
      .toEqual({ strength: 1.25, text: 'prompt 1' });
    load(saved);
    expect(getWorkflowForPersistence(store().workflow)).toEqual(saved);
    expect(state()).toEqual([expected(50, 0), expected(60, 1)]);
  });

  it('keeps floating links on the same boundary input and each instance', () => {
    const file = workflow();
    const inner = { id: 120, origin_id: -10, origin_slot: 1, target_id: -1, target_slot: -1, type: 'MODEL', parentId: 7 };
    file.definitions!.subgraphs![0].floatingLinks = [inner];
    file.floatingLinks = HOSTS.map(id => ({
      id: id + 100, origin_id: -1, origin_slot: -1, target_id: id, target_slot: 0, type: 'FLOAT',
    }));
    load(file);
    const saved = getWorkflowForPersistence(store().workflow)!;
    expect(saved.definitions!.subgraphs![0].floatingLinks).toEqual([{ ...inner, origin_slot: 0 }]);
    expect(saved.floatingLinks).toEqual(file.floatingLinks.map(link => ({ ...link, target_slot: 2 })));
  });

  it('moves floating links with a manually reordered input', () => {
    const file = workflow();
    file.definitions!.subgraphs![0].floatingLinks = [{ id: 120, origin_id: -10, origin_slot: 0, target_id: -1, target_slot: -1, type: 'FLOAT' }];
    file.floatingLinks = [{ id: 121, origin_id: -1, origin_slot: -1, target_id: 50, target_slot: 0, type: 'FLOAT' }];
    load(file);
    enter();
    store().moveBoundarySlot('input', 2, 3);
    expect(definition().floatingLinks![0].origin_slot).toBe(3);
    expect(store().workflow!.floatingLinks![0].target_slot).toBe(3);
  });

  it('orders a tab loaded before its definitions arrived', () => {
    useWorkflowStore.setState({ nodeTypes: null });
    load(workflow());
    store().setNodeTypes(nodeTypes);
    expect(order()).toEqual(['model', 'image', 'strength', 'text']);
    expect(state()).toEqual([expected(50, 0), expected(60, 1)]);
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);
  });

  it('puts an input that gains its first widget last, and one that loses it first', () => {
    load(workflow());
    enter();
    // `image` lets go of its socket and drives a widget instead.
    store().connectBoundaryInput(1, [{ nodeKey: innerKey(), inputSlot: 4 }]);
    expect(order()).toEqual(['model', 'strength', 'text', 'image']);
    for (const [index, id] of HOSTS.entries()) {
      expect(state()[index]).toEqual({
        values: { strength: index + 0.25, text: `prompt ${index}`, image: 7 },
        sources: { model: id + 1, image: id + 3 },
      });
    }
    sound();

    store().disconnectBoundaryLink('input', order().indexOf('strength'), 1, 0);
    expect(order()).toEqual(['model', 'strength', 'text', 'image']);
    expect(state()[0]!.values).toEqual({ text: 'prompt 0', image: 7 });
    sound();

    useWorkflowUndoStore.getState().undo();
    useWorkflowUndoStore.getState().undo();
    expect(order()).toEqual(['model', 'image', 'strength', 'text']);
    expect(state()).toEqual([expected(50, 0), expected(60, 1)]);
  });

  it('keeps a moved slot on its side of the partition', () => {
    load(workflow());
    enter();
    store().moveBoundarySlot('input', 0, 3);
    expect(order()).toEqual(['image', 'model', 'strength', 'text']);
    expect(state()).toEqual([expected(50, 0), expected(60, 1)]);
    sound();
  });
});
