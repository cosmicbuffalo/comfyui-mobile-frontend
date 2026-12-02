import { afterEach, describe, expect, it } from 'vitest';
import { LGraphCanvas } from '../runtime/litegraph';

const prompt = (value: unknown, callback: (v: unknown) => void) =>
  LGraphCanvas.prototype.prompt.call({}, 'Value', value, callback) as HTMLDivElement & { close(): void };

afterEach(() => { document.body.replaceChildren(); });

describe('canvas.prompt', () => {
  it('opens a graphdialog on the body that the host styles as an overlay', () => {
    const dialog = prompt(7, () => {});
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.classList.contains('graphdialog')).toBe(true);
    expect(dialog.querySelector('.name')?.textContent).toBe('Value');
    expect(dialog.querySelector<HTMLInputElement>('.value')?.value).toBe('7');
  });

  it('hands the typed value to the callback on OK and on Enter, and closes', () => {
    const seen: unknown[] = [];
    const first = prompt('a', (v) => seen.push(v));
    first.querySelector<HTMLInputElement>('.value')!.value = 'b';
    first.querySelector('button')!.click();
    expect(seen).toEqual(['b']);
    expect(document.body.contains(first)).toBe(false);

    const second = prompt('a', (v) => seen.push(v));
    second.querySelector('.value')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(seen).toEqual(['b', 'a']);
  });

  it('closes on Escape without calling back', () => {
    let called = false;
    const dialog = prompt('a', () => { called = true; });
    dialog.querySelector('.value')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(called).toBe(false);
    expect(document.body.contains(dialog)).toBe(false);
  });
});
