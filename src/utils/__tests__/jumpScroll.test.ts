import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scrollToJumpTarget } from '../jumpScroll';

/**
 * A list 800px tall scrolled to 0, whose scrollTo is recorded but moves
 * nothing: every target keeps measuring where it started, so a jump that is
 * still running keeps trying to correct toward it.
 */
function stageList() {
  document.body.innerHTML = '';
  const list = document.createElement('div');
  list.dataset.nodeList = 'true';
  document.body.appendChild(list);
  Object.defineProperty(list, 'clientHeight', { value: 800, configurable: true });
  Object.defineProperty(list, 'scrollHeight', { value: 20000, configurable: true });
  list.scrollTop = 0;
  list.getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800 }) as DOMRect;
  const scrolled: number[] = [];
  list.scrollTo = ((options: ScrollToOptions) => {
    scrolled.push(options.top ?? 0);
  }) as typeof list.scrollTo;
  const place = (top: number) => {
    const element = document.createElement('div');
    element.getBoundingClientRect = () => ({ top, bottom: top + 100, height: 100 }) as DOMRect;
    list.appendChild(element);
    return element;
  };
  return { list, scrolled, place };
}

// The scroll-gesture record is module state; each test starts its clock well
// past any gesture an earlier test made, so that gesture is not "since".
let testIndex = 0;

beforeEach(() => {
  testIndex += 1;
  vi.useFakeTimers({ now: Date.now() + testIndex * 3_600_000 });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 16) as unknown as number);
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('scrollToJumpTarget', () => {
  it('lets a new jump replace the one in flight, so the two never fight', () => {
    const { scrolled, place } = stageList();
    const first = place(5000);
    const second = place(9000);

    scrollToJumpTarget({ resolve: () => ({ element: first, exact: true }) });
    vi.advanceTimersByTime(100);
    expect(scrolled).toEqual([5000]);
    scrollToJumpTarget({ resolve: () => ({ element: second, exact: true }) });
    vi.advanceTimersByTime(3000);

    // The first jump's corrections stopped when the second started.
    expect(scrolled.slice(1).every((top) => top === 9000)).toBe(true);
    expect(scrolled.length).toBeGreaterThan(1);
  });

  it('stops, and says so, when the user scrolls during the jump', () => {
    const { scrolled, place } = stageList();
    const target = place(5000);
    const onAbandon = vi.fn();
    const abandoned = vi.fn();
    window.addEventListener('workflow-jump-abandoned', abandoned);

    scrollToJumpTarget({ resolve: () => ({ element: target, exact: true }), onAbandon });
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(1);
    window.dispatchEvent(new Event('wheel'));
    vi.advanceTimersByTime(3000);
    window.removeEventListener('workflow-jump-abandoned', abandoned);

    expect(scrolled).toEqual([5000]);
    expect(onAbandon).toHaveBeenCalledWith('interrupted');
    expect(abandoned).toHaveBeenCalledTimes(1);
  });

  it('heads for a stand-in while the target is not laid out, then lands on the target', () => {
    const { list, scrolled, place } = stageList();
    const slot = place(6000);
    let laidOut = false;
    const arrive = vi.fn();
    list.scrollTo = ((options: ScrollToOptions) => {
      scrolled.push(options.top ?? 0);
      // Reaching the slot brings it on screen, where its card gets laid out.
      laidOut = true;
    }) as typeof list.scrollTo;

    scrollToJumpTarget({
      resolve: () => ({ element: slot, exact: laidOut }),
      onArrive: arrive,
    });
    vi.advanceTimersByTime(3000);

    expect(scrolled[0]).toBe(6000);
    expect(arrive).toHaveBeenCalledTimes(1);
  });
});
