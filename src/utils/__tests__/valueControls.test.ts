import { describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { nextPromotedNumericValue } from '../promotedSeedControls';
import { advanceValueControls, nextStockCombo, nextStockNumber } from '../valueControls';

const fixed = (value: number) => () => value;

describe('nextStockNumber (computeNextNumberValue + the widget callback)', () => {
  it('steps an INT by its step and clamps it to its range', () => {
    expect(nextStockNumber('INT', { min: 1, max: 10 }, 'increment', 4)).toBe(5);
    expect(nextStockNumber('INT', { min: 1, max: 10 }, 'increment', 10)).toBe(10);
    expect(nextStockNumber('INT', { min: 1, max: 10 }, 'decrement', 1)).toBe(1);
    expect(nextStockNumber('INT', { min: 0, max: 100, step: 8 }, 'increment', 8)).toBe(16);
    expect(nextStockNumber('INT', { min: 0, max: 100 }, 'fixed', 8)).toBeUndefined();
  });

  it('rounds an INT onto its step grid, offset from min, as onValueChange does', () => {
    expect(nextStockNumber('INT', { min: 1, max: 100, step: 5 }, 'increment', 3)).toBe(6);
  });

  it('gives an undeclared INT range 0..2048', () => {
    expect(nextStockNumber('INT', {}, 'increment', 2048)).toBe(2048);
    expect(nextStockNumber('INT', {}, 'randomize', 0, fixed(0.5))).toBe(1024);
  });

  it('randomizes on the step grid within the range', () => {
    expect(nextStockNumber('INT', { min: 10, max: 20, step: 2 }, 'randomize', 0, fixed(0.99))).toBe(18);
  });

  it('steps a FLOAT by 0.5 when it declares no step, and keeps no more decimals than its round or step', () => {
    expect(nextStockNumber('FLOAT', { min: 0, max: 10 }, 'increment', 1)).toBe(1.5);
    expect(nextStockNumber('FLOAT', { min: 0, max: 1, step: 0.1 }, 'increment', 0.2)).toBe(0.3);
    expect(nextStockNumber('FLOAT', { min: 0, max: 2, step: 0.25 }, 'increment', 0.5)).toBe(0.75);
    expect(nextStockNumber('FLOAT', { min: 0, max: 10, step: 0.1, round: 0.01 }, 'increment', 0.7)).toBe(0.8);
    expect(nextStockNumber('FLOAT', { min: 0, max: 0.05, step: 0.1 }, 'increment', 0)).toBe(0.05);
    expect(nextStockNumber('FLOAT', { min: 0, max: 1, step: 0.1, round: 0.1 }, 'increment', 0.2)).toBe(0.3);
  });

  it('leaves a value that is not a number alone', () => {
    expect(nextStockNumber('INT', {}, 'increment', '4')).toBeUndefined();
  });
});

it('steps a value promoted to a subgraph node by the same rules', () => {
  const next = (numericOptions: Record<string, unknown>, current: number, numericType: 'INT' | 'FLOAT' = 'FLOAT') =>
    nextPromotedNumericValue({ mode: 'increment', numericType, numericOptions }, current);
  expect(next({ min: 0, max: 10, step: 0.1 }, 0.7)).toBe(0.8);
  expect(next({}, 1)).toBe(1.5);
  expect(next({ min: 0, max: 100, step: 8 }, 8, 'INT')).toBe(16);
});

describe('nextStockCombo (computeNextComboValue)', () => {
  const options = ['a.safetensors', 'b.safetensors', 'sub/c.safetensors'];
  it('steps through the list and stops at either end', () => {
    expect(nextStockCombo(options, 'increment', 'a.safetensors', '')).toBe('b.safetensors');
    expect(nextStockCombo(options, 'increment', 'sub/c.safetensors', '')).toBe('sub/c.safetensors');
    expect(nextStockCombo(options, 'decrement', 'a.safetensors', '')).toBe('a.safetensors');
  });

  it('wraps with increment-wrap and starts from the first entry when the value is not listed', () => {
    expect(nextStockCombo(options, 'increment-wrap', 'sub/c.safetensors', '')).toBe('a.safetensors');
    expect(nextStockCombo(options, 'increment', 'gone.safetensors', '')).toBe('a.safetensors');
  });

  it('steps within the filter list: a case-insensitive substring, or a /regex/', () => {
    expect(nextStockCombo(options, 'increment', 'a.safetensors', 'SUB')).toBe('sub/c.safetensors');
    expect(nextStockCombo(options, 'randomize', 'x', '/^[ab]\\./', fixed(0.99))).toBe('b.safetensors');
    expect(nextStockCombo(options, 'increment', 'a.safetensors', 'zzz')).toBeUndefined();
  });
});

const type = (input: Record<string, unknown>) => ({
  name: 'T', display_name: 'T', description: '', python_module: '', category: 'test',
  input: { required: input, optional: {} }, input_order: { required: Object.keys(input), optional: [] }, output: ['INT'], output_name: ['INT'],
});
const NODE_TYPES = {
  Counter: type({ index: ['INT', { default: 0, min: 0, max: 9, control_after_generate: true }], strength: ['FLOAT', { min: 0, max: 2, step: 0.25, control_after_generate: true }] }),
  Picker: type({ model: [['a', 'b', 'c'], { control_after_generate: true }], remote: ['COMBO', { options: ['x', 'y'], remote: { route: '/r' }, control_after_generate: true }] }),
  Sampler: type({ seed: ['INT', { min: 0, max: 100, control_after_generate: true }], steps: ['INT', { min: 1, max: 50 }] }),
  Target: type({ value: ['INT', { min: 0, max: 50 }], other: ['INT', { min: 10, max: 100 }], pick: [['p', 'q', 'r'], {}] }),
  DaSiWaSeedControl: type({ seed_value: ['INT', { control_after_generate: true }] }),
} as unknown as NodeTypes;

const node = (id: number, nodeType: string, widgets: unknown[], extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id, type: nodeType, pos: [0, 0], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: widgets, ...extra,
});
const wf = (nodes: WorkflowNode[], links: unknown[] = [], subgraphs: unknown[] = []) =>
  ({ nodes, links, ...(subgraphs.length ? { definitions: { subgraphs } } : {}) }) as unknown as Workflow;
const valuesOf = (workflow: Workflow, id: number) => workflow.nodes.find((n) => n.id === id)!.widgets_values;

describe('advanceValueControls', () => {
  it('advances a non-seed INT, a FLOAT and a COMBO on a root node', () => {
    const before = wf([node(1, 'Counter', [3, 'increment', 0.5, 'decrement']), node(2, 'Picker', ['a', 'increment', '', 'x', 'increment', ''])]);
    const after = advanceValueControls(before, before, NODE_TYPES);
    // Without a `round` of its own the FLOAT keeps every digit.
    expect(valuesOf(after, 1)).toEqual([4, 'increment', 0.25, 'decrement']);
    // A remote combo's list is the server's; it is left as it is.
    expect(valuesOf(after, 2)).toEqual(['b', 'increment', '', 'x', 'increment', '']);
  });

  it('leaves the seed to the seed pass, and skips node types that roll their own seed', () => {
    const before = wf([node(1, 'Sampler', [7, 'increment', 20]), node(2, 'DaSiWaSeedControl', [5, 'increment'])]);
    expect(advanceValueControls(before, before, NODE_TYPES)).toBe(before);
  });

  it('skips a widget fed by a link, and a value edited while the prompt was in flight', () => {
    const linked = wf([node(1, 'Counter', [3, 'increment', 0.5, 'fixed'], { inputs: [{ name: 'index', type: 'INT', link: 9, widget: { name: 'index' } }] })]);
    expect(advanceValueControls(linked, linked, NODE_TYPES)).toBe(linked);
    const queued = wf([node(1, 'Counter', [3, 'increment', 0.5, 'fixed'])]);
    const live = wf([node(1, 'Counter', [8, 'increment', 0.5, 'fixed'])]);
    expect(advanceValueControls(live, queued, NODE_TYPES)).toBe(live);
  });

  it('advances a node inside a subgraph definition, but not one its boundary feeds', () => {
    const inner = node(5, 'Counter', [3, 'increment', 0.5, 'fixed']);
    const fed = node(6, 'Counter', [3, 'increment', 0.5, 'fixed'], { inputs: [{ name: 'index', type: 'INT', link: 1, widget: { name: 'index' } }] });
    const before = wf([], [], [{ id: 'sg', nodes: [inner, fed], links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 6, target_slot: 0, type: 'INT' }] }]);
    const nodes = advanceValueControls(before, before, NODE_TYPES).definitions!.subgraphs![0].nodes!;
    expect(nodes.map((n) => (n.widgets_values as unknown[])[0])).toEqual([4, 3]);
  });

  describe('PrimitiveNode', () => {
    const primitive = (widgets: unknown[], links: number[]) => node(1, 'PrimitiveNode', widgets, { outputs: [{ name: 'INT', type: 'INT', links }] });
    const target = (id: number, inputName: string) => node(id, 'Target', [0, 0, 'p'], { inputs: [{ name: inputName, type: 'INT', link: id, widget: { name: inputName } }] });

    it('takes its range from its targets, merged across them', () => {
      const before = wf([primitive([50, 'increment'], [2, 3]), target(2, 'value'), target(3, 'other')], [[2, 1, 0, 2, 0, 'INT'], [3, 1, 0, 3, 0, 'INT']]);
      // value 0..50 ∩ other 10..100 = 10..50.
      expect(valuesOf(advanceValueControls(before, before, NODE_TYPES), 1)).toEqual([50, 'increment']);
      const mid = wf([primitive([20, 'increment'], [2]), target(2, 'value')], [[2, 1, 0, 2, 0, 'INT']]);
      expect(valuesOf(advanceValueControls(mid, mid, NODE_TYPES), 1)).toEqual([21, 'increment']);
      const low = wf([primitive([10, 'decrement'], [2, 3]), target(2, 'value'), target(3, 'other')], [[2, 1, 0, 2, 0, 'INT'], [3, 1, 0, 3, 0, 'INT']]);
      expect(valuesOf(advanceValueControls(low, low, NODE_TYPES), 1)).toEqual([10, 'decrement']);
    });

    it('steps a combo through its target\'s list, with its filter', () => {
      const combo = node(1, 'PrimitiveNode', ['p', 'increment', 'r'], { outputs: [{ name: 'COMBO', type: 'COMBO', links: [2] }] });
      const before = wf([combo, node(2, 'Target', [0, 0, 'p'], { inputs: [{ name: 'pick', type: 'COMBO', link: 2, widget: { name: 'pick' } }] })], [[2, 1, 0, 2, 0, 'COMBO']]);
      expect(valuesOf(advanceValueControls(before, before, NODE_TYPES), 1)).toEqual(['r', 'increment', 'r']);
    });

    it('does nothing without a target', () => {
      const before = wf([primitive([5, 'increment'], [])]);
      expect(advanceValueControls(before, before, NODE_TYPES)).toBe(before);
    });

    it('keeps a randomized INT under the universal seed ceiling', () => {
      const wide = { ...NODE_TYPES, Target: type({ value: ['INT', { min: 0, max: 2 ** 53 }] }) } as unknown as NodeTypes;
      const before = wf([primitive([5, 'randomize'], [2]), target(2, 'value')], [[2, 1, 0, 2, 0, 'INT']]);
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.999999);
      const value = (valuesOf(advanceValueControls(before, before, wide), 1) as unknown[])[0] as number;
      random.mockRestore();
      expect(value).toBeLessThanOrEqual(4294967295);
      expect(value).toBeGreaterThan(4294960000);
    });
  });
});
