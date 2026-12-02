/**
 * Finding and lighting up whatever a jump is aimed at.
 *
 * The panel draws its items three different ways, and each needs asking for
 * differently:
 *
 * - a node card carries a scroll anchor (`node-anchor-<id>`) and a card
 *   (`node-card-<id>`), and is the only kind the alignment engine in
 *   `scrollToNode` can drive — it measures against that anchor;
 * - a group and a subgraph placeholder are containers, drawn with a reposition
 *   wrapper and no anchor, so the wrapper is what gets aligned;
 * - a boundary slot is a connection button in the subgraph connections section.
 *
 * Keeping the three schemes in one place is what lets a jump take a target kind
 * as an argument rather than each caller knowing the markup.
 */

import { holdConnectionHighlight } from '@/utils/connectionFlash';
import { scrollToJumpTarget, type JumpAlignment } from '@/utils/jumpScroll';

export type { JumpAlignment } from '@/utils/jumpScroll';

/** How long to keep the arrival pulse on. */
const FLASH_MS = 1200;

/**
 * A widget row that is going to be drawn appears within a frame or two of its
 * card; one that is never drawn (a promoted widget, a specialised control row)
 * should not keep the jump standing on its card for the full mount timeout
 * before it lands there properly.
 */
const ROW_WITH_STAND_IN_TIMEOUT_MS = 1000;

export type JumpElementTarget =
  | { kind: 'node'; nodeId: number }
  | { kind: 'container'; nodeId: number }
  | { kind: 'group'; groupKey: string }
  | { kind: 'connection'; domId: string }
  | { kind: 'widgetRow'; domId: string };

interface JumpElements {
  /** Scrolled into view. */
  scroll: Element | null;
  /** Pulsed on arrival. */
  flash: HTMLElement | null;
}

/** For a key inside a quoted attribute selector. */
function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveJumpElements(target: JumpElementTarget): JumpElements {
  if (target.kind === 'connection' || target.kind === 'widgetRow') {
    const element = document.getElementById(target.domId);
    return { scroll: element, flash: element };
  }
  if (target.kind === 'group') {
    // The wrapper is the only thing a group actually renders with a stable
    // hook; a `data-group-id` header selector was tried here once and never
    // matched anything.
    const wrapper = document.querySelector(
      `[data-reposition-item="group-${escapeAttributeValue(target.groupKey)}"]`,
    );
    return { scroll: wrapper, flash: wrapper instanceof HTMLElement ? wrapper : null };
  }
  const wrapper = document.querySelector(`[data-reposition-item="node-${target.nodeId}"]`);
  const card = document.getElementById(`node-card-${target.nodeId}`);
  if (target.kind === 'node') {
    const anchor = document.getElementById(`node-anchor-${target.nodeId}`);
    return { scroll: anchor ?? wrapper, flash: card ?? (wrapper instanceof HTMLElement ? wrapper : null) };
  }
  // A placeholder may be drawn as a card or expanded into a container; the
  // wrapper is there either way, and the card is the nicer thing to light up.
  return { scroll: wrapper, flash: card ?? (wrapper instanceof HTMLElement ? wrapper : null) };
}

/** Pulse an element, clearing any pulse already running elsewhere. */
export function flashJumpTarget(element: HTMLElement | null): void {
  if (!element) return;
  document
    .querySelectorAll(
      '.highlight-pulse, .connection-highlight-pulse, .widget-input-highlight-pulse, .widget-label-highlight-pulse',
    )
    .forEach((el) => {
      el.classList.remove('highlight-pulse');
      el.classList.remove('connection-highlight-pulse');
      el.classList.remove('widget-input-highlight-pulse');
      el.classList.remove('widget-label-highlight-pulse');
    });

  // A widget row does not take the generic card rectangle: the cue is a cyan
  // ring around the control's input — right where a promoted widget wears its
  // pink one — with the slot name in the label tinted in unison. Every standard control
  // marks its actual border surface through controlStyles, including react-select. Rows whose
  // control draws no standard input (the specialised blocks) fall back to the
  // rectangle rather than flashing nothing.
  if (element.id.startsWith('widget-row-')) {
    const input = element.querySelector<HTMLElement>('.widget-jump-surface');
    if (input) {
      const labelBit =
        element.querySelector<HTMLElement>('.boundary-jump')
        ?? element.querySelector<HTMLElement>('label');
      input.classList.add('widget-input-highlight-pulse');
      labelBit?.classList.add('widget-label-highlight-pulse');
      setTimeout(() => {
        input.classList.remove('widget-input-highlight-pulse');
        labelBit?.classList.remove('widget-label-highlight-pulse');
      }, FLASH_MS);
      if ('vibrate' in navigator) navigator.vibrate(10);
      return;
    }
  }

  // A connection button is a small circle whose own border carries the pulse;
  // everything else is a card or container that takes the outline version.
  const isConnectionButton = element.id.startsWith('connection-button-');
  if (isConnectionButton) {
    holdConnectionHighlight(element);
  } else {
    element.classList.add('highlight-pulse');
    setTimeout(() => element.classList.remove('highlight-pulse'), FLASH_MS);
  }
  // The slot's name joins the button's pulse, mirroring how a widget arrival
  // tints the label — the name is what the jump was aimed at.
  if (isConnectionButton) {
    const slotLabel =
      element.parentElement?.querySelector<HTMLElement>('.connection-slot-label');
    if (slotLabel) {
      slotLabel.classList.add('widget-label-highlight-pulse');
      setTimeout(() => slotLabel.classList.remove('widget-label-highlight-pulse'), FLASH_MS);
    }
  }
  if ('vibrate' in navigator) navigator.vibrate(10);
}

/**
 * Scroll a target into view and pulse it once it has arrived.
 *
 * Used for the kinds `scrollToNode` does not drive: containers, widget rows and
 * boundary slots. The scroll is the shared jump (see jumpScroll): it waits for
 * the target to be drawn, re-measures as the list settles, and corrects. The
 * pulse waits for the arrival rather than firing with the press: starting the
 * animation while the element is still travelling — usually still off screen —
 * reads as a jump with no highlight at all.
 *
 * `standIn` is where to land when the target itself never shows up — a widget
 * row that its card does not draw. The jump heads for it while waiting, and
 * lands on it properly if the target does not appear.
 */
export function revealJumpTarget(
  target: JumpElementTarget,
  alignment: JumpAlignment = 'start',
  options: { standIn?: JumpElementTarget; bodyKey?: string } = {},
): void {
  const { standIn } = options;
  scrollToJumpTarget({
    alignment,
    bodyKey: options.bodyKey,
    useScrollMargins: true,
    mountTimeoutMs: standIn ? ROW_WITH_STAND_IN_TIMEOUT_MS : undefined,
    resolve: () => {
      const own = resolveJumpElements(target).scroll;
      if (own) return { element: own, exact: true };
      const fallback = standIn ? resolveJumpElements(standIn).scroll : null;
      return fallback ? { element: fallback, exact: false } : null;
    },
    onArrive: () => {
      flashJumpTarget(resolveJumpElements(target).flash);
      // Bookmarks wait for their destination's arrival rather than flashing on
      // the press. Containers (groups and subgraph placeholders) use this path
      // instead of scrollToNode, so they must announce their arrival here too.
      window.dispatchEvent(new CustomEvent('workflow-node-highlighted'));
    },
    onAbandon: (reason) => {
      if (reason === 'timeout' && standIn) revealJumpTarget(standIn, alignment);
    },
  });
}
