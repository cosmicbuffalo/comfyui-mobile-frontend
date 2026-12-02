/* eslint-disable @typescript-eslint/no-explicit-any */
// A node's right-click menu entries from its extensions, as stock collects
// them: node.getExtraMenuOptions(canvas, options) (entries pushed into
// `options`, or returned to go first) and each extension's
// getNodeMenuItems(node). Stock's own entries (colours, shapes, clone, ...)
// are the canvas's and are left out.

import { t } from '@/i18n';
import { touchDomHost } from './bridge';
import { app, invokeSync } from './runtime/app';
import { showToast } from './runtime/chrome';
import { requestNodeRedraw } from './runtime/redraw';
import { missingCount } from './runtime/tracking';
import type { LGraphNode } from './runtime/litegraph';

/** Whether the node or an extension may add entries (checked without building them). */
export function hasNodeMenu(node: LGraphNode): boolean {
  return typeof (node as any).getExtraMenuOptions === 'function'
    || (app.extensions as any[]).some((extension) => typeof extension?.getNodeMenuItems === 'function');
}

// Entries packs add to every node that only work on the desktop canvas: they
// add, replace or wire nodes, recolour or resize one, act on the canvas
// selection, or hand an image to a desktop-only editor. Matched on the label
// without markup or emoji; the second list matches the start of a label that
// ends in a shortcut or a count.
const CANVAS_ONLY = new Set([
  'Add GetNode', 'Add SetNode', 'Add PreviewAsTextNode', 'Add Get First', 'Add Get All Active', 'Add Bridge Set', 'Add Bridge Get',
  'Convert all outputs to Set/Get', 'Recreate node', 'Fix node (recreate)', 'Reload Node', 'Use VAE',
  'Share Output', 'Save As Component',
  'Open in SAM Detector', 'FL PhotoPea', 'Open in ComfyShop',
  'Queue Selected Output Nodes (rgthree)', 'Queue Group Output Nodes (rgthree)',
  'AusBoss color', 'Node Dimensions', 'Custom Title Color', 'Custom Background Color', 'Custom Title + Background Colors',
  'Deno: Fold Selected', 'Deno: Fold Selected Group',
  'Swap with...', 'Add link...', 'Add script...', 'Add input...', 'Update to Node Collector',
  'Convert to real links', 'Edit restrictions', 'Go to setter', 'Getters',
]);
const CANVAS_ONLY_START = ['Pixaroma Node Colors', 'Copy Node Colors', 'Paste Node Colors', 'Reset Node Colors', 'Add Pixaroma Group', 'Convert To Context', 'Swap Easy', 'Swap LoadImage', 'Swap InpaintNode'];
// Reroutes: their entries set how the node is drawn on the canvas.
const CANVAS_ONLY_TYPES = new Set(['Reroute (rgthree)', 'mxReroute']);

function labelOf(item: any): string {
  return String(item?.content ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/[^\x20-\x7E]/g, '').replace(/\s+/g, ' ').trim();
}

/** Without the canvas-only entries, and without a submenu they were all of. */
function offered(items: any[]): any[] {
  const out: any[] = [];
  for (const item of items) {
    if (item == null || typeof item !== 'object') { out.push(item); continue; }
    const label = labelOf(item);
    if (CANVAS_ONLY.has(label) || CANVAS_ONLY_START.some((start) => label.startsWith(start))) continue;
    if (Array.isArray(item.submenu?.options)) {
      const options = tidy(offered(item.submenu.options));
      if (!options.length) continue;
      out.push({ ...item, submenu: { ...item.submenu, options } });
      continue;
    }
    out.push(item);
  }
  return out;
}

/** Separators only between entries. */
function tidy(items: any[]): any[] {
  const out: any[] = [];
  for (const item of items) {
    if (item == null) { if (out.length && out[out.length - 1] != null) out.push(null); continue; }
    out.push(item);
  }
  while (out.length && out[out.length - 1] == null) out.pop();
  return out;
}

/**
 * An entry whose action reaches something mobile does not do (adding a node,
 * connecting links) says so instead of doing nothing; any other action is
 * written back and redrawn like a panel edit.
 */
function wrap(item: any, node: LGraphNode, itemKey: string): any {
  if (item == null || typeof item !== 'object') return item;
  const wrapped = { ...item };
  if (typeof item.callback === 'function') {
    wrapped.callback = function (this: unknown, ...args: unknown[]) {
      const before = missingCount();
      try {
        return item.callback.apply(this, args);
      } finally {
        if (missingCount() > before) showToast({ severity: 'warn', detail: t("This action isn't available on mobile.") });
        touchDomHost(itemKey);
        requestNodeRedraw(node);
      }
    };
  }
  if (item.submenu?.options) {
    wrapped.submenu = { ...item.submenu, options: item.submenu.options.map((sub: any) => wrap(sub, node, itemKey)) };
  }
  return wrapped;
}

export function nodeMenuItems(node: LGraphNode, itemKey: string): any[] {
  if (CANVAS_ONLY_TYPES.has(node.type)) return [];
  const options: any[] = [];
  let extra: unknown;
  try { extra = (node as any).getExtraMenuOptions?.(app.canvas, options); } catch (error) { console.error('[mobile extension host] getExtraMenuOptions failed', error); }
  const own = Array.isArray(extra) && extra.length ? [...extra, null, ...options] : options;
  const fromExtensions = (invokeSync('getNodeMenuItems', node) as unknown[]).flatMap((items) => (Array.isArray(items) ? items : []));
  return tidy(offered([...own, null, ...fromExtensions])).map((item) => wrap(item, node, itemKey));
}
