import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECTION_HIGHLIGHT_MS,
  connectionButtonDomId,
  holdConnectionHighlight,
} from '../connectionFlash';

describe('connectionButtonDomId', () => {
  it('builds a stable id from node, direction, and slot', () => {
    expect(connectionButtonDomId(5, 'output', 2)).toBe('connection-button-5-output-2');
    expect(connectionButtonDomId(12, 'input', 0)).toBe('connection-button-12-input-0');
  });
});

describe('holdConnectionHighlight', () => {
  // A hand-driven IntersectionObserver: jsdom has none, and the ring's
  // "scrolled out of view" rule is exactly the part worth pinning down.
  let observed: Array<{ callback: IntersectionObserverCallback; element: Element }>;
  const setInView = (element: Element, isIntersecting: boolean) => {
    for (const entry of observed.filter((o) => o.element === element)) {
      entry.callback(
        [{ target: element, isIntersecting } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    observed = [];
    vi.stubGlobal('IntersectionObserver', class {
      callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) { this.callback = callback; }
      observe(element: Element) { observed.push({ callback: this.callback, element }); }
      disconnect() { observed = observed.filter((o) => o.callback !== this.callback); }
      unobserve() {}
      takeRecords() { return []; }
    });
  });

  afterEach(() => {
    // Drop any ring still held so tests stay independent.
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const button = (id = 'connection-button-1-input-0') => {
    const el = document.createElement('button');
    el.id = id;
    document.body.appendChild(el);
    return el;
  };
  const lit = (el: Element) => el.classList.contains('connection-highlight-pulse');

  it('holds the ring for five seconds', () => {
    const el = button();
    holdConnectionHighlight(el);
    setInView(el, true);

    vi.advanceTimersByTime(CONNECTION_HIGHLIGHT_MS - 1);
    expect(lit(el)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(lit(el)).toBe(false);
    expect(CONNECTION_HIGHLIGHT_MS).toBe(5000);
  });

  it('clears early on any tap, even one that stops propagation', () => {
    const el = button();
    holdConnectionHighlight(el);
    const other = document.createElement('div');
    other.addEventListener('pointerdown', (event) => event.stopPropagation());
    document.body.appendChild(other);

    other.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(lit(el)).toBe(false);
  });

  it('clears early on a key press, but not on a modifier alone', () => {
    const el = button();
    holdConnectionHighlight(el);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
    expect(lit(el)).toBe(true);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(lit(el)).toBe(false);
  });

  it('clears once the button scrolls out of view', () => {
    const el = button();
    holdConnectionHighlight(el);
    setInView(el, true);
    expect(lit(el)).toBe(true);

    setInView(el, false);
    expect(lit(el)).toBe(false);
    // Its observer is gone with it.
    expect(observed).toHaveLength(0);
  });

  it('is not cleared by the jump still bringing the button on screen', () => {
    const el = button();
    holdConnectionHighlight(el);
    // The first report can be "not yet visible" while the corrective scroll
    // finishes; only leaving after being seen counts.
    setInView(el, false);
    expect(lit(el)).toBe(true);
    setInView(el, true);
    expect(lit(el)).toBe(true);
  });

  it('replaces the previous ring when a new jump lands', () => {
    const first = button('connection-button-1-input-0');
    const second = button('connection-button-2-output-1');
    holdConnectionHighlight(first);
    holdConnectionHighlight(second);

    expect(lit(first)).toBe(false);
    expect(lit(second)).toBe(true);
    // The first ring's timer no longer reaches the second.
    vi.advanceTimersByTime(CONNECTION_HIGHLIGHT_MS - 1);
    expect(lit(second)).toBe(true);
  });

  it('works without IntersectionObserver, falling back to time and taps', () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const el = button();
    holdConnectionHighlight(el);
    vi.advanceTimersByTime(CONNECTION_HIGHLIGHT_MS);
    expect(lit(el)).toBe(false);
  });

  it('lights companions with the ring and releases them together', () => {
    const el = button();
    const card = document.createElement('div');
    document.body.appendChild(card);
    holdConnectionHighlight(el, [{ element: card, classNames: ['highlight-pulse', 'highlight-hold'] }]);
    expect(card.classList.contains('highlight-pulse')).toBe(true);
    expect(card.classList.contains('highlight-hold')).toBe(true);

    vi.advanceTimersByTime(CONNECTION_HIGHLIGHT_MS - 1);
    expect(card.classList.contains('highlight-hold')).toBe(true);
    // A tap ends both at once.
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(lit(el)).toBe(false);
    expect(card.classList.contains('highlight-pulse')).toBe(false);
    expect(card.classList.contains('highlight-hold')).toBe(false);
  });

  it('releases the previous companion when a new jump lands, even on the same card', () => {
    const first = button('connection-button-1-input-0');
    const second = button('connection-button-1-output-1');
    const card = document.createElement('div');
    document.body.appendChild(card);
    const companion = [{ element: card, classNames: ['highlight-pulse', 'highlight-hold'] }];
    holdConnectionHighlight(first, companion);
    holdConnectionHighlight(second, companion);
    expect(card.classList.contains('highlight-hold')).toBe(true);
    setInView(second, true);
    setInView(second, false);
    expect(card.classList.contains('highlight-hold')).toBe(false);
  });
});
