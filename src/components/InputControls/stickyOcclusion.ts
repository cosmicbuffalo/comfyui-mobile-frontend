/**
 * Content pinned over the edges of the full-screen picker's one scroller
 * (its search control and the model picker's selectors) covers rows that are
 * technically scrolled into view. Pinned elements carry
 * `data-sticky-occluder="top"` or `"bottom"` (`"true"` counts as top); these
 * helpers measure how much of each edge they cover so "in view" means
 * readable. Both are zero when the list is its own scroller.
 */

function occluders(scroll: HTMLElement, list: HTMLElement, edge: 'top' | 'bottom'): HTMLElement[] {
  return Array.from(scroll.querySelectorAll<HTMLElement>('[data-sticky-occluder]')).filter((element) => {
    if (element.contains(list)) return false;
    const pinned = element.dataset.stickyOccluder === 'bottom' ? 'bottom' : 'top';
    return pinned === edge;
  });
}

/** How much of the scroller's top is covered by content pinned there. */
export function stickyOcclusion(scroll: HTMLElement, list: HTMLElement): number {
  if (scroll === list) return 0;
  // Measured to the pinned stack's lowest edge rather than summed heights:
  // sticky content sits inside the scroller's top padding, which it covers too.
  const scrollTop = scroll.getBoundingClientRect().top;
  let covered = 0;
  for (const element of occluders(scroll, list, 'top')) {
    covered = Math.max(covered, element.getBoundingClientRect().bottom - scrollTop);
  }
  return covered;
}

/** How much of the scroller's bottom is covered by content pinned there. */
export function stickyOcclusionBottom(scroll: HTMLElement, list: HTMLElement): number {
  if (scroll === list) return 0;
  // Measured from the pinned stack's highest edge, for the same reason.
  const scrollBottom = scroll.getBoundingClientRect().bottom;
  let covered = 0;
  for (const element of occluders(scroll, list, 'bottom')) {
    covered = Math.max(covered, scrollBottom - element.getBoundingClientRect().top);
  }
  return covered;
}

/** Where the first unobstructed pixel of the scroller sits, in list coordinates. */
export function visibleTopInList(scroll: HTMLElement, list: HTMLElement): number {
  if (scroll === list) return scroll.scrollTop;
  return scroll.getBoundingClientRect().top + stickyOcclusion(scroll, list) - list.getBoundingClientRect().top;
}

/** Where the last unobstructed pixel of the scroller sits, in list coordinates. */
export function visibleBottomInList(scroll: HTMLElement, list: HTMLElement): number {
  if (scroll === list) return scroll.scrollTop + scroll.clientHeight;
  return scroll.getBoundingClientRect().bottom - stickyOcclusionBottom(scroll, list) - list.getBoundingClientRect().top;
}
