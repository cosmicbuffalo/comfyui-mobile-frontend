import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CloseIcon, UndoIcon } from '@/components/icons';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useLinkJumpStore } from '@/hooks/useLinkJump';
import { useConnectionSectionFoldsStore } from '@/hooks/useConnectionSectionFolds';
import { connectionButtonDomId } from '@/utils/connectionFlash';
import { bookmarkClearance } from '@/utils/bookmarkClearance';
import { useI18n } from '@/i18n';
import type { Workflow } from '@/api/types';
import { findSubgraph } from '@/utils/canonicalWorkflowOps';

/** How long to wait for the landed card to render before giving up on it. */
export const LANDED_CARD_WAIT_MS = 2000;

/** Whether node `nodeId` is in the scope a jump happened in. */
function nodeInScope(workflow: Workflow, scopeKey: string, nodeId: number): boolean {
  const nodes = scopeKey === 'root'
    ? workflow.nodes
    : findSubgraph(workflow, scopeKey)?.nodes;
  return Boolean(nodes?.some((node) => node.id === nodeId));
}

/**
 * "↩ Back to <node · slot>" after a connection jump: one tap returns to the
 * bubble the jump left from, with the ring on it. It stays until it is used,
 * dismissed, replaced by the next jump, or the card it landed on scrolls fully
 * off screen. No timer, so it never vanishes while the card is being read.
 * Once it is gone, the bubble landed on still lists the origin first.
 */
export function LinkBackPill() {
  const { t } = useI18n();
  const lastJump = useLinkJumpStore((s) => s.lastJump);
  const clearJump = useLinkJumpStore((s) => s.clearJump);
  const scrollToNode = useWorkflowStore((s) => s.scrollToNode);
  const expandConnectionsSection = useConnectionSectionFoldsStore((s) => s.expand);
  const scopeStack = useWorkflowStore((s) => s.scopeStack);
  const top = scopeStack[scopeStack.length - 1];
  const scopeKey = top?.type === 'subgraph' ? top.id : 'root';
  const inScope = lastJump != null && lastJump.scopeKey === scopeKey;
  // An edit that deletes either end leaves nothing to go back to, or nothing
  // to watch scroll away.
  const endsGone = useWorkflowStore((s) => {
    const workflow = s.workflow as Workflow | null | undefined;
    if (!lastJump || !workflow) return false;
    return !nodeInScope(workflow, lastJump.scopeKey, lastJump.origin.nodeId)
      || !nodeInScope(workflow, lastJump.scopeKey, lastJump.landed.nodeId);
  });
  useEffect(() => {
    if (endsGone && lastJump) clearJump(lastJump.id);
  }, [endsGone, lastJump, clearJump]);

  // Gone once the card it landed on has been on screen and then scrolled fully
  // out of view. "Has been on screen" first, because the jump's own scroll is
  // still bringing the card in when the pill appears.
  const jumpId = lastJump?.id;
  const landedNodeId = lastJump?.landed.nodeId;
  useEffect(() => {
    if (jumpId == null || landedNodeId == null || !inScope) return;
    if (typeof IntersectionObserver === 'undefined') return;
    let observer: IntersectionObserver | null = null;
    let seen = false;
    let frame = 0;
    const startedAt = Date.now();
    const attach = () => {
      const card =
        document.getElementById(`node-card-${landedNodeId}`) ??
        document.getElementById(`node-${landedNodeId}`);
      if (!card) {
        // A card that never renders (hidden, or gone) can't be watched; give
        // up rather than poll every frame for as long as the pill stays.
        if (Date.now() - startedAt >= LANDED_CARD_WAIT_MS) clearJump(jumpId);
        else frame = window.requestAnimationFrame(attach);
        return;
      }
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) seen = true;
          else if (seen) clearJump(jumpId);
        }
      });
      observer.observe(card);
    };
    attach();
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [jumpId, landedNodeId, inScope, clearJump]);

  // The pill sits low over the node list, where the phone's bookmarks bar also
  // floats in its gutter. Rather than overlap the bar's buttons, the pill gives
  // up the bar's side and centres in the rest. Re-measured when the bar moves
  // (it can be dragged), resizes, or the window changes.
  const rowRef = useRef<HTMLDivElement>(null);
  const [clearance, setClearance] = useState({ left: 0, right: 0 });
  const visible = lastJump != null && inScope;
  useLayoutEffect(() => {
    if (!visible) return;
    const row = rowRef.current;
    if (!row) return;
    let frame = 0;
    const measure = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const bar = document.querySelector<HTMLElement>('[data-bookmark-gutter="true"]');
        const next = bookmarkClearance(row.getBoundingClientRect(), bar?.getBoundingClientRect() ?? null);
        setClearance((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
      });
    };
    measure();
    const bar = document.querySelector<HTMLElement>('[data-bookmark-gutter="true"]');
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (bar) resize?.observe(bar);
    resize?.observe(row);
    const moved = typeof MutationObserver === 'undefined' ? null : new MutationObserver(measure);
    if (bar) moved?.observe(bar, { attributes: true, attributeFilter: ['style', 'class'] });
    window.addEventListener('resize', measure);
    return () => {
      window.cancelAnimationFrame(frame);
      resize?.disconnect();
      moved?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [visible]);

  if (!lastJump || !inScope) return null;
  const { origin } = lastJump;

  // One sentence for translators, split around the name so the name can be
  // bold wherever a language puts it.
  const targetLabel = origin.slotLabel ? `${origin.nodeLabel} · ${origin.slotLabel}` : origin.nodeLabel;
  const [before = '', after = ''] = t('Back to {target}', { target: '\u0000' }).split('\u0000');

  const goBack = () => {
    clearJump(lastJump.id);
    expandConnectionsSection(origin.itemKey);
    scrollToNode(
      origin.itemKey,
      undefined,
      connectionButtonDomId(origin.nodeId, origin.direction, origin.slotIndex),
    );
  };

  return (
    <div
      ref={rowRef}
      className="link-back-pill pointer-events-none absolute inset-x-0 z-[1300] flex justify-center"
      style={{
        bottom: 'calc(var(--bottom-bar-offset, 80px) + 12px)',
        paddingLeft: 16 + clearance.left,
        paddingRight: 16 + clearance.right,
      }}
    >
      <div className="pointer-events-auto flex max-w-full items-center rounded-full border border-cyan-400/40 bg-slate-900/95 shadow-lg">
        <button
          type="button"
          onClick={goBack}
          className="flex min-h-11 min-w-0 items-center gap-2 pl-4 pr-2 text-sm text-slate-300"
        >
          <UndoIcon className="h-4 w-4 shrink-0 text-cyan-300" />
          <span className="truncate">
            {before}
            <span className="font-semibold text-slate-100">{targetLabel}</span>
            {after}
          </span>
        </button>
        <button
          type="button"
          onClick={() => clearJump(lastJump.id)}
          aria-label={t('Dismiss')}
          className="flex h-11 w-11 shrink-0 items-center justify-center text-slate-400 hover:text-slate-200"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
