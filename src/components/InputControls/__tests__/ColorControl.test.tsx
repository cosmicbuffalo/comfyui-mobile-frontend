import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WidgetControl } from '../WidgetControl';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('COLORCODE widgets', () => {
  it('draw a colour picker and a hex field instead of Unsupported, and send #rrggbb', async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<WidgetControl name="background_color" type="COLORCODE" value="#222222" onChange={onChange} />));
    expect(host.textContent).not.toContain('Unsupported');
    const swatch = host.querySelector<HTMLInputElement>('.color-control-swatch')!;
    expect(swatch.value).toBe('#222222');
    const hex = host.querySelector<HTMLInputElement>('.color-control-hex')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(hex, 'not a colour');
      hex.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { hex.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(hex, '#00ff88');
      hex.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { hex.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(onChange).toHaveBeenCalledWith('#00ff88');
  });
});

describe('INT widgets displayed as a colour', () => {
  // Core EmptyImage `color`: INT with display "color" (stock useIntWidget → colour picker, format int).
  it('draw a colour picker over the packed RGB integer and send an integer back', async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<WidgetControl name="color" type="INT" value={0x112233} options={{ display: 'color', min: 0, max: 0xffffff, step: 1 }} onChange={onChange} />));
    expect(host.querySelector('.number-control-color')).toBeNull();
    const swatch = host.querySelector<HTMLInputElement>('.color-control-swatch')!;
    expect(swatch.value).toBe('#112233');
    const hex = host.querySelector<HTMLInputElement>('.color-control-hex')!;
    expect(hex.value).toBe('#112233');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(hex, '#00ff88');
      hex.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { hex.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    expect(onChange).toHaveBeenCalledWith(0x00ff88);
  });
});

describe('colour hex field', () => {
  it('has an accessible name that identifies the widget and the hex entry', async () => {
    await act(async () => root.render(<WidgetControl name="color" type="INT" value={0x112233} options={{ display: 'color', min: 0, max: 0xffffff, step: 1 }} onChange={vi.fn()} />));
    const hex = host.querySelector<HTMLInputElement>('.color-control-hex')!;
    expect(hex.getAttribute('aria-label')).toBe('color hex value');
  });
});
