import { describe, expect, it } from 'vitest';
import { coerceRestoredWidgetValue } from '@/utils/workflowInputs/coerceRestoredWidgetValue';
import { instance, modified, node, open, promoting, prompt, savedNode, values, workflow } from './helpers/savedValues';

describe('typed restoration of saved strings', () => {
  it.each([
    ['INT', ' 12 ', 12], ['FLOAT', '1e3', 1000], ['FLOAT', '.5', 0.5], ['INT', '1.5', 1.5],
    ['INT', '9007199254740993', '9007199254740993'], ['FLOAT', '1e999', '1e999'], ['INT', '0x10', '0x10'], ['INT', 'Infinity', 'Infinity'], ['INT', '', ''],
    ['BOOLEAN', ' FALSE ', false], ['BOOLEAN', 'True', true], ['BOOLEAN', 'yes', 'yes'], ['STRING', '12', '12'],
  ])('%s %j', (type, savedValue, expected) => {
    expect(coerceRestoredWidgetValue(type, undefined, savedValue)).toBe(expected);
  });

  it('converts before the value is shown, saved or sent', () => {
    open(workflow([node(1, 'Sampler', ['7', 'fixed', '9007199254740993', '2.5e1', 'heun', ' FALSE '])]));
    expect(values(1)).toEqual([7, 'fixed', '9007199254740993', 25, 'heun', false]);
    expect(savedNode(1).widgets_values).toEqual(values(1));
    expect(prompt()['1'].inputs).toMatchObject({ seed: 7, steps: '9007199254740993', cfg: 25, add_noise: false });
    expect(modified()).toBe(false);
  });

  it('converts an integer colour, and leaves text alone', () => {
    open(workflow([node(1, 'Color', ['255', '16', '12'])]));
    expect(values(1)).toEqual([255, 16, '12']);
  });

  it('converts DynamicCombo children and named values', () => {
    open(workflow([node(1, 'Branching', ['seeded', '1', 'fixed', 'false', 'x'], { mode: 'seeded', 'mode.seed': '42', 'mode.flag': ' true ', label: '7' })]));
    expect(values(1)).toEqual(['seeded', 42, 'randomize', true, '7']);
  });

  it('converts promoted values, by position and by name', () => {
    open(workflow([instance(1, ['30', '3']), instance(2, [1, 1], { steps: '40', cfg: '4.5' })], [promoting()]));
    expect([values(1), values(2)]).toEqual([[30, 3], [40, 4.5]]);
    expect(prompt()['1:7'].inputs).toMatchObject({ steps: 30, cfg: 3 });
    expect(modified()).toBe(false);
  });
});
