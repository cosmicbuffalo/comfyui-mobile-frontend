import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NumberControl } from '@/components/InputControls/NumberControl';

// Stock's INT widget callback (useIntWidget onValueChange) snaps every edit to the
// step grid anchored at min % step, after the widget's min/max clamp.
describe('NumberControl INT step snapping', () => {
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

  async function render(value: number, options: Record<string, number>, onChange: (value: number) => void, snapGrid?: { step?: number; min?: number }) {
    await act(async () => {
      root.render(<NumberControl name="length" type="INT" value={value} options={options} snapGrid={snapGrid} onChange={onChange} disabled={false} />);
    });
    return container.querySelector<HTMLInputElement>('.number-input-field-length')!;
  }

  async function type(input: HTMLInputElement, text: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  }

  it('snaps a typed value to the grid offset by min', async () => {
    const onChange = vi.fn();
    const input = await render(124, { min: 22, max: 8192, step: 17 }, onChange);
    await type(input, '130');
    expect(onChange).toHaveBeenLastCalledWith(124);
    await type(input, '133');
    expect(onChange).toHaveBeenLastCalledWith(141);
  });

  it('snaps a stepped value that started off the grid', async () => {
    const onChange = vi.fn();
    await render(100, { min: 22, max: 8192, step: 17 }, onChange);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Increase value"]')!.click(); });
    expect(onChange).toHaveBeenLastCalledWith(124);
  });

  it('rounds to a whole number when the step is one', async () => {
    const onChange = vi.fn();
    const input = await render(5, { min: 0, max: 10 }, onChange);
    await type(input, '7');
    expect(onChange).toHaveBeenLastCalledWith(7);
  });

  it('anchors the grid at zero when the input declares no minimum', async () => {
    const onChange = vi.fn();
    const input = await render(64, { step: 64 }, onChange);
    await type(input, '100');
    expect(onChange).toHaveBeenLastCalledWith(128);
  });

  it('snaps on the grid a caller names instead of its stepper step', async () => {
    const onChange = vi.fn();
    const input = await render(64, { min: 64, max: 4096, step: 64 }, onChange, { step: 1, min: -100 });
    await type(input, '100');
    expect(onChange).toHaveBeenLastCalledWith(100);
  });
});
