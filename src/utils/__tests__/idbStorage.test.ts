import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/legacyStorageMigration', () => ({ legacyStorageMigrated: Promise.resolve() }));

// Drive request success and transaction completion separately. A successful put
// can still be rolled back; this ordering was also reproduced in Chromium.
function installIndexedDb(abortWrite: boolean) {
  const records = new Map<string, string>();
  const aborted = vi.fn();
  const committed = vi.fn();

  const database = {
    transaction: () => {
      const transaction = {
        error: new DOMException('Injected transaction abort', 'AbortError'),
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore: () => ({
          get: (key: string) => {
            const request = {
              result: records.get(key),
              onsuccess: null as (() => void) | null,
            };
            queueMicrotask(() => {
              request.onsuccess?.();
              queueMicrotask(() => transaction.oncomplete?.());
            });
            return request;
          },
          put: (value: string, key: string) => {
            const request = { result: key, onsuccess: null as (() => void) | null };
            queueMicrotask(() => {
              request.onsuccess?.();
              queueMicrotask(() => {
                if (abortWrite) {
                  aborted();
                  transaction.onabort?.();
                } else {
                  records.set(key, value);
                  committed();
                  transaction.oncomplete?.();
                }
              });
            });
            return request;
          },
          delete: (key: string) => {
            queueMicrotask(() => {
              if (abortWrite) {
                transaction.onabort?.();
              } else {
                records.delete(key);
                transaction.oncomplete?.();
              }
            });
            return {};
          },
        }),
      };
      return transaction;
    },
  };

  vi.stubGlobal('indexedDB', {
    open: () => {
      const request = { result: database, onsuccess: null as (() => void) | null };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    },
  });
  return { records, aborted, committed, setAbortWrite: (value: boolean) => { abortWrite = value; } };
}

describe('workflow storage migration', () => {
  const key = 'workflow-storage';
  const saved = { state: { prompt: 'The only saved copy' }, version: 0 };

  beforeEach(() => {
    vi.resetModules();
    localStorage.setItem(key, JSON.stringify(saved));
    // These tests only read/migrate. Avoid accumulating module-level unload
    // listeners when importing a fresh storage instance for each case.
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
  });

  afterEach(() => {
    localStorage.removeItem(key);
    localStorage.removeItem(`${key}:idb-recovery`);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('moves the legacy copy to IndexedDB when the transaction commits', async () => {
    const db = installIndexedDb(false);
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage();

    expect(await storage.getItem(key)).toEqual(saved);
    expect(db.committed).toHaveBeenCalledOnce();
    expect(localStorage.getItem(key)).toBeNull();
    expect(JSON.parse(db.records.get(key)!)).toEqual(saved);
    expect(await storage.getItem(key)).toEqual(saved);
  });

  it('reports an aborted account clear until the stored record is actually deleted', async () => {
    const db = installIndexedDb(true);
    db.records.set(key, JSON.stringify(saved));
    const { clearPersistedStoreKeys } = await import('../idbStorage');
    await expect(clearPersistedStoreKeys([key])).resolves.toBe(false);
    expect(db.records.get(key)).toBe(JSON.stringify(saved));
    db.setAbortWrite(false);
    await expect(clearPersistedStoreKeys([key])).resolves.toBe(true);
    expect(db.records.has(key)).toBe(false);
  });

  it('retains the legacy copy when a successful put is rolled back', async () => {
    const db = installIndexedDb(true);
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage();

    expect(await storage.getItem(key)).toEqual(saved);
    expect(db.aborted).toHaveBeenCalledOnce();
    expect(db.records.has(key)).toBe(false);
    expect(localStorage.getItem(key)).toBe(JSON.stringify(saved));
    expect(await storage.getItem(key)).toEqual(saved);
  });

  it('saves during continuous progress updates without waiting for a quiet gap', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb(false);
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage<{ progress: number }>();

    for (let progress = 0; progress < 10; progress += 1) {
      storage.setItem(key, { state: { progress }, version: 0 });
      await vi.advanceTimersByTimeAsync(100);
    }

    expect(db.committed.mock.calls.length).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(250);
    expect(JSON.parse(db.records.get(key)!).state.progress).toBe(9);
  });

  it('recovers a failed write ahead of an older IndexedDB copy after reload', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb(true);
    db.records.set(key, JSON.stringify(saved));
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const fresh = { state: { prompt: 'New edit' }, version: 0 };
    createThrottledPersistStorage().setItem(key, fresh);
    await vi.advanceTimersByTimeAsync(250);

    db.setAbortWrite(false);
    vi.resetModules();
    const reloaded = await import('../idbStorage');
    expect(await reloaded.createThrottledPersistStorage().getItem(key)).toEqual(fresh);
    expect(JSON.parse(db.records.get(key)!)).toEqual(fresh);
    expect(localStorage.getItem(`${key}:idb-recovery`)).toBeNull();
  });

  it('retires a recovery copy when a newer value commits successfully', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb(true);
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage<{ prompt: string }>();
    storage.setItem(key, saved);
    await vi.advanceTimersByTimeAsync(250);
    db.setAbortWrite(false);
    const fresh = { state: { prompt: 'Newer edit' }, version: 0 };
    storage.setItem(key, fresh);
    await vi.advanceTimersByTimeAsync(250);

    expect(localStorage.getItem(`${key}:idb-recovery`)).toBeNull();
    expect(await storage.getItem(key)).toEqual(fresh);
  });

  it('retains pending edits when both storage backends reject the write', async () => {
    vi.useFakeTimers();
    installIndexedDb(true);
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage();
    // Spied at both levels: jsdom hands out a proxied Storage instance whose
    // instance-level spy can land in the store as data instead of shadowing
    // the method (the module then parks its recovery copy successfully and
    // nothing ever warns), while a runtime serving its own webstorage global
    // ignores the jsdom prototype. One of the two catches the module's call
    // everywhere.
    const refuse = () => {
      throw new DOMException('No storage space', 'QuotaExceededError');
    };
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
    vi.spyOn(localStorage, 'setItem').mockImplementation(refuse);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    storage.setItem(key, saved);
    await vi.advanceTimersByTimeAsync(250);

    expect(await storage.getItem(key)).toEqual(saved);
    expect(warning).toHaveBeenCalled();
  });

  // A connection the browser force-closed (storage pressure, an upgrade in
  // another tab) stays truthy but throws on every transaction. The cached
  // handle must be dropped — via the close event when one fires, or on the
  // synchronous throw when none did — or persistence is dead for the session.
  function installClosableIndexedDb() {
    const records = new Map<string, string>();
    const databases: Array<{
      dead: boolean;
      onclose: (() => void) | null;
      onversionchange: (() => void) | null;
    }> = [];
    const makeDatabase = () => {
      const database = {
        dead: false,
        onclose: null as (() => void) | null,
        onversionchange: null as (() => void) | null,
        transaction: () => {
          if (database.dead) {
            throw new DOMException('The database connection is closing.', 'InvalidStateError');
          }
          const transaction = {
            error: null,
            oncomplete: null as (() => void) | null,
            onabort: null as (() => void) | null,
            onerror: null as (() => void) | null,
            objectStore: () => ({
              get: (k: string) => {
                const request = { result: records.get(k), onsuccess: null as (() => void) | null };
                queueMicrotask(() => {
                  request.onsuccess?.();
                  queueMicrotask(() => transaction.oncomplete?.());
                });
                return request;
              },
              put: (value: string, k: string) => {
                const request = { result: k, onsuccess: null as (() => void) | null };
                queueMicrotask(() => {
                  records.set(k, value);
                  request.onsuccess?.();
                  queueMicrotask(() => transaction.oncomplete?.());
                });
                return request;
              },
            }),
          };
          return transaction;
        },
      };
      databases.push(database);
      return database;
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = { result: makeDatabase(), onsuccess: null as (() => void) | null };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
    });
    return { records, databases };
  }

  it('reopens after a force-closed connection that never reported closing', async () => {
    vi.useFakeTimers();
    const { records, databases } = installClosableIndexedDb();
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage<{ prompt: string }>();
    storage.setItem(key, saved);
    await vi.advanceTimersByTimeAsync(250);
    expect(JSON.parse(records.get(key)!)).toEqual(saved);
    expect(databases).toHaveLength(1);

    databases[0].dead = true;
    const fresh = { state: { prompt: 'After the connection died' }, version: 0 };
    storage.setItem(key, fresh);
    await vi.advanceTimersByTimeAsync(250);

    expect(databases).toHaveLength(2);
    expect(JSON.parse(records.get(key)!)).toEqual(fresh);
    expect(localStorage.getItem(`${key}:idb-recovery`)).toBeNull();
  });

  it('drops the cached handle when the connection announces its close', async () => {
    vi.useFakeTimers();
    const { records, databases } = installClosableIndexedDb();
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage<{ prompt: string }>();
    storage.setItem(key, saved);
    await vi.advanceTimersByTimeAsync(250);
    expect(databases).toHaveLength(1);

    databases[0].dead = true;
    databases[0].onclose?.();
    const fresh = { state: { prompt: 'After the close event' }, version: 0 };
    storage.setItem(key, fresh);
    await vi.advanceTimersByTimeAsync(250);

    expect(databases).toHaveLength(2);
    expect(JSON.parse(records.get(key)!)).toEqual(fresh);
  });

  it('saves a recovery copy when IndexedDB exists but opening it is denied', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = {
          error: new DOMException('Database access denied', 'SecurityError'),
          onerror: null as (() => void) | null,
        };
        queueMicrotask(() => request.onerror?.());
        return request;
      },
    });
    const { createThrottledPersistStorage } = await import('../idbStorage');
    const storage = createThrottledPersistStorage();
    const fresh = { state: { prompt: 'Edit while IndexedDB is unavailable' }, version: 0 };
    storage.setItem(key, fresh);
    await vi.advanceTimersByTimeAsync(250);

    expect(JSON.parse(localStorage.getItem(`${key}:idb-recovery`)!)).toEqual(fresh);
    expect(await storage.getItem(key)).toEqual(fresh);
  });
});

/**
 * The throttled storage's queues are module-level, keyed by store name, and
 * shared by every instance `createThrottledPersistStorage` returns. An earlier
 * design gave each instance private maps plus a clear-callback registered in a
 * set nothing ever removed from — so tests and HMR piled up closures and
 * pagehide listeners without bound. Instances must now register nothing.
 */
describe('throttled storage instances', () => {
  const key = 'workflow-storage';

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('registers no per-instance listeners, however many instances are created', async () => {
    installIndexedDb(false);
    const windowListeners = vi.spyOn(window, 'addEventListener');
    const documentListeners = vi.spyOn(document, 'addEventListener');
    const { createThrottledPersistStorage } = await import('../idbStorage');

    const afterImport =
      windowListeners.mock.calls.length + documentListeners.mock.calls.length;
    for (let i = 0; i < 30; i += 1) createThrottledPersistStorage();
    const afterInstances =
      windowListeners.mock.calls.length + documentListeners.mock.calls.length;

    expect(afterInstances).toBe(afterImport);
  });

  it('shares the pending queue across instances and clears it for all of them', async () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
    const db = installIndexedDb(false);
    const idb = await import('../idbStorage');
    const first = idb.createThrottledPersistStorage<{ prompt: string }>();
    const second = idb.createThrottledPersistStorage<{ prompt: string }>();

    const value = { state: { prompt: 'queued' }, version: 0 };
    first.setItem(key, value);
    // Same queue: the not-yet-flushed value is visible through any instance.
    expect(await second.getItem(key)).toEqual(value);

    // An account switch clears every instance's pending write in one call —
    // there is no per-instance registry left to forget one in.
    await idb.clearPersistedStoreKeys([key]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(db.records.has(key)).toBe(false);
    expect(await first.getItem(key)).toBeNull();
    expect(await second.getItem(key)).toBeNull();
  });

  it('clears the recovery copy too, so a switch cannot reload the old account', async () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
    installIndexedDb(false);
    const idb = await import('../idbStorage');

    // What one failed IndexedDB write leaves behind (the iOS Safari case).
    // readPersisted PREFERS this over the store, so leaving it in place meant
    // the next account booted into the previous one's sessions and queue --
    // and the switch marker had already moved on, so nothing cleared it again.
    localStorage.setItem(`${key}:idb-recovery`, JSON.stringify({
      state: { prompt: 'previous account' }, version: 0,
    }));

    await idb.clearPersistedStoreKeys([key]);

    expect(localStorage.getItem(`${key}:idb-recovery`)).toBeNull();
    const storage = idb.createThrottledPersistStorage<{ prompt: string }>();
    expect(await storage.getItem(key)).toBeNull();
  });

  it('still flushes a pending write after the debounce window', async () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
    const db = installIndexedDb(false);
    const idb = await import('../idbStorage');
    const storage = idb.createThrottledPersistStorage<{ prompt: string }>();

    const value = { state: { prompt: 'flushed' }, version: 0 };
    storage.setItem(key, value);
    await vi.advanceTimersByTimeAsync(300);

    expect(JSON.parse(db.records.get(key)!)).toEqual(value);
  });
});

/**
 * A flush that is already past its timer when an account switch clears the
 * store must not commit afterwards: it would put the previous account's
 * workflow back into the store the switch just emptied.
 */
describe('a clear racing an in-flight write', () => {
  const key = 'workflow-storage';

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // The connection opens only when the test says so, so the write is parked
  // awaiting it while the clear runs. Requests apply when their transaction
  // completes, a put two microtasks after it is queued and a delete one after.
  function installSlowOpeningIndexedDb() {
    const records = new Map<string, string>();
    const transaction = () => {
      const tx = {
        error: null,
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore: () => ({
          put: (value: string, k: string) => {
            const request = { result: k, onsuccess: null as (() => void) | null };
            queueMicrotask(() => queueMicrotask(() => {
              records.set(k, value);
              tx.oncomplete?.();
            }));
            return request;
          },
          delete: (k: string) => {
            const request = { result: undefined, onsuccess: null as (() => void) | null };
            queueMicrotask(() => {
              records.delete(k);
              tx.oncomplete?.();
            });
            return request;
          },
        }),
      };
      return tx;
    };
    let open: () => void = () => {};
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = { result: { transaction }, onsuccess: null as (() => void) | null };
        open = () => request.onsuccess?.();
        return request;
      },
    });
    return { records, open: () => open() };
  }

  it('drops a write that started before the clear', async () => {
    vi.useFakeTimers();
    const db = installSlowOpeningIndexedDb();
    const idb = await import('../idbStorage');
    const storage = idb.createThrottledPersistStorage<{ prompt: string }>();
    storage.setItem(key, { state: { prompt: 'previous account' }, version: 0 });
    // The timer fires and the write starts, waiting on the connection.
    await vi.advanceTimersByTimeAsync(250);

    const cleared = idb.clearPersistedStoreKeys([key]);
    db.open();
    await cleared;
    await vi.advanceTimersByTimeAsync(0);

    expect(db.records.has(key)).toBe(false);
    expect(localStorage.getItem(`${key}:idb-recovery`)).toBeNull();
  });

  it('still saves a write that starts after the clear', async () => {
    vi.useFakeTimers();
    const db = installSlowOpeningIndexedDb();
    const idb = await import('../idbStorage');
    const storage = idb.createThrottledPersistStorage<{ prompt: string }>();
    const cleared = idb.clearPersistedStoreKeys([key]);
    await vi.advanceTimersByTimeAsync(0);
    db.open();
    await cleared;

    const next = { state: { prompt: 'next account' }, version: 0 };
    storage.setItem(key, next);
    await vi.advanceTimersByTimeAsync(250);

    expect(JSON.parse(db.records.get(key)!)).toEqual(next);
  });
});

describe('another tab switching accounts while a write is in flight', () => {
  const key = 'workflow-storage';

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
    vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // Readwrite transactions on one store run in the order they were created,
  // across connections and tabs: each request here waits for the ones queued
  // before it, and a put commits only when the test releases it.
  function installOrderedIndexedDb() {
    const records = new Map<string, string>();
    let queue: Promise<void> = Promise.resolve();
    const releases: Array<() => void> = [];
    const transaction = () => {
      const tx = {
        error: null,
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore: () => ({
          put: (value: string, k: string) => {
            queue = queue.then(() => new Promise<void>((release) => releases.push(release))).then(() => {
              records.set(k, value);
              tx.oncomplete?.();
            });
            return { result: k };
          },
          delete: (k: string) => {
            queue = queue.then(() => {
              records.delete(k);
              tx.oncomplete?.();
            });
            return { result: undefined };
          },
        }),
      };
      return tx;
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = { result: { transaction }, onsuccess: null as (() => void) | null };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
    });
    return {
      records,
      // Another tab's clear: queued behind whatever this tab already queued.
      otherTabDeletes: (k: string) => { queue = queue.then(() => { records.delete(k); }); },
      releasePuts: () => { while (releases.length) releases.shift()!(); },
      pendingPuts: () => releases.length,
    };
  }

  it('deletes the key again behind a write that was already queued when it suspends', async () => {
    vi.useFakeTimers();
    const db = installOrderedIndexedDb();
    const idb = await import('../idbStorage');
    const storage = idb.createThrottledPersistStorage<{ prompt: string }>();
    storage.setItem(key, { state: { prompt: 'previous account' }, version: 0 });
    // The other tab's clear is queued first; this tab has not heard of it yet,
    // so its flush passes the liveness check and queues a put behind it.
    db.otherTabDeletes(key);
    await vi.advanceTimersByTimeAsync(250);
    expect(db.pendingPuts()).toBe(1);
    // Then the announcement arrives.
    idb.suspendPersistedWrites();
    await vi.advanceTimersByTimeAsync(0);
    db.releasePuts();
    await vi.advanceTimersByTimeAsync(0);

    expect(db.records.has(key)).toBe(false);
  });
});
