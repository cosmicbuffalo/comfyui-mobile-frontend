import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import type { ScopeFrame } from '@/hooks/useWorkflow';
import type { ScrollAnchor } from '@/hooks/useWorkflow/state';
import { markCardBodiesAround } from '@/utils/cardBodies';
import { hostSettled } from '@/domHost/orderPending';

/** Set on the list while a restore is under way: card bodies building above the viewport must not nudge it. */
export const RESTORING_ATTRIBUTE = 'data-restoring-scroll';

function endRestoring(element: HTMLElement | null) {
  if (!element) return;
  element.removeAttribute(RESTORING_ATTRIBUTE);
  element.style.removeProperty('overflow-anchor');
}

/** Frames the anchor card must hold its place for before a restore is done. */
const ANCHOR_STEADY_FRAMES = 6;
/**
 * Frames the anchor must hold once the extension host has settled before the
 * restore is done: a panel it draws mounts (lazily) a little after it
 * settles, and the card grows when it does.
 */
const ANCHOR_AFTER_HOST_FRAMES = 30;
/** An anchor card that is still not drawn after this long is not coming: the pixel value stands. */
const ANCHOR_MISSING_CARD_MS = 3000;
/** Long enough for the host to run its packs' scripts on a slow phone. */
const ANCHOR_DEADLINE_MS = 15000;

function cardOf(list: HTMLElement, itemKey: string): HTMLElement | null {
  const escaped = itemKey.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return list.querySelector<HTMLElement>(`[data-card-item-key="${escaped}"]`);
}

/**
 * The first card whose bottom is below the list's top, and how far its top sits
 * from the list's. Cards are in list order in the DOM, so this is a bisection.
 */
export function topVisibleCard(list: HTMLElement): ScrollAnchor | null {
  const cards = list.querySelectorAll<HTMLElement>('[data-card-item-key]');
  const listTop = list.getBoundingClientRect().top;
  let low = 0;
  let high = cards.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (cards[mid].getBoundingClientRect().bottom > listTop + 1) { found = mid; high = mid - 1; } else low = mid + 1;
  }
  const key = found >= 0 ? cards[found].dataset.cardItemKey : undefined;
  return key ? { key, offset: Math.round(cards[found].getBoundingClientRect().top - listTop) } : null;
}

export function workflowPanelScrollKey(
  scopeStack: ScopeFrame[],
): string {
  const currentScope = scopeStack.at(-1);
  return currentScope?.type === 'subgraph'
    ? `subgraph:${currentScope.id}`
    : 'root';
}

/**
 * Persists the workflow list's scroll positions in its loaded tab session.
 * Subgraph positions are keyed by definition/type rather than placeholder
 * instance, so every instance of the same subgraph shares its last position.
 */
export function useWorkflowPanelScrollMemory<T extends HTMLElement>(
  scrollContainerRef: RefObject<T | null>,
  activeSessionId: string | null,
  scopeStack: ScopeFrame[],
) {
  const scrollKey = useMemo(
    () => workflowPanelScrollKey(scopeStack),
    [scopeStack],
  );
  const viewKey = useMemo(
    () => JSON.stringify([activeSessionId, scrollKey]),
    [activeSessionId, scrollKey],
  );
  const restoredKeyRef = useRef<string | null>(null);
  const restoringKeyRef = useRef<string | null>(null);
  const restoreFrameRef = useRef<number | null>(null);
  const retryRef = useRef<{
    key: string;
    target: number;
    deadline: number;
    lastSet: number;
    /** The card this position was saved against, when there is one. */
    anchor?: ScrollAnchor;
    steady: number;
    /** Steady frames since the host settled. */
    quiet: number;
  } | null>(null);

  const handleScroll = useCallback(() => {
    const element = scrollContainerRef.current;
    if (!element || activeSessionId === null) return;
    if (restoredKeyRef.current !== viewKey) return;
    if (restoringKeyRef.current === viewKey) return;

    const state = useWorkflowStore.getState();
    // A scroll event from the reused DOM node can arrive just after a tab
    // switch. Never let that stale event overwrite the incoming tab's state.
    if (
      state.activeSessionId !== activeSessionId ||
      workflowPanelScrollKey(state.scopeStack) !== scrollKey
    ) {
      return;
    }
    const scrollTop = Math.max(0, element.scrollTop);
    const scrollTops = state.workflowPanelScrollTops ?? {};
    const anchors = state.workflowPanelScrollAnchors ?? {};
    const anchor = scrollTop > 0 ? topVisibleCard(element) : null;
    const savedAnchor = anchors[scrollKey];
    const sameAnchor = anchor
      ? savedAnchor?.key === anchor.key && savedAnchor.offset === anchor.offset
      : !savedAnchor;
    if (scrollTops[scrollKey] === scrollTop && sameAnchor) return;
    const nextAnchors = { ...anchors };
    if (anchor) nextAnchors[scrollKey] = anchor; else delete nextAnchors[scrollKey];
    useWorkflowStore.setState({
      workflowPanelScrollTops: {
        ...scrollTops,
        [scrollKey]: scrollTop,
      },
      workflowPanelScrollAnchors: nextAnchors,
    });
  }, [activeSessionId, scrollContainerRef, scrollKey, viewKey]);

  // Run after every commit so a list container that was absent for an empty or
  // loading workflow still restores when it later mounts. The key guard makes
  // ordinary workflow renders a no-op.
  useLayoutEffect(() => {
    const element = scrollContainerRef.current;
    if (!element || restoredKeyRef.current === viewKey) return;

    if (restoreFrameRef.current !== null) {
      window.cancelAnimationFrame(restoreFrameRef.current);
    }
    const state = useWorkflowStore.getState();
    const scrollTop =
      state.activeSessionId === activeSessionId
        ? (state.workflowPanelScrollTops?.[scrollKey] ?? 0)
        : 0;
    restoredKeyRef.current = viewKey;
    restoringKeyRef.current = viewKey;
    element.scrollTop = scrollTop;
    // Card bodies are built as they come near the viewport, so on a fresh page
    // every card above the position holds a placeholder of estimated height and
    // the pixel offset points at some other card. A position saved with its top
    // card is restored against that card instead: its body and the few around
    // it are built, and the list is moved until the card sits where it did.
    // The pixel value above is what an entry without a card, or whose card is
    // gone, gets.
    const anchor = scrollTop > 0 && state.activeSessionId === activeSessionId
      ? state.workflowPanelScrollAnchors?.[scrollKey]
      : undefined;
    if (anchor) {
      element.setAttribute(RESTORING_ATTRIBUTE, 'true');
      element.style.setProperty('overflow-anchor', 'none');
    }
    // The browser clamps the write while the list is shorter than the stored
    // offset — cards still measuring, media not yet sized. A one-shot restore
    // then silently landed at the top and the next scroll event overwrote the
    // stored position with the clamped one. Re-apply for a short window as
    // the content grows, stopping as soon as it sticks, the window closes, or
    // someone scrolls underneath the retry (their position wins).
    retryRef.current =
      anchor || Math.abs(element.scrollTop - scrollTop) > 1
        ? {
            key: viewKey,
            target: scrollTop,
            deadline: Date.now() + (anchor ? ANCHOR_DEADLINE_MS : 2000),
            lastSet: element.scrollTop,
            anchor,
            steady: 0,
            quiet: 0,
          }
        : null;
    const step = () => {
      restoreFrameRef.current = null;
      const retry = retryRef.current;
      const el = scrollContainerRef.current;
      if (!retry || retry.key !== viewKey || !el) {
        endRestoring(el);
        if (restoringKeyRef.current === viewKey) restoringKeyRef.current = null;
        return;
      }
      if (Math.abs(el.scrollTop - retry.lastSet) > 1) {
        retryRef.current = null;
        endRestoring(el);
        if (restoringKeyRef.current === viewKey) restoringKeyRef.current = null;
        return;
      }
      let settled: boolean;
      const card = retry.anchor ? cardOf(el, retry.anchor.key) : null;
      if (retry.anchor && card) {
        const unbuilt = markCardBodiesAround(el, card);
        const delta = card.getBoundingClientRect().top - el.getBoundingClientRect().top - retry.anchor.offset;
        const before = el.scrollTop;
        if (Math.abs(delta) > 1) el.scrollTop += delta;
        // Moved nowhere (already there, or the list's end) counts as holding still.
        const held = Math.abs(delta) <= 1 || Math.abs(el.scrollTop - before) < 1;
        retry.steady = held ? retry.steady + 1 : 0;
        // Not done while the card can still change height: the host has yet to
        // say what it draws in it, or it has only just said.
        const { workflow, nodeTypes, workflowLoadedAt } = useWorkflowStore.getState();
        retry.quiet = held && hostSettled(workflow, nodeTypes, workflowLoadedAt) ? retry.quiet + 1 : 0;
        settled = retry.steady >= ANCHOR_STEADY_FRAMES && retry.quiet >= ANCHOR_AFTER_HOST_FRAMES && unbuilt === 0;
      } else {
        el.scrollTop = retry.target;
        // With an anchor whose card is not drawn (yet), keep trying until the deadline.
        settled = retry.anchor
          ? Date.now() > retry.deadline - ANCHOR_DEADLINE_MS + ANCHOR_MISSING_CARD_MS
          : Math.abs(el.scrollTop - retry.target) <= 1;
      }
      retry.lastSet = el.scrollTop;
      if (settled || Date.now() > retry.deadline) {
        retryRef.current = null;
        endRestoring(el);
        if (restoringKeyRef.current === viewKey) restoringKeyRef.current = null;
        return;
      }
      restoreFrameRef.current = window.requestAnimationFrame(step);
    };
    restoreFrameRef.current = window.requestAnimationFrame(step);
  });

  useEffect(
    () => () => {
      if (restoreFrameRef.current !== null) {
        window.cancelAnimationFrame(restoreFrameRef.current);
      }
    },
    [],
  );

  return handleScroll;
}
