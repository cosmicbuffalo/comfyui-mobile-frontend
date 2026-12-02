import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeNearList, resetCardBodies } from '../cardBodies';

const observers: Array<{ disconnect: ReturnType<typeof vi.fn> }> = [];

class FakeIntersectionObserver {
  disconnect = vi.fn();
  constructor() { observers.push(this); }
  observe() {}
  unobserve() {}
}

function listWithCard(): HTMLElement {
  const list = document.createElement('div');
  list.dataset.nodeList = 'true';
  const card = document.createElement('div');
  list.append(card);
  document.body.append(list);
  return card;
}

describe('lazy card observers', () => {
  beforeEach(() => {
    observers.length = 0;
    resetCardBodies();
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('disconnects a list observer once its last card is released', () => {
    const first = listWithCard();
    const second = first.parentElement!.appendChild(document.createElement('div'));
    const releaseFirst = observeNearList(first, 'a');
    const releaseSecond = observeNearList(second, 'b');
    expect(observers).toHaveLength(1);

    releaseFirst();
    expect(observers[0].disconnect).not.toHaveBeenCalled();
    releaseSecond();
    expect(observers[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh observer for a list that is observed again', () => {
    const card = listWithCard();
    observeNearList(card, 'a')();
    observeNearList(card, 'a');
    expect(observers).toHaveLength(2);
  });
});
