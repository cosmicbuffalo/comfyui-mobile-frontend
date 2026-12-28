import { describe, expect, it } from 'vitest';
import { edit, modified, node, open, saved, savedNode, stockRestore, values, workflow } from './helpers/savedValues';

// The widgets stock creates for `Stranding`: 1.61.21 leaves the default
// branch's control behind when it rebuilds the branch, 1.63.0 removes it.
const STOCK_1_61: Array<[string, unknown]> = [
  ['mode', 'seeded'], ['mode.seed', 5], ['control_after_generate#1', 'randomize'], ['label', ''], ['control_after_generate', 'randomize'],
];
const STOCK_1_63: Array<[string, unknown]> = [['mode', 'seeded'], ['mode.seed', 5], ['control_after_generate', 'randomize'], ['label', '']];

const bare = { mode: 'seeded', 'mode.seed': 42, control_after_generate: 'fixed', label: 'x' };

describe('a control a DynamicCombo rebuilds', () => {
  it('takes the bare value when the file has no `#1` entry, and keeps it over save and reload', () => {
    open(workflow([node(1, 'Stranding', ['seeded', 42, 'fixed', 'x'], bare)]));
    expect(values(1)).toEqual(['seeded', 42, 'fixed', 'x', 'fixed']);
    expect(modified()).toBe(false);
    edit(1, ['seeded', 42, 'increment', 'x', 'fixed']);
    const out = savedNode(1);
    expect(out.widgets_values_named).toEqual({ ...bare, control_after_generate: 'increment', 'control_after_generate#1': 'increment' });
    expect(stockRestore(out, STOCK_1_61)['control_after_generate#1']).toBe('increment');
    expect(stockRestore(out, STOCK_1_63).control_after_generate).toBe('increment');
    open(saved());
    expect(values(1)).toEqual(['seeded', 42, 'increment', 'x', 'increment']);
    expect(modified()).toBe(false);
  });

  it('takes its `#1` entry over the bare one', () => {
    open(workflow([node(1, 'Stranding', ['seeded', 42, 'fixed', 'x', 'randomize'],
      { ...bare, 'control_after_generate#1': 'decrement', control_after_generate: 'randomize' })]));
    expect(values(1)).toEqual(['seeded', 42, 'decrement', 'x', 'randomize']);
    const out = savedNode(1);
    expect(out.widgets_values_named).toMatchObject({ control_after_generate: 'decrement', 'control_after_generate#1': 'decrement' });
    expect(out.widgets_values).toEqual(['seeded', 42, 'decrement', 'x', 'decrement']);
    open(saved());
    expect(savedNode(1).widgets_values).toEqual(out.widgets_values);
    expect(modified()).toBe(false);
  });

  it('writes both names for a file saved without a stranded slot', () => {
    open(workflow([node(1, 'Stranding', ['seeded', 42, 'fixed', 'x'])]));
    const out = savedNode(1);
    expect(stockRestore(out, STOCK_1_61)['control_after_generate#1']).toBe('fixed');
    expect(stockRestore(out, STOCK_1_63).control_after_generate).toBe('fixed');
  });

  it('leaves the bare name to a control outside the combo', () => {
    open(workflow([node(1, 'Later', [1, 'fixed', 'seeded', 2, 'randomize'],
      { seed: 1, control_after_generate: 'fixed', mode: 'seeded', 'mode.seed': 2 })]));
    expect(values(1)).toEqual([1, 'fixed', 'seeded', 2, 'randomize']);
  });

  it('keeps the outer and the rebuilt control apart where the default branch had one', () => {
    // As 1.63.0 saves it: outer bare, the branch's control `#1`.
    const named = { seed: 1, control_after_generate: 'fixed', mode: 'seeded', 'mode.seed': 2, 'control_after_generate#1': 'decrement' };
    open(workflow([node(1, 'Beside', [1, 'fixed', 'seeded', 2, 'decrement'], named)]));
    expect(values(1)).toEqual([1, 'fixed', 'seeded', 2, 'decrement', 'decrement']);
    expect(savedNode(1).widgets_values_named).toEqual({ ...named, 'control_after_generate#2': 'decrement' });
  });
});
