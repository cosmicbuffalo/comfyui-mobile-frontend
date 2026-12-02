import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, WorkflowNode } from '@/api/types';
import { NumberControl } from '@/components/InputControls/NumberControl';
import { getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { stockNumberWidgetOptions } from '@/utils/workflowInputs/numberWidgetOptions';

// Stock useIntWidget/useFloatWidget: a schema INT/FLOAT without min/max gets
// 0..2048, a FLOAT step defaults to 0.5, and a FLOAT edit rounds to the step's
// decimals (or the input's own `round`) before a final clamp.
const types = {
  Source: {
    name: 'Source', output: [],
    input: { required: {
      count: ['INT', { default: 1 }],
      ratio: ['FLOAT', { default: 1, step: 0.01 }],
      scale: ['FLOAT', { default: 1 }],
      grid: ['FLOAT', { default: 1, min: -5, max: 5, step: 0.01, round: 0.25 }],
    } },
  },
} as unknown as NodeTypes;
const node = { id: 1, type: 'Source', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [1, 1, 1, 1] } as unknown as WorkflowNode;
const options = (name: string) => getWidgetDefinitions(types, node).find((d) => d.name === name)!.options as Record<string, number>;

describe('schema numeric widget options', () => {
  it('fills stock defaults on schema-built definitions', () => {
    expect(options('count')).toMatchObject({ min: 0, max: 2048 });
    expect(options('ratio')).toMatchObject({ min: 0, max: 2048, step: 0.01, round: 0.01, precision: 2 });
    expect(options('scale')).toMatchObject({ step: 0.5, round: 0.1, precision: 1 });
    expect(options('grid')).toMatchObject({ min: -5, max: 5, round: 0.25, precision: 2 });
  });

  it('leaves a FLOAT whose step has no decimals unrounded', () => {
    expect(stockNumberWidgetOptions('FLOAT', { step: 1 })).toMatchObject({ round: undefined, precision: 0 });
  });
});

describe('NumberControl with stock and pack options', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  async function render(type: string, opts: Record<string, unknown>, onChange: (value: number) => void) {
    await act(async () => {
      root.render(<NumberControl name="amount" type={type} value={1} options={opts} onChange={onChange} disabled={false} />);
    });
    return container.querySelector<HTMLInputElement>('.number-input-field-amount')!;
  }
  async function type(input: HTMLInputElement, text: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  }

  it('steps an option-less FLOAT by stock\'s 0.5', async () => {
    const onChange = vi.fn();
    await render('FLOAT', {}, onChange);
    await act(async () => { container.querySelector<HTMLButtonElement>('.number-stepper-container-amount button:last-of-type')!.click(); });
    expect(onChange).toHaveBeenLastCalledWith(1.5);
  });

  it('rounds and clamps a schema FLOAT like onFloatValueChange', async () => {
    const onChange = vi.fn();
    const input = await render('FLOAT', options('ratio'), onChange);
    await type(input, '1.23456');
    expect(onChange).toHaveBeenLastCalledWith(1.23);
    await type(input, '9999');
    expect(onChange).toHaveBeenLastCalledWith(2048);
    const grid = await render('FLOAT', options('grid'), onChange);
    await type(grid, '1.3');
    expect(onChange).toHaveBeenLastCalledWith(1.25);
  });

  it('steps a schema FLOAT without a declared step by 0.5', async () => {
    const onChange = vi.fn();
    await render('FLOAT', options('scale'), onChange);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Increase value"]')!.click(); });
    expect(onChange).toHaveBeenLastCalledWith(1.5);
  });

  it('clamps a schema INT without bounds to 0..2048', async () => {
    const onChange = vi.fn();
    const input = await render('INT', options('count'), onChange);
    await type(input, '-3');
    expect(onChange).toHaveBeenLastCalledWith(0);
    await type(input, '5000');
    expect(onChange).toHaveBeenLastCalledWith(2048);
  });

  it('leaves pack-built options unbounded and unrounded', async () => {
    const onChange = vi.fn();
    const input = await render('FLOAT', { step: 0.01 }, onChange);
    await type(input, '-3.14159');
    expect(onChange).toHaveBeenLastCalledWith(-3.14159);
  });
});
