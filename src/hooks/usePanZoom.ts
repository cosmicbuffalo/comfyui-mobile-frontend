import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface PanZoomTransform {
  x: number;
  y: number;
  scale: number;
}

interface Options {
  /** Size of the content at scale 1. */
  contentWidth: number;
  contentHeight: number;
  minScale?: number;
  maxScale?: number;
  /** Padding kept around the content when fitting. */
  padding?: number;
  /**
   * Whether a one-finger drag starting on `target` pans. Return false for
   * content that needs its own pointer input (inputs, the panel itself).
   * Pinch and wheel zoom work everywhere. Overlays inside the viewport
   * opt out of gestures entirely with `data-panzoom-ignore`.
   */
  canPanFrom?: (target: EventTarget | null) => boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Pan and pinch-zoom for arbitrary DOM content: the transform is applied to
 * `contentRef` as a CSS transform, so the content stays live and interactive.
 * Pointers on the content keep working; a second finger turns any touch
 * into a pinch.
 */
export function usePanZoom(viewportRef: RefObject<HTMLElement | null>, contentRef: RefObject<HTMLElement | null>, options: Options) {
  const { contentWidth, contentHeight, minScale = 0.1, maxScale = 4, padding = 12 } = options;
  const canPanFrom = options.canPanFrom;
  const transform = useRef<PanZoomTransform>({ x: 0, y: 0, scale: 1 });
  const [scale, setScale] = useState(1);

  const apply = useCallback((next: PanZoomTransform) => {
    transform.current = next;
    const content = contentRef.current;
    if (content) content.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
    setScale(next.scale);
  }, [contentRef]);

  const fitTransform = useCallback((): PanZoomTransform => {
    const viewport = viewportRef.current;
    if (!viewport || !contentWidth) return { x: padding, y: padding, scale: 1 };
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    // Fit the width (a node is read top to bottom), never enlarge past 1:1.
    const s = clamp(Math.min(1, (vw - padding * 2) / contentWidth), minScale, maxScale);
    const x = (vw - contentWidth * s) / 2;
    const y = contentHeight * s < vh - padding * 2 ? (vh - contentHeight * s) / 2 : padding;
    return { x, y, scale: s };
  }, [viewportRef, contentWidth, contentHeight, padding, minScale, maxScale]);

  const fit = useCallback(() => apply(fitTransform()), [apply, fitTransform]);

  /** Zooms by `factor` keeping the viewport point (px, py) still. */
  const zoomAt = useCallback((factor: number, px?: number, py?: number) => {
    const viewport = viewportRef.current;
    const t = transform.current;
    const cx = px ?? (viewport ? viewport.clientWidth / 2 : 0);
    const cy = py ?? (viewport ? viewport.clientHeight / 2 : 0);
    const nextScale = clamp(t.scale * factor, minScale, maxScale);
    const ratio = nextScale / t.scale;
    apply({ scale: nextScale, x: cx - (cx - t.x) * ratio, y: cy - (cy - t.y) * ratio });
  }, [apply, viewportRef, minScale, maxScale]);

  // Start fitted, and refit when the content's size changes.
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the fitted transform needs the viewport's measured size
  useEffect(() => { fit(); }, [fit]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const pointers = new Map<number, { x: number; y: number }>();
    let gesture: null | { kind: 'pan'; start: PanZoomTransform; x: number; y: number } | { kind: 'pinch'; start: PanZoomTransform; distance: number; mid: { x: number; y: number } } = null;
    let lastTap = 0;

    const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
      const rect = viewport.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    const pinchState = () => {
      const [a, b] = [...pointers.values()];
      return { distance: Math.hypot(b.x - a.x, b.y - a.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
    };

    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Controls laid over the view (zoom buttons, sheets) are not the canvas.
      if (e.target instanceof Element && e.target.closest('[data-panzoom-ignore]')) return;
      pointers.set(e.pointerId, local(e));
      if (pointers.size === 2) {
        gesture = { kind: 'pinch', start: { ...transform.current }, ...pinchState() };
        // The content already saw the first finger; stop it seeing a drag.
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (pointers.size === 1 && (canPanFrom?.(e.target) ?? true)) {
        const p = local(e);
        const now = performance.now();
        if (now - lastTap < 300) {
          // Double tap on the background: back to fit, or 2x at the tap.
          lastTap = 0;
          const fitted = fitTransform();
          if (Math.abs(transform.current.scale - fitted.scale) < 0.01) zoomAt(2 / fitted.scale, p.x, p.y);
          else apply(fitted);
          return;
        }
        lastTap = now;
        gesture = { kind: 'pan', start: { ...transform.current }, x: p.x, y: p.y };
        try { viewport.setPointerCapture(e.pointerId); } catch { /* synthetic event */ }
      }
    };

    const onMove = (e: PointerEvent) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, local(e));
      if (!gesture) return;
      if (gesture.kind === 'pinch' && pointers.size >= 2) {
        e.preventDefault();
        e.stopPropagation();
        const { distance, mid } = pinchState();
        const s0 = gesture.start;
        const nextScale = clamp(s0.scale * (distance / gesture.distance), minScale, maxScale);
        // The content point under the starting midpoint follows the fingers.
        const px = (gesture.mid.x - s0.x) / s0.scale;
        const py = (gesture.mid.y - s0.y) / s0.scale;
        apply({ scale: nextScale, x: mid.x - px * nextScale, y: mid.y - py * nextScale });
      } else if (gesture.kind === 'pan') {
        const p = local(e);
        apply({ ...gesture.start, x: gesture.start.x + (p.x - gesture.x), y: gesture.start.y + (p.y - gesture.y) });
      }
    };

    const onUp = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      // Lifting one finger of a pinch ends it; the other does not start a pan.
      if (pointers.size === 0 || gesture?.kind === 'pinch') gesture = null;
    };

    const onWheel = (e: WheelEvent) => {
      const p = local(e);
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoomAt(Math.exp(-e.deltaY * 0.01), p.x, p.y);
        return;
      }
      // Let scrollable content inside the panel scroll first.
      for (let el = e.target as HTMLElement | null; el && el !== viewport; el = el.parentElement) {
        const style = getComputedStyle(el);
        const scrollsY = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
        const scrollsX = /(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
        if ((scrollsY && e.deltaY) || (scrollsX && e.deltaX)) return;
      }
      e.preventDefault();
      const t = transform.current;
      apply({ ...t, x: t.x - e.deltaX, y: t.y - e.deltaY });
    };

    viewport.addEventListener('pointerdown', onDown, true);
    viewport.addEventListener('pointermove', onMove, true);
    viewport.addEventListener('pointerup', onUp, true);
    viewport.addEventListener('pointercancel', onUp, true);
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      viewport.removeEventListener('pointerdown', onDown, true);
      viewport.removeEventListener('pointermove', onMove, true);
      viewport.removeEventListener('pointerup', onUp, true);
      viewport.removeEventListener('pointercancel', onUp, true);
      viewport.removeEventListener('wheel', onWheel);
    };
  }, [viewportRef, apply, zoomAt, fitTransform, canPanFrom, minScale, maxScale]);

  return {
    scale,
    fit,
    zoomIn: () => zoomAt(1.25),
    zoomOut: () => zoomAt(0.8),
    reset: () => zoomAt(1 / transform.current.scale),
  };
}
