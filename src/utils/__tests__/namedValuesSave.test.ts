import { describe, expect, it } from 'vitest';
import { current, edit, instance, modified, node, open, promoting, saved, savedNode, stockRestore, store, values, workflow } from './helpers/savedValues';

const SAMPLER: Array<[string, unknown]> = [
  ['seed', 0], ['control_after_generate', 'randomize'], ['steps', 20], ['cfg', 8], ['name', 'euler'], ['add_noise', true],
];
const file = () => workflow([node(1, 'Sampler', [1, 'fixed', 11, 2, 'euler', true], { seed: 1, control_after_generate: 'fixed', steps: 11, cfg: 2, name: 'euler', add_noise: true })]);

describe('writing widgets_values_named', () => {
  it('writes the edited values in both forms, and stock reads them the same either way', () => {
    open(file());
    edit(1, [2, 'increment', 33, 4, 'heun', false]);
    const out = savedNode(1);
    expect(out.widgets_values_named).toEqual({ seed: 2, control_after_generate: 'increment', steps: 33, cfg: 4, name: 'heun', add_noise: false });
    expect(stockRestore(out, SAMPLER, true)).toEqual(stockRestore(out, SAMPLER, false));
    expect(stockRestore(out, SAMPLER)).toEqual(out.widgets_values_named);
  });

  it('reopens what it saved with the same values, unmodified', () => {
    open(file());
    edit(1, [2, 'increment', 33, 4, 'heun', false]);
    open(saved());
    expect(values(1)).toEqual([2, 'increment', 33, 4, 'heun', false]);
    expect(modified()).toBe(false);
  });

  it('keeps the map out of the open copy of a saved workflow, so a later edit is not undone', () => {
    open(file());
    store().setSavedWorkflow(saved(), 'values.json');
    expect('widgets_values_named' in current().nodes[0]).toBe(false);
    expect(modified()).toBe(false);
    edit(1, [2, 'increment', 33, 4, 'heun', false]);
    store().setNodeTypes(store().nodeTypes!);
    expect(values(1)).toEqual([2, 'increment', 33, 4, 'heun', false]);
  });

  it('writes a DynamicCombo branch and its controls under stock\'s names', () => {
    open(workflow([node(1, 'Branching', ['seeded', 42, 'fixed', true, 'x'])]));
    expect(savedNode(1).widgets_values_named).toEqual({ mode: 'seeded', 'mode.seed': 42, control_after_generate: 'fixed', 'mode.flag': true, label: 'x' });
  });

  it('writes each subgraph instance its own map', () => {
    open(workflow([instance(1, [30, 3]), instance(2, [40, 4])], [promoting()]));
    expect([savedNode(1).widgets_values_named, savedNode(2).widgets_values_named]).toEqual([{ steps: 30, cfg: 3 }, { steps: 40, cfg: 4 }]);
    open(saved());
    expect([values(1), values(2)]).toEqual([[30, 3], [40, 4]]);
    expect(modified()).toBe(false);
  });

  it('writes no map for a pack node, whose scripts may name its widgets otherwise', () => {
    open(workflow([node(1, 'Packed', [1, 2], { first: 1, second: 2 })]));
    expect('widgets_values_named' in savedNode(1)).toBe(false);
    expect(savedNode(1).widgets_values).toEqual([1, 2]);
  });

  it('leaves an uninstalled node as the file had it', () => {
    open(workflow([node(1, 'NotInstalled', [1, 'a'], { second: 'b', first: 2 })]));
    expect(savedNode(1).widgets_values).toEqual([1, 'a']);
    expect(savedNode(1).widgets_values_named).toEqual({ second: 'b', first: 2 });
  });
});
