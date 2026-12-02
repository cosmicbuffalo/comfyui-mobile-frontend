import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/utils/legacyStorageMigration', () => ({ legacyStorageMigrated: Promise.resolve() }));

/** IndexedDB stand-in that records every put. */
let puts: unknown[] = [];
function request<T>(result: T) {
  const req = { result, onsuccess: null as (() => void) | null, onerror: null };
  queueMicrotask(() => req.onsuccess?.());
  return req;
}
const fakeIndexedDb = {
  open: () => {
    const db = {
      transaction: () => {
        const tx = { oncomplete: null as (() => void) | null, onerror: null, onabort: null, objectStore: () => store };
        queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
        return tx;
      },
    };
    const store = {
      put: (value: unknown) => { puts.push(value); return request(undefined); },
      delete: () => request(undefined),
      get: () => request(undefined),
      count: () => request(0),
    };
    const req = { result: db, onsuccess: null as (() => void) | null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  },
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

beforeEach(() => {
  vi.resetModules();
  puts = [];
  vi.stubGlobal('indexedDB', fakeIndexedDb);
});
afterEach(() => vi.unstubAllGlobals());

it('writes undo snapshots, painted mask history and model thumbnails until writes are suspended, then nothing', async () => {
  const { suspendPersistedWrites } = await import('@/utils/idbStorage');
  const { writeUndoHistory, flushUndoHistory } = await import('@/utils/undoHistoryStorage');
  const { persistMaskHistory } = await import('@/utils/maskEditor/historyStorage');
  const { saveModelThumbnail } = await import('@/utils/modelThumbnails');
  URL.createObjectURL = () => 'blob:thumb';
  URL.revokeObjectURL = () => {};
  const writeAll = async () => {
    writeUndoHistory({ index: { version: 1, sessions: {} }, newBodies: new Map([['s1', { a: 1 }]]), removedIds: [] });
    flushUndoHistory();
    await persistMaskHistory({ lineage: 'l', savedKey: 'k', sessionId: 's', width: 1, height: 1, index: 0, entries: [] });
    saveModelThumbnail({ id: 'output/a.glb', cacheToken: 't' }, new Blob(['x']));
    await settle();
  };

  await writeAll();
  expect(puts.length).toBeGreaterThan(0);

  puts = [];
  suspendPersistedWrites();
  await writeAll();
  expect(puts).toEqual([]);
});
