import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore, isWorkflowModified } from '../useWorkflow';
import { useWorkflowUndoStore } from '../useWorkflowUndo';
import { useGenerationSettingsStore } from '../useGenerationSettings';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { queueAndGetPromptRequest } from './helpers/queueAndGetEmbeddedWorkflow';
import { lockOwnedGroups } from '@/utils/lockOwnedGroups';
import { applyWidgetVariation, variationOptionsFor, type WidgetVariationSpec } from '@/utils/widgetVariations';
import { getInputWidgetDefinitions, getWidgetDefinitions, resolveSubgraphPlaceholderInputWidgetDefs, resolveSubgraphPlaceholderWidgetDefs } from '@/utils/widgetDefinitions';
import * as stockSettings from '@/utils/stockSettings';
import { supportsPinnedWidgetEditor } from '@/utils/pinnedWidgetSupport';
import { findIntegrityProblems, summarizeProblems } from '@/utils/__tests__/helpers/linkIntegrity';

const nodeTypes = {
  Source: {
    name: 'Source', display_name: 'Source', category: 'test', description: '', output_node: false,
    input: { required: {} }, output: ['IMAGE'], output_name: ['IMAGE'],
  },
  Video: {
    name: 'Video', display_name: 'Video', category: 'test', description: '', output_node: true,
    input: { required: {
      mode: ['COMFY_DYNAMICCOMBO_V3', { options: [
        { key: 'a', inputs: { required: { strength: ['FLOAT', { default: 1 }] } } },
        { key: 'b', inputs: { required: { scale: ['INT', { default: 2 }], image: ['IMAGE', {}] } } },
      ] }],
      videos: ['COMFY_AUTOGROW_V3', { template: { input: { required: { video: ['IMAGE', {}] } }, prefix: 'video', min: 1, max: 4 } }],
      steps: ['INT', { default: 1 }],
    } },
    input_order: { required: ['mode', 'videos', 'steps'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

type Slot = [name: string, type: string, source: number | null, widget: boolean];

/** A subgraph node as stock saves it: each promoted group followed by its children. */
const HOSTS: Record<number, { inputs: Slot[]; values: unknown[] }> = {
  50: {
    inputs: [
      ['videos', 'COMFY_AUTOGROW_V3', null, false], ['videos.video0', 'IMAGE', 2, false], ['videos.video1', 'IMAGE', null, false],
      ['mode', 'COMFY_DYNAMICCOMBO_V3', null, true], ['mode.strength', 'FLOAT', null, true],
      ['steps', 'INT', null, true],
    ],
    values: ['a', 0.5, 20],
  },
  60: {
    inputs: [
      ['videos', 'COMFY_AUTOGROW_V3', null, false], ['videos.video0', 'IMAGE', 4, false],
      ['mode', 'COMFY_DYNAMICCOMBO_V3', null, true], ['mode.scale', 'INT', null, true], ['mode.image', 'IMAGE', 3, false],
      ['steps', 'INT', null, true],
    ],
    values: ['b', 3, 30],
  },
};

function workflow(): Workflow {
  const links: unknown[] = [];
  const hosts = Object.entries(HOSTS).map(([key, host]) => {
    const id = Number(key);
    const widgets = host.inputs.filter((input) => input[3]).map((input) => input[0]);
    return {
      id, type: 'sg', pos: [0, id], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
      inputs: host.inputs.map(([name, type, source, widget], slot) => {
        let link: number | null = null;
        if (source !== null) {
          link = links.length + 1;
          links.push([link, source, 0, id, slot, type]);
        }
        return { name, type, link, ...(widget ? { widget: { name } } : {}) };
      }),
      widgets_values: host.values,
      widgets_values_named: Object.fromEntries(widgets.map((name, index) => [name, host.values[index]])),
    };
  });
  const sources = [2, 3, 4].map((id) => ({
    id, type: 'Source', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [], inputs: [],
    outputs: [{ name: 'IMAGE', type: 'IMAGE', links: links.filter((l) => (l as number[])[1] === id).map((l) => (l as number[])[0]) }],
  }));
  const boundary: Array<[string, string, number]> = [['videos', 'COMFY_AUTOGROW_V3', 3], ['mode', 'COMFY_DYNAMICCOMBO_V3', 0], ['steps', 'INT', 4]];
  return {
    nodes: [...sources, ...hosts], links, groups: [], config: {}, version: 0.4, last_node_id: 80, last_link_id: 200,
    definitions: { subgraphs: [{
      id: 'sg', name: 'Sub', outputs: [],
      inputs: boundary.map(([name, type], slot) => ({ id: name, name, type, linkIds: [100 + slot] })),
      nodes: [{
        id: 1, type: 'Video', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
        inputs: [
          { name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', link: 101, widget: { name: 'mode' } },
          { name: 'mode.scale', type: 'INT', link: null, widget: { name: 'mode.scale' } },
          { name: 'mode.image', type: 'IMAGE', link: null },
          { name: 'videos', type: 'COMFY_AUTOGROW_V3', link: 100 },
          { name: 'steps', type: 'INT', link: 102, widget: { name: 'steps' } },
        ],
        widgets_values: ['b', 9, 1],
      }],
      links: boundary.map(([, type, target], slot) => ({ id: 100 + slot, origin_id: -10, origin_slot: slot, target_id: 1, target_slot: target, type })),
    }] },
  } as unknown as Workflow;
}

/** Another level: an outer subgraph holding one instance, promoting its groups again. */
function nested(): Workflow {
  const wf = workflow();
  const inner = wf.nodes.find((node) => node.id === 60)!;
  const outer = structuredClone(inner);
  const innerCopy = { ...structuredClone(inner), id: 7, widgets_values: ['a', 1], widgets_values_named: { mode: 'a', steps: 1 } };
  innerCopy.inputs = [
    { name: 'videos', type: 'COMFY_AUTOGROW_V3', link: 300 },
    { name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', link: 301, widget: { name: 'mode' } },
    { name: 'steps', type: 'INT', link: 302, widget: { name: 'steps' } },
  ];
  outer.type = 'outer';
  wf.nodes = [...wf.nodes.filter((node) => node.id !== 50 && node.id !== 60), outer];
  wf.links = wf.links.filter((link) => link[3] === 60);
  for (const source of wf.nodes.filter((node) => node.type === 'Source')) {
    source.outputs[0]!.links = wf.links.filter((link) => link[1] === source.id).map((link) => link[0]);
  }
  const names: Array<[string, string, number]> = [['videos', 'COMFY_AUTOGROW_V3', 0], ['mode', 'COMFY_DYNAMICCOMBO_V3', 1], ['steps', 'INT', 2]];
  wf.definitions!.subgraphs!.push({
    id: 'outer', name: 'Outer', outputs: [],
    inputs: names.map(([name, type], slot) => ({ id: name, name, type, linkIds: [300 + slot] })),
    nodes: [innerCopy],
    links: names.map(([, type, target], slot) => ({ id: 300 + slot, origin_id: -10, origin_slot: slot, target_id: 7, target_slot: target, type })),
  } as never);
  return wf;
}

/**
 * The copy stock embeds in outputs and queue entries, and what it saves after
 * loading one: every unlinked, unlabelled widget input is left out
 * (compressWidgetInputSlots). The values stay.
 */
function compressed(wf = workflow()): Workflow {
  for (const node of wf.nodes.filter((entry) => entry.type === 'sg')) {
    node.inputs = node.inputs.filter((input) => !(input.widget && input.link === null));
    node.inputs.forEach((input, slot) => {
      if (input.link != null) wf.links.find((link) => link[0] === input.link)![4] = slot;
    });
  }
  return wf;
}

/** An outer subgraph promoting one child of the instance inside it. */
function wrapped(): Workflow {
  const wf = workflow();
  const inner = wf.nodes.find((node) => node.id === 60)!;
  const innerCopy = { ...structuredClone(inner), id: 7 };
  innerCopy.inputs = innerCopy.inputs.map((input) => ({ ...input, link: input.name === 'mode.scale' ? 300 : null }));
  wf.nodes = [{ ...structuredClone(inner), type: 'outer',
    inputs: [{ name: 'mode.scale', type: 'INT', link: null, widget: { name: 'mode.scale' } }],
    widgets_values: [7], widgets_values_named: { 'mode.scale': 7 } } as never];
  wf.links = [];
  wf.definitions!.subgraphs!.push({
    id: 'outer', name: 'Outer', outputs: [],
    inputs: [{ id: 'mode.scale', name: 'mode.scale', type: 'INT', linkIds: [300] }],
    nodes: [innerCopy],
    links: [{ id: 300, origin_id: -10, origin_slot: 0, target_id: 7, target_slot: innerCopy.inputs.findIndex((input) => input.name === 'mode.scale'), type: 'INT' }],
  } as never);
  return wf;
}

/** An instance that owns children, inside another subgraph. */
function placedInside(): Workflow {
  const wf = workflow();
  const inner = wf.nodes.find((node) => node.id === 50)!;
  const copy = { ...structuredClone(inner), id: 7, inputs: inner.inputs.map((input) => ({ ...input, link: null })) };
  wf.nodes = [{ ...structuredClone(inner), type: 'outer', inputs: [], widgets_values: [], widgets_values_named: {} } as never];
  wf.links = [];
  wf.definitions!.subgraphs!.push({ id: 'outer', name: 'Outer', inputs: [], outputs: [], nodes: [copy], links: [] } as never);
  return wf;
}

/** As stock saves it: a plain widget follows the group, and the interior has no child slots. */
function fedInterior(): { wf: Workflow; types: NodeTypes; saved: unknown[] } {
  const types = structuredClone(nodeTypes);
  types.Video!.input!.required!.thinking = ['BOOLEAN', { default: false }];
  types.Video!.input_order!.required!.push('thinking');
  const wf = workflow();
  const inner = wf.definitions!.subgraphs![0]!.nodes[0]! as unknown as Record<string, unknown>;
  (inner.inputs as unknown[]).splice(1, 2);
  for (const link of wf.definitions!.subgraphs![0]!.links as unknown as Array<{ target_slot: number }>) {
    if (link.target_slot > 2) link.target_slot -= 2;
  }
  (inner.inputs as unknown[]).push({ name: 'thinking', type: 'BOOLEAN', link: null, widget: { name: 'thinking' } });
  inner.widgets_values = ['b', 7, false];
  inner.widgets_values_named = { mode: 'b', steps: 7, thinking: false };
  return { wf, types, saved: [['b', 7, false], { mode: 'b', steps: 7, thinking: false }] };
}

const store = () => useWorkflowStore.getState();
const host = (id: number) => store().workflow!.nodes.find((node) => node.id === id)!;
const load = (wf: Workflow) => store().loadWorkflow(wf, 'file.json', { fresh: true, replaceActive: true });
const sent = (wf: Workflow) => Object.fromEntries(Object.entries(buildPromptFromWorkflow(wf, nodeTypes) as Record<string, { class_type: string; inputs: object }>)
  .filter(([, entry]) => entry.class_type === 'Video').map(([key, entry]) => [key, entry.inputs]));
const sound = () => expect(summarizeProblems(findIntegrityProblems(store().workflow!))).toBe('none');
/** What a file holds for its subgraph nodes, with each link read back to its source. */
const saved = (wf: Workflow) => wf.nodes.filter((node) => node.type === 'sg').map((node) => ({
  id: node.id,
  inputs: node.inputs.map((input, slot) => {
    const link = input.link == null ? null : wf.links.find((entry) => entry[0] === input.link)!;
    if (link) expect([link[3], link[4]]).toEqual([node.id, slot]);
    return [input.name, link ? link[1] : null];
  }),
  values: node.widgets_values,
  named: (node as unknown as { widgets_values_named?: object }).widgets_values_named,
}));
const fileHosts = () => saved(workflow());

const PROMPT = {
  '50:1': { mode: 'a', 'mode.strength': 0.5, 'videos.video0': ['2', 0], steps: 20 },
  '60:1': { mode: 'b', 'mode.scale': 3, 'mode.image': ['3', 0], 'videos.video0': ['4', 0], steps: 30 },
};

beforeEach(() => {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], activeSessionId: null, nodeTypes, savedWorkflowStates: {}, scopeStack: [{ type: 'root' }] });
  useWorkflowUndoStore.setState({ histories: {}, feedback: null });
});

afterEach(() => vi.unstubAllGlobals());

describe('promoted dynamic groups', () => {
  it.each([false, true])('queues each instance as it is, embedding stock layout (obfuscated paths: %s)', async (obfuscate) => {
    useGenerationSettingsStore.setState({ previewMethod: 'none', lowResourceMode: false, obfuscateSharedInputPaths: obfuscate, marketingNoteEnabled: false });
    load(workflow());
    const body = await queueAndGetPromptRequest();
    const prompt = body.prompt as Record<string, { class_type: string; inputs: object }>;
    expect(Object.fromEntries(Object.entries(prompt).filter(([, entry]) => entry.class_type === 'Video').map(([key, entry]) => [key, entry.inputs])))
      .toEqual(PROMPT);
    expect(saved((body.extra_data as { extra_pnginfo: { workflow: Workflow } }).extra_pnginfo.workflow)).toEqual(fileHosts());
  });

  it('sends each instance its own branch, values and sources', () => {
    expect(sent(workflow())).toEqual(PROMPT);
    load(workflow());
    expect(sent(store().workflow!)).toEqual(PROMPT);
    expect(host(50).widgets_values).toEqual(['a', 20]);
    sound();
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);
  });

  it('leaves the interior its own values when an instance holds none', () => {
    const empty = workflow();
    for (const node of empty.nodes) {
      if (node.type !== 'sg') continue;
      node.widgets_values = [];
      delete (node as unknown as { widgets_values_named?: object }).widgets_values_named;
    }
    const inner = { mode: 'b', 'mode.scale': 9 };
    for (const inputs of Object.values(sent(empty))) expect(inputs).toMatchObject(inner);
    load(empty);
    for (const inputs of Object.values(sent(store().workflow!))) expect(inputs).toMatchObject(inner);
  });

  it('writes stock layout back, and reloads to the same thing', () => {
    load(workflow());
    const written = structuredClone(getWorkflowForPersistence(store().workflow)!);
    expect(saved(written)).toEqual(fileHosts());
    expect(JSON.stringify(written)).not.toContain('host_group_values');
    load(written);
    expect(getWorkflowForPersistence(store().workflow)).toEqual(written);
    expect(sent(store().workflow!)).toEqual(PROMPT);
    sound();
  });

  it('keeps the children through an edit, its undo and a tab loaded without definitions', () => {
    useWorkflowStore.setState({ nodeTypes: null });
    load(workflow());
    store().setNodeTypes(nodeTypes);
    expect(sent(store().workflow!)).toEqual(PROMPT);
    store().disconnectInput(host(60).itemKey!, host(60).inputs.findIndex((input) => input.name === 'mode.image'));
    expect(sent(store().workflow!)['60:1']).not.toHaveProperty(['mode.image']);
    sound();
    useWorkflowUndoStore.getState().undo();
    expect(sent(store().workflow!)).toEqual(PROMPT);
  });

  it('hands the children down one level only, keeping them in the outer file', () => {
    // As stock saves it: an inner host whose selector is fed from outside owns none.
    const expected = { '60:7:1': { mode: 'b', steps: 30 } };
    const outer = (wf: Workflow) => wf.nodes.find((node) => node.type === 'outer')!.widgets_values;
    expect(sent(nested())).toEqual(expected);
    load(nested());
    expect(sent(store().workflow!)).toEqual(expected);
    sound();
    const written = structuredClone(getWorkflowForPersistence(store().workflow)!);
    expect(outer(written)).toEqual(['b', 3, 30]);
    load(written);
    expect(sent(store().workflow!)).toEqual(expected);
  });

  it.each([true, false])('reads the children of a host that does not list them (with names: %s)', (names) => {
    const file = compressed();
    if (!names) for (const node of file.nodes) delete (node as unknown as { widgets_values_named?: object }).widgets_values_named;
    expect(sent(structuredClone(file))).toEqual(PROMPT);
    load(file);
    expect(sent(store().workflow!)).toEqual(PROMPT);
    sound();
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);
    // The save lists them again, as stock's does.
    const written = structuredClone(getWorkflowForPersistence(store().workflow)!);
    expect(saved(written)).toEqual(fileHosts());
    load(written);
    expect(sent(store().workflow!)).toEqual(PROMPT);
  });

  it('reads them once the definitions arrive', () => {
    useWorkflowStore.setState({ nodeTypes: null });
    load(compressed());
    store().setNodeTypes(nodeTypes);
    expect(sent(store().workflow!)).toEqual(PROMPT);
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);
  });

  it('reads a short array by position on a host that lists a child, and as the boundary values on one that lists none', () => {
    const file = compressed();
    for (const node of file.nodes.filter((entry) => entry.type === 'sg')) {
      delete (node as unknown as { widgets_values_named?: object }).widgets_values_named;
      node.widgets_values = node.id === 50 ? ['a', 20] : ['b', 30];
    }
    load(file);
    expect(sent(store().workflow!)).toMatchObject({ '50:1': { mode: 'a', steps: 20 }, '60:1': { mode: 'b', 'mode.scale': 30, steps: 1 } });
    // The value it never held is not saved as a null.
    expect(getWorkflowForPersistence(store().workflow)!.nodes.find((node) => node.id === 60)!.widgets_values).toEqual(['b', 30]);
  });

  it('keeps the name of a child that an outer subgraph promotes', () => {
    load(wrapped());
    expect(sent(store().workflow!)['60:7:1']).toMatchObject({ mode: 'b', 'mode.scale': 7 });
    expect(getWorkflowForPersistence(store().workflow)!.nodes[0]).toMatchObject({ widgets_values: [7], widgets_values_named: { 'mode.scale': 7 } });
  });

  const fields = (id: number) => resolveSubgraphPlaceholderWidgetDefs(host(id), store().workflow!, nodeTypes);

  it('shows each child value and writes an edit to that child', () => {
    load(compressed());
    expect(fields(50).map((field) => [field.inputName, field.value])).toEqual([['steps', 20], ['mode.strength', 0.5]]);
    const strength = fields(50).find((field) => field.inputName === 'mode.strength')!;
    expect(supportsPinnedWidgetEditor(strength.type, strength.options)).toBe(false);

    store().updateNodeWidget(host(50).itemKey!, strength.widgetIndex, 0.9, strength.name);
    expect(fields(50).find((field) => field.inputName === 'mode.strength')!.value).toBe(0.9);
    expect(host(50).widgets_values).toEqual(['a', 20]);
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(true);
    const edited = { ...PROMPT, '50:1': { ...PROMPT['50:1'], 'mode.strength': 0.9 } };
    expect(sent(store().workflow!)).toEqual(edited);

    const written = structuredClone(getWorkflowForPersistence(store().workflow)!);
    expect(saved(written)[0]).toMatchObject({ values: ['a', 0.9, 20], named: { mode: 'a', 'mode.strength': 0.9, steps: 20 } });

    useWorkflowUndoStore.getState().undo();
    expect(sent(store().workflow!)).toEqual(PROMPT);
    load(written);
    expect(sent(store().workflow!)).toEqual(edited);
  });

  it('writes a child through the multi-value update as well', () => {
    load(compressed());
    const scale = fields(60).find((field) => field.inputName === 'mode.scale')!;
    store().updateNodeWidgets(host(60).itemKey!, { [scale.widgetIndex]: 8, 1: 31 });
    expect(sent(store().workflow!)['60:1']).toMatchObject({ 'mode.scale': 8, steps: 31 });
  });

  /** The inputs each variation run queues for one node. */
  async function variations(target: Omit<WidgetVariationSpec, 'widgetName' | 'values'>, values: unknown[], key: string) {
    useGenerationSettingsStore.setState({ previewMethod: 'none', lowResourceMode: false, marketingNoteEnabled: false });
    const queued: Array<Record<string, { inputs: Record<string, unknown> }>> = [];
    vi.stubGlobal('fetch', (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/prompt')) queued.push(JSON.parse(String(init!.body)).prompt);
      return { ok: true, json: async () => ({ prompt_id: `p${queued.length}`, number: 1, queue_running: [], queue_pending: [] }) };
    }) as typeof fetch);
    await store().queueWorkflow(values.length, undefined, false, false, { ...target, widgetName: 'field', values });
    return queued.map((prompt) => prompt[key]!.inputs);
  }

  it('queues a different value of a child for each variation, on that instance', async () => {
    load(workflow());
    const strength = fields(50).find((field) => field.inputName === 'mode.strength')!;
    const runs = await variations({ nodeId: 50, subgraphId: null, widgetIndex: strength.widgetIndex }, [0.1, 0.2], '50:1');
    expect(runs.map((inputs) => inputs['mode.strength'])).toEqual([0.1, 0.2]);
    expect(sent(store().workflow!)).toEqual(PROMPT);
  });

  it('does the same for an instance inside a subgraph', async () => {
    load(placedInside());
    const inner = store().workflow!.definitions!.subgraphs!.find((entry) => entry.id === 'outer')!.nodes[0]!;
    const strength = resolveSubgraphPlaceholderWidgetDefs(inner, store().workflow!, nodeTypes).find((field) => field.inputName === 'mode.strength')!;
    const outer = store().workflow!.nodes[0]!.id;
    const runs = await variations({ nodeId: 7, subgraphId: 'outer', widgetIndex: strength.widgetIndex }, [0.1, 0.2], `${outer}:7:1`);
    expect(runs.map((inputs) => inputs['mode.strength'])).toEqual([0.1, 0.2]);
  });

  it('offers no variations for a child that is never sent', () => {
    load(nested());
    const outer = store().workflow!.nodes.find((node) => node.type === 'outer')!;
    const child = resolveSubgraphPlaceholderWidgetDefs(outer, store().workflow!, nodeTypes).find((field) => field.inputName === 'mode.scale')!;
    expect(variationOptionsFor('COMBO', { ...(child.options as object), options: ['x', 'y'] })).toEqual([]);
  });

  it.each([true, false])('reads and writes an interior node without its group slots (by name: %s)', async (byName) => {
    const { wf, types, saved: stock } = fedInterior();
    useWorkflowStore.setState({ nodeTypes: types });
    useGenerationSettingsStore.setState({ previewMethod: 'none', lowResourceMode: false, marketingNoteEnabled: false });
    const restore = vi.spyOn(stockSettings, 'namedValuesRestoreEnabled').mockReturnValue(byName);
    const interior = (file: Workflow) => {
      const node = file.definitions!.subgraphs![0]!.nodes[0]! as unknown as Record<string, unknown>;
      return [node.widgets_values, node.widgets_values_named];
    };
    load(wf);
    const thinking = (prompt: object) => Object.values(prompt).filter((entry) => entry.class_type === 'Video').map((entry) => entry.inputs.thinking);
    expect(thinking(buildPromptFromWorkflow(store().workflow!, types) as object)).toEqual([false, false]);
    const body = await queueAndGetPromptRequest();
    expect(thinking(body.prompt as object)).toEqual([false, false]);
    const videos = (prompt: object) => Object.values(prompt).filter((entry) => entry.class_type === 'Video').map((entry) => entry.inputs);
    expect(videos(body.prompt as object)).toEqual(videos(buildPromptFromWorkflow(store().workflow!, types) as object));
    expect(videos(body.prompt as object).map((inputs) => inputs.steps)).toEqual([20, 30]);
    expect(interior((body.extra_data as { extra_pnginfo: { workflow: Workflow } }).extra_pnginfo.workflow)).toEqual(stock);
    const written = structuredClone(getWorkflowForPersistence(store().workflow)!);
    expect(interior(written)).toEqual(stock);
    load(written);
    expect(isWorkflowModified(store().workflow!, store().originalWorkflow)).toBe(false);
    // Stock draws no child widgets on it either.
    const node = store().workflow!.definitions!.subgraphs![0]!.nodes[0]!;
    expect(getWidgetDefinitions(types, node).map((widget) => widget.inputName ?? widget.name)).toEqual(['steps', 'thinking']);
    restore.mockRestore();
  });

  it('sends an ordinary node with a wired selector no children', () => {
    const video = { id: 9, type: 'Video', pos: [0, 0], size: [200, 100], flags: {}, order: 1, mode: 0, properties: {}, outputs: [],
      inputs: [{ name: 'mode', type: 'COMFY_DYNAMICCOMBO_V3', link: 1, widget: { name: 'mode' } }], widgets_values: ['a', 7] };
    const source = { id: 1, type: 'Source', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {}, inputs: [], widgets_values: [],
      outputs: [{ name: 'out', type: '*', links: [1] }] };
    load({ last_node_id: 9, last_link_id: 1, nodes: [source, video], links: [[1, 1, 0, 9, 0, '*']], groups: [], config: {}, version: 0.4 } as unknown as Workflow);
    expect((buildPromptFromWorkflow(store().workflow!, nodeTypes) as Record<string, { inputs: object }>)['9']!.inputs)
      .toEqual({ mode: ['1', 0], steps: 7 });
    expect(getWorkflowForPersistence(store().workflow)!.nodes[1]!.widgets_values).toEqual(['a', 7]);
  });

  it('locks the selector of an instance that owns children', () => {
    load(workflow());
    const widgets = [{ widgetIndex: 0 }, { widgetIndex: 1 }];
    expect(lockOwnedGroups(widgets, host(50), store().workflow!, nodeTypes)).toEqual([{ widgetIndex: 0, disabled: true }, { widgetIndex: 1 }]);
  });

  it('refuses selector writes and keeps the linked branch on reopen', () => {
    load(workflow());
    const inner = store().workflow!.definitions!.subgraphs![0].nodes[0];
    expect.soft(getInputWidgetDefinitions(nodeTypes, inner)[0]).toMatchObject({ disabled: true });
    const key = host(60).itemKey!;
    store().updateNodeWidget(key, 0, 'a');
    expect.soft(host(60).widgets_values).toEqual(['b', 30]);
    store().updateNodeWidgets(key, { 0: 'a' });
    expect.soft(applyWidgetVariation(store().workflow!, { nodeId: 60, subgraphId: null, widgetIndex: 0 }, 'a', nodeTypes)).toBeNull();
    load(structuredClone(getWorkflowForPersistence(store().workflow)!));
    expect(sent(store().workflow!)).toEqual(PROMPT);
    sound();
  });

  it('will not switch the promotion to a socket or move its node out', () => {
    load(workflow());
    store().enterSubgraph(50);
    const inner = store().workflow!.definitions!.subgraphs![0]!.nodes[0]!.itemKey!;
    expect(store().setPromotedWidgetForm({ nodeKey: inner, inputName: 'mode' }, 'input')).toBe(false);
    expect(store().popNodeOutToRoot(inner)).toBeNull();
    expect(sent(store().workflow!)).toEqual(PROMPT);
  });

  it('drops the children with their slot, leaving the interior its own branch', () => {
    load(workflow());
    expect(store().demoteWidget({ boundarySlot: 1, subgraphId: 'sg', instanceNodeId: 50 })).toBe(true);
    for (const id of [50, 60]) expect(host(id).inputs.map((input) => input.name)).not.toContain('mode.image');
    expect(host(60).widgets_values).toEqual([30]);
    expect(sent(store().workflow!)['60:1']).toMatchObject({ mode: 'b', 'mode.scale': 9, 'videos.video0': ['4', 0], steps: 30 });
    sound();
    const written = getWorkflowForPersistence(store().workflow)!;
    expect(saved(written)[1]!.inputs).toEqual([['videos', null], ['videos.video0', 4], ['steps', null]]);
  });
});

describe('nested promoted selectors', () => {
  const dynamic = 'COMFY_DYNAMICCOMBO_V3';
  const combo = (key: string, required: object) => [dynamic, { options: [
    { key: 'auto', inputs: {} }, { key, inputs: { required } },
  ] }];
  const encoding = combo('custom', { quality: ['INT', { default: 24 }] });
  const format = combo('video', { codec: combo('h264', { encoding }) });
  const types = { ...nodeTypes, Video: { ...nodeTypes.Video,
    input: { required: { format, fps: ['INT', { default: 24 }], camera: ['BOOLEAN', {}], track: ['INT', {}], image: ['IMAGE', {}] } },
    input_order: { required: ['format', 'fps', 'camera', 'track', 'image'] },
  } } as unknown as NodeTypes;

  const open = (branch: string[]) => {
    const selector = { name: 'format', type: dynamic, widget: { name: 'format' } };
    const base = { pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {} };
    const source = { ...base, id: 2, type: 'Source', inputs: [], widgets_values: [], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [2] }] };
    const inner = { ...base, id: 1, type: 'Video', outputs: [], widgets_values: [...branch, 60, true, 3],
      inputs: [{ ...selector, link: 1 }, { name: 'image', type: 'IMAGE', link: 2 }] };
    const instance = { ...base, id: 50, type: 'sg', outputs: [],
      inputs: [{ ...selector, link: null }, { name: 'format.codec', type: 'COMBO', widget: { name: 'format.codec' }, link: null }],
      widgets_values: ['video', 'h264', 'custom', 17] };
    store().setNodeTypes(types);
    load({ nodes: [instance], links: [], groups: [], config: {}, version: 0.4, last_node_id: 50, last_link_id: 2,
      definitions: { subgraphs: [{ id: 'sg', name: 'Sub', nodes: [inner, source], outputs: [],
        inputs: [{ name: 'format', type: dynamic, linkIds: [1] }],
        links: [
          { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: dynamic },
          { id: 2, origin_id: 2, origin_slot: 0, target_id: 1, target_slot: 1, type: 'IMAGE' },
        ],
      }] },
    } as unknown as Workflow);
  };

  const prompt = () => buildPromptFromWorkflow(store().workflow!, types)['50:1'];

  it.each([['video', 'auto'], ['auto']])('keeps later values and links when rebuilding from %s', (...branch) => {
    open(branch);
    expect(prompt()).toMatchObject({ inputs: {
      format: 'video', 'format.codec': 'h264', 'format.codec.encoding': 'custom', 'format.codec.encoding.quality': 17,
      fps: 60, camera: true, track: 3, image: ['50:2', 0],
    } });
  });

  it('edits the selected leaf while the selectors stay locked', () => {
    open(['auto']);
    const wf = store().workflow!;
    const selectors = lockOwnedGroups(resolveSubgraphPlaceholderInputWidgetDefs(host(50), wf, types), host(50), wf, types);
    expect(selectors.map(w => w.value)).toEqual(['video', 'h264', 'custom']);
    for (const selector of selectors) {
      expect(selector).toMatchObject({ disabled: true });
      store().updateNodeWidget(host(50).itemKey!, selector.widgetIndex, 'auto');
      expect(applyWidgetVariation(wf, { nodeId: 50, subgraphId: null, widgetIndex: selector.widgetIndex }, 'auto', types)).toBeNull();
    }
    const [leaf] = resolveSubgraphPlaceholderWidgetDefs(host(50), wf, types);
    expect(leaf).toMatchObject({ inputName: 'format.codec.encoding.quality', value: 17 });
    store().updateNodeWidget(host(50).itemKey!, leaf.widgetIndex, 18);
    load(structuredClone(getWorkflowForPersistence(store().workflow)!));
    expect(prompt()).toMatchObject({ inputs: { 'format.codec.encoding.quality': 18 } });
  });
});
