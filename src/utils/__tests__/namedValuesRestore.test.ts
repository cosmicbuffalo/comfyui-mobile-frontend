import { describe, expect, it, vi } from 'vitest';
import type { NodeTypes } from '@/api/types';
import { cloneWithImage } from '@/utils/bulkProcess';
import { edit, instance, modified, node, open, promoting, prompt, store, TYPES, values, workflow } from './helpers/savedValues';

const stale = [1, 'fixed', 11, 2, 'euler', true];
const named = { seed: 9, control_after_generate: 'increment', steps: 23, cfg: 5.5, name: 'heun', add_noise: false };

describe('restoring saved widget values by name', () => {
  it.each([
    ['an object', { choice: 'a', index: 0, option1: 'a', option2: 'b' }, {}],
    ['an explicit order', ['a', 0, 'a', 'b'], { widget_idx_map: { 1: { choice: 0 } } }],
  ])('opens a Custom Combo whose values are saved with %s', (_name, saved, extra) => {
    const types = { CustomCombo: { name: 'CustomCombo', python_module: 'nodes', input: { required: { choice: ['COMBO', { options: [] }] } }, output: ['STRING'] } };
    open({ ...workflow([node(1, 'CustomCombo', saved)]), ...extra }, types as unknown as NodeTypes);
    expect(values(1)).toEqual(saved);
  });

  it('restores a legacy combo without joining its options', () => {
    const options = ['a', 'b'];
    const join = vi.spyOn(options, 'join');
    const types: NodeTypes = {
      Choice: { ...TYPES.Record, name: 'Choice', input: { required: { choice: [options] } }, input_order: { required: ['choice'] } },
    };
    open(workflow([node(1, 'Choice', ['b'])]), types);
    expect(values(1)).toEqual(['b']);
    expect(join).not.toHaveBeenCalled();
  });

  it('takes the named value over the positional one, and sends it', () => {
    open(workflow([node(1, 'Sampler', stale, named)]));
    expect(values(1)).toEqual([9, 'increment', 23, 5.5, 'heun', false]);
    expect(prompt()['1'].inputs).toEqual({ seed: 9, steps: 23, cfg: 5.5, name: 'heun', add_noise: false });
    expect(modified()).toBe(false);
  });

  it('reads a file without the map by position', () => {
    open(workflow([node(1, 'Sampler', stale)]));
    expect(values(1)).toEqual(stale);
    expect(prompt()['1'].inputs).toMatchObject({ seed: 1, steps: 11 });
  });

  it('builds a prompt straight from a file by name', () => {
    expect(prompt(workflow([node(1, 'Sampler', stale, named)]))['1'].inputs).toMatchObject({ seed: 9, steps: 23 });
  });

  it('leaves a widget the map does not name as it is created, not as the position says', () => {
    open(workflow([node(1, 'Sampler', stale, { seed: 9 })]));
    expect(values(1)).toEqual([9, 'randomize', 20, 8, 'euler', true]);
  });

  it('places values saved in another widget order', () => {
    open(workflow([node(1, 'Sampler', [23, 9, 'fixed', 'heun', 5.5, false],
      { steps: 23, seed: 9, control_after_generate: 'fixed', name: 'heun', cfg: 5.5, add_noise: false, removed: 4 })]));
    expect(values(1)).toEqual([9, 'fixed', 23, 5.5, 'heun', false]);
    expect(modified()).toBe(false);
  });

  it('keeps a pack node in the order the file saved it, with the named values', () => {
    open(workflow([node(1, 'Packed', [20, 10], { second: 22, first: 11 })]));
    expect(values(1)).toEqual([22, 11]);
  });

  it('rebuilds the DynamicCombo branch the map names, under stock\'s control names', () => {
    // The default branch has no control, so the rebuilt one takes the bare name.
    open(workflow([node(1, 'Branching', ['simple', 3, 'x'],
      { mode: 'seeded', 'mode.seed': 42, control_after_generate: 'fixed', 'mode.flag': true, label: 'kept' })]));
    expect(values(1)).toEqual(['seeded', 42, 'fixed', true, 'kept']);
    expect(prompt()['1'].inputs).toEqual({ mode: 'seeded', 'mode.seed': 42, 'mode.flag': true, label: 'kept' });
  });

  it('keeps a record-valued widget value whole', () => {
    open(workflow([node(1, 'Record', { save: false, rate: 1 }, { rate: 30 })]));
    expect(values(1)).toEqual({ save: false, rate: 30 });
    expect(modified()).toBe(false);
  });

  it('restores each instance of one subgraph by name', () => {
    open(workflow([
      instance(1, [1, 1], { steps: 30, cfg: 3 }),
      instance(2, [1, 1], { cfg: 4, steps: 40 }),
    ], [promoting()]));
    expect([values(1), values(2)]).toEqual([[30, 3], [40, 4]]);
    const sent = prompt();
    expect([sent['1:7'].inputs.steps, sent['1:7'].inputs.cfg]).toEqual([30, 3]);
    expect([sent['2:7'].inputs.steps, sent['2:7'].inputs.cfg]).toEqual([40, 4]);
    expect(modified()).toBe(false);
  });

  it('gives the same values when the definitions arrive after the file', () => {
    const file = workflow([node(1, 'Sampler', stale, named), instance(2, [1, 1], { steps: 40, cfg: 4 })], [promoting()]);
    open(file, null);
    expect(values(1)).toEqual(stale);
    store().setNodeTypes(TYPES);
    expect(values(1)).toEqual([9, 'increment', 23, 5.5, 'heun', false]);
    expect(values(2)).toEqual([40, 4]);
    expect(modified()).toBe(false);
  });

  it('keeps a value changed before the definitions arrived', () => {
    open(workflow([node(1, 'Sampler', stale, named)]), null);
    const changed = [5, 'fixed', 12, 2, 'euler', true];
    edit(1, changed);
    store().setNodeTypes(TYPES);
    expect(values(1)).toEqual(changed);
  });

  it('puts a bulk image into a file already restored by name', () => {
    const types = { ...TYPES, LoadImage: { input: { required: { image: [['a.png', 'b.png', 'c.png'], { image_upload: true }] } }, python_module: 'nodes' } } as unknown as NodeTypes;
    const file = workflow([node(1, 'LoadImage', ['a.png', 'image'], { image: 'b.png', upload: 'image' })]);
    const clone = cloneWithImage(file, types, { node: file.nodes[0], subgraphId: null }, 'c.png')!;
    expect(clone.nodes[0].widgets_values).toEqual(['c.png', 'image']);
    expect('widgets_values_named' in clone.nodes[0]).toBe(false);
  });
});
