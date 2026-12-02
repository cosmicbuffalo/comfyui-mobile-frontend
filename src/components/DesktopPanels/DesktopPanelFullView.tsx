// The full-screen panel view: the node drawn at the size its extension's
// author designed it for, on a pan/zoom surface. Everything in it is live, so
// the panel is used here exactly as on desktop; the X (or Back, or Escape)
// returns to the workflow.

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { domHostNode } from '@/domHost/bridge';
import { nodeFaceSize, presentNodeAt } from '@/domHost/layout';
import { useDomHostStore } from '@/domHost/store';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { resolveNodeByHierarchicalKey, resolveScopeForHierarchicalKey } from '@/utils/canonicalWorkflowOps';
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock';
import { useEscapeKey } from '@/hooks/useEscapeKey';
import { useHistoryBackClose } from '@/hooks/useHistoryBackClose';
import { usePanZoom } from '@/hooks/usePanZoom';
import { FullscreenModalHeader } from '@/components/modals/FullscreenModalHeader';
import { HandIcon, InfoCircleOutlineIcon, MinusIcon, PlusIcon } from '@/components/icons';
import { Z_LAYERS } from '@/components/zLayers';
import { NodeFace } from './NodeFace';
import { NodeMenuButton } from './NodeMenuButton';
import { useDrawnExtent } from './useDrawnExtent';

// Pointers that start on panel content belong to the panel; anywhere else
// (the canvas, the node's title and frame) drags the view. Zoomed in, the
// panel can cover the whole screen, so the hand tool makes every one-finger
// drag move the view (two fingers always do).
const onPanel = (target: EventTarget | null) => target instanceof Element && !!target.closest('[data-panel-widget]');

export default function DesktopPanelFullView({ itemKey }: { itemKey: string }) {
  const { t } = useI18n();
  const entry = useDomHostStore((s) => s.entries[itemKey]);
  const loadError = useDomHostStore((s) => (entry?.pack ? s.loadErrors[entry.pack] : undefined));
  const close = useDomHostStore((s) => s.closeFullView);
  const bypassed = useWorkflowStore((s) => {
    if (!s.workflow) return false;
    // The node in its own scope: a subgraph's node 5 is not the root's node 5.
    const nodes = resolveScopeForHierarchicalKey(s.workflow, itemKey).nodes;
    return resolveNodeByHierarchicalKey(nodes, itemKey)?.mode === 4;
  });
  const node = domHostNode(itemKey);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [showInfo, setShowInfo] = useState(false);
  const [moveMode, setMoveMode] = useState(false);
  const canPanFrom = useCallback((target: EventTarget | null) => moveMode || !onPanel(target), [moveMode]);
  // The full view shows the node at the size its workflow saved. That size
  // is read during render, before this restores it from the card's width, so
  // render again once it has: nothing else is sure to (a fitted scale of 1
  // sets no new state, and a panel whose content has no box yet grows no
  // drawn extent).
  const [, setPresented] = useState(0);
  useLayoutEffect(() => {
    if (!node) return;
    presentNodeAt(node, null);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the size is the node's, outside React
    setPresented((n) => n + 1);
  }, [node]);
  const face = node ? nodeFaceSize(node) : { width: 0, height: 0 };
  const drawn = useDrawnExtent(contentRef, entry?.version);
  // Panel content can spill past the node, as it does on desktop (a 600px
  // player on a 200px node); the view opens fitted to all of it.
  const size = { width: Math.max(face.width, drawn.width), height: Math.max(face.height, drawn.height) };
  const onClose = useCallback(() => close(), [close]);

  useBodyScrollLock(true);
  useHistoryBackClose(true, onClose);
  useEscapeKey(!showInfo, onClose);
  const view = usePanZoom(viewportRef, contentRef, { contentWidth: size.width, contentHeight: size.height, canPanFrom });

  if (!entry || !node) return null;
  const title = node.getTitle();

  return createPortal(
    <div
      className="desktop-panel-full-view fixed inset-0 flex flex-col bg-slate-950 safe-area-top"
      style={{ zIndex: Z_LAYERS.fullscreenPanel }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-swipe-nav-ignore="true"
    >
      <FullscreenModalHeader
        title={entry.pack ? `${title} · ${entry.pack}` : title}
        onClose={onClose}
        headerActions={(
          <>
            <NodeMenuButton node={node} itemKey={itemKey} className="rounded-md p-2 text-slate-300 hover:text-white" />
            <button type="button" className="rounded-md p-2 text-slate-300 hover:text-white" aria-label={t('Panel details')} aria-expanded={showInfo} onClick={() => setShowInfo((v) => !v)}>
              <InfoCircleOutlineIcon className="h-5 w-5" />
            </button>
          </>
        )}
      />
      <div
        ref={viewportRef}
        className="desktop-panel-viewport relative flex-1 overflow-hidden"
        style={{ touchAction: 'none', backgroundColor: '#141414', backgroundImage: 'radial-gradient(#2a2a2a 1px, transparent 1px)', backgroundSize: '20px 20px' }}
      >
        <div ref={contentRef} style={{ position: 'absolute', left: 0, top: 0, transformOrigin: '0 0', width: face.width, pointerEvents: moveMode ? 'none' : undefined }}>
          <NodeFace node={node} itemKey={itemKey} version={entry.version} disabled={bypassed} />
        </div>
        <div data-panzoom-ignore="" className="absolute bottom-[max(env(safe-area-inset-bottom),1rem)] right-4 flex items-center gap-1 rounded-full border border-white/10 bg-slate-900/90 p-1 shadow-lg">
          <button type="button" className={`rounded-full p-2 ${moveMode ? 'bg-cyan-500/25 text-cyan-100' : 'text-slate-200'}`} aria-label={t('Move the view')} aria-pressed={moveMode} onClick={() => setMoveMode((v) => !v)}><HandIcon className="h-4 w-4" /></button>
          <button type="button" className="rounded-full p-2 text-slate-200" aria-label={t('Zoom out')} onClick={view.zoomOut}><MinusIcon className="h-4 w-4" /></button>
          <button type="button" className="min-w-14 rounded-full px-2 py-1 text-xs tabular-nums text-slate-200" aria-label={t('Fit to screen')} onClick={view.fit}>{Math.round(view.scale * 100)}%</button>
          <button type="button" className="rounded-full p-2 text-slate-200" aria-label={t('Zoom in')} onClick={view.zoomIn}><PlusIcon className="h-4 w-4" /></button>
        </div>
        {showInfo && (
          <div data-panzoom-ignore="" className="absolute inset-x-3 top-3 max-h-[60%] overflow-y-auto rounded-xl border border-white/10 bg-slate-900/95 p-4 text-sm text-slate-200 shadow-xl">
            {entry.pack && <p className="mb-2 text-slate-300">{t('From {pack}', { pack: entry.pack })}</p>}
            {loadError && <p className="mb-2 text-amber-300">{loadError}</p>}
            {entry.unsupported.length ? (
              <>
                <p className="mb-1 text-slate-300">{t('Stock features this panel used that the mobile app does not provide yet:')}</p>
                <ul className="list-disc space-y-0.5 pl-5 font-mono text-xs text-slate-400">
                  {entry.unsupported.map((feature) => <li key={feature}>{feature}</li>)}
                </ul>
              </>
            ) : (
              <p className="text-slate-400">{t('Everything this panel used is supported.')}</p>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
