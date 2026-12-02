// 3.x stored its state under comfyui-mobile / comfy-mobile names. Everything
// below moves to the cueforge- names once, at boot, before a store hydrates.
// Import this first (main.tsx does); the IndexedDB openers await
// `legacyStorageMigrated` before they open their database.

/** Any key starting with the old name moves to the new name plus the rest. */
const LOCAL_STORAGE_PREFIXES: ReadonlyArray<readonly [from: string, to: string]> = [
  ['comfyui-mobile-locale', 'cueforge-locale'], // also :account:<id>
  ['comfy-mobile-undo:', 'cueforge-undo:'],
  ['mobile-mask-editor-settings', 'cueforge-mask-editor-settings'],
];

const INDEXED_DB_RENAMES: ReadonlyArray<readonly [from: string, to: string]> = [
  ['comfy-mobile-frontend', 'cueforge-frontend'],
  ['comfy-mobile-undo', 'cueforge-undo'],
  ['comfy-mobile-mask-history', 'cueforge-mask-history'],
  ['comfyui-mobile-model-thumbnails', 'cueforge-model-thumbnails'],
];

// A cache the app refetches: the old copy is dropped, not carried over.
const INDEXED_DB_DROPPED = ['comfyui-mobile-cache'];

function migrateLocalStorage(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key !== null) keys.push(key);
    }
    for (const key of keys) {
      const rule = LOCAL_STORAGE_PREFIXES.find(([from]) => key.startsWith(from));
      if (!rule) continue;
      const target = rule[1] + key.slice(rule[0].length);
      if (localStorage.getItem(target) === null) {
        const value = localStorage.getItem(key);
        if (value !== null) localStorage.setItem(target, value);
      }
      localStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable or full: the old values stay where they are.
  }
}

/**
 * The database if it already exists. `missing` is true only when it does not exist (the open went
 * through an upgrade, which is aborted so nothing is created); any other null is a database that could
 * not be read, whose records may still be there on a later boot.
 */
function openExisting(name: string): Promise<{ db: IDBDatabase | null; missing: boolean }> {
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(name);
    } catch {
      resolve({ db: null, missing: false });
      return;
    }
    let missing = false;
    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => resolve({ db: request.result, missing: false });
    request.onerror = () => resolve({ db: null, missing });
    request.onblocked = () => resolve({ db: null, missing: false });
  });
}

interface StoreDump {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  entries: Array<[IDBValidKey, unknown]>;
}

function dumpStore(db: IDBDatabase, name: string): Promise<StoreDump> {
  return new Promise((resolve, reject) => {
    const store = db.transaction(name, 'readonly').objectStore(name);
    const dump: StoreDump = {
      name,
      keyPath: store.keyPath,
      autoIncrement: store.autoIncrement,
      entries: [],
    };
    const cursor = store.openCursor();
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return resolve(dump);
      dump.entries.push([row.key, row.value]);
      row.continue();
    };
  });
}

/**
 * Resolves true once every record of `stores` is in the target, false when the copy was abandoned
 * before it wrote anything. A fresh target is filled inside the upgrade transaction, so a failure leaves
 * no half copy and the copy is ordered ahead of every app transaction on that database. An existing
 * target is written in a normal transaction: `overwrite` replaces its records, otherwise it only gets
 * the keys it lacks. That transaction is only created if, in the same tick, no other tab has finished
 * the copy and the app has not been released (it may already have written): ordering decides, not time.
 */
function writeDatabase(
  from: string,
  name: string,
  version: number,
  stores: StoreDump[],
  overwrite: boolean,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    let upgraded = false;
    request.onupgradeneeded = () => {
      upgraded = true;
      for (const { name: storeName, keyPath, autoIncrement, entries } of stores) {
        const store = request.result.createObjectStore(storeName, { keyPath, autoIncrement });
        for (const [key, value] of entries) {
          if (keyPath === null) store.put(value, key);
          else store.put(value);
        }
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (upgraded) {
        db.close();
        return resolve(true);
      }
      if (isMarkedMigrated(from) || released) {
        db.close();
        return resolve(false);
      }
      // Another tab may have released its app since the decision was made.
      const replace = overwrite && !isDiverged(from);
      try {
        const names = stores.map((store) => store.name);
        const tx = db.transaction(names, 'readwrite');
        tx.oncomplete = () => {
          db.close();
          resolve(true);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error ?? new Error(`${name} write aborted`));
        };
        for (const { name: storeName, keyPath, entries } of stores) {
          const store = tx.objectStore(storeName);
          for (const [key, value] of entries) {
            if (replace) {
              if (keyPath === null) store.put(value, key);
              else store.put(value);
              continue;
            }
            const lookup = store.getKey(key);
            lookup.onsuccess = () => {
              if (lookup.result !== undefined) return;
              if (keyPath === null) store.add(value, key);
              else store.add(value);
            };
          }
        }
      } catch (error) {
        db.close();
        reject(error);
      }
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(`${name} is blocked`));
  });
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

// The marker is the only proof that a copy landed in the target.
const MIGRATED_MARKER = 'cueforge-idb-migrated:';
// Set when the app may have written to the target without the copy landing; later copies only add.
const DIVERGED_MARKER = 'cueforge-idb-diverged:';

// Set once the app has been released by the timeout.
let released = false;
// Copies not finished yet; the ones still running at the release leave the app free to write.
const pending = new Set<string>();

function isMarkedMigrated(from: string): boolean {
  try {
    return localStorage.getItem(MIGRATED_MARKER + from) !== null;
  } catch {
    return false;
  }
}

function isDiverged(from: string): boolean {
  try {
    return localStorage.getItem(DIVERGED_MARKER + from) !== null;
  } catch {
    return false;
  }
}

function markDiverged(from: string): void {
  try {
    localStorage.setItem(DIVERGED_MARKER + from, '1');
  } catch {
    // Without the flag the marker cannot be written either, so the copy only adds.
  }
}

// Probes with the real marker key, so a quota that fits a short key cannot pass here and fail later.
function canWriteMarker(from: string): boolean {
  try {
    localStorage.setItem(MIGRATED_MARKER + from, '1');
    localStorage.removeItem(MIGRATED_MARKER + from);
    return true;
  } catch {
    return false;
  }
}

async function migrateDatabase(from: string, to: string): Promise<void> {
  // The copy is already in the target; the old name may still have a delete queued behind an open
  // connection, and opening it would queue behind that delete and never fire.
  if (isMarkedMigrated(from)) {
    void deleteDatabase(from);
    return;
  }
  pending.add(from);
  try {
    await copyDatabase(from, to);
  } finally {
    pending.delete(from);
  }
}

async function copyDatabase(from: string, to: string): Promise<void> {
  const { db: old, missing } = await openExisting(from);
  if (!old) {
    // The app starts on an empty target after this, so a later boot must not replace what it saves.
    if (!missing) markDiverged(from);
    return;
  }
  let stores: StoreDump[];
  try {
    stores = await Promise.all([...old.objectStoreNames].map((name) => dumpStore(old, name)));
  } catch {
    old.close();
    markDiverged(from);
    return;
  }
  old.close();
  // Another tab may have finished the copy meanwhile.
  if (isMarkedMigrated(from)) return void deleteDatabase(from);
  // Without a marker the old data is the real state and replaces the target's, unless an earlier boot
  // left the target to the app, or no marker can be written (a repeat on every boot would roll the
  // target back): then only missing keys are added.
  const overwrite = !isDiverged(from) && canWriteMarker(from);
  let committed: boolean;
  try {
    committed = await writeDatabase(from, to, old.version, stores, overwrite);
  } catch {
    markDiverged(from);
    return;
  }
  if (!committed) {
    if (!isMarkedMigrated(from)) markDiverged(from);
    return;
  }
  // The write was created ahead of any app write on the target, so it is marked even after the release.
  try {
    localStorage.setItem(MIGRATED_MARKER + from, '1');
    localStorage.removeItem(DIVERGED_MARKER + from);
  } catch {
    // Without the marker the next boot repeats the copy, so the old data must stay: a delete queued
    // behind a 3.4.4 tab's open connection would hold every later boot's open for the full timeout.
    return;
  }
  // Not awaited: a delete blocked by an open connection stays queued and must not hold anything up.
  void deleteDatabase(from);
}

// No step of the migration may hold persistence up longer than this (the app's hydration fallback).
const MIGRATION_TIMEOUT_MS = 8000;

async function migrateIndexedDb(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const migration = Promise.all([
    ...INDEXED_DB_RENAMES.map(([from, to]) => migrateDatabase(from, to).catch(() => undefined)),
    ...INDEXED_DB_DROPPED.map(deleteDatabase),
  ]);
  await Promise.race([
    migration,
    new Promise<void>((resolve) => setTimeout(() => {
      released = true;
      for (const from of pending) markDiverged(from);
      resolve();
    }, MIGRATION_TIMEOUT_MS)),
  ]);
}

migrateLocalStorage();

export const legacyStorageMigrated: Promise<void> = migrateIndexedDb();
