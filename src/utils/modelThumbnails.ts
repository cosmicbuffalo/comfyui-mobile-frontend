import { useEffect, useState, type RefObject } from 'react';
import type { FileItem } from '@/api/client';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { persistedWritesSuspended } from '@/utils/idbStorage';
import { legacyStorageMigrated } from '@/utils/legacyStorageMigration';

/**
 * Outputs-grid thumbnails for 3D files, rendered in this browser and kept in
 * IndexedDB, keyed by file id and the listing's cache token so a replaced file
 * renders again. Per-device by choice: a shared cache would need an upload
 * route (checked with mobile_auth.can_modify_file) and a server-side store.
 */

// Background renders download the whole model; skip anything larger.
const MAX_BACKGROUND_BYTES = 20 * 1024 * 1024;
// About a long scroll of Outputs; anything older renders again when it comes back on screen.
const MAX_STORED = 300;
const MAX_IN_MEMORY = 150;
const STORE = 'thumbnails';

type Thumbnail = { url: string; token: string };
type Stored = { blob: Blob; token: string; savedAt: number };

const thumbnails = new Map<string, Thumbnail>();
const listeners = new Map<string, Set<() => void>>();
/** Cards on screen; only their thumbnails are kept in memory past MAX_IN_MEMORY. */
const visible = new Set<string>();
/** The cache token of each file version that failed to render. */
const failed = new Map<string, string>();
const queue: FileItem[] = [];
let active = false;
let draining = false;
let database: Promise<IDBDatabase> | null = null;
let rendering: { id: string; controller: AbortController } | null = null;

function openDatabase(): Promise<IDBDatabase> {
  database ??= legacyStorageMigrated.then(() => new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cueforge-model-thumbnails', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      const db = request.result;
      // iOS drops connections under storage pressure or long backgrounding; reopen next time.
      db.onclose = () => { database = null; };
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }));
  return database;
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  try {
    const db = await openDatabase();
    return await new Promise((resolve, reject) => {
      const request = run(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    // A failed open or a dead handle must not stay cached for the session.
    database = null;
    throw error;
  }
}

const readStored = (id: string) => withStore<Stored | undefined>('readonly', store => store.get(id));
const writeStored = (id: string, value: Stored) => withStore<IDBValidKey>('readwrite', store => store.put(value, id));
const deleteStored = (id: string) => withStore<undefined>('readwrite', store => store.delete(id));

/** Drop the oldest stored thumbnails beyond MAX_STORED. */
async function pruneStored() {
  if (await withStore<number>('readonly', store => store.count()) <= MAX_STORED) return;
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite');
    const store = transaction.objectStore(STORE);
    const ages: Array<[IDBValidKey, number]> = [];
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (entry) {
        // Entries from before 3.4.0 have no savedAt and go first.
        ages.push([entry.primaryKey, (entry.value as Stored).savedAt ?? 0]);
        entry.continue();
        return;
      }
      ages.sort((a, b) => a[1] - b[1]).slice(0, ages.length - MAX_STORED).forEach(([key]) => store.delete(key));
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

function forget(id: string) {
  const thumbnail = thumbnails.get(id);
  if (!thumbnail) return;
  URL.revokeObjectURL(thumbnail.url);
  thumbnails.delete(id);
}

function remember(id: string, blob: Blob, token: string) {
  forget(id);
  thumbnails.set(id, { url: URL.createObjectURL(blob), token });
  listeners.get(id)?.forEach(listener => listener());
  // Map order is insertion order, so the first entries are the least recently loaded.
  // An evicted card shows its placeholder and reloads from storage when it scrolls back.
  for (const key of thumbnails.keys()) {
    if (thumbnails.size <= MAX_IN_MEMORY) break;
    if (visible.has(key)) continue;
    forget(key);
    listeners.get(key)?.forEach(listener => listener());
  }
}

/** Deleted files take their thumbnails with them. */
export function forgetModelThumbnails(ids: string[]) {
  for (const id of ids) {
    dequeue(id);
    if (rendering?.id === id) rendering.controller.abort();
    forget(id);
    failed.delete(id);
    void deleteStored(id).catch(() => {});
  }
}

/** Renders of the previous account's files must not outlive an account switch. */
export async function clearModelThumbnails(): Promise<void> {
  try {
    await withStore<undefined>('readwrite', store => store.clear());
  } catch {
    // Unavailable/private-mode IndexedDB: nothing was stored.
  }
}

/** The cached thumbnail URL, unless the file has changed since it was rendered. */
function currentUrl(file: Pick<FileItem, 'id' | 'cacheToken'>): string | null {
  const thumbnail = thumbnails.get(file.id);
  return thumbnail && file.cacheToken && thumbnail.token === file.cacheToken ? thumbnail.url : null;
}

export function hasModelThumbnail(file: Pick<FileItem, 'id' | 'cacheToken'>): boolean {
  return currentUrl(file) !== null;
}

/** Only a file whose identity is known can be cached: without it a replaced file would keep the old picture. */
export function saveModelThumbnail(file: Pick<FileItem, 'id' | 'cacheToken'>, blob: Blob) {
  const token = file.cacheToken;
  if (!token) return;
  remember(file.id, blob, token);
  if (persistedWritesSuspended()) return;
  // Private browsing can refuse IndexedDB; the thumbnail still lasts the session.
  void writeStored(file.id, { blob, token, savedAt: Date.now() }).then(pruneStored).catch(() => {});
}

/** Background renders need WebGL frames, which a hidden page doesn't get. */
function whenPageVisible(): Promise<void> {
  return new Promise(resolve => {
    if (!document.hidden) return resolve();
    const onChange = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', onChange);
      resolve();
    };
    document.addEventListener('visibilitychange', onChange);
  });
}

/** Background rendering only runs while the Outputs panel is on screen. */
export function setModelThumbnailsActive(next: boolean) {
  active = next && !useGenerationSettingsStore.getState().lowResourceMode;
  if (!active) rendering?.controller.abort();
  if (active) void drain();
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (active && !useGenerationSettingsStore.getState().lowResourceMode && queue.length > 0) {
      await whenPageVisible();
      if (!active) break;
      const file = queue.shift();
      if (!file) break;
      if (hasModelThumbnail(file) || failed.get(file.id) === file.cacheToken) continue;
      const controller = new AbortController();
      rendering = { id: file.id, controller };
      // A hidden page stops drawing, so the render would time out and count as
      // a failure. Stop it and render the file again once the page is back.
      const onHidden = () => {
        if (!document.hidden) return;
        controller.abort();
        queue.unshift(file);
      };
      document.addEventListener('visibilitychange', onHidden);
      try {
        const { renderModelThumbnail } = await import('@/components/ThreeView/renderModelThumbnail');
        if (controller.signal.aborted) continue;
        const blob = await renderModelThumbnail(file.fullUrl!, file.name, 20000, controller.signal);
        if (!controller.signal.aborted) saveModelThumbnail(file, blob);
      } catch {
        // Unreadable or too slow: don't retry this version for the rest of the session.
        if (!controller.signal.aborted) failed.set(file.id, file.cacheToken!);
      } finally {
        document.removeEventListener('visibilitychange', onHidden);
        rendering = null;
      }
    }
  } finally {
    draining = false;
  }
}

function dequeue(id: string) {
  const index = queue.findIndex(entry => entry.id === id);
  if (index >= 0) queue.splice(index, 1);
}

function canRenderInBackground(file: FileItem): boolean {
  return Boolean(file.fullUrl && file.cacheToken) && typeof file.size === 'number' && file.size <= MAX_BACKGROUND_BYTES;
}

/**
 * Thumbnail URL for a 3D file's card, or null while none exists. While `target`
 * is on screen a stored one is loaded, and a missing one is queued for
 * background rendering.
 */
export function useModelThumbnail(file: FileItem, target: RefObject<Element | null>): string | null {
  const lowResourceMode = useGenerationSettingsStore(s => s.lowResourceMode);
  const [, setVersion] = useState(0);
  const isModel = file.type === 'model';
  useEffect(() => {
    if (!isModel || lowResourceMode || !target.current) return;
    const { id } = file;
    const listener = () => setVersion(version => version + 1);
    const fileListeners = listeners.get(id) ?? new Set();
    fileListeners.add(listener);
    listeners.set(id, fileListeners);
    let cancelled = false;
    const show = async () => {
      if (!thumbnails.has(id)) {
        const stored = await readStored(id).catch(() => undefined);
        if (cancelled || !visible.has(id)) return;
        if (stored && !thumbnails.has(id)) remember(id, stored.blob, stored.token);
      }
      if (hasModelThumbnail(file) || !canRenderInBackground(file) || failed.get(id) === file.cacheToken) return;
      if (queue.some(queued => queued.id === id)) return;
      queue.push(file);
      void drain();
    };
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        visible.add(id);
        void show();
      } else {
        visible.delete(id);
        dequeue(id);
        if (rendering?.id === id) rendering.controller.abort();
      }
    });
    observer.observe(target.current);
    return () => {
      cancelled = true;
      observer.disconnect();
      visible.delete(id);
      dequeue(id);
      if (rendering?.id === id) rendering.controller.abort();
      fileListeners.delete(listener);
      if (fileListeners.size === 0 && listeners.get(id) === fileListeners) listeners.delete(id);
    };
  }, [file, isModel, lowResourceMode, target]);
  return isModel && !lowResourceMode ? currentUrl(file) : null;
}
