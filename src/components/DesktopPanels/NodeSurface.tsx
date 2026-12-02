/* eslint-disable @typescript-eslint/no-explicit-any */
// What an extension draws on its node, and the pointer it takes there, as on
// the desktop canvas: a canvas over part of the node's body (in node body
// coordinates), drawn with the node's own draw hooks whenever the node asks
// to be redrawn (setDirtyCanvas), on a pointer, and on a slow tick for hooks
// that poll state of their own. Pointer events go to the node's onMouseDown /
// onMouseMove / onMouseUp / onDblClick.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { touchDomHost } from '@/domHost/bridge';
import { drawNode, nodePointer, type DrawLayer } from '@/domHost/drawNode';
import { onNodeRedraw } from '@/domHost/runtime/redraw';
import type { LGraphNode } from '@/domHost/runtime/litegraph';

const IDLE_MS = 500;

interface Props {
  node: LGraphNode;
  itemKey: string;
  /** The part of the node's body shown, in node body coordinates. */
  top: number;
  height: number;
  /** The node's width, and the width it is shown at. */
  width: number;
  displayWidth?: number;
  layer?: DrawLayer;
  interactive?: boolean;
  /** Show nothing until a hook has drawn something here (the card's free area). */
  hideWhenBlank?: boolean;
  style?: React.CSSProperties;
}

/** Whether anything was drawn, sampled small so it costs little. */
function drewSomething(canvas: HTMLCanvasElement): boolean {
  try {
    const probe = document.createElement('canvas');
    probe.width = 48;
    probe.height = 48;
    const ctx = probe.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(canvas, 0, 0, 48, 48);
    const data = ctx.getImageData(0, 0, 48, 48).data;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 8) return true;
  } catch { /* a tainted canvas has drawn something */ return true; }
  return false;
}

export function NodeSurface({ node, itemKey, top, height, width, displayWidth = width, layer = 'both', interactive = true, hideWhenBlank = false, style }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(!hideWhenBlank);
  const drawnRef = useRef(drawn);
  const scale = width > 0 ? displayWidth / width : 1;
  const geometry = useRef({ top, height, width, scale });
  const scheduleRef = useRef<() => void>(() => {});
  const capturing = useRef<number | null>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let frame = 0;
    let visible = true;
    let stopped = false;
    const draw = () => {
      frame = 0;
      if (stopped || !visible) return;
      const g = geometry.current;
      const ratio = (window.devicePixelRatio || 1) * g.scale;
      const w = Math.max(1, Math.round(g.width * ratio));
      const h = Math.max(1, Math.round(Math.max(g.height, 1) * ratio));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      let ctx: CanvasRenderingContext2D | null = null;
      try { ctx = canvas.getContext('2d'); } catch { ctx = null; }
      if (!ctx) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.setTransform(ratio, 0, 0, ratio, 0, -g.top * ratio);
      ctx.save();
      const ok = drawNode(node, ctx, canvas, layer);
      ctx.restore();
      if (!ok) stopped = true;
      if (!drawnRef.current && g.height > 0 && drewSomething(canvas)) {
        drawnRef.current = true;
        setDrawn(true);
      }
    };
    const schedule = () => { if (!frame && !stopped) frame = requestAnimationFrame(draw); };
    scheduleRef.current = schedule;
    const unsubscribe = onNodeRedraw(node, schedule);
    const tick = setInterval(schedule, IDLE_MS);
    // Paused off screen; the card's area of a blank surface has no height, so its panel is watched.
    const watched = canvas.parentElement ?? canvas;
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) schedule();
    });
    observer?.observe(watched);
    schedule();
    return () => {
      stopped = true;
      if (frame) cancelAnimationFrame(frame);
      clearInterval(tick);
      unsubscribe();
      observer?.disconnect();
    };
  }, [node, layer]);

  // A new shape is drawn at once.
  useLayoutEffect(() => {
    geometry.current = { top, height, width, scale };
    scheduleRef.current();
  }, [top, height, width, scale]);

  const toNode = (event: React.PointerEvent | React.MouseEvent): [number, number] => {
    const rect = event.currentTarget.getBoundingClientRect();
    const s = rect.width / (geometry.current.width || 1) || 1;
    return [(event.clientX - rect.left) / s, geometry.current.top + (event.clientY - rect.top) / s];
  };
  const takesPointer = interactive && typeof (node as any).onMouseDown === 'function';
  const shown = drawn && height > 0;

  return (
    <canvas
      ref={ref}
      data-node-surface={layer}
      // In the full view, a surface the node takes the pointer on is the panel's, not the view's to drag.
      data-panel-widget={takesPointer ? '' : undefined}
      style={{
        display: 'block', width: displayWidth, height: shown ? height * scale : 0,
        touchAction: takesPointer ? 'none' : undefined, pointerEvents: interactive ? undefined : 'none', ...style,
      }}
      onPointerDown={interactive ? (e) => {
        if (!nodePointer(node, 'down', e.nativeEvent, toNode(e))) return;
        capturing.current = e.pointerId;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* a synthetic pointer */ }
        // The node took the pointer: the card must not scroll or swipe.
        e.stopPropagation();
        e.preventDefault();
        scheduleRef.current();
      } : undefined}
      onPointerMove={interactive ? (e) => {
        if (nodePointer(node, 'move', e.nativeEvent, toNode(e)) || capturing.current !== null) scheduleRef.current();
      } : undefined}
      onPointerUp={interactive ? (e) => {
        const captured = capturing.current !== null;
        capturing.current = null;
        if (nodePointer(node, 'up', e.nativeEvent, toNode(e)) || captured) {
          touchDomHost(itemKey);
          scheduleRef.current();
        }
      } : undefined}
      onPointerCancel={interactive ? (e) => {
        if (capturing.current === null) return;
        capturing.current = null;
        nodePointer(node, 'up', e.nativeEvent, toNode(e));
        touchDomHost(itemKey);
        scheduleRef.current();
      } : undefined}
      onDoubleClick={interactive ? (e) => { if (nodePointer(node, 'dblclick', e.nativeEvent, toNode(e))) { touchDomHost(itemKey); scheduleRef.current(); } } : undefined}
    />
  );
}
