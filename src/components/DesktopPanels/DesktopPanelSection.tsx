/* eslint-disable @typescript-eslint/no-explicit-any */
// A node's desktop extension panel inside its workflow card.
//
// Inline, the panel fills the card's width: a panel that stretches is laid
// out at that width, and one with a width of its own is laid out at it and
// scaled to fit, its plain widgets as card-style rows. When that would shrink
// it too far to use (a wide panel on a phone), the card shows a scaled
// preview of the node instead, and tapping it opens the full panel view at the
// size the panel's author designed it for.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { domHostNode } from '@/domHost/bridge';
import { drawsOnNode, freeArea, isHiddenWidget, isPanelWidget, layoutNode, nodeFaceSize, planInline, presentNodeAt } from '@/domHost/layout';
import { useDomHostStore, type DomHostEntry } from '@/domHost/store';
import { FullscreenIcon } from '@/components/icons';
import { NodeFace } from './NodeFace';
import { NodeMenuButton } from './NodeMenuButton';
import { NodeSurface } from './NodeSurface';
import { CanvasWidget, DomWidgetSlot, MarkdownPanelWidget, PanelWidgetControl } from './panelWidgets';
import { isBasicWidget } from './panelWidgetActions';
import { useDrawnExtent } from './useDrawnExtent';

const PREVIEW_MAX_HEIGHT = 240;
/** Room for the preview's caption and button, whatever the node's shape. */
const PREVIEW_MIN_HEIGHT = 112;

/** How far a slot's content spills past its top and bottom, in layout pixels. */
interface Bleed { top: number; bottom: number }
interface Measured { key: string; widths: Record<string, number>; heights: Record<string, number>; bleeds: Record<string, Bleed> }

function bleedOf(slot: HTMLElement, overflow: number): Bleed {
  const child = slot.firstElementChild;
  const box = slot.getBoundingClientRect();
  const scale = slot.offsetHeight ? box.height / slot.offsetHeight : 1;
  const above = child ? (box.top - child.getBoundingClientRect().top) / (scale || 1) : 0;
  return { top: Math.max(0, Math.round(above)), bottom: overflow };
}

export default function DesktopPanelSection({ entry, disabled }: { entry: DomHostEntry; disabled: boolean }) {
  const { t } = useI18n();
  const node = domHostNode(entry.itemKey);
  const inFullView = useDomHostStore((s) => s.fullViewKey === entry.itemKey);
  const openFullView = useDomHostStore((s) => s.openFullView);
  const measureRef = useRef<HTMLDivElement>(null);
  const inlineRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  // Widths panel elements turned out to have once mounted (CSS the extension
  // sets), per widget id, for the panel version and card width they were seen at.
  // Content heights and bleeds are measured the same way.
  const [measured, setMeasured] = useState<Measured | null>(null);
  const measureKey = `${entry.version}:${width}`;
  const naturalWidths = measured?.key === measureKey ? measured.widths : undefined;
  const contentHeights = measured?.key === measureKey ? measured.heights : undefined;
  const bleeds = measured?.key === measureKey ? measured.bleeds : undefined;

  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => setWidth(el.clientWidth));
    observer?.observe(el);
    return () => observer?.disconnect();
  }, []);

  const panelWidgets = node ? node.widgets.filter((w) => isPanelWidget(w) && !isHiddenWidget(w)) : [];
  // A markdown widget is drawn by the card itself, at the card's width and its
  // text's own height, so it takes no part in whether the panel fits.
  const slotted = panelWidgets.filter((w: any) => !w.__markdown);
  const plan = node && width ? planInline(node, slotted, width, window.innerHeight, naturalWidths, contentHeights) : null;
  const inline = !!plan?.fits && !inFullView;
  const scaled = !!plan && Object.values(plan.slots).some((slot) => slot.scale !== 1 || slot.width !== width);
  const previewing = !!node && !inline && !inFullView && entry.status !== 'error';
  const drawn = useDrawnExtent(previewRef, `${entry.version}:${previewing}`);

  // A panel laid out at the card's width is told the node is that wide (its
  // DOM widgets span the card, which stock gives node width minus two
  // margins); a scaled panel, and the preview, keep the saved size.
  useLayoutEffect(() => {
    if (!node || inFullView) return;
    presentNodeAt(node, inline && !scaled ? width + 20 : null);
  }, [node, inline, scaled, width, inFullView]);

  useLayoutEffect(() => {
    const el = inlineRef.current;
    if (!inline || !el || naturalWidths) return;
    // A width the extension gives its element in CSS only shows once the
    // element is in place: content wider than the card, or a fixed-width root
    // narrower than it. Either way the panel is then scaled to the card.
    // Content taller than the slot is measured too, once, and given the room.
    const widths: Record<string, number> = {};
    const heights: Record<string, number> = {};
    for (const slot of el.querySelectorAll<HTMLElement>('[data-panel-widget][data-widget-id]')) {
      const id = slot.dataset.widgetId!;
      const child = slot.firstElementChild as HTMLElement | null;
      const childWidth = child ? child.getBoundingClientRect().width : 0;
      if (slot.scrollWidth > slot.clientWidth + 4) widths[id] = slot.scrollWidth;
      else if (childWidth > 0 && childWidth < slot.clientWidth - 8) widths[id] = childWidth;
      if (slot.scrollHeight > slot.clientHeight + 4) heights[id] = slot.scrollHeight;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a layout measurement decides how the panel is drawn
    if (Object.keys(widths).length || Object.keys(heights).length) setMeasured({ key: measureKey, widths, heights, bleeds: {} });
  }, [inline, naturalWidths, measureKey]);

  // Content that grows after that measurement (an image that loads, a list
  // filled by a request) gets the room too. Growth only: a slot never
  // shrinks under its content while the user is looking at it.
  //
  // Content sized from its slot (`height: calc(100% + 20px)`) overflows by
  // the same amount at any height, so growing the slot would never end. Such
  // content means to spill past its slot, into the node's padding or its slot
  // band, and on desktop it shows:
  // stock does not clip a DOM widget's container. The slot keeps the size the
  // layout gave it and the card makes room around it for the spill.
  useEffect(() => {
    const el = inlineRef.current;
    if (!inline || !el || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const overflowAt = new Map<string, number>();
    const relative = new Set<string>();
    const check = () => {
      frame = 0;
      const grown: Record<string, number> = {};
      const spilt: Record<string, Bleed> = {};
      for (const slot of el.querySelectorAll<HTMLElement>('[data-panel-widget][data-widget-id]')) {
        const id = slot.dataset.widgetId!;
        const overflow = slot.scrollHeight - slot.clientHeight;
        if (overflow <= 4 || relative.has(id)) continue;
        const before = overflowAt.get(id);
        if (before !== undefined && Math.abs(before - overflow) <= 4) {
          relative.add(id);
          spilt[id] = bleedOf(slot, overflow);
          continue;
        }
        overflowAt.set(id, overflow);
        grown[id] = slot.scrollHeight;
      }
      if (!Object.keys(grown).length && !Object.keys(spilt).length) return;
      setMeasured((prev) => {
        const current = prev?.key === measureKey ? prev : { key: measureKey, widths: {}, heights: {}, bleeds: {} };
        const heights = { ...current.heights };
        const bleeds = { ...current.bleeds };
        let changed = false;
        for (const [id, h] of Object.entries(grown)) if (h > (heights[id] ?? 0) + 4) { heights[id] = h; changed = true; }
        // The growth that showed the spill was relative is undone.
        for (const [id, bleed] of Object.entries(spilt)) { delete heights[id]; bleeds[id] = bleed; changed = true; }
        return changed ? { ...current, heights, bleeds } : prev;
      });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(check); };
    const resize = new ResizeObserver(schedule);
    const mutate = new MutationObserver(schedule);
    for (const slot of el.querySelectorAll<HTMLElement>('[data-panel-widget][data-widget-id]')) {
      for (const child of slot.children) resize.observe(child);
      mutate.observe(slot, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'src'] });
    }
    el.addEventListener('load', schedule, true);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      mutate.disconnect();
      el.removeEventListener('load', schedule, true);
    };
  }, [inline, measureKey]);

  if (entry.status === 'error') {
    return (
      <div ref={measureRef} className="desktop-panel-error mb-2 rounded-lg border border-amber-400/30 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
        {t("This node's desktop panel failed to load: {error}", { error: entry.error ?? '' })}
      </div>
    );
  }
  if (!node) return <div ref={measureRef} />;

  const header = (
    <div className="mb-1 flex items-center justify-between gap-2">
      <span className="text-xs font-medium uppercase tracking-wide text-slate-400">{t('Desktop panel')}</span>
      <span className="flex items-center">
      <NodeMenuButton node={node} itemKey={entry.itemKey} />
      <button type="button" className="desktop-panel-expand rounded-md p-1.5 text-slate-400 hover:text-slate-200" aria-label={t('Open full view')} title={t('Open full view')} onClick={() => openFullView(entry.itemKey)}>
        <FullscreenIcon className="h-4 w-4" />
      </button>
      </span>
    </div>
  );

  if (inFullView) {
    return (
      <div ref={measureRef} className="desktop-panel mb-2">
        {header}
        <p className="rounded-lg border border-white/10 bg-slate-950/60 px-3 py-3 text-xs text-slate-400">{t('This panel is open in full view.')}</p>
      </div>
    );
  }

  if (!inline) {
    // The node and whatever its panel draws past it, as in the full view.
    const face = nodeFaceSize(node);
    const size = { width: Math.max(face.width, drawn.width), height: Math.max(face.height, drawn.height) };
    const scale = width ? Math.min(1, width / size.width) : 0;
    return (
      <div ref={measureRef} className="desktop-panel mb-2">
        {header}
        <button
          type="button"
          className="desktop-panel-preview relative block w-full overflow-hidden rounded-lg border border-white/10 bg-[#1a1a1a] text-left"
          style={{ height: Math.max(PREVIEW_MIN_HEIGHT, Math.min(PREVIEW_MAX_HEIGHT, size.height * scale)) }}
          onClick={() => openFullView(entry.itemKey)}
          aria-label={t('Open panel')}
        >
          {scale > 0 && (
            <div ref={previewRef} aria-hidden="true" inert style={{ width: face.width, transform: `scale(${scale})`, transformOrigin: '0 0', pointerEvents: 'none' }}>
              <NodeFace node={node} itemKey={entry.itemKey} version={entry.version} disabled={disabled} />
            </div>
          )}
          <span className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-slate-950 via-slate-950/90 to-transparent px-3 pb-2 pt-8 text-xs text-slate-200">
            <span className="text-slate-400">{t('Designed for a wider screen. Tap to open it full screen.')}</span>
            <span className="shrink-0 rounded-md bg-cyan-500/20 px-2 py-1 font-medium text-cyan-100">{t('Open panel')}</span>
          </span>
        </button>
      </div>
    );
  }

  // What the node draws below its widgets (canvas editors, say), shown once
  // something is drawn there; a node with no room still has its draw hooks
  // run, for the work some do in them (installing an editor, syncing a value).
  let surface: React.ReactNode = null;
  if (drawsOnNode(node)) {
    const layout = layoutNode(node);
    const free = freeArea(layout);
    surface = <NodeSurface node={node} itemKey={entry.itemKey} top={free.top} height={free.height >= 16 ? free.height : 0} width={layout.width} displayWidth={width} interactive={!disabled} hideWhenBlank style={{ borderRadius: 8 }} />;
  }

  return (
    <div ref={measureRef} className={`desktop-panel mb-2 ${disabled ? 'pointer-events-none' : ''}`}>
      {header}
      <div ref={inlineRef} className="desktop-panel-inline space-y-2">
        {panelWidgets.map((widget: any) => {
          if (widget.__markdown) return <MarkdownPanelWidget key={widget.id} widget={widget} itemKey={entry.itemKey} disabled={disabled} />;
          if (widget.__dom && widget.element) {
            const slot = plan?.slots[widget.id];
            if (!slot) return null;
            const bleed = bleeds?.[widget.id];
            const spill = (bleed?.top ?? 0) + (bleed?.bottom ?? 0);
            return (
              <div
                key={widget.id}
                className="desktop-panel-dom overflow-hidden rounded-lg"
                data-bleed={bleed?.bottom || undefined}
                style={{ width: slot.width * slot.scale, height: (slot.height + spill) * slot.scale, paddingTop: (bleed?.top ?? 0) * slot.scale }}
              >
                <DomWidgetSlot widget={widget} itemKey={entry.itemKey} style={{ width: slot.width, height: slot.height, transform: slot.scale === 1 ? undefined : `scale(${slot.scale})`, transformOrigin: '0 0' }} />
              </div>
            );
          }
          if (!isBasicWidget(widget) && typeof widget.draw === 'function') {
            const h = Number(widget.computeSize?.(width)?.[1]) || 20;
            return <CanvasWidget key={widget.id} node={node} widget={widget} width={width} height={h} />;
          }
          return <PanelWidgetControl key={widget.id} node={node} widget={widget} variant="card" disabled={disabled} />;
        })}
        {surface}
      </div>
    </div>
  );
}
