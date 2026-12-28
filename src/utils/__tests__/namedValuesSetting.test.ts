import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyStockSettings } from '@/utils/stockSettings';
import { modified, node, open, values, workflow } from './helpers/savedValues';

const file = () => workflow([node(1, 'Sampler', [1, 'fixed', 11, 2, 'euler', true], { seed: 9, steps: 23 })]);

describe('Comfy.Workflow.NamedValuesRestore', () => {
  afterEach(() => applyStockSettings({}));

  it('reads by position when the user turned it off', () => {
    applyStockSettings({ 'Comfy.Workflow.NamedValuesRestore': false });
    open(file());
    expect(values(1)).toEqual([1, 'fixed', 11, 2, 'euler', true]);
    expect(modified()).toBe(false);
  });

  it('is remembered for a start that cannot read it', async () => {
    applyStockSettings({ 'Comfy.Workflow.NamedValuesRestore': false });
    vi.resetModules();
    const restarted = await import('@/utils/stockSettings');
    expect(restarted.namedValuesRestoreEnabled()).toBe(false);
  });

  it('is on when unset', () => {
    applyStockSettings({});
    open(file());
    expect(values(1)).toEqual([9, 'randomize', 23, 8, 'euler', true]);
  });
});
