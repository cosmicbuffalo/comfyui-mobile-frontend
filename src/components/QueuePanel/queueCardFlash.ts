import { markProgrammaticScroll } from '@/utils/scrollInterrupt';
import { jumpScrollBehavior } from '@/hooks/useGenerationSettings';

/**
 * How long a `behavior: smooth` scroll is assumed to keep reporting. The
 * browser gives no completion signal, and the animation is a few hundred
 * milliseconds; this outlasts it without holding a scroll-to-dismiss off for
 * anything a reader would notice.
 */
const SMOOTH_SCROLL_SETTLE_MS = 600;

/**
 * Same treatment as the workflow panel's connection-jump highlight (see
 * useWorkflow's `scrollToNode`): scroll the card into view, then ring-pulse it
 * via the shared `.highlight-pulse` keyframes so a jump landing on the queue
 * reads as one continuous move instead of a silent scroll.
 *
 * `block` is the caller's: a notification arriving out of nowhere centres, while
 * stepping down the list starts the destination at the top, the way a reader
 * moving through runs expects.
 */
export function flashQueueCard(
  promptId: string,
  { block = 'center' }: { block?: ScrollLogicalPosition } = {},
): void {
  const card = document.querySelector<HTMLElement>(
    `[data-scroll-anchor-id="${CSS.escape(promptId)}"]`,
  );
  if (!card) return;
  // A smooth scroll reports for the length of its animation, so the window has
  // to outlast it rather than cover only the first frame.
  markProgrammaticScroll(SMOOTH_SCROLL_SETTLE_MS);
  card.scrollIntoView({ behavior: jumpScrollBehavior(), block });
  document
    .querySelectorAll('.highlight-pulse')
    .forEach((el) => el.classList.remove('highlight-pulse'));
  card.classList.add('highlight-pulse');
  setTimeout(() => card.classList.remove('highlight-pulse'), 1200);
  if (typeof navigator.vibrate === 'function') navigator.vibrate(10);
}
