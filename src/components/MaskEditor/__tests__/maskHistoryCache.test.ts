import { beforeEach, describe, expect, it } from 'vitest';
import type { ImageRef } from '@/utils/maskEditor/clipspace';
import type { HistoryEntry } from '../maskCanvasEngine';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { formatImageWidgetValue } from '@/utils/maskEditor/clipspace';
import { resolveLoadImagePreview } from '@/utils/loadImagePreview';
import {
  clearMaskHistory,
  lineageForRef,
  maskHistoryKey,
  maskRefKey,
  peekMaskHistory,
  releaseMaskHistoryBuffers,
  retainMaskHistory,
} from '../maskHistoryCache';

/** Entries are opaque to the cache, so a marker object is enough. */
function entries(...tags: string[]): HistoryEntry[] {
  return tags.map((tag) => ({ mask: tag, paint: tag } as unknown as HistoryEntry));
}

/** The node editing the image; a lineage belongs to one node. */
const NODE = 'node:12';

const original: ImageRef = { filename: 'photo.png', subfolder: '', type: 'input' };
const firstSave: ImageRef = {
  filename: 'clipspace-painted-masked-1.png', subfolder: 'clipspace', type: 'input',
};
const secondSave: ImageRef = {
  filename: 'clipspace-painted-masked-2.png', subfolder: 'clipspace', type: 'input',
};

beforeEach(() => clearMaskHistory());

describe('lineageForRef', () => {
  it('is the ref itself until a save claims it', () => {
    expect(lineageForRef(original, NODE)).toBe(maskHistoryKey(NODE, original));
  });

  it('follows a save to the file it produced', () => {
    // Each save writes a new timestamped file, so without this the next opening
    // would look like a different image entirely.
    retainMaskHistory({
      itemKey: NODE,
      lineage: maskHistoryKey(NODE, original), savedRef: firstSave,
      width: 10, height: 10, entries: entries('a'), index: 0,
    });
    expect(lineageForRef(firstSave, NODE)).toBe(maskHistoryKey(NODE, original));
  });

  it('chains across repeated saves back to the original', () => {
    const root = maskHistoryKey(NODE, original);
    retainMaskHistory({
      itemKey: NODE,
      lineage: root, savedRef: firstSave, width: 10, height: 10, entries: entries('a'), index: 0,
    });
    retainMaskHistory({
      itemKey: NODE,
      lineage: lineageForRef(firstSave, NODE), savedRef: secondSave,
      width: 10, height: 10, entries: entries('a', 'b'), index: 1,
    });
    expect(lineageForRef(secondSave, NODE)).toBe(root);
  });

  it('keeps two nodes editing the same file apart', () => {
    // Two LoadImage nodes on one file are separate edits with separate undo.
    retainMaskHistory({
      itemKey: NODE,
      lineage: lineageForRef(original, NODE), savedRef: firstSave,
      width: 10, height: 10, entries: entries('a'), index: 0,
    });
    expect(lineageForRef(original, 'node:13')).not.toBe(lineageForRef(original, NODE));
    expect(peekMaskHistory(lineageForRef(original, 'node:13'), 10, 10)).toBeNull();
    // Nor does the other node pick up this node's saved file's chain.
    expect(lineageForRef(firstSave, 'node:13')).not.toBe(lineageForRef(firstSave, NODE));
  });

  it('keeps unrelated images apart', () => {
    const other: ImageRef = { filename: 'other.png', subfolder: '', type: 'input' };
    expect(lineageForRef(other, NODE)).not.toBe(lineageForRef(original, NODE));
  });

  it('distinguishes the same filename in different folders', () => {
    expect(maskRefKey({ filename: 'a.png', subfolder: 'x', type: 'input' }))
      .not.toBe(maskRefKey({ filename: 'a.png', subfolder: 'y', type: 'input' }));
  });
});

describe('peekMaskHistory', () => {
  const root = maskHistoryKey(NODE, original);

  function retain(index = 1) {
    retainMaskHistory({
      itemKey: NODE,
      lineage: root, savedRef: firstSave,
      width: 100, height: 50, entries: entries('base', 'painted'), index,
    });
  }

  it('returns the retained history for the same lineage', () => {
    retain();
    const found = peekMaskHistory(root, 100, 50);
    expect(found?.entries).toHaveLength(2);
    expect(found?.index).toBe(1);
  });

  it('is reachable through the file the save produced', () => {
    // This is the whole point: reopening the node loads the SAVED file, not the
    // original, and must still find the history.
    retain();
    expect(peekMaskHistory(lineageForRef(firstSave, NODE), 100, 50)).not.toBeNull();
  });

  it('does not consume the history', () => {
    // Opening and closing without saving must leave the last save's history
    // intact for the opening after that.
    retain();
    expect(peekMaskHistory(root, 100, 50)).not.toBeNull();
    expect(peekMaskHistory(root, 100, 50)).not.toBeNull();
  });

  it('refuses a different lineage', () => {
    retain();
    expect(peekMaskHistory('input:/other.png', 100, 50)).toBeNull();
  });

  it('refuses a size mismatch', () => {
    // putImageData would throw, and the entries describe a canvas that is gone.
    retain();
    expect(peekMaskHistory(root, 100, 51)).toBeNull();
    expect(peekMaskHistory(root, 99, 50)).toBeNull();
  });

  it('drops the previous lineage when another image is retained', () => {
    // Only one lineage is held at a time; entries are full-resolution buffers.
    retain();
    retainMaskHistory({
      itemKey: NODE,
      lineage: 'input:/other.png', savedRef: secondSave,
      width: 100, height: 50, entries: entries('x'), index: 0,
    });
    expect(peekMaskHistory(root, 100, 50)).toBeNull();
    expect(peekMaskHistory('input:/other.png', 100, 50)).not.toBeNull();
  });
});

describe('releaseMaskHistoryBuffers', () => {
  it('drops the retained buffers but keeps the lineage chain', () => {
    const root = maskHistoryKey(NODE, original);
    retainMaskHistory({
      itemKey: NODE,
      lineage: root, savedRef: firstSave,
      width: 100, height: 50, entries: entries('base', 'painted'), index: 1,
    });
    releaseMaskHistoryBuffers();
    // The heavy buffers are gone...
    expect(peekMaskHistory(root, 100, 50)).toBeNull();
    // ...but a later save can still find its way back to the original lineage,
    // which is what lets a reload's persisted-history lookup resolve by file.
    expect(lineageForRef(firstSave, NODE)).toBe(root);
  });
});


/**
 * The full production chain, which is where this actually broke.
 *
 * Save writes a ref with a bare filename; the widget stores it as a path
 * (`clipspace/x.png`, annotated only for a non-input root); reopening parses
 * that widget value back into a ref. Every module in that loop was
 * individually correct, but the parse once kept " [input]" glued to the
 * filename, so the reopened ref was a different string from the one the save
 * had recorded and the history was never found.
 */
describe('save -> widget value -> reopen lineage (regression)', () => {
  const NODE_TYPES = {
    LoadImage: { input: { required: { image: [['photo.png'], { image_upload: true }] } }, output: ['IMAGE', 'MASK'] },
  } as unknown as NodeTypes;

  function refFromWidgetValue(value: string): ImageRef {
    const node = {
      id: 1, type: 'LoadImage', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0,
      inputs: [], outputs: [], properties: {}, widgets_values: [value, 'image'],
    } as unknown as WorkflowNode;
    const workflow = { nodes: [node], links: [], groups: [] } as unknown as Workflow;
    const preview = resolveLoadImagePreview(workflow, NODE_TYPES, node)!;
    return { filename: preview.filename, subfolder: preview.subfolder, type: preview.type };
  }

  beforeEach(() => clearMaskHistory());

  it('finds the history after a save, through the widget value', () => {
    const opened = refFromWidgetValue('photo.png');
    const lineage = lineageForRef(opened, NODE);

    const saved: ImageRef = {
      filename: 'clipspace-painted-masked-42.png', subfolder: 'clipspace', type: 'input',
    };
    retainMaskHistory({
      itemKey: NODE,
      lineage, savedRef: saved, width: 64, height: 64, entries: entries('base', 'edit'), index: 1,
    });

    // What the node's widget now holds, and what the next opening parses.
    const widgetValue = formatImageWidgetValue(saved);
    expect(widgetValue).toBe('clipspace/clipspace-painted-masked-42.png');

    const reopened = refFromWidgetValue(widgetValue);
    expect(lineageForRef(reopened, NODE)).toBe(lineage);
    expect(peekMaskHistory(lineageForRef(reopened, NODE), 64, 64)?.entries).toHaveLength(2);
  });

  it('still finds the history through an annotated value', () => {
    const lineage = lineageForRef(refFromWidgetValue('photo.png'), NODE);
    const saved: ImageRef = {
      filename: 'clipspace-painted-masked-43.png', subfolder: 'clipspace', type: 'input',
    };
    retainMaskHistory({
      itemKey: NODE,
      lineage, savedRef: saved, width: 64, height: 64, entries: entries('base', 'edit'), index: 1,
    });

    // The shape earlier saves wrote, which workflows still carry.
    const reopened = refFromWidgetValue('clipspace/clipspace-painted-masked-43.png [input]');
    expect(lineageForRef(reopened, NODE)).toBe(lineage);
  });

  it('survives a second save on top of the first', () => {
    const lineage = lineageForRef(refFromWidgetValue('photo.png'), NODE);
    const first: ImageRef = {
      filename: 'clipspace-painted-masked-1.png', subfolder: 'clipspace', type: 'input',
    };
    retainMaskHistory({
      itemKey: NODE,
      lineage, savedRef: first, width: 64, height: 64, entries: entries('a', 'b'), index: 1,
    });

    const reopened = refFromWidgetValue(formatImageWidgetValue(first));
    const second: ImageRef = {
      filename: 'clipspace-painted-masked-2.png', subfolder: 'clipspace', type: 'input',
    };
    retainMaskHistory({
      itemKey: NODE,
      lineage: lineageForRef(reopened, NODE), savedRef: second,
      width: 64, height: 64, entries: entries('a', 'b', 'c'), index: 2,
    });

    const again = refFromWidgetValue(formatImageWidgetValue(second));
    expect(lineageForRef(again, NODE)).toBe(lineage);
    expect(peekMaskHistory(lineageForRef(again, NODE), 64, 64)?.entries).toHaveLength(3);
  });
});
