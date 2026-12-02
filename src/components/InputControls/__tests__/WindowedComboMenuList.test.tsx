import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Select from 'react-select';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WindowedComboMenuList } from '../WindowedComboMenuList';
import type { ComboSelectOption } from '../ModelComboOption';

const ROW = 40;
const VIEWPORT = 400;
const options: ComboSelectOption[] = Array.from({ length: 30 }, (_, i) => ({ value: `v${i}`, label: `Row ${i}` }));

/**
 * A short (unwindowed) list inside the full-screen picker's one scroller:
 * rows are 40px, the scroller shows ten of them, and the list moves up as the
 * scroller scrolls.
 */
function layOut(scroll: HTMLElement) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const rect = (top: number, height: number) =>
      ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    if (this === scroll) return rect(0, VIEWPORT);
    if (this.classList.contains('rs__menu-list')) return rect(-scroll.scrollTop, options.length * ROW);
    const index = /-option-(\d+)$/.exec(this.id)?.[1];
    if (index != null) return rect(-scroll.scrollTop + Number(index) * ROW, ROW);
    return rect(0, 0);
  });
}

let frames: FrameRequestCallback[] = [];
const flushFrames = () => act(async () => {
  for (const frame of frames.splice(0)) frame(0);
});

describe('WindowedComboMenuList short lists', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // Frames run after react-select has settled, as in a browser.
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    container = document.createElement('div');
    container.className = 'scroll-container';
    document.body.appendChild(container);
    root = createRoot(container);
    layOut(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const render = (value: ComboSelectOption | null) =>
    act(async () => {
      root.render(
        <Select<ComboSelectOption, boolean>
          instanceId="t"
          classNamePrefix="rs"
          options={options}
          value={value}
          menuIsOpen
          menuShouldScrollIntoView={false}
          autoFocus
          components={{ MenuList: WindowedComboMenuList }}
          styles={{ menuList: (base) => ({ ...base, overflowY: 'visible', maxHeight: 'none' }) }}
        />,
      );
    });

  it('scrolls to the selected row on an Apple device, where react-select leaves aria-selected off', async () => {
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('iPhone');
    await render(options[20]);
    await flushFrames();

    expect(container.querySelector('[aria-selected="true"]')).toBeNull();
    // Row 20 ends at 840px; the scroller shows 400px.
    expect(container.scrollTop).toBe(21 * ROW - VIEWPORT);
  });

  it('keeps the row the arrow keys move to in sight', async () => {
    await render(null);
    await flushFrames();
    expect(container.scrollTop).toBe(0);
    const input = container.querySelector<HTMLInputElement>('input')!;
    for (let i = 0; i < 12; i += 1) {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      });
    }
    const focused = container.querySelector<HTMLElement>('.rs__option--is-focused')!;
    const index = Number(/-option-(\d+)$/.exec(focused.id)![1]);
    expect(index).toBeGreaterThanOrEqual(10);
    expect(container.scrollTop).toBe((index + 1) * ROW - VIEWPORT);
  });
});
