import type { PersistStorage, StateStorage, StorageValue } from 'zustand/middleware';
import { legacyStorageMigrated } from '@/utils/legacyStorageMigration';

/**
 * A zustand `StateStorage` backed by IndexedDB, used for the workflow store —
 * whose persisted payload (every open session's workflow + layout + node
 * outputs) can exceed localStorage's ~5 MB quota.
 *
 * Behavior:
 * - Writes are throttled and coalesced (the store updates on every keystroke /
 *   progress tick), then flushed on pagehide so a refresh keeps the latest state.
 * - On first read it migrates any existing localStorage value into IndexedDB,
 *   so upgrading users don't lose their open workflows.
 * - When IndexedDB is unavailable (jsdom/tests, very old browsers) it falls back
 *   to synchronous localStorage, preserving the previous behavior exactly.
 */

const DB_NAME = 'cueforge-frontend';
const STORE_NAME = 'zustand';
const WRITE_DEBOUNCE_MS = 250;

const idbAvailable = typeof indexedDB !== 'undefined';

let dbPromise: Promise<IDBDatabase> | null = null;

function getDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    const opened: Promise<IDBDatabase> = legacyStorageMigrated.then(() => new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // The browser can force-close an established connection — storage
        // pressure on iOS Safari, a version upgrade from another tab. The
        // handle stays truthy but every transaction on it throws, so a cached
        // dead one would fail persistence for the rest of the session. Drop
        // it and let the next call open fresh. The identity check keeps a
        // late close event from discarding a newer connection.
        db.onclose = () => {
          if (dbPromise === opened) dbPromise = null;
        };
        db.onversionchange = () => {
          db.close();
          if (dbPromise === opened) dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        if (dbPromise === opened) dbPromise = null;
        reject(request.error);
      };
    }));
    dbPromise = opened;
  }
  return dbPromise;
}

async function idbRequest<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest,
  reopenOnDeadHandle = true,
): Promise<T> {
  const handle = getDb();
  const db = await handle;
  let tx: IDBTransaction;
  try {
    tx = db.transaction(STORE_NAME, mode);
  } catch (error) {
    // A force-closed connection throws InvalidStateError here before any
    // close event has had a chance to clear the cache. Reopen once; a second
    // failure is a real one.
    if (dbPromise === handle) dbPromise = null;
    if (reopenOnDeadHandle) return idbRequest(mode, run, false);
    throw error;
  }
  return new Promise<T>((resolve, reject) => {
    const request = run(tx.objectStore(STORE_NAME));
    tx.oncomplete = () => resolve(request.result as T);
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? request.error);
    request.onerror = () => reject(request.error);
  });
}

const idbGet = (key: string) =>
  idbRequest<string | undefined>('readonly', (store) => store.get(key)).then(
    (value) => value ?? null,
  );
// `live` is checked inside the transaction callback, the last synchronous point
// before the put is queued, so a clear that ran while this write was awaiting
// the connection always wins. A skipped write rejects like a failed one.
// Puts past that check and not yet settled, by key. Another tab's clear can
// be queued ahead of one of them (see `suspendPersistedWrites`).
const queuedPuts = new Map<string, number>();
const idbSet = (key: string, value: string, live: () => boolean) => {
  let queued = false;
  return idbRequest<IDBValidKey>('readwrite', (store) => {
    if (!live()) throw new Error(`Dropped a write to ${key} superseded by a clear`);
    const request = store.put(value, key);
    queued = true;
    queuedPuts.set(key, (queuedPuts.get(key) ?? 0) + 1);
    return request;
  }).then(() => undefined).finally(() => {
    if (!queued) return;
    const left = (queuedPuts.get(key) ?? 1) - 1;
    if (left > 0) queuedPuts.set(key, left);
    else queuedPuts.delete(key);
  });
};
const idbDel = (key: string) =>
  idbRequest<undefined>('readwrite', (store) => store.delete(key)).then(() => undefined);

// A separate recovery key must win over an older IndexedDB record after a
// reload. Keep legacy migration distinct so it cannot overwrite newer state.
const recoveryKey = (name: string) => `${name}:idb-recovery`;

// Bumped for a key by every `clearPersistedStoreKeys`. A write that started
// under an older generation is dropped rather than committed after the clear —
// otherwise a flush already past its timer could restore the previous
// account's state into the store that was just emptied.
const generations = new Map<string, number>();
const generationOf = (name: string) => generations.get(name) ?? 0;

// Set for the rest of the page's life once its in-memory stores stop belonging
// to the account the browser now holds (see `suspendPersistedWrites`).
let writesSuspended = false;

function writeIsLive(name: string): () => boolean {
  const generation = generationOf(name);
  return () => !writesSuspended && generationOf(name) === generation;
}

async function writePersisted(
  name: string,
  value: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const live = writeIsLive(name);
  const previousRecovery = lsGet(recoveryKey(name));
  try {
    await idbSet(name, value, live);
  } catch {
    if (live() && isCurrent()) localStorage.setItem(recoveryKey(name), value);
    return;
  }
  try {
    // An older in-flight write must not remove a newer recovery copy.
    if (localStorage.getItem(recoveryKey(name)) === previousRecovery) {
      localStorage.removeItem(recoveryKey(name));
    }
  } catch {
    // IndexedDB already committed this value.
  }
}

// --- Debounced, coalesced writes -------------------------------------------
const pending = new Map<string, string>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

// The object-based throttled storage's queues, shared by every instance
// `createThrottledPersistStorage` returns and keyed by store name — exactly
// like `pending`/`timers` above. Module-level on purpose: an earlier design
// gave each instance its own maps and registered a clear-callback per call in
// a set nothing ever removed from, so tests and HMR accumulated closures (and
// pagehide listeners) without bound. Shared maps need no registry at all.
const throttledPending = new Map<string, unknown>();
const throttledTimers = new Map<string, ReturnType<typeof setTimeout>>();

function flushThrottledKey(name: string): void {
  const timer = throttledTimers.get(name);
  if (timer) clearTimeout(timer);
  throttledTimers.delete(name);
  const value = throttledPending.get(name);
  if (value === undefined) return;
  try {
    // Write directly (not via idbStorage's string debounce) so a pagehide flush
    // issues the IndexedDB transaction immediately rather than re-queuing it.
    void writePersisted(name, JSON.stringify(value), () => throttledPending.get(name) === value)
      .then(() => { if (throttledPending.get(name) === value) throttledPending.delete(name); })
      .catch((error) => console.warn('Unable to save workflow; retaining pending changes:', error));
  } catch (error) {
    console.warn('Unable to serialize workflow; retaining pending changes:', error);
  }
}

function flushKey(key: string): void {
  const value = pending.get(key);
  const timer = timers.get(key);
  if (timer) clearTimeout(timer);
  timers.delete(key);
  if (value === undefined) return;
  void writePersisted(key, value, () => pending.get(key) === value)
    .then(() => { if (pending.get(key) === value) pending.delete(key); })
    .catch((error) => console.warn('Unable to save browser state; retaining pending changes:', error));
}

function scheduleWrite(key: string, value: string): void {
  if (writesSuspended) return;
  pending.set(key, value);
  if (timers.has(key)) return;
  timers.set(key, setTimeout(() => flushKey(key), WRITE_DEBOUNCE_MS));
}

function flushAll(): void {
  for (const key of [...pending.keys()]) flushKey(key);
  for (const key of [...throttledPending.keys()]) flushThrottledKey(key);
}

if (idbAvailable && typeof window !== 'undefined') {
  // Flush before the page goes away so a refresh/close keeps the latest state.
  window.addEventListener('pagehide', flushAll);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushAll();
  });
}

const lsGet = (name: string): string | null => {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
};

// Read the persisted string from IndexedDB, migrating a legacy localStorage value
// on first read. Shared by the string-based `idbStorage` and the object-based
// throttled storage below.
async function readPersisted(name: string): Promise<string | null> {
  const recovery = lsGet(recoveryKey(name));
  if (recovery != null) {
    await writePersisted(name, recovery).catch(() => {});
    return recovery;
  }
  const stored = await idbGet(name).catch(() => null);
  if (stored != null) return stored;
  // One-time migration from the previous localStorage backend.
  const legacy = lsGet(name);
  if (legacy != null) {
    // Only drop the legacy localStorage copy once the IndexedDB write is
    // confirmed — otherwise a blocked/failed idb write (e.g. Safari private
    // mode) would delete the only persisted copy and lose state.
    let migrated = false;
    await idbSet(name, legacy, writeIsLive(name)).then(() => { migrated = true; }).catch(() => {});
    if (migrated) {
      try {
        localStorage.removeItem(name);
      } catch {
        /* ignore */
      }
    }
    return legacy;
  }
  return null;
}

export const idbStorage: StateStorage = idbAvailable
  ? {
      getItem: async (name) => {
        // Return an unflushed pending write so reads stay consistent.
        const queued = pending.get(name);
        if (queued !== undefined) return queued;
        return readPersisted(name);
      },
      setItem: (name, value) => {
        scheduleWrite(name, value);
      },
      removeItem: async (name) => {
        pending.delete(name);
        const timer = timers.get(name);
        if (timer) clearTimeout(timer);
        timers.delete(name);
        try {
          localStorage.removeItem(name);
          localStorage.removeItem(recoveryKey(name));
        } catch { /* unavailable */ }
        await idbDel(name).catch(() => {});
      },
    }
  : {
      // Synchronous localStorage fallback (preserves prior behavior + tests).
      getItem: (name) => lsGet(name),
      setItem: (name, value) => {
        if (writesSuspended) return;
        try {
          localStorage.setItem(name, value);
        } catch {
          /* ignore quota errors */
        }
      },
      removeItem: (name) => {
        try {
          localStorage.removeItem(name);
        } catch {
          /* ignore */
        }
      },
    };

/**
 * Remove account-scoped Zustand payloads from both persistence backends.
 *
 * A normal `removeItem` is not enough during an account switch: the workflow
 * store has its own debounced object queue, and its pagehide handler could
 * otherwise write the previous user's state back while the page reloads.
 * Cancelling every pending writer before deleting the durable value keeps the
 * clear atomic from the caller's point of view.
 */
export async function clearPersistedStoreKeys(names: readonly string[]): Promise<boolean> {
  const nameSet = new Set(names);
  let localCleared = true;

  for (const name of nameSet) {
    generations.set(name, generationOf(name) + 1);
    pending.delete(name);
    const timer = timers.get(name);
    if (timer) clearTimeout(timer);
    timers.delete(name);
    throttledPending.delete(name);
    const throttledTimer = throttledTimers.get(name);
    if (throttledTimer) clearTimeout(throttledTimer);
    throttledTimers.delete(name);
    try {
      localStorage.removeItem(name);
      // The recovery sibling has to go with it. `writePersisted` leaves one
      // behind whenever an IndexedDB write fails — the documented iOS Safari
      // case — and `readPersisted` PREFERS it over the store on the next boot.
      // Clearing the store without it meant an account switch reloaded into
      // the previous account's sessions and queue, and because the switch
      // marker had already moved on, nothing cleared it again. Both
      // `removeItem` paths below delete the pair; so must this.
      localStorage.removeItem(recoveryKey(name));
    } catch {
      localCleared = false;
    }
  }

  if (idbAvailable) {
    const deleted = await Promise.allSettled([...nameSet].map((name) => idbDel(name)));
    return localCleared && deleted.every((result) => result.status === 'fulfilled');
  }
  return localCleared;
}

/**
 * Stop this page from persisting anything through this module, for good.
 *
 * Used when the page's in-memory stores no longer belong to the account the
 * browser holds: during an account switch (stores hydrated for the previous
 * account keep calling `set` until the reload), and when another tab has
 * switched accounts underneath this one. Every queued write is dropped and
 * any write already in flight is refused at its transaction. Only a reload,
 * which rebuilds the stores from the new account's storage, undoes it.
 */
export function suspendPersistedWrites(): void {
  writesSuspended = true;
  // A put already queued can land after another tab's clear, which was queued
  // before this tab heard of it, and put the previous account's state back.
  // A delete queued now runs after that put: transactions on one store run in
  // the order they were created.
  if (idbAvailable) for (const key of queuedPuts.keys()) void idbDel(key).catch(() => {});
  for (const timer of timers.values()) clearTimeout(timer);
  for (const timer of throttledTimers.values()) clearTimeout(timer);
  timers.clear();
  throttledTimers.clear();
  pending.clear();
  throttledPending.clear();
}

/** True once `suspendPersistedWrites` has run on this page. */
export function persistedWritesSuspended(): boolean {
  return writesSuspended;
}

const SERIALIZE_DEBOUNCE_MS = 250;

/**
 * An object-based zustand `PersistStorage` that defers JSON serialization to a
 * coalescing window. zustand's default `createJSONStorage` `JSON.stringify`s the
 * whole partialized state synchronously on *every* `set`. For the workflow store
 * — whose payload grows with every open session (each a full workflow + layout +
 * node outputs) — that means re-serializing all open tabs on every keystroke and
 * every background progress tick, which shows up as input lag with several tabs
 * open. Here `setItem` only stashes the latest object; the stringify + IndexedDB
 * write run at most once per 250 ms window (and on pagehide). Continuous updates
 * cannot postpone a save indefinitely. Reads return the
 * not-yet-serialized pending object so they stay consistent.
 *
 * Falls back to eager localStorage serialization when IndexedDB is unavailable
 * (jsdom/tests, old browsers), matching `createJSONStorage(idbStorage)` exactly.
 */
export function createThrottledPersistStorage<S>(): PersistStorage<S> {
  if (!idbAvailable) {
    return {
      getItem: (name) => {
        const raw = lsGet(name);
        return raw == null ? null : (JSON.parse(raw) as StorageValue<S>);
      },
      setItem: (name, value) => {
        if (writesSuspended) return;
        try {
          localStorage.setItem(name, JSON.stringify(value));
        } catch {
          /* ignore quota errors */
        }
      },
      removeItem: (name) => {
        try {
          localStorage.removeItem(name);
        } catch {
          /* ignore */
        }
      },
    };
  }

  // State lives in the module-level `throttledPending`/`throttledTimers`
  // maps, keyed by store name and shared with the pagehide flush and with
  // `clearPersistedStoreKeys` (account reconciliation must be able to cancel
  // a queued pagehide write before durable state is deleted, or that final
  // flush can resurrect the value being cleared). Instances therefore hold no
  // state of their own: creating one repeatedly — tests, HMR — registers
  // nothing and leaks nothing.
  return {
    getItem: async (name) => {
      // A not-yet-serialized pending value is the freshest state.
      const pendingObj = throttledPending.get(name);
      if (pendingObj !== undefined) return pendingObj as StorageValue<S>;
      const raw = await readPersisted(name);
      if (raw == null) return null;
      try {
        return JSON.parse(raw) as StorageValue<S>;
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      if (writesSuspended) return;
      throttledPending.set(name, value);
      if (throttledTimers.has(name)) return;
      throttledTimers.set(name, setTimeout(() => flushThrottledKey(name), SERIALIZE_DEBOUNCE_MS));
    },
    removeItem: (name) => {
      throttledPending.delete(name);
      const timer = throttledTimers.get(name);
      if (timer) clearTimeout(timer);
      throttledTimers.delete(name);
      try {
        localStorage.removeItem(name);
        localStorage.removeItem(recoveryKey(name));
      } catch { /* unavailable */ }
      void idbDel(name).catch(() => {});
    },
  };
}
