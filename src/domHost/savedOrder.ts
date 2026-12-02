/* eslint-disable @typescript-eslint/no-explicit-any */
// Where a desktop save of a node puts each widget's value, read off the
// stand-in: stock's LGraphNode.serialize writes each value at its widget's
// index (an unsaved widget leaves a hole), then onSerialize may rewrite the
// list.

import type { WidgetOrder } from '@/utils/workflowInputs/widgetOrders';
import { setWidgetValueQuietly, type LGraphNode } from './runtime/litegraph';

const json = (value: unknown) => { try { return JSON.stringify(value === undefined ? null : value) ?? 'null'; } catch { return '"[unserializable]"'; } };

/** A schema input's stock text box: DOM, but its value is plain text the app's own control edits. */
export function appDrawn(widget: any): boolean {
  return !!widget.__dom && !!widget.__schema && !widget.__packWidget && typeof widget.options?.setValue === 'function';
}

/** Widget at each saved position, stock's layout: index in node.widgets, saved widgets only. */
export function savedSlots(node: LGraphNode): any[] {
  const slots: any[] = [];
  node.widgets.forEach((widget: any, index: number) => { if (widget.serialize !== false) slots[index] = widget; });
  return slots;
}

function serializedValues(node: LGraphNode): unknown[] | null {
  let values: unknown;
  try { values = (node.serialize() as any).widgets_values; } catch { return null; }
  if (values === undefined) return [];
  return Array.isArray(values) ? values : null;
}

/**
 * The name at each position of a save of this node (null where none is
 * known), or null when it does not save a list (a pack that saves its values
 * by name, as VHS does, has no order to read).
 */
export function savedOrder(node: LGraphNode): WidgetOrder | null {
  const slots = savedSlots(node);
  // A widget stock's graphToPrompt does not send (options.serialize false, as
  // a DOM panel's placeholder is) holds its position but no name.
  const named = (widget: any) => (widget && widget.options?.serialize !== false ? widget.name ?? null : null);
  const byIndex = Array.from({ length: slots.length }, (_, i) => named(slots[i]));
  const saved = serializedValues(node);
  if (!saved) return null;
  const stock = Array.from({ length: slots.length }, (_, i) => (slots[i] ? slots[i].value : null));
  if (saved.length === stock.length && saved.every((value, i) => json(value) === json(stock[i]))) return byIndex;
  // onSerialize wrote its own list: give each plain widget a value only it
  // has, save again, and see where each one lands. A pack's DOM widget holds
  // the pack's own state, so it is not touched (its position stays unknown).
  const marked = new Map<string, string>();
  // Taken before the markers: a value accessor that keeps its value in the
  // properties would otherwise be snapshotted holding a marker.
  const properties = JSON.stringify(node.properties ?? {});
  const restore: Array<[any, unknown]> = [];
  node.widgets.forEach((widget: any, index: number) => {
    if (widget.serialize === false || (widget.__dom && !appDrawn(widget))) return;
    const marker = `\u0000saved-order:${index}`;
    restore.push([widget, widget.value]);
    marked.set(marker, named(widget));
    setWidgetValueQuietly(widget, marker);
  });
  // onSerialize may mirror the markers into the node's properties.
  let probe: unknown[] | null;
  try { probe = serializedValues(node); } finally {
    for (const [widget, value] of restore) setWidgetValueQuietly(widget, value);
    if (node.properties && JSON.stringify(node.properties) !== properties) {
      for (const key of Object.keys(node.properties)) delete node.properties[key];
      Object.assign(node.properties, JSON.parse(properties));
    }
  }
  if (!probe) return null;
  return probe.map((value) => (typeof value === 'string' && marked.get(value)) || null);
}

/**
 * Whether a save of this node keeps every input's value at its schema slot
 * (the slot the stand-in's widget was built for, which is where the app reads
 * it when no saved order is known).
 */
export function inSchemaOrder(node: LGraphNode, order: WidgetOrder): boolean {
  const slots: Record<string, number> = (node as any).__schemaSlots ?? {};
  for (const [name, slot] of Object.entries(slots)) {
    const at = order.indexOf(name);
    if (at !== -1 && at !== slot) return false;
  }
  return true;
}
