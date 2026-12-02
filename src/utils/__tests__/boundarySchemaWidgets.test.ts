import { expect, it } from 'vitest';
import { getPlaceholderValueIndexForBoundarySlot } from '../widgetDefinitions';
import { restoreSchemaWidgetInputs } from '../restoreSchemaWidgetInputs';
import { workflow, node, types } from './fixtures/packWidgetPrompt';

  it('counts a live schema widget whose saved socket lacks a widget marker', () => {
    const inner = node('TextJoin', ['first', 'second']);
    inner.inputs = [{ name: 'text_a', type: 'STRING', link: 1 }, { name: 'negative', type: 'STRING', widget: { name: 'negative' }, link: 2 }];
    const t = types(inner.type, { text_a: ['STRING', { default: '' }], negative: ['STRING', { default: '' }] });
    const definition = { id: 'sub', name: 'Subgraph', nodes: [inner], inputs: [{ id: 'a', name: 'text_a', type: 'STRING', linkIds: [1] }, { id: 'b', name: 'negative', type: 'STRING', linkIds: [2] }], outputs: [], links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'STRING' },
      { id: 2, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 1, type: 'STRING' },
    ] };
    const saved = { ...workflow(node('sub', ['neutral', 512])), definitions: { subgraphs: [definition] } };
    const restored = restoreSchemaWidgetInputs(saved, t).definitions!.subgraphs![0];
    expect(getPlaceholderValueIndexForBoundarySlot(saved.nodes[0], restored, 1, t)).toBe(1);
    expect(inner.inputs[0].widget).toBeUndefined();
    t.TextJoin.input!.required!.text_a = ['STRING', { forceInput: true }];
    expect(getPlaceholderValueIndexForBoundarySlot(node('sub', ['neutral']), definition, 1, t)).toBe(0);
  });
  it('restores a subgraph whose inner node was saved without an inputs list', () => {
    const inner = node('TextJoin', ['first']);
    delete (inner as { inputs?: unknown }).inputs;
    const t = types(inner.type, { text_a: ['STRING', { default: '' }] });
    const saved = { ...workflow(node('sub', [])), definitions: { subgraphs: [{ id: 'sub', name: 'Subgraph', nodes: [inner], inputs: [], outputs: [], links: [] }] } };
    expect(restoreSchemaWidgetInputs(saved, t).definitions!.subgraphs![0].nodes[0]).toBe(inner);
  });
  it('leaves an input unmarked when the pack script strips its marker, so later boundary values keep their slots', () => {
    const inner = node('PixaromaTextJoinTwo', ['', '']);
    inner.inputs = [{ name: 'text_1', type: 'STRING', link: 1 }, { name: 'text_2', type: 'STRING', link: null }];
    const sampler = { ...node('Sampler', [20]), id: 2, inputs: [{ name: 'steps', type: 'INT', widget: { name: 'steps' }, link: 2 }] };
    const t = { ...types(inner.type, { text_1: ['STRING', { default: '', multiline: true }], text_2: ['STRING', { default: '', multiline: true }] }), ...types('Sampler', { steps: ['INT', { default: 20 }] }) };
    const definition = { id: 'sub', name: 'Subgraph', nodes: [inner, sampler], inputs: [{ id: 'a', name: 'text', type: 'STRING', linkIds: [1] }, { id: 'b', name: 'steps', type: 'INT', linkIds: [2] }], outputs: [], links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'STRING' },
      { id: 2, origin_id: -10, origin_slot: 1, target_id: 2, target_slot: 0, type: 'INT' },
    ] };
    const saved = { ...workflow(node('sub', [4])), definitions: { subgraphs: [definition] } };
    const restored = restoreSchemaWidgetInputs(saved, t).definitions!.subgraphs![0];
    expect(restored.nodes[0].inputs![0].widget).toBeUndefined();
    expect(getPlaceholderValueIndexForBoundarySlot(saved.nodes[0], restored, 0, t)).toBeNull();
    expect(getPlaceholderValueIndexForBoundarySlot(saved.nodes[0], restored, 1, t)).toBe(0);
  });
