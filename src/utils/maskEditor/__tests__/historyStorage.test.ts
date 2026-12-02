// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@/utils/legacyStorageMigration', () => ({ legacyStorageMigrated: Promise.resolve() }));

const history = {
  lineage: 'lineage', savedKey: 'key', sessionId: null, width: 1, height: 1, entries: [], index: 0,
};

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it('reports not stored when IndexedDB is absent', async () => {
  vi.stubGlobal('indexedDB', undefined);
  vi.resetModules();
  const { persistMaskHistory } = await import('../historyStorage');
  expect(await persistMaskHistory(history)).toBe(false);
});

/** A database whose put succeeds as a request but whose transaction aborts. */
function stubIndexedDb(outcome: 'complete' | 'abort') {
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => {
      const tx: Record<string, unknown> = {
        error: new Error('quota'),
        objectStore: () => ({
          put: () => {
            const request: Record<string, unknown> = { result: 'current' };
            queueMicrotask(() => {
              (request.onsuccess as (() => void) | undefined)?.();
              queueMicrotask(() => (tx[outcome === 'complete' ? 'oncomplete' : 'onabort'] as () => void)?.());
            });
            return request;
          },
        }),
      };
      return tx;
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request: Record<string, unknown> = { result: db };
      queueMicrotask(() => (request.onsuccess as () => void)());
      return request;
    },
  });
}

it('reports stored only after the transaction commits', async () => {
  stubIndexedDb('complete');
  vi.resetModules();
  const { persistMaskHistory } = await import('../historyStorage');
  expect(await persistMaskHistory(history)).toBe(true);
});

it('reports not stored when the transaction aborts after the request succeeded', async () => {
  stubIndexedDb('abort');
  vi.resetModules();
  const { persistMaskHistory } = await import('../historyStorage');
  expect(await persistMaskHistory(history)).toBe(false);
});
