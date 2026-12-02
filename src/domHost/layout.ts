/* eslint-disable @typescript-eslint/no-explicit-any */
// Where things sit on a node, the way LGraphNode lays them out on desktop.
// The full panel view draws the node to this; the card uses it to decide
// whether a panel fits a phone-width column.

import { LGraphNode, LiteGraphConstants, setWidgetValueQuietly } from './runtime/litegraph';

// Kept here rather than imported from the controller so this module stays
// light enough for components to import.
export function isHiddenWidget(widget: any): boolean {
  if (!widget) return true;
  if (widget.hidden || widget.options?.hidden || widget.type === 'hidden' || String(widget.type ?? '').startsWith('converted-widget')) return true;
  if (typeof widget.computeSize === 'function') {
    try { const size = widget.computeSize(0); if (Array.isArray(size) && size[1] < 0) return true; } catch { /* treat as visible */ }
  }
  return false;
}

/**
 * A widget the panel shows: one an extension added, or a schema input's
 * widget that a pack's custom widget type built as DOM (a configuration
 * panel standing in for a STRING input). The app draws every other schema
 * input itself, and hides its control for an input the panel shows.
 */
export function isPanelWidget(widget: any): boolean {
  if (widget.__control) return false;
  return !widget.__schema || (!!widget.__packWidget && !!widget.__dom);
}

export interface LaidOutWidget {
  widget: any;
  /** Top of the widget's slot, from the top of the node body. */
  y: number;
  /** stock `computedHeight`: the slot, including the 4px gap. */
  height: number;
  dom: boolean;
}

export interface NodeLayout {
  width: number;
  height: number;
  slotRows: number;
  startY: number;
  widgets: LaidOutWidget[];
}

const WIDGET_GAP = 4;

function layoutSize(widget: any, node: LGraphNode) {
  try {
    return widget.computeLayoutSize?.(node) ?? null;
  } catch { return null; }
}

function fixedHeight(widget: any, width: number) {
  if (typeof widget.computeSize === 'function') {
    try { return Number(widget.computeSize(width)?.[1]) || LiteGraphConstants.NODE_WIDGET_HEIGHT; } catch { /* fall through */ }
  }
  return LiteGraphConstants.NODE_WIDGET_HEIGHT;
}

/**
 * LGraphNode._arrangeWidgets: fixed widgets take their height, DOM widgets
 * share what is left of the node's height, each between its min and max.
 */
export function layoutNode(node: LGraphNode): NodeLayout {
  let computed = [node.size[0], node.size[1]];
  try { computed = node.computeSize(); } catch { /* keep saved size */ }
  const width = Math.max(node.size[0] || 0, computed[0] || 0, LiteGraphConstants.NODE_MIN_WIDTH);
  const height = Math.max(node.size[1] || 0, computed[1] || 0);
  const slotRows = Math.max(node.inputs.filter((i) => !i.widget).length, node.outputs.length);
  const startY = node.widgets_start_y ?? slotRows * LiteGraphConstants.NODE_SLOT_HEIGHT + 2;
  const visible = node.widgets.filter((w) => !isHiddenWidget(w));
  const sized = visible.map((widget) => {
    const dom = !!widget.__dom || typeof widget.computeLayoutSize === 'function';
    // Stock asks computeSize first: a DOM widget an extension gave one is
    // that tall, not a share of the node.
    const layout = typeof widget.computeSize === 'function' ? null : layoutSize(widget, node);
    if (layout) return { widget, dom, flex: true, min: layout.minHeight ?? 50, max: layout.maxHeight ?? Infinity, h: layout.minHeight ?? 50 };
    const h = fixedHeight(widget, width) + WIDGET_GAP;
    return { widget, dom, flex: false, min: h, max: h, h };
  });
  const fixed = sized.filter((s) => !s.flex).reduce((sum, s) => sum + s.h, 0);
  const flexible = sized.filter((s) => s.flex);
  let remaining = Math.max(0, height - startY - fixed - flexible.reduce((sum, s) => sum + s.min, 0));
  // distributeSpace: share evenly, cap at max, hand the excess to the rest.
  let open = flexible.filter((s) => s.h < s.max);
  while (remaining > 0.5 && open.length) {
    const share = remaining / open.length;
    for (const s of open) {
      const add = Math.min(share, s.max - s.h);
      s.h += add;
      remaining -= add;
    }
    open = open.filter((s) => s.h < s.max - 0.5);
  }
  let y = startY;
  const widgets = sized.map((s) => {
    const item = { widget: s.widget, y, height: s.h, dom: s.dom };
    y += s.h;
    return item;
  });
  return { width, height: Math.max(height, y), slotRows, startY, widgets };
}

/**
 * LGraphNode._arrangeWidgets and drawWidgets: each widget learns where it
 * sits (`y`, `last_y`, `computedHeight`), which draw hooks read to place what
 * they draw below the widgets.
 */
export function arrangeWidgets(node: LGraphNode): NodeLayout {
  const layout = layoutNode(node);
  for (const { widget, y, height } of layout.widgets) {
    widget.y = y;
    widget.last_y = y;
    widget.computedHeight = height;
  }
  return layout;
}

/** The node's body below its last widget, where a draw hook has room of its own. */
export function freeArea(layout: NodeLayout): { top: number; height: number } {
  const top = layout.widgets.reduce((bottom, w) => Math.max(bottom, w.y + w.height), layout.startY);
  return { top, height: Math.max(0, layout.height - top) };
}

/** Whether an extension draws on the node or takes its pointer (stock's canvas gives it both). */
export function drawsOnNode(node: LGraphNode): boolean {
  const n = node as any;
  return typeof n.onDrawForeground === 'function' || typeof n.onDrawBackground === 'function' || typeof n.onMouseDown === 'function';
}

/**
 * The narrowest width the extension asks for: a computeSize it overrode,
 * or a DOM widget's minNodeSize. The base computeSize does not count; it
 * only reflects labels, which the card lays out its own way.
 */
export function declaredMinWidth(node: LGraphNode, panelWidgets: any[]): number {
  let width = 0;
  if (node.computeSize !== LGraphNode.prototype.computeSize) {
    try { width = Math.max(width, Number(node.computeSize()[0]) || 0); } catch { /* ignore */ }
  }
  for (const widget of panelWidgets) {
    width = Math.max(width, Number(widget.options?.minNodeSize?.[0]) || 0, Number(layoutSize(widget, node)?.minWidth) || 0);
  }
  return width;
}

/** Below this, scaled panel text is too small to use in a card: the full view takes over. */
export const MIN_INLINE_SCALE = 0.85;
/** A narrow fixed-width panel grows to fill a wide card, up to this. */
export const MAX_INLINE_SCALE = 2;

export interface InlineSlot {
  /** The width and height the element is laid out at (its own, for a fixed-width panel). */
  width: number;
  height: number;
  /** Applied as a CSS transform so the element fills the card's width exactly. */
  scale: number;
}

export interface InlinePlan {
  fits: boolean;
  reason?: 'width' | 'height';
  /** Per panel DOM widget, keyed by widget id. */
  slots: Record<string, InlineSlot>;
}

/**
 * How each DOM widget of the panel sits in a card `availableWidth` wide.
 *
 * A panel that stretches is laid out at the card's width. One with a width of
 * its own (an overridden computeSize or a minNodeSize, or `naturalWidths`
 * measured from its element after mounting, wider or narrower than the card)
 * keeps that width and is scaled to fill the card exactly. Heights are the
 * share of the saved desktop node each DOM widget had, never below its
 * minimum, or than the content it turned out to hold (`contentHeights`). A
 * panel that would have to shrink below MIN_INLINE_SCALE does not
 * fit: its text would be too small to use there.
 */
export function planInline(node: LGraphNode, panelWidgets: any[], availableWidth: number, viewportHeight: number, naturalWidths: Record<string, number> = {}, contentHeights: Record<string, number> = {}): InlinePlan {
  const slots: Record<string, InlineSlot> = {};
  const declared = declaredMinWidth(node, panelWidgets);
  const layout = layoutNode(node);
  let rendered = 0;
  for (const item of layout.widgets) {
    if (!item.dom || !panelWidgets.includes(item.widget)) continue;
    const margin = item.widget.margin ?? 10;
    const min = layoutSize(item.widget, node)?.minHeight ?? 50;
    // Content taller than its share (measured once mounted) gets the room:
    // a card can grow, and clipping it would hide controls.
    const height = Math.max(min, item.height - margin * 2, contentHeights[item.widget.id] ?? 0);
    const natural = naturalWidths[item.widget.id];
    // The node's declared width is the element's plus stock's two margins.
    const own = natural ?? (declared > availableWidth + 8 ? declared - margin * 2 : 0);
    const width = own > 0 ? own : availableWidth;
    const scale = own > 0 ? Math.min(MAX_INLINE_SCALE, availableWidth / own) : 1;
    if (scale < MIN_INLINE_SCALE) return { fits: false, reason: 'width', slots: {} };
    slots[item.widget.id] = { width, height, scale };
    rendered += height * scale;
    // A card may be tall; panels that together take more than a few screens are not a card.
    // The rendered height counts, not the minimum: a fixed-height or measured panel is far taller.
    if (rendered > viewportHeight * 3) return { fits: false, reason: 'height', slots: {} };
  }
  return { fits: true, slots };
}

/** The whole node, title bar included, as the full view draws it. */
export function nodeFaceSize(node: LGraphNode) {
  const layout = layoutNode(node);
  return { width: layout.width, height: layout.height + LiteGraphConstants.NODE_TITLE_HEIGHT };
}

const DESKTOP_SIZE = Symbol('desktopSize');

/** The node's own size, not the width a card is presenting it at. */
export function desktopSizeOf(node: LGraphNode): number[] {
  const saved = (node as unknown as Record<symbol, number[] | undefined>)[DESKTOP_SIZE];
  return saved ? [...saved] : [node.size[0], node.size[1]];
}

/**
 * Tells the node how wide it is being shown, the way a canvas resize does
 * (setSize → onResize, then each DOM widget's beforeResize/afterResize).
 * Extensions that draw to their own measurements, a canvas especially, need
 * this to draw at the card's width instead of the desktop node's. `null`
 * restores the size the workflow saved, for the full view.
 */
export function presentNodeAt(node: LGraphNode, width: number | null) {
  const holder = node as unknown as Record<symbol, number[] | undefined>;
  const saved = holder[DESKTOP_SIZE] ??= [node.size[0], node.size[1]];
  const next = width == null ? saved : [Math.round(width), saved[1]];
  if (node.size[0] === next[0] && node.size[1] === next[1]) return;
  // Showing a node is not editing it: a pack that keeps its size in a property
  // or a widget value, from onResize, must not have the card's width saved.
  const properties = JSON.stringify(node.properties ?? {});
  // By widget, not position: a callback may reorder or replace widgets.
  const values = new Map<any, string>();
  for (const widget of node.widgets as any[]) {
    try { const text = JSON.stringify(widget.value); if (text !== undefined) values.set(widget, text); } catch { /* not restorable */ }
  }
  for (const widget of node.widgets) try { widget.options?.beforeResize?.call(widget, node); } catch { /* the extension's own */ }
  try { node.setSize([next[0], next[1]]); } catch (error) { console.error('[mobile extension host] onResize failed', error); }
  for (const widget of node.widgets) try { widget.options?.afterResize?.call(widget, node); } catch { /* the extension's own */ }
  if (JSON.stringify(node.properties ?? {}) !== properties) {
    for (const key of Object.keys(node.properties)) delete node.properties[key];
    Object.assign(node.properties, JSON.parse(properties));
  }
  for (const widget of node.widgets as any[]) {
    try {
      const before = values.get(widget);
      if (before !== undefined && JSON.stringify(widget.value) !== before) setWidgetValueQuietly(widget, JSON.parse(before));
    } catch { /* the extension's own */ }
  }
}
