import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flashJumpTarget, revealJumpTarget } from '../workflowJumpDom';

/**
 * jsdom lays nothing out, so the geometry every alignment reads is stubbed:
 * a list 900px tall scrolled to 1000, with the target 200px below its top edge.
 */
function stageList(): { container: HTMLElement; card: HTMLElement; scrolled: number[] } {
  document.body.innerHTML = '';
  const container = document.createElement('div');
  container.dataset.nodeList = 'true';
  const wrapper = document.createElement('div');
  wrapper.setAttribute('data-reposition-item', 'node-7');
  const card = document.createElement('div');
  card.id = 'node-card-7';
  wrapper.appendChild(card);
  container.appendChild(wrapper);
  document.body.appendChild(container);

  Object.defineProperty(container, 'clientHeight', { value: 900, configurable: true });
  Object.defineProperty(container, 'scrollHeight', { value: 10000, configurable: true });
  container.scrollTop = 1000;
  container.getBoundingClientRect = () => ({ top: 50, bottom: 950, height: 900 }) as DOMRect;
  wrapper.getBoundingClientRect = () => ({ top: 250, bottom: 400, height: 150 }) as DOMRect;

  const scrolled: number[] = [];
  container.scrollTo = ((options: ScrollToOptions) => {
    scrolled.push(options.top ?? 0);
  }) as typeof container.scrollTo;
  return { container, card, scrolled };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 16) as unknown as number);
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('revealJumpTarget alignment', () => {
  it('scrolls the list so the target sits a third of the way down', () => {
    const { scrolled } = stageList();

    revealJumpTarget({ kind: 'container', nodeId: 7 }, 'belowTopThird');
    vi.advanceTimersByTime(100);

    // 1000 (scrollTop) + 200 (offset in list) - 300 (a third of 900).
    expect(scrolled[0]).toBe(900);
  });

  it('measures again and corrects once the list has finished filling in', () => {
    const { scrolled } = stageList();
    const wrapper = document.querySelector<HTMLElement>('[data-reposition-item="node-7"]')!;

    revealJumpTarget({ kind: 'container', nodeId: 7 }, 'belowTopThird');
    vi.advanceTimersByTime(100);
    expect(scrolled).toHaveLength(1);
    // Cards mounting above the target move it 200px further down; a position
    // computed as the jump started is stale by the time the scroll lands.
    wrapper.getBoundingClientRect = () => ({ top: 450, bottom: 600, height: 150 }) as DOMRect;
    vi.advanceTimersByTime(300);

    expect(scrolled[1]).toBe(1100);
  });

  it('never scrolls past the top of the list', () => {
    const { container, scrolled } = stageList();
    container.scrollTop = 10;

    revealJumpTarget({ kind: 'container', nodeId: 7 }, 'belowTopThird');
    vi.advanceTimersByTime(100);

    expect(scrolled[0]).toBe(0);
  });

  it('puts the default alignment flush with the top of the list', () => {
    const { scrolled } = stageList();

    revealJumpTarget({ kind: 'container', nodeId: 7 });
    vi.advanceTimersByTime(100);

    // 1000 (scrollTop) + 200 (offset in list).
    expect(scrolled[0]).toBe(1200);
  });

  it('waits for a target that is not drawn yet', () => {
    const { container, scrolled } = stageList();
    const wrapper = container.firstElementChild!;
    wrapper.remove();

    revealJumpTarget({ kind: 'container', nodeId: 7 });
    vi.advanceTimersByTime(1500);
    expect(scrolled).toHaveLength(0);
    container.appendChild(wrapper);
    vi.advanceTimersByTime(200);

    expect(scrolled[0]).toBe(1200);
  });
});

describe('the widget-row arrival flash', () => {
  function stageWidgetRow({ withInput = true, withAnnotation = true } = {}) {
    document.body.innerHTML = '';
    const row = document.createElement('div');
    row.id = 'widget-row-5-3';
    const label = document.createElement('label');
    label.textContent = 'text';
    row.appendChild(label);
    let annotation: HTMLElement | null = null;
    if (withAnnotation) {
      annotation = document.createElement('button');
      annotation.className = 'boundary-jump';
      annotation.textContent = '⇠ positive';
      row.appendChild(annotation);
    }
    let input: HTMLElement | null = null;
    if (withInput) {
      input = document.createElement('div');
      input.className = 'w-full p-3 widget-jump-surface';
      row.appendChild(input);
    }
    document.body.appendChild(row);
    return { row, label, annotation, input };
  }

  it('rings the input and tints the slot name, not the row rectangle', () => {
    const { row, annotation, input } = stageWidgetRow();

    flashJumpTarget(row);

    expect(row.classList.contains('highlight-pulse')).toBe(false);
    expect(input!.classList.contains('widget-input-highlight-pulse')).toBe(true);
    expect(annotation!.classList.contains('widget-label-highlight-pulse')).toBe(true);
  });

  it('tints the label itself when the row shows no slot annotation', () => {
    const { row, label, input } = stageWidgetRow({ withAnnotation: false });

    flashJumpTarget(row);

    expect(input!.classList.contains('widget-input-highlight-pulse')).toBe(true);
    expect(label.classList.contains('widget-label-highlight-pulse')).toBe(true);
  });

  it('falls back to the row rectangle when the control draws no standard input', () => {
    const { row } = stageWidgetRow({ withInput: false });

    flashJumpTarget(row);

    expect(row.classList.contains('highlight-pulse')).toBe(true);
  });

  it('flashes a far row only once it has arrived, however long the scroll takes', () => {
    const { row, input } = stageWidgetRow();
    // Inside the node list, 2000px below its top edge.
    const list = document.createElement('div');
    list.dataset.nodeList = 'true';
    list.appendChild(row);
    document.body.appendChild(list);
    Object.defineProperty(list, 'clientHeight', { value: 800, configurable: true });
    Object.defineProperty(list, 'scrollHeight', { value: 10000, configurable: true });
    list.getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800 }) as DOMRect;
    let rowTop = 2000;
    row.getBoundingClientRect = () => ({ top: rowTop, bottom: rowTop + 100, height: 100 }) as DOMRect;
    // A long smooth scroll: it reports movement for a second before landing.
    list.scrollTo = (() => {
      for (let t = 100; t <= 1000; t += 100) {
        setTimeout(() => {
          rowTop = 2000 - (2000 * t) / 1000;
          list.dispatchEvent(new Event('scroll'));
        }, t);
      }
    }) as typeof list.scrollTo;

    revealJumpTarget({ kind: 'widgetRow', domId: 'widget-row-5-3' });

    vi.advanceTimersByTime(800);
    expect(input!.classList.contains('widget-input-highlight-pulse')).toBe(false);
    vi.advanceTimersByTime(400);
    expect(input!.classList.contains('widget-input-highlight-pulse')).toBe(true);
  });

  it('lights a row outside the list once the page scroll to it has settled', () => {
    const { row, input } = stageWidgetRow();
    // Just below the fold, and not in the node list: the page scrolls it in.
    row.getBoundingClientRect = () => ({
      top: window.innerHeight + 40,
      bottom: window.innerHeight + 140,
      height: 100,
    }) as DOMRect;
    row.scrollIntoView = vi.fn();

    revealJumpTarget({ kind: 'widgetRow', domId: 'widget-row-5-3' });

    vi.advanceTimersByTime(320);
    expect(input!.classList.contains('widget-input-highlight-pulse')).toBe(true);
  });
});

describe('the boundary-slot arrival flash', () => {
  function stageConnectionRow() {
    document.body.innerHTML = '';
    const row = document.createElement('div');
    const button = document.createElement('button');
    button.id = 'connection-button--10-input-2';
    const labelCluster = document.createElement('span');
    labelCluster.className = 'connection-slot-label';
    labelCluster.textContent = 'seed';
    row.appendChild(button);
    row.appendChild(labelCluster);
    document.body.appendChild(row);
    return { row, button, labelCluster };
  }

  it('tints the slot name in unison with the button pulse', () => {
    const { button, labelCluster } = stageConnectionRow();

    flashJumpTarget(button);

    expect(button.classList.contains('connection-highlight-pulse')).toBe(true);
    expect(labelCluster.classList.contains('widget-label-highlight-pulse')).toBe(true);
  });

  it('flashes a slot already on screen without waiting for a scroll', () => {
    const { button } = stageConnectionRow();
    button.getBoundingClientRect = () => ({ top: 100, bottom: 130, height: 30 }) as DOMRect;
    button.scrollIntoView = vi.fn();

    revealJumpTarget({ kind: 'connection', domId: 'connection-button--10-input-2' });

    expect(button.classList.contains('connection-highlight-pulse')).toBe(true);
  });
});
