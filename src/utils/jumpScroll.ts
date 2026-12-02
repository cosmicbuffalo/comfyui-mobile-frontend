/**
 * Scrolling the node list to a jump's target, robustly.
 *
 * Every jump in the Workflow panel (a bookmark, the command palette's go-to, a
 * link jump and its Back pill, an error badge, Reveal) comes through here, so
 * they all survive the same three things:
 *
 * - the target is not drawn yet. A jump often opens the groups around it or
 *   travels to another scope first, and the card only mounts on a later render
 *   — on a phone with a large workflow, well after the first frame. This waits
 *   for it, bounded by a deadline rather than a frame count, and gives up
 *   cleanly when the deadline passes.
 * - the target is drawn but not laid out. Cards away from the viewport skip
 *   layout (`content-visibility: auto`, see useSkippableNodeCards), so a card's
 *   insides can measure as nothing. Its slot still has a size, so the jump
 *   scrolls to the slot as an estimate and corrects once the card is laid out.
 * - the target moves while the list scrolls. Cards on the way are laid out as
 *   they pass, groups open, images finish loading, so a position computed when
 *   the jump started is stale by the time a smooth scroll arrives. Once the
 *   scroll settles the target is measured again and the scroll corrected,
 *   bounded, until it sits where it was asked to.
 *
 * Only one jump runs at a time: starting another cancels the one in flight, so
 * two jumps never fight over the list. A real scroll gesture by the user also
 * stops it (see scrollInterrupt).
 */

import { jumpScrollBehavior } from '@/hooks/useGenerationSettings';
import { userScrolledSince } from '@/utils/scrollInterrupt';
import { holdNearBodies, isCardBodyReady, markCardBodies } from '@/utils/cardBodies';

/**
 * Where a jump puts its target in the visible list.
 *
 * `start` is the default: flush with the top, showing as much of the target as
 * will fit — what you want when you asked to go and look at something.
 *
 * `belowTopThird` leaves the first third of the panel showing whatever the
 * target sits under. That is the right landing for something just created out
 * of a selection: arriving with the new card hard against the top edge and
 * nothing recognisable above it reads as the list having jumped somewhere
 * arbitrary, rather than as "here is the thing you made, where it came from".
 */
export type JumpAlignment = 'start' | 'belowTopThird';

/** How long to wait for a target to be drawn before giving up on it. */
export const JUMP_MOUNT_TIMEOUT_MS = 2000;

/** Frames to look for the target in before slowing to timed polls. */
const FIND_FRAMES = 10;
/** Between polls once the first frames have not found it. */
const FIND_POLL_MS = 100;
/** Frames to wait for the list's height to hold still before the first move. */
const SETTLE_FRAMES_MAX = 30;
/** No scroll event for this long and a scroll has settled. */
const SCROLL_IDLE_MS = 120;
/** Settle check for a move that emits no scroll events (already there, or clamped). */
const NO_SCROLL_FALLBACK_MS = 200;
/**
 * Cards near where the jump came to rest build their bodies once it does,
 * and the ones above the target change its position as they do; measure
 * again after this long.
 */
const NEAR_BODIES_SETTLE_MS = 300;
/** Corrective passes after the first move. */
const MAX_CORRECTIONS = 5;
/** Close enough to the requested position to stop correcting. */
const ALIGN_TOLERANCE_PX = 2;
/**
 * The arrival cue fires as soon as the target is this close, not when the
 * scroll has fully settled: smooth scrolling spends its last stretch easing
 * over a handful of pixels, and waiting that out put a visible dead beat
 * between the target sliding into place and it lighting up.
 */
const ARRIVAL_SLACK_PX = 24;
/**
 * A jump that is still moving after this long stops regardless. Each step
 * above is bounded already; this caps a target that keeps vanishing and
 * reappearing between them.
 */
const HARD_STOP_MS = 8000;
/** How far down the panel `belowTopThird` puts the target's top edge. */
const TOP_THIRD = 1 / 3;

/** What a jump is aimed at, as found in the DOM right now. */
export interface ResolvedJumpTarget {
  /** The element whose top edge is aligned. */
  element: Element;
  /**
   * False when `element` only stands in for the target — its slot while the
   * card inside is not laid out yet, or its card while a row inside it is not
   * drawn. The jump scrolls there and keeps waiting for the real thing.
   */
  exact: boolean;
}

export type JumpAbandonReason = 'timeout' | 'interrupted';

export interface JumpScrollRequest {
  /**
   * Finds the target. Called again at every measurement rather than once,
   * because a scope switch or a group opening can replace the element.
   * Null while nothing for it is drawn.
   */
  resolve: () => ResolvedJumpTarget | null;
  alignment?: JumpAlignment;
  /**
   * The card (`cardBodyKey`) whose body the target is in or sits beside. Its
   * body is built at once, and the target does not count as reached until it
   * is: building it changes the card's height, and everything above the target
   * may do the same on the way, so aligning earlier lands in the wrong place.
   */
  bodyKey?: string;
  /**
   * Honour the target's `scroll-margin-top` and the list's
   * `scroll-padding-top`, as `scrollIntoView` does. Node anchors already sit
   * where a card should land, so they opt out.
   */
  useScrollMargins?: boolean;
  /** The arrival cue. Called at most once, and only for an exact target. */
  onArrive?: (element: Element) => void;
  /**
   * The target never arrived: it was not drawn before the deadline, or the
   * user scrolled away mid-jump. Not called when another jump replaced this
   * one.
   */
  onAbandon?: (reason: JumpAbandonReason) => void;
  /** Defaults to JUMP_MOUNT_TIMEOUT_MS. */
  mountTimeoutMs?: number;
}

/** Fired on window when a jump gives up, so whoever started it can clear up. */
export const JUMP_ABANDONED_EVENT = 'workflow-jump-abandoned';

let cancelActiveJump: (() => void) | null = null;

function nodeListOf(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>('[data-node-list="true"]');
}

function px(value: string | undefined): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Scroll the list to `request`'s target and keep it there until it settles.
 * Returns a function that cancels the jump.
 */
export function scrollToJumpTarget(request: JumpScrollRequest): () => void {
  // Held before the jump it replaces lets go, so cards are not asked about in between.
  const releaseNearBodies = holdNearBodies();
  cancelActiveJump?.();
  if (request.bodyKey) markCardBodies([request.bodyKey]);
  const bodyKey = request.bodyKey;
  /** The target, but only an exact one once its card's body is built. */
  const resolveTarget = (): ResolvedJumpTarget | null => {
    const target = request.resolve();
    if (!target?.exact || !bodyKey || isCardBodyReady(bodyKey)) return target;
    // Only a card that is drawn and has yet to build its body holds the jump.
    const drawn = document.querySelector(`[data-card-body-key="${bodyKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`);
    return drawn ? { element: target.element, exact: false } : target;
  };
  const startedAt = Date.now();
  const deadline = startedAt + (request.mountTimeoutMs ?? JUMP_MOUNT_TIMEOUT_MS);
  const alignment = request.alignment ?? 'start';

  let finished = false;
  let nearReleased = false;
  let arrived = false;
  let corrections = 0;
  let scrollTarget: HTMLElement | Window | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  // While heading for a stand-in, the scroll events of its list say whether
  // that scroll is still travelling.
  let estimateAimedAt: Element | null = null;
  let estimateList: HTMLElement | Window | null = null;
  let estimateScrolledAt = 0;
  const noteEstimateScroll = () => {
    estimateScrolledAt = Date.now();
  };
  const stopEstimate = () => {
    estimateList?.removeEventListener('scroll', noteEstimateScroll);
    estimateList = null;
  };

  const stopWatching = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    scrollTarget?.removeEventListener('scroll', handleScroll);
    scrollTarget = null;
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    stopWatching();
    stopEstimate();
    timers.forEach((id) => clearTimeout(id));
    timers.clear();
    if (cancelActiveJump === finish) cancelActiveJump = null;
    void releaseNearBodies();
  };
  cancelActiveJump = finish;

  const abandon = (reason: JumpAbandonReason) => {
    if (finished) return;
    finish();
    request.onAbandon?.(reason);
    window.dispatchEvent(new CustomEvent(JUMP_ABANDONED_EVENT, { detail: { reason } }));
  };
  /** True (and the jump abandoned) once the user has taken over the scroll. */
  const interrupted = () => {
    if (finished) return true;
    if (!userScrolledSince(startedAt)) return false;
    abandon('interrupted');
    return true;
  };
  const nextFrame = (fn: () => void) => {
    requestAnimationFrame(() => {
      if (!finished) fn();
    });
  };
  const later = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!finished) fn();
    }, ms);
    timers.add(id);
  };

  /** How far below the list's top edge the target should come to rest. */
  const desiredInset = (element: Element, list: HTMLElement | null) => {
    let inset = 0;
    if (list && alignment === 'belowTopThird') inset = list.clientHeight * TOP_THIRD;
    if (request.useScrollMargins && typeof getComputedStyle === 'function') {
      inset += px(getComputedStyle(element).scrollMarginTop);
      if (list) inset += px(getComputedStyle(list).scrollPaddingTop);
    }
    return inset;
  };
  /** Distance still to travel: positive while the target sits below where it should. */
  const measureOffset = (element: Element) => {
    const list = nodeListOf(element);
    const top = element.getBoundingClientRect().top;
    const listTop = list ? list.getBoundingClientRect().top : 0;
    return top - listTop - desiredInset(element, list);
  };
  const atScrollEnd = (list: HTMLElement | null) =>
    list ? list.scrollTop + list.clientHeight >= list.scrollHeight - 1 : false;
  const atScrollStart = (list: HTMLElement | null) => (list ? list.scrollTop <= 0 : false);
  /** The list cannot move any further toward the target. */
  const clampedFor = (element: Element, offset: number) => {
    const list = nodeListOf(element);
    return (offset > 0 && atScrollEnd(list)) || (offset < 0 && atScrollStart(list));
  };

  const align = (element: Element) => {
    const list = nodeListOf(element);
    if (list) {
      const top = Math.max(
        0,
        Math.min(
          list.scrollTop + measureOffset(element),
          list.scrollHeight - list.clientHeight,
        ),
      );
      list.scrollTo({ top, behavior: jumpScrollBehavior() });
    } else {
      // Drawn outside the panel's list: only the page itself can scroll.
      element.scrollIntoView?.({ behavior: jumpScrollBehavior(), block: 'start' });
    }
  };

  const arrive = (element: Element) => {
    if (arrived) return;
    arrived = true;
    request.onArrive?.(element);
  };
  const isInView = (element: Element) => {
    const list = nodeListOf(element);
    const rect = element.getBoundingClientRect();
    const box = list?.getBoundingClientRect();
    const top = box ? box.top : 0;
    const bottom = box ? box.bottom : window.innerHeight;
    return rect.bottom > top && rect.top < bottom;
  };

  function handleScroll() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(settled, SCROLL_IDLE_MS);
    const target = resolveTarget();
    if (target?.exact && Math.abs(measureOffset(target.element)) <= ARRIVAL_SLACK_PX) {
      arrive(target.element);
    }
  }

  const watch = (element: Element) => {
    stopWatching();
    scrollTarget = nodeListOf(element) ?? window;
    scrollTarget.addEventListener('scroll', handleScroll, { passive: true });
    idleTimer = setTimeout(settled, NO_SCROLL_FALLBACK_MS);
  };

  /** A scroll has come to rest: measure again, and correct if it is off. */
  function settled() {
    idleTimer = null;
    stopWatching();
    if (interrupted()) return;
    if (!nearReleased) {
      // The first rest: let the cards around the target build, then measure.
      nearReleased = true;
      if (releaseNearBodies() && request.bodyKey) {
        later(settled, NEAR_BODIES_SETTLE_MS);
        return;
      }
    }
    if (Date.now() - startedAt >= HARD_STOP_MS) {
      finish();
      return;
    }
    const target = resolveTarget();
    if (!target?.exact) {
      // Replaced while the list moved (a re-render remounted it): look again.
      find();
      return;
    }
    const offset = measureOffset(target.element);
    // Flash before deciding on a corrective pass: the corrections are sub-card
    // nudges, and gating the cue on them made it appear long after the target
    // stopped moving.
    arrive(target.element);
    if (
      Math.abs(offset) > ALIGN_TOLERANCE_PX
      && !clampedFor(target.element, offset)
      && corrections < MAX_CORRECTIONS
    ) {
      corrections += 1;
      align(target.element);
      watch(target.element);
      return;
    }
    finish();
  }

  /**
   * The target's own content may still be growing (its card un-collapsing, its
   * connections unfolding), so wait for the list's height to hold still and
   * make one move to a target that will not shift under it.
   */
  const settleThenAlign = () => {
    let lastHeight = -1;
    let stableFrames = 0;
    const step = (framesLeft: number) => {
      if (interrupted()) return;
      const target = resolveTarget();
      if (!target?.exact) {
        find();
        return;
      }
      const list = nodeListOf(target.element);
      const height = list ? list.scrollHeight : document.documentElement.scrollHeight;
      stableFrames = height === lastHeight ? stableFrames + 1 : 0;
      lastHeight = height;
      if (stableFrames >= 2 || framesLeft <= 0) {
        align(target.element);
        // Already parked at the target: no scroll events are coming, so don't
        // sit through the settle fallback before lighting it up.
        if (Math.abs(measureOffset(target.element)) <= ARRIVAL_SLACK_PX) arrive(target.element);
        watch(target.element);
        return;
      }
      nextFrame(() => step(framesLeft - 1));
    };
    step(SETTLE_FRAMES_MAX);
  };

  /**
   * Whether to (re)aim at a stand-in: a new one, or the old one once the scroll
   * toward it has come to rest short of it — the cards passed on the way are
   * laid out at their real sizes, which moves it.
   */
  const estimateNeedsAim = (element: Element) => {
    if (element !== estimateAimedAt) return true;
    if (Date.now() - estimateScrolledAt < SCROLL_IDLE_MS) return false;
    const offset = measureOffset(element);
    return Math.abs(offset) > ALIGN_TOLERANCE_PX && !clampedFor(element, offset);
  };
  const aimAtEstimate = (element: Element) => {
    estimateAimedAt = element;
    stopEstimate();
    estimateList = nodeListOf(element) ?? window;
    estimateList.addEventListener('scroll', noteEstimateScroll, { passive: true });
    estimateScrolledAt = Date.now();
    align(element);
  };

  /** Look for the target until it is drawn, or the deadline passes. */
  function find(framesLeft = FIND_FRAMES) {
    if (interrupted()) return;
    const target = resolveTarget();
    if (target?.exact) {
      stopEstimate();
      // Already on screen: fire the cue now rather than waiting on an arrival
      // that may never be signalled. The alignment still runs.
      if (isInView(target.element)) arrive(target.element);
      settleThenAlign();
      return;
    }
    // Head for where it will be while it finishes drawing, so the wait is
    // spent travelling rather than standing still.
    if (target && estimateNeedsAim(target.element)) aimAtEstimate(target.element);
    if (Date.now() >= deadline) {
      abandon('timeout');
      return;
    }
    if (framesLeft > 0) nextFrame(() => find(framesLeft - 1));
    else later(() => find(FIND_FRAMES), FIND_POLL_MS);
  }

  find();
  return finish;
}
