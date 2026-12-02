import type { ImageRef } from '@/utils/maskEditor/clipspace';
import type { HistoryEntry } from './maskCanvasEngine';

/**
 * Undo history that outlives one opening of the mask editor.
 *
 * Without this, closing the editor throws the history away, so a mask or paint
 * stroke committed in an earlier session can only be removed by erasing it by
 * hand -- there is nothing to undo back into.
 *
 * The rule is: **history is retained when an edit is SAVED, and only then.**
 * Closing without saving already discards the edit itself, so keeping its
 * history would let Undo re-apply strokes the user had just abandoned. Cancel
 * means cancel.
 *
 * ## Identity across saves
 *
 * Every save writes a new `clipspace-painted-masked-<timestamp>.png`, so the
 * file the node points at is a different one each time -- the ref alone cannot
 * identify "this image" across openings. Each save therefore records that its
 * output continues the lineage the session started from, which chains
 * arbitrarily many saves back to the original image.
 *
 * A lineage also belongs to one node (its item key). Two LoadImage nodes that
 * point at the same file are separate edits: keyed by the file alone they
 * shared one undo history, so undoing in one node stepped back through the
 * other's strokes.
 *
 * ## Memory
 *
 * An entry is two full-resolution ImageData buffers. The engine keeps up to 20
 * for small images and scales that count down against a raw-byte budget, with a
 * two-state minimum for very large images. Retaining more than one lineage at a
 * time would still multiply that on a phone, so opening a different image drops
 * the previous lineage's history.
 */

interface RetainedHistory {
  lineage: string;
  width: number;
  height: number;
  entries: HistoryEntry[];
  index: number;
}

let retained: RetainedHistory | null = null;

/**
 * Maps a saved file back to the lineage it belongs to. Small (two short
 * strings per save) and bounded below, so it can outlive the retained buffers.
 */
const lineageBySuccessor = new Map<string, string>();
const MAX_TRACKED_SUCCESSORS = 64;

export function maskRefKey(ref: ImageRef): string {
  return `${ref.type || 'input'}:${ref.subfolder || ''}/${ref.filename}`;
}

/** One node's view of one file: the identity a lineage starts from. */
export function maskHistoryKey(itemKey: string, ref: ImageRef): string {
  return `${itemKey}|${maskRefKey(ref)}`;
}

/** The lineage a node's opening ref belongs to: its own key unless a save claimed it. */
export function lineageForRef(ref: ImageRef, itemKey: string): string {
  const key = maskHistoryKey(itemKey, ref);
  return lineageBySuccessor.get(key) ?? key;
}

/**
 * Read the retained history for a lineage without consuming it.
 *
 * Deliberately non-destructive: opening and then closing without saving must
 * leave the previous save's history intact for the next opening.
 */
export function peekMaskHistory(
  lineage: string,
  width: number,
  height: number,
): { entries: HistoryEntry[]; index: number } | null {
  if (!retained || retained.lineage !== lineage) return null;
  // A different-sized image cannot share history: putImageData would throw, and
  // the entries describe a canvas that no longer exists.
  if (retained.width !== width || retained.height !== height) return null;
  return { entries: retained.entries, index: retained.index };
}

/**
 * Register that a file belongs to a lineage, without storing any buffers.
 *
 * Used when history is rehydrated from storage after a reload: the in-memory
 * map is empty then, so the file the node points at has to be re-attached to
 * its lineage or the next save would start a new one.
 */
export function registerLineage(ref: ImageRef, itemKey: string, lineage: string): void {
  const key = maskHistoryKey(itemKey, ref);
  if (key !== lineage) lineageBySuccessor.set(key, lineage);
}

/** Record a saved edit's history, and adopt its output file into the lineage. */
export function retainMaskHistory(options: {
  lineage: string;
  /** The node that saved; its next opening of `savedRef` continues the lineage. */
  itemKey: string;
  savedRef: ImageRef;
  width: number;
  height: number;
  entries: HistoryEntry[];
  index: number;
}): void {
  const { lineage, itemKey, savedRef, width, height, entries, index } = options;
  retained = { lineage, width, height, entries, index };

  const key = maskHistoryKey(itemKey, savedRef);
  if (key !== lineage) {
    lineageBySuccessor.set(key, lineage);
    // Oldest-first eviction; the map only exists to chain recent saves.
    while (lineageBySuccessor.size > MAX_TRACKED_SUCCESSORS) {
      const oldest = lineageBySuccessor.keys().next().value;
      if (oldest === undefined) break;
      lineageBySuccessor.delete(oldest);
    }
  }
}

/**
 * Drop the retained ImageData buffers, keeping the (tiny) lineage chain intact.
 *
 * Called when the editor closes: the full-resolution buffers are only worth
 * keeping around while a reopen could reuse them instantly, and that window
 * has passed once the modal is gone. `lineageBySuccessor` must survive this —
 * it is what lets a later reopen of the saved file still resolve back to the
 * same lineage, via `loadPersistedMaskHistory`'s `savedKey` fallback, with
 * nothing left in memory to peek at.
 */
export function releaseMaskHistoryBuffers(): void {
  retained = null;
}

/** Test seam: resets everything, including the lineage chain. */
export function clearMaskHistory(): void {
  retained = null;
  lineageBySuccessor.clear();
}
