import type { WorkflowNode } from '@/api/types';

/**
 * Where desktop saves a node's widget values.
 *
 * Stock saves `widgets_values` by position, in the node's widget order once
 * its extensions have run, and Run sends each widget by name. This app maps
 * saved values to inputs by schema slot, which matches only when no
 * extension added, moved or renamed widgets ahead of an input's. For the
 * nodes where that is not so, the saved order comes from the extension host,
 * which runs the node's pack scripts and reads the order off a real save of
 * the node (`setLiveWidgetOrder`). Until it has, a card of a type the host
 * handles waits (see domHost/orderPending.ts); a node it never reads is
 * published as schema order.
 *
 * A workflow that is not on screen (a parked tab, Bulk Process) has no host
 * nodes. The host reads a new node of each of its types instead
 * (`setTypeWidgetOrder`), and a save of the length a new node has is read in
 * that order. A save of another length (an older pack version, a node mobile
 * built in schema order) is read by schema slot.
 *
 * Names are the widget names (an input's own for its widget); `null` is a
 * position no name owns (a hole stock leaves for an unsaved widget).
 */
export type WidgetOrder = readonly (string | null)[];

interface LiveOrder { type: string; order: WidgetOrder | null }

const live = new Map<string, LiveOrder>();
const byType = new Map<string, WidgetOrder | null>();
const maps = new WeakMap<WidgetOrder, Record<string, number>>();
const listeners = new Set<() => void>();
let version = 0;
let suspended = 0;

function toMap(order: WidgetOrder): Record<string, number> {
  let map = maps.get(order);
  if (!map) {
    map = {};
    order.forEach((name, index) => { if (name && !(name in map!)) map![name] = index; });
    maps.set(order, map);
  }
  return map;
}

function changed() {
  version += 1;
  for (const listener of listeners) listener();
}

/**
 * The host's reading of one node, by location key: its saved order, or null
 * when that is schema order.
 */
export function setLiveWidgetOrder(itemKey: string, type: string, order: WidgetOrder | null) {
  const previous = live.get(itemKey);
  if (previous && previous.type === type && JSON.stringify(previous.order) === JSON.stringify(order)) return;
  live.set(itemKey, { type, order });
  changed();
}

/** The order a save of a new node of this type has, or null when that is schema order. */
export function setTypeWidgetOrder(type: string, order: WidgetOrder | null) {
  byType.set(type, order);
}

export function clearTypeWidgetOrders() {
  byType.clear();
}

export function typeWidgetOrderRead(type: string) {
  return byType.has(type);
}

export function clearLiveWidgetOrder(itemKey?: string) {
  if (itemKey === undefined ? live.size === 0 : !live.delete(itemKey)) return;
  if (itemKey === undefined) live.clear();
  changed();
}

/** The host builds nodes as stock does, in schema order, with no saved order applied. */
export function withoutWidgetOrders<T>(fn: () => T): T {
  suspended += 1;
  try { return fn(); } finally { suspended -= 1; }
}

export function widgetOrdersSuspended() {
  return suspended > 0;
}

/**
 * Name → saved position as the host read it off this node; null when it is
 * schema order; undefined when the host has not read this node.
 */
export function learnedWidgetOrderMap(node: WorkflowNode): Record<string, number> | null | undefined {
  if (suspended) return null;
  const learned = node.itemKey ? live.get(node.itemKey) : undefined;
  if (learned && learned.type === node.type) return learned.order ? toMap(learned.order) : null;
  const order = byType.get(node.type);
  if (order && Array.isArray(node.widgets_values) && node.widgets_values.length === order.length) return toMap(order);
  return undefined;
}

export function widgetOrderRead(itemKey: string, type: string) {
  return live.get(itemKey)?.type === type;
}

export function subscribeWidgetOrders(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function widgetOrdersVersion() {
  return version;
}
