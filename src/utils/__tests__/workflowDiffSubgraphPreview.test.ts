import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { computeQueueWorkflowDiff, nonSeedWidgetsDiffer, selectDiffBase } from '../workflowDiff';

// The preview must show the prompt text the Run sends, no more and no less:
// each case builds the real prompt and compares.

const nodeType = (name: string, required: Record<string, unknown[]>, output: string[] = []) => ({
  name, display_name: name, description: '', python_module: '', category: 'test',
  input: { required, optional: {} }, input_order: { required: Object.keys(required), optional: [] },
  output, output_name: output, output_node: true,
});
const types = {
  CLIPTextEncode: nodeType('CLIPTextEncode', { text: ['STRING', { multiline: true }] }, ['CONDITIONING']),
} as unknown as NodeTypes;

const textInput = (link: number | null) => ({ name: 'text', type: 'STRING', link, widget: { name: 'text' } });
const node = (id: number, type: string, widgets_values: unknown[] = [], extra: Partial<WorkflowNode> = {}) =>
  ({ id, type, pos: [0, 0], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values, ...extra }) as unknown as WorkflowNode;
const promptNode = (id: number, text: string, linkId: number | null = null, extra: Partial<WorkflowNode> = {}) =>
  node(id, 'CLIPTextEncode', [text], { inputs: [textInput(linkId)] as never, ...extra });
const definition = (id: string, nodes: WorkflowNode[], linked = true): WorkflowSubgraphDefinition => ({
  id, name: id, nodes, groups: [],
  inputs: linked ? [{ name: 'text', type: 'STRING', linkIds: [10] }] : [],
  outputs: [],
  links: linked ? [{ id: 10, origin_id: -10, origin_slot: 0, target_id: nodes[0].id, target_slot: 0, type: 'STRING' }] : [],
} as unknown as WorkflowSubgraphDefinition);
const workflow = (nodes: WorkflowNode[], subgraphs: WorkflowSubgraphDefinition[], extra: Partial<Workflow> = {}) =>
  ({ last_node_id: 100, last_link_id: 20, nodes, links: [], groups: [], config: {}, version: 0.4, definitions: { subgraphs }, ...extra }) as unknown as Workflow;
const host = (id: number, type: string, values: unknown[], extra: Partial<WorkflowNode> = {}) =>
  node(id, type, values, { inputs: [textInput(null)] as never, ...extra });

const shown = (wf: Workflow, base: Workflow | null = null) =>
  Object.fromEntries(computeQueueWorkflowDiff(base, wf, types).prompts.map((p) => [
    p.nodeId, p.segments.filter((s) => s.type !== 'removed').map((s) => s.text).join(''),
  ]));
const sent = (wf: Workflow) =>
  Object.fromEntries(Object.entries(buildPromptFromWorkflow(wf, types) as Record<string, { class_type: string; inputs: { text?: string } }>)
    .filter(([, entry]) => entry.class_type === 'CLIPTextEncode')
    .map(([key, entry]) => [key, entry.inputs.text]));

describe('queue preview of subgraph prompts matches the Run', () => {
  it('shows a promoted prompt once, without the stale value saved inside', () => {
    const wf = workflow([host(4, 'g', ['actual prompt'])], [definition('g', [promptNode(3, 'stale inner', 10)])]);
    expect(sent(wf)).toEqual({ '4:3': 'actual prompt' });
    expect(shown(wf)).toEqual(sent(wf));
  });

  it('shows the same with a saved widget index map', () => {
    const wf = workflow([host(4, 'g', ['actual prompt'])], [definition('g', [promptNode(3, 'stale inner', 10)])], { widget_idx_map: { 3: { text: 0 } } });
    expect(shown(wf)).toEqual(sent(wf));
  });

  it('shows the inner value when the placeholder holds none, with and without a saved map', () => {
    for (const extra of [{}, { widget_idx_map: { 3: { text: 0 } } }]) {
      const wf = workflow([host(4, 'g', [])], [definition('g', [promptNode(3, 'own value', 10)])], extra);
      expect(sent(wf)).toEqual({ '4:3': 'own value' });
      expect(shown(wf)).toEqual(sent(wf));
    }
  });

  it('shows an unpromoted inner prompt', () => {
    const wf = workflow([node(4, 'g')], [definition('g', [promptNode(3, 'inner only')], false)]);
    expect(shown(wf)).toEqual(sent(wf));
    expect(shown(wf)).toEqual({ '4:3': 'inner only' });
  });

  it('lists two instances of one definition with their own values', () => {
    const wf = workflow([host(4, 'g', ['first']), host(5, 'g', ['second'])], [definition('g', [promptNode(3, 'stale', 10)])]);
    expect(sent(wf)).toEqual({ '4:3': 'first', '5:3': 'second' });
    expect(shown(wf)).toEqual(sent(wf));
  });

  it('omits a definition nothing places', () => {
    const wf = workflow([promptNode(1, 'root')], [definition('unused', [promptNode(3, 'never sent')], false)]);
    expect(shown(wf)).toEqual({ '1': 'root' });
    expect(shown(wf)).toEqual(sent(wf));
  });

  it('omits a bypassed or muted placeholder and keeps a sibling instance', () => {
    for (const mode of [2, 4]) {
      const wf = workflow([host(4, 'g', ['hidden'], { mode }), host(5, 'g', ['visible'])], [definition('g', [promptNode(3, 'stale', 10)])]);
      expect(shown(wf)).toEqual(sent(wf));
      expect(shown(wf)).toEqual({ '5:3': 'visible' });
    }
  });

  it('omits a bypassed node inside an instance', () => {
    const wf = workflow([node(4, 'g')], [definition('g', [promptNode(3, 'off', null, { mode: 4 })], false)]);
    expect(shown(wf)).toEqual({});
    expect(shown(wf)).toEqual(sent(wf));
  });

  it('follows a promoted prompt down through nested subgraphs', () => {
    const innerDef = definition('inner', [promptNode(3, 'stale inner', 10)]);
    const outerDef = definition('outer', [host(7, 'inner', [])]);
    (outerDef as unknown as { links: unknown[] }).links = [{ id: 10, origin_id: -10, origin_slot: 0, target_id: 7, target_slot: 0, type: 'STRING' }];
    const wf = workflow([host(4, 'outer', ['from the top'])], [outerDef, innerDef]);
    expect(shown(wf)).toEqual(sent(wf));
    expect(Object.keys(shown(wf))).toHaveLength(1);
  });

  it('keeps the diff highlight on a prompt when only an orphan definition changes', () => {
    const make = (root: string, orphan: string) => workflow([promptNode(1, root)], [definition('unused', [promptNode(3, orphan)], false)]);
    const original = make('old root', 'orphan');
    const last = make('new root', 'orphan');
    const current = make('new root', 'orphan edited');
    const { base, nextDiffBase } = selectDiffBase(current, last, original, original, types);
    expect(nextDiffBase).toBe(original);
    expect(base).toBe(original);
    const entry = computeQueueWorkflowDiff(base, current, types).prompts;
    expect(entry.map((p) => [p.nodeId, p.changed])).toEqual([['1', true]]);
  });

  it('does not advance the base for a promoted inner value the Run replaces', () => {
    const make = (stale: string) => workflow([host(4, 'g', ['actual'])], [definition('g', [promptNode(3, stale, 10)])]);
    expect(nonSeedWidgetsDiffer(make('a'), make('b'), types)).toBe(false);
  });

  it('advances the base when a value the Run sends changes', () => {
    const make = (text: string, inner: string) => workflow([host(4, 'g', [text])], [definition('g', [promptNode(3, inner, 10)])]);
    expect(nonSeedWidgetsDiffer(make('a', 'x'), make('b', 'x'), types)).toBe(true);
    const sparse = (inner: string) => workflow([host(4, 'g', [])], [definition('g', [promptNode(3, inner, 10)])]);
    expect(nonSeedWidgetsDiffer(sparse('a'), sparse('b'), types)).toBe(true);
  });

  it('diffs a promoted prompt against the base per instance', () => {
    const make = (a: string, b: string) => workflow([host(4, 'g', [a]), host(5, 'g', [b])], [definition('g', [promptNode(3, 'stale', 10)])]);
    const diff = computeQueueWorkflowDiff(make('one', 'two'), make('one', 'three'), types);
    expect(diff.prompts.map((p) => [p.nodeId, p.changed])).toEqual([['4:3', false], ['5:3', true]]);
  });

  it('shows a promoted prompt when the inner widget array starts empty', () => {
    for (const extra of [{}, { widget_idx_map: { 3: { text: 0 } } }]) {
      const wf = workflow([host(4, 'g', ['actual prompt'])], [definition('g', [promptNode(3, '', 10, { widgets_values: [] })])], extra);
      expect(sent(wf)).toEqual({ '4:3': 'actual prompt' });
      expect(shown(wf)).toEqual(sent(wf));
    }
  });

  it('diffs a promoted value the expansion adds to a sparse inner array', () => {
    const make = (text: string) => workflow([host(4, 'g', [text])], [definition('g', [promptNode(3, '', 10, { widgets_values: [] })])]);
    const diff = computeQueueWorkflowDiff(make('one'), make('two'), types);
    expect(diff.prompts.map((p) => [p.nodeId, p.changed])).toEqual([['4:3', true]]);
    expect(nonSeedWidgetsDiffer(make('one'), make('two'), types)).toBe(true);
  });

  describe('a live linked subgraph input', () => {
    const linkedWorkflow = (stringNodeMode = 0) => {
      const def = definition('g', [promptNode(3, 'stale inner prompt', 10)]);
      const source = node(1, 'StringSource', ['src'], { mode: stringNodeMode, outputs: [{ name: 'STRING', type: 'STRING', links: [5] }] as never });
      const placeholder = node(4, 'g', [], { inputs: [{ name: 'text', type: 'STRING', link: 5 }] as never });
      return workflow([source, placeholder], [def], { links: [[5, 1, 0, 4, 0, 'STRING']] as never });
    };
    const linkTypes = { ...types, StringSource: nodeType('StringSource', { value: ['STRING', {}] }, ['STRING']) } as unknown as NodeTypes;
    const shownLinked = (wf: Workflow) =>
      Object.fromEntries(computeQueueWorkflowDiff(null, wf, linkTypes).prompts.filter((p) => p.nodeId.includes(':')).map((p) => [p.nodeId, p.segments.map((s) => s.text).join('')]));

    it('lists no stale text when the prompt sends a link', () => {
      const wf = linkedWorkflow();
      const prompt = buildPromptFromWorkflow(wf, linkTypes) as Record<string, { inputs: { text?: unknown } }>;
      expect(Array.isArray(prompt['4:3'].inputs.text)).toBe(true);
      expect(shownLinked(wf)).toEqual({});
    });

    it('lists the inline value when the link cannot resolve', () => {
      const wf = linkedWorkflow(2);
      const prompt = buildPromptFromWorkflow(wf, linkTypes) as Record<string, { inputs: { text?: unknown } }>;
      const text = prompt['4:3'].inputs.text;
      expect(shownLinked(wf)).toEqual(Array.isArray(text) ? {} : { '4:3': text });
    });

    it('does not advance the base for the stale inner value behind a live link', () => {
      const make = (stale: string) => {
        const wf = linkedWorkflow();
        (wf.definitions as { subgraphs: WorkflowSubgraphDefinition[] }).subgraphs[0].nodes[0].widgets_values = [stale];
        return wf;
      };
      expect(nonSeedWidgetsDiffer(make('a'), make('b'), linkTypes)).toBe(false);
    });
  });
});
