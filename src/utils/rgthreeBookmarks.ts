/**
 * rgthree's Bookmark node: a node placed anywhere in a workflow with a shortcut
 * key that takes the view to it. The key handling is a port of the pack's
 * `services/key_events_services.ts` (which keys count as held, how a shortcut
 * string is read) and `bookmark.ts` (when a bookmark answers).
 */
import type { Workflow } from '@/api/types';

export const RGTHREE_BOOKMARK_TYPE = 'Bookmark (rgthree)';

export interface RgthreeBookmark {
  itemKey: string;
  shortcut: string;
}

/** Every bookmark node in the workflow, the root graph's first. */
export function collectRgthreeBookmarks(workflow: Workflow | null): RgthreeBookmark[] {
  if (!workflow) return [];
  const scopes = [workflow.nodes ?? [], ...(workflow.definitions?.subgraphs ?? []).map((subgraph) => subgraph.nodes ?? [])];
  const bookmarks: RgthreeBookmark[] = [];
  for (const nodes of scopes) {
    for (const node of nodes) {
      if (node.type !== RGTHREE_BOOKMARK_TYPE || !node.itemKey) continue;
      const shortcut = Array.isArray(node.widgets_values) ? node.widgets_values[0] : undefined;
      if (typeof shortcut === 'string' && shortcut.trim()) bookmarks.push({ itemKey: node.itemKey, shortcut });
    }
  }
  return bookmarks;
}

/** `s` is S, `shift + c` is SHIFT and C, and a real plus is written `+ + p`. */
export function keysFromShortcut(shortcut: string): string[] {
  const encoded = shortcut.replace(/\s/g, '').replace(/^\+/, '__PLUS__').replace(/\+\+/, '+__PLUS__');
  return encoded.split('+').map((key) => key.replace('__PLUS__', '+').toLocaleUpperCase());
}

/** Which keys are held right now, fed every keydown and keyup. */
export class HeldKeys {
  private readonly down = new Set<string>();
  private readonly downWithShift = new Set<string>();
  private readonly isMac = /^MAC/i.test(navigator.platform ?? '');

  /** Returns true for a key that just went down (not one already held). */
  handle(event: KeyboardEvent): boolean {
    const key = event.key.toLocaleUpperCase();
    if (event.type === 'keydown') {
      if (this.down.has(key)) return false;
      this.down.add(key);
      // Released together with Shift: the keyup may name another character.
      if (event.shiftKey && key !== 'SHIFT') this.downWithShift.add(key);
      return true;
    }
    if (!this.down.has(key)) return false;
    // macOS sends no keyup for keys released while Command is held.
    if (key === 'META' && this.isMac) this.clear();
    else this.down.delete(key);
    if (key === 'SHIFT') {
      for (const held of this.downWithShift) this.down.delete(held);
      this.downWithShift.clear();
    }
    return false;
  }

  clear(): void {
    this.down.clear();
    this.downWithShift.clear();
  }

  /** Only the shortcut's keys are held, or those and Shift (`$` needs it). */
  onlyHeld(shortcut: string): boolean {
    const keys = keysFromShortcut(shortcut);
    if (!keys.every((key) => this.down.has(key))) return false;
    if (keys.length === this.down.size) return true;
    return !keys.includes('SHIFT') && keys.length === this.down.size - 1 && this.down.has('SHIFT');
  }
}
