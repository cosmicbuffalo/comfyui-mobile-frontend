/* eslint-disable @typescript-eslint/no-explicit-any */
// LGraphCanvas.drawNode's part an extension takes part in: with the context's
// origin at the top left of the node's body (the title above, at negative y),
// onDrawBackground, then the widgets, then onDrawForeground. The widgets are
// the panel's own elements; their positions are set first, as stock's layout
// does, because draw hooks place what they draw around them.

import { arrangeWidgets } from './layout';
import { app } from './runtime/app';
import { whileDrawing } from './runtime/redraw';
import type { LGraphNode } from './runtime/litegraph';

export type DrawLayer = 'background' | 'foreground' | 'both';

const failed = new WeakSet<object>();

/** Runs the node's draw hooks for one frame. False once a hook has thrown (it is not called again). */
export function drawNode(node: LGraphNode, ctx: CanvasRenderingContext2D, element: HTMLCanvasElement, layer: DrawLayer = 'both'): boolean {
  if (failed.has(node)) return false;
  const n = node as any;
  arrangeWidgets(node);
  if (n.flags?.collapsed) return true;
  const canvas: any = app.canvas;
  try {
    whileDrawing(() => {
      if (layer !== 'foreground') n.onDrawBackground?.(ctx, canvas, element, canvas?.graph_mouse);
      if (layer !== 'background') n.onDrawForeground?.(ctx, canvas, element);
    });
    return true;
  } catch (error) {
    // Once, not per frame.
    failed.add(node);
    console.error(`[mobile extension host] ${node.type} draw failed`, error);
    return false;
  }
}

/**
 * A pointer event on the node's body, handed to the node as stock's canvas
 * does: onMouseDown (a true return captures the pointer for the node),
 * onMouseMove and onMouseUp while captured, onDblClick. `pos` is in node body
 * coordinates.
 */
export function nodePointer(node: LGraphNode, kind: 'down' | 'move' | 'up' | 'dblclick', event: PointerEvent | MouseEvent, pos: [number, number]): boolean {
  const n = node as any;
  const canvas: any = app.canvas;
  const graphPos = [(n.pos?.[0] ?? 0) + pos[0], (n.pos?.[1] ?? 0) + pos[1]];
  const e: any = event;
  try { e.canvasX = graphPos[0]; e.canvasY = graphPos[1]; } catch { /* a read-only event */ }
  if (canvas) {
    canvas.graph_mouse = graphPos;
    canvas.canvas_mouse = graphPos;
    canvas.mouse = graphPos;
  }
  try {
    if (kind === 'down') {
      const captured = !!n.onMouseDown?.(e, pos, canvas);
      if (canvas) canvas.node_capturing_input = captured ? node : null;
      return captured;
    }
    if (kind === 'move') return !!n.onMouseMove?.(e, pos, canvas);
    if (kind === 'up') {
      const handled = !!n.onMouseUp?.(e, pos, canvas);
      if (canvas && canvas.node_capturing_input === node) canvas.node_capturing_input = null;
      return handled;
    }
    return !!n.onDblClick?.(e, pos, canvas);
  } catch (error) {
    console.error(`[mobile extension host] ${node.type} pointer ${kind} failed`, error);
    return false;
  }
}
