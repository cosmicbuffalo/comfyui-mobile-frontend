import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachTouchAsMouse } from '../touchAsMouse';

describe('a finger drag inside a pack panel, replayed as a mouse drag', () => {
  let panel: HTMLDivElement;
  let handle: HTMLDivElement;
  let detach: () => void;
  let seen: string[];

  const touchEvent = (type: string, x: number, y: number, target: Element = handle, cancelable = true) => {
    const point = { identifier: 1, clientX: x, clientY: y, screenX: x, screenY: y, target };
    const event = new Event(type, { bubbles: true, cancelable });
    const lifted = type === 'touchend' || type === 'touchcancel';
    Object.defineProperty(event, 'touches', { value: lifted ? [] : [point] });
    Object.defineProperty(event, 'changedTouches', { value: [point] });
    target.dispatchEvent(event);
    return event;
  };

  beforeEach(() => {
    panel = document.createElement('div');
    handle = document.createElement('div');
    panel.append(handle);
    document.body.append(panel);
    seen = [];
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'click']) {
      document.addEventListener(type, record);
    }
    detach = attachTouchAsMouse(panel);
  });

  afterEach(() => {
    detach();
    for (const type of ['mousedown', 'mousemove', 'mouseup', 'click']) document.removeEventListener(type, record);
    panel.remove();
  });

  function record(event: Event) {
    const mouse = event as MouseEvent;
    seen.push(`${mouse.type}@${mouse.clientX},${mouse.clientY}`);
  }

  // What a drag handler does: it claims the press.
  const claim = (event: Event) => event.preventDefault();

  it('hands a drag in any direction to a pack that claims the press, and keeps the page from scrolling', () => {
    handle.addEventListener('mousedown', claim);

    touchEvent('touchstart', 100, 100);
    const move = touchEvent('touchmove', 102, 140);
    touchEvent('touchmove', 104, 180);
    const end = touchEvent('touchend', 104, 180);

    expect(seen).toEqual(['mousedown@100,100', 'mousemove@102,140', 'mousemove@104,180', 'mouseup@104,180']);
    expect(move.defaultPrevented).toBe(true);
    // No click of the browser's own after the drag.
    expect(end.defaultPrevented).toBe(true);
  });

  it('takes a sideways drag even when the pack does not claim the press', () => {
    touchEvent('touchstart', 100, 100);
    const move = touchEvent('touchmove', 140, 103);
    touchEvent('touchend', 140, 103);

    expect(seen).toEqual(['mousedown@100,100', 'mousemove@140,103', 'mouseup@140,103']);
    expect(move.defaultPrevented).toBe(true);
  });

  it('leaves an unclaimed up or down drag to the page, with the press released', () => {
    touchEvent('touchstart', 100, 100);
    const move = touchEvent('touchmove', 102, 150);
    touchEvent('touchmove', 102, 200);
    const end = touchEvent('touchend', 102, 200);

    expect(seen).toEqual(['mousedown@100,100', 'mouseup@100,100']);
    expect(move.defaultPrevented).toBe(false);
    expect(end.defaultPrevented).toBe(false);
  });

  it('leaves a tap alone: the browser turns it into a click by itself', () => {
    touchEvent('touchstart', 100, 100);
    touchEvent('touchmove', 101, 101);
    const end = touchEvent('touchend', 101, 101);

    expect(seen).toEqual([]);
    expect(end.defaultPrevented).toBe(false);
  });

  it('leaves text fields to the browser', () => {
    const input = document.createElement('input');
    panel.append(input);
    input.addEventListener('mousedown', claim);

    touchEvent('touchstart', 100, 100, input);
    const move = touchEvent('touchmove', 100, 160, input);

    expect(seen).toEqual([]);
    expect(move.defaultPrevented).toBe(false);
  });

  it('does not start a drag once the browser is already scrolling', () => {
    handle.addEventListener('mousedown', claim);

    touchEvent('touchstart', 100, 100);
    touchEvent('touchmove', 100, 160, handle, false);
    touchEvent('touchmove', 100, 200);

    expect(seen).toEqual([]);
  });

  it('releases the press when the touch is cancelled mid-drag', () => {
    handle.addEventListener('mousedown', claim);

    touchEvent('touchstart', 100, 100);
    touchEvent('touchmove', 100, 160);
    touchEvent('touchcancel', 100, 160);

    expect(seen.at(-1)).toBe('mouseup@100,100');
  });
});
