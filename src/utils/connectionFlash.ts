
export type ConnectionDirection = 'input' | 'output';

/**
 * DOM id of a connection button, unique within the currently rendered scope.
 * Navigation passes this id to `scrollToNode`, which flashes the button in sync
 * with the destination node's highlight pulse (see `.connection-highlight-pulse`
 * in index.css).
 */
export function connectionButtonDomId(
  nodeId: number,
  direction: ConnectionDirection,
  slotIndex: number,
): string {
  return `connection-button-${nodeId}-${direction}-${slotIndex}`;
}

/** The slot a connection button DOM id names, or null for any other id. */
export function parseConnectionButtonDomId(
  domId: string,
): { nodeId: number; direction: ConnectionDirection; slotIndex: number } | null {
  const match = /^connection-button-(-?\d+)-(input|output)-(\d+)$/.exec(domId);
  if (!match) return null;
  return {
    nodeId: Number(match[1]),
    direction: match[2] as ConnectionDirection,
    slotIndex: Number(match[3]),
  };
}

/**
 * How long a connection button keeps its arrival ring. It pulses twice, then
 * holds a steady ring for the rest of this time, so a jump that lands while
 * you are looking elsewhere is still marked when you look back (issue #104).
 */
export const CONNECTION_HIGHLIGHT_MS = 5000;

const CONNECTION_HIGHLIGHT_CLASS = 'connection-highlight-pulse';

/** Ends the ring currently held, if any. */
let releaseHeldConnection: (() => void) | null = null;

/**
 * Another element lit and released together with the ring — the destination
 * node card's outline, so the card and the slot it was aimed at read as one
 * arrival and fade together.
 */
export interface HeldCompanion {
  element: HTMLElement;
  classNames: string[];
}

/**
 * Light a connection button's arrival ring and hold it until the first of:
 * {@link CONNECTION_HIGHLIGHT_MS} passing, any tap, click or key press
 * anywhere, or the button scrolling out of view. A new highlight replaces the one before.
 * `companions` take their classes in the same instant and lose them on the
 * same release.
 *
 * Only called once a jump has landed, so the jump's own scroll never clears
 * it: "out of view" means the button was seen on screen and then left, not
 * that it had not arrived yet.
 */
export function holdConnectionHighlight(
  element: HTMLElement,
  companions: HeldCompanion[] = [],
): void {
  releaseHeldConnection?.();
  // Any ring left by an older path (or a test) goes too: one at a time.
  document
    .querySelectorAll(`.${CONNECTION_HIGHLIGHT_CLASS}`)
    .forEach((el) => el.classList.remove(CONNECTION_HIGHLIGHT_CLASS));
  // Restart the pulse when the same button is lit twice in a row.
  void element.offsetWidth;
  element.classList.add(CONNECTION_HIGHLIGHT_CLASS);
  for (const companion of companions) {
    companion.element.classList.remove(...companion.classNames);
    void companion.element.offsetWidth;
    companion.element.classList.add(...companion.classNames);
  }

  let observer: IntersectionObserver | null = null;
  let seenInView = false;
  const release = () => {
    if (releaseHeldConnection !== release) return;
    releaseHeldConnection = null;
    window.clearTimeout(timer);
    document.removeEventListener('pointerdown', release, true);
    document.removeEventListener('keydown', releaseOnKey, true);
    observer?.disconnect();
    element.classList.remove(CONNECTION_HIGHLIGHT_CLASS);
    for (const companion of companions) {
      companion.element.classList.remove(...companion.classNames);
    }
  };
  // A modifier on its own is not a key press yet (it may start a shortcut).
  const releaseOnKey = (event: KeyboardEvent) => {
    if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) release();
  };
  const timer = window.setTimeout(release, CONNECTION_HIGHLIGHT_MS);
  // Capture, so a control that stops propagation still ends the ring.
  document.addEventListener('pointerdown', release, true);
  document.addEventListener('keydown', releaseOnKey, true);
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) seenInView = true;
        else if (seenInView) release();
      }
    });
    observer.observe(element);
  }
  releaseHeldConnection = release;
}
