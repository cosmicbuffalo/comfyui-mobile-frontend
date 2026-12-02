/**
 * Global "did the user just scroll/drag" signal, shared by the programmatic
 * auto-scroll routines (execution-follow and scrollToNode) so a genuine user
 * gesture can interrupt a scroll/reveal that's in flight.
 *
 * Only real input counts: `wheel` and `touchmove` fire solely on user action,
 * pointer drags are gated by an 8px move threshold so a tap/click doesn't
 * register, and scroll-key keydowns (PageDown, space, arrows, Home/End) are a
 * user's hands as surely as a wheel turn is. Programmatic scrolling fires
 * `scroll` (never wheel/touch/pointermove/keydown), so it can't mark itself
 * and won't self-cancel.
 *
 * Listeners are installed once, in capture phase on window, so they fire even
 * if a child stops propagation and never go stale against a remounting element.
 */
let lastUserScrollAt = 0;
let programmaticScrollUntil = 0;
let activePointer: { id: number; x: number; y: number } | null = null;

function mark(): void {
  lastUserScrollAt = Date.now();
}

if (typeof window !== "undefined") {
  const opts = { passive: true, capture: true } as const;
  window.addEventListener("wheel", mark, opts);
  window.addEventListener("touchmove", mark, opts);
  window.addEventListener(
    "pointerdown",
    (event: PointerEvent) => {
      activePointer = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
      };
    },
    opts,
  );
  window.addEventListener(
    "pointermove",
    (event: PointerEvent) => {
      if (!activePointer || activePointer.id !== event.pointerId) return;
      if (
        Math.abs(event.clientX - activePointer.x) >= 8 ||
        Math.abs(event.clientY - activePointer.y) >= 8
      ) {
        mark();
      }
    },
    opts,
  );
  // Keys the browser scrolls on. Marking on keydown (rather than trying to
  // classify the `scroll` events that follow) keeps the design symmetric with
  // wheel/touchmove: the gesture is recorded at its source, and the existing
  // momentum/grace logic in `shouldDismissOnScroll` stays untouched — a
  // programmatic window still wins, and an open menu's grace period still
  // holds. A keydown that a handler consumes (e.g. the queue panel's
  // ArrowDown card jump preventDefaults and scrolls programmatically) marks
  // harmlessly: with no ensuing user-attributable scroll event, the mark is
  // inert.
  const SCROLL_KEYS = new Set([
    " ",
    "PageDown",
    "PageUp",
    "Home",
    "End",
    "ArrowDown",
    "ArrowUp",
  ]);
  window.addEventListener(
    "keydown",
    (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!SCROLL_KEYS.has(event.key)) return;
      // Inside a text field these keys edit or move the caret, not the page.
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (
          target.isContentEditable ||
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT"
        ) {
          return;
        }
      }
      mark();
    },
    opts,
  );
  const clearPointer = (event: PointerEvent) => {
    if (activePointer && activePointer.id === event.pointerId) {
      activePointer = null;
    }
  };
  window.addEventListener("pointerup", clearPointer, opts);
  window.addEventListener("pointercancel", clearPointer, opts);
}

/** True if the user performed a scroll/drag gesture strictly after `timestamp`. */
export function userScrolledSince(timestamp: number): boolean {
  return lastUserScrollAt > timestamp;
}

/**
 * Declare that the APP is about to move a scroll container, so the `scroll`
 * events that follow are known to be its own doing rather than the user's.
 *
 * The recency test below infers intent, and inference has a floor: `touchmove`
 * marks on any movement at all, so a finger resting or drifting over an open
 * menu counts as a gesture. The queue panel then compensates for an arriving
 * image — a `scrollTop` write nobody asked for — and the menu closes. Nothing
 * about that sequence is a dismissal, and no heuristic can tell so from the
 * outside; the code doing the scrolling is the only thing that knows.
 *
 * `settleMs` covers the gap between the write and the event it provokes: a
 * `scrollTop` assignment reports on the next frame, while a `behavior: smooth`
 * scroll keeps reporting for the length of the animation and needs to say so.
 * The window is a ceiling, not a lock — a real gesture during it still marks,
 * and dismisses as soon as it expires.
 */
export function markProgrammaticScroll(settleMs = 150): void {
  programmaticScrollUntil = Math.max(programmaticScrollUntil, Date.now() + settleMs);
}

/** True while a scroll declared with `markProgrammaticScroll` may still be reporting. */
export function isProgrammaticScroll(): boolean {
  return Date.now() < programmaticScrollUntil;
}

/**
 * Whether a `scroll` event arriving now should count as a deliberate
 * scroll-to-dismiss for something opened at `openedAt` (a `Date.now()` stamp).
 *
 * Three things have to be true. The app must not have just scrolled the list
 * itself (see `markProgrammaticScroll`). The open must not still be settling —
 * `graceMs` covers the scroll the opening itself provokes, and the jitter of
 * the finger that is usually still down. And a real gesture must have happened
 * AFTER the open: a fling keeps firing `scroll` for seconds after the finger
 * has left the glass, so "the list moved" is not on its own evidence that the
 * user asked for anything.
 */
export function shouldDismissOnScroll(openedAt: number, graceMs = 150): boolean {
  if (isProgrammaticScroll()) return false;
  if (Date.now() - openedAt < graceMs) return false;
  return userScrolledSince(openedAt);
}
