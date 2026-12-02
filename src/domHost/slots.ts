/* eslint-disable @typescript-eslint/no-explicit-any */
// Slot edits an extension makes on its stand-in (addInput, removeOutput,
// disconnectInput, renaming a slot's label, ...), turned into the slot plan
// the workflow store applies.
//
// After a node is built, each stand-in slot object is matched to the store
// slot it came from. A later flush compares the stand-in's slots with that
// snapshot: objects without an origin are new, origins with no object left
// were removed, and a tracked field that changed on a kept slot is copied
// onto the store's own slot. Fields the build itself set differently from
// the store (configure keeps the definition's type) are not written, since
// the snapshot already has them.

import type { WorkflowInput, WorkflowNode, WorkflowOutput } from '@/api/types';
import type { SlotPlan } from '@/utils/nodeSlotEdit';

const TRACKED = ['name', 'type', 'label', 'shape', 'widget', 'color_on', 'color_off'] as const;

interface Origin { index: number; fields: Record<string, string>; links: number[] }

interface KindSnapshot {
  origins: WeakMap<object, Origin>;
  /**
   * Widget inputs the store does not list. Stock lists every widget input
   * as a slot; this app saves only connectable ones on a node it adds.
   */
  unsaved: WeakSet<object>;
}

export interface SlotSnapshot {
  inputs: KindSnapshot | null;
  outputs: KindSnapshot | null;
}

export interface SlotEdit {
  inputs?: SlotPlan<WorkflowInput>;
  outputs?: SlotPlan<WorkflowOutput>;
  disconnect: number[];
}

/**
 * V3 schema slots the app expands itself (autogrow `images` becomes
 * `images.image_1`, ...): the stand-in has the unexpanded slot, so neither
 * side of that is the extension's to write.
 */
const appExpanded = (slot: any) => /^COMFY_\w+_V3$/.test(String(slot?.type ?? '')) || String(slot?.name ?? '').includes('.');

const json = (value: unknown) => (value === undefined ? undefined : JSON.stringify(value));
const fieldsOf = (slot: any) => Object.fromEntries(TRACKED.map((k) => [k, json(slot[k])]).filter(([, v]) => v !== undefined)) as Record<string, string>;
const linksOf = (slot: any, kind: 'inputs' | 'outputs'): number[] => (kind === 'inputs' ? (slot.link != null ? [slot.link] : []) : [...(slot.links ?? [])]);

/** Stand-in slot → store index: same index and name first, then by name. */
function match(own: any[], stored: any[]) {
  const out = new Map<any, number>();
  const claimed = new Set<number>();
  own.forEach((slot, i) => { if (stored[i] && stored[i].name === slot?.name) { out.set(slot, i); claimed.add(i); } });
  own.forEach((slot) => {
    if (!slot || out.has(slot)) return;
    const k = stored.findIndex((s, j) => !claimed.has(j) && s?.name === slot.name);
    if (k >= 0) { out.set(slot, k); claimed.add(k); }
  });
  return out;
}

export function snapshotSlots(node: { inputs: any[]; outputs: any[] }, storeNode: WorkflowNode): SlotSnapshot {
  const take = (kind: 'inputs' | 'outputs') => {
    const stored = storeNode[kind];
    // A saved node without the list (compact or hand-written files) keeps
    // whatever the app makes of it; the host does not invent one.
    if (!Array.isArray(stored)) return null;
    const origins = new WeakMap<object, Origin>();
    const unsaved = new WeakSet<object>();
    const own = node[kind] ?? [];
    const matched = match(own, stored);
    for (const [slot, index] of matched) origins.set(slot, { index, fields: fieldsOf(slot), links: linksOf(slot, kind) });
    for (const slot of own) if (slot && !matched.has(slot) && slot.widget) unsaved.add(slot);
    return { origins, unsaved };
  };
  return { inputs: take('inputs'), outputs: take('outputs') };
}

/** JSON-safe copy of a slot the extension created. */
function sanitize(slot: any, kind: 'inputs' | 'outputs') {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(slot)) {
    if (key.startsWith('_') || typeof value === 'function' || key === 'link' || key === 'links') continue;
    try { out[key] = value === undefined ? undefined : JSON.parse(JSON.stringify(value)); } catch { /* not saved */ }
  }
  if (out.type === 0 || out.type == null) out.type = '*';
  return kind === 'inputs' ? { ...out, link: null } : { ...out, links: null };
}

/**
 * What the extension changed since the snapshot, or null. A slot an
 * extension moved without adding or removing one is not written. Slots are
 * compared with the store as well: a slot an extension added while the
 * node loaded is saved with the next write, as desktop saves it.
 */
export function planSlots(node: { inputs: any[]; outputs: any[] }, storeNode: WorkflowNode, snap: SlotSnapshot): SlotEdit | null {
  const edit: SlotEdit = { disconnect: [] };
  const plan = <S,>(kind: 'inputs' | 'outputs'): SlotPlan<S> | undefined => {
    const kindSnap = snap[kind];
    const stored = storeNode[kind] as any[] | undefined;
    if (!kindSnap || !Array.isArray(stored)) return undefined;
    const map = kindSnap.origins;
    const own = (node[kind] ?? []).filter((slot) => !kindSnap.unsaved.has(slot) && !(map.get(slot) == null && appExpanded(slot)));
    const claimed = new Set<number>();
    const from = own.map((slot) => {
      const k = slot ? map.get(slot)?.index : undefined;
      if (k == null || claimed.has(k) || k >= stored.length) return null;
      claimed.add(k);
      return k;
    });
    // An extension that rebuilt a slot object (`{...slot}`) keeps its origin by name.
    own.forEach((slot, j) => {
      if (from[j] != null || !slot) return;
      const k = stored.findIndex((s, i) => !claimed.has(i) && s?.name === slot.name && !own.some((o) => o !== slot && map.get(o)?.index === i));
      if (k >= 0) { from[j] = k; claimed.add(k); }
    });
    let changed = false;
    const slots = own.map((slot, j) => {
      const k = from[j];
      if (k == null) return sanitize(slot, kind);
      const origin = map.get(slot);
      const merged: Record<string, unknown> = { ...stored[k] };
      const now = fieldsOf(slot);
      for (const field of TRACKED) {
        const before = origin ? origin.fields[field] : json(stored[k][field]);
        if (now[field] === before) continue;
        changed = true;
        if (now[field] === undefined) delete merged[field];
        else merged[field] = JSON.parse(now[field]);
      }
      // Links the extension disconnected (disconnectInput/Output).
      const had = origin ? origin.links : linksOf(stored[k], kind);
      const has = new Set(linksOf(slot, kind));
      const storeLinks = new Set(linksOf(stored[k], kind));
      for (const id of had) if (!has.has(id) && storeLinks.has(id)) edit.disconnect.push(id);
      return merged;
    });
    // The app's own expanded slots stay, wherever the stand-in stands.
    stored.forEach((slot, k) => {
      if (claimed.has(k) || !appExpanded(slot)) return;
      claimed.add(k);
      from.push(k);
      slots.push({ ...slot });
    });
    // Kept slots stay in the store's order: the app and stock order a new
    // node's inputs differently, and neither order is an edit. A new slot
    // goes after the slot it follows on the stand-in.
    let prev = -1;
    const keyed = from.map((k, j) => {
      if (k != null) prev = k;
      return { k, j, key: k != null ? k : prev + 0.5 };
    }).sort((x, y) => x.key - y.key || x.j - y.j);
    const order = keyed.map((e) => e.j);
    const sortedFrom = order.map((j) => from[j]);
    changed ||= sortedFrom.length !== stored.length || sortedFrom.some((k, j) => k !== j);
    return changed ? { slots: order.map((j) => slots[j]) as S[], from: sortedFrom } : undefined;
  };
  edit.inputs = plan<WorkflowInput>('inputs');
  edit.outputs = plan<WorkflowOutput>('outputs');
  edit.disconnect = [...new Set(edit.disconnect)];
  return edit.inputs || edit.outputs || edit.disconnect.length ? edit : null;
}
