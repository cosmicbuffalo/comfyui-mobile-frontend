import { useEffect, useLayoutEffect, useRef } from 'react';
import { RESTORING_ATTRIBUTE } from './useWorkflowPanelScrollMemory';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import {
  cardBodyKey,
  estimateBodyHeight,
  observeNearList,
  recordBodyHeight,
  reportCardBodyReady,
  useCardBodiesStore,
  withdrawCardBody,
} from '@/utils/cardBodies';

/** Browsers that keep the viewport still when content above it changes size do the compensation themselves. */
function browserAnchorsScroll(): boolean {
  try {
    return typeof CSS !== 'undefined' && CSS.supports('overflow-anchor', 'auto');
  } catch {
    return false;
  }
}

/**
 * Whether a card's body is built yet (see utils/cardBodies), and the pieces to
 * draw it: `bodyKey` for the card's outer element, the ref for the element that
 * holds the body, and the height to give it until it is built.
 */
export function useCardBody(itemKey: string, type: string, rows: number) {
  const loadedAt = useWorkflowStore((s) => s.workflowLoadedAt);
  const bodyKey = cardBodyKey(loadedAt, itemKey);
  const mounted = useCardBodiesStore((s) => s.needed[bodyKey] === true);
  const outerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const standInHeight = useRef(0);

  useEffect(() => {
    const element = outerRef.current;
    if (mounted || !element) return undefined;
    return observeNearList(element, bodyKey);
  }, [mounted, bodyKey]);

  const placeholderHeight = mounted ? 0 : estimateBodyHeight(bodyKey, type, rows);

  useLayoutEffect(() => {
    if (!mounted) {
      standInHeight.current = placeholderHeight;
      return;
    }
    const body = bodyRef.current;
    if (body) {
      const height = body.offsetHeight;
      recordBodyHeight(bodyKey, type, height);
      // A body that grew or shrank above the viewport moves everything below
      // it. Where the browser does not hold the viewport still itself, do it.
      const list = body.closest<HTMLElement>('[data-node-list="true"]');
      const delta = height - standInHeight.current;
      if (list && list.clientHeight > 0 && height > 0 && delta !== 0 && !list.hasAttribute(RESTORING_ATTRIBUTE) && !browserAnchorsScroll()
        && body.getBoundingClientRect().bottom <= list.getBoundingClientRect().top) {
        list.scrollTop += delta;
      }
    }
    reportCardBodyReady(bodyKey);
    return () => withdrawCardBody(bodyKey);
  }, [mounted, bodyKey, type, placeholderHeight]);

  return { mounted, bodyKey, itemKey, outerRef, bodyRef, placeholderHeight };
}
