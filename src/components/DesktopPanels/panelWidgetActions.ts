/* eslint-disable @typescript-eslint/no-explicit-any */
// Actions on an extension's widget objects, shared by the card and the full view.

import { useLayoutEffect, type RefObject } from 'react';
import { app } from '@/domHost/runtime/app';
import type { LGraphNode } from '@/domHost/runtime/litegraph';
import { roundStockFloat } from '@/utils/workflowInputs/numberWidgetOptions';

/** A widget edit from the UI: value, then callback and onWidgetChanged, as a canvas edit runs them. */
export function commitWidget(node: LGraphNode, widget: any, value: unknown, event?: Event) {
  const previous = widget.value;
  widget.value = value;
  try {
    widget.callback?.(widget.value, app.canvas, node, [0, 0], event);
    node.onWidgetChanged?.(widget.name, widget.value, previous, widget);
  } catch (error) {
    console.error('[mobile extension host] widget callback failed', widget.name, error);
  }
  node.setDirtyCanvas();
}

export function pressButton(node: LGraphNode, widget: any, event?: Event) {
  try {
    // ButtonWidget passes itself first, unlike value widgets.
    widget.callback?.(widget, app.canvas, node, [0, 0], event);
  } catch (error) {
    console.error('[mobile extension host] button callback failed', widget.name, error);
  }
  node.setDirtyCanvas();
}

export function roundNumber(value: number, options: any) {
  // `precision` alone only formats the display; 0 also marks an INT widget,
  // which a schema FLOAT with a whole step is not.
  const isInt = options?.precision === 0 && !options.float && !options.round;
  return roundStockFloat(isInt ? Math.round(value) : value, options);
}

export function comboValues(widget: any): unknown[] {
  const values = widget.options?.values;
  if (typeof values === 'function') { try { return values(widget) ?? []; } catch { return []; } }
  return Array.isArray(values) ? values : [];
}

export const isBasicWidget = (widget: any) => ['number', 'slider', 'knob', 'combo', 'text', 'string', 'toggle', 'boolean', 'button'].includes(widget.type);

/**
 * Moves a DOM widget's element into `containerRef` while `active`, and back
 * out when the surface goes away. The element is the extension's own, with
 * its listeners and state; it can only be in one place at a time, which is
 * why the card and the full view take turns.
 */
export function useAdoptElement(containerRef: RefObject<HTMLElement | null>, element: HTMLElement | undefined, active = true) {
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!active || !container || !element) return;
    // DomWidget.vue gives the element the full size of its slot.
    element.classList.add('h-full', 'w-full');
    container.appendChild(element);
    return () => { if (element.parentNode === container) container.removeChild(element); };
  }, [containerRef, element, active]);
}


/** LegacyWidget.draw at the top of its own canvas. */
export function drawLegacyWidget(ctx: CanvasRenderingContext2D, node: LGraphNode, widget: any, width: number, height: number) {
  ctx.clearRect(0, 0, width, height);
  widget.y = 0;
  widget.last_y = 0;
  try { widget.draw(ctx, node, width, 0, height, false); } catch (error) { console.error('[mobile extension host] widget draw failed', widget.name, error); }
}
