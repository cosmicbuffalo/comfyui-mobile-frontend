import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

async function boot() {
  vi.resetModules();
  return import('@/utils/legacyStorageMigration');
}

describe('legacyStorageMigration', () => {
  beforeEach(() => localStorage.clear());

  it('moves a 3.x key and its account-scoped variants to the cueforge names', async () => {
    localStorage.setItem('comfyui-mobile-locale', 'ja');
    localStorage.setItem('comfyui-mobile-locale:account:u1', 'ko');
    localStorage.setItem('comfy-mobile-undo:index', '{"version":1}');
    localStorage.setItem('comfy-mobile-undo:s-1', '{}');
    localStorage.setItem('mobile-mask-editor-settings', '{"maskOpacity":0.5}');
    await boot();
    expect(localStorage.getItem('cueforge-mask-editor-settings')).toBe('{"maskOpacity":0.5}');
    expect(localStorage.getItem('mobile-mask-editor-settings')).toBeNull();
    expect(localStorage.getItem('cueforge-locale')).toBe('ja');
    expect(localStorage.getItem('cueforge-locale:account:u1')).toBe('ko');
    expect(localStorage.getItem('cueforge-undo:index')).toBe('{"version":1}');
    expect(localStorage.getItem('cueforge-undo:s-1')).toBe('{}');
    for (const old of ['comfyui-mobile-locale', 'comfyui-mobile-locale:account:u1',
      'comfy-mobile-undo:index', 'comfy-mobile-undo:s-1']) {
      expect(localStorage.getItem(old)).toBeNull();
    }
  });

  it('does nothing on a second run', async () => {
    localStorage.setItem('comfyui-mobile-locale', 'ja');
    await boot();
    localStorage.setItem('cueforge-locale', 'en');
    await boot();
    expect(localStorage.getItem('cueforge-locale')).toBe('en');
    expect(localStorage.getItem('comfyui-mobile-locale')).toBeNull();
  });

  it('does not overwrite a key that already has the new name', async () => {
    localStorage.setItem('cueforge-locale', 'ko');
    localStorage.setItem('comfyui-mobile-locale', 'ja');
    await boot();
    expect(localStorage.getItem('cueforge-locale')).toBe('ko');
    expect(localStorage.getItem('comfyui-mobile-locale')).toBeNull();
  });

  it('leaves the client id, which 4.0.0 reads under its 3.x name, alone', async () => {
    localStorage.setItem('comfyui-mobile-client-id', 'mobile-abc');
    await boot();
    expect(localStorage.getItem('comfyui-mobile-client-id')).toBe('mobile-abc');
  });
});

const legacyDb = 'comfy-mobile-undo';
const targetDb = 'cueforge-undo';
type Records = Map<string, unknown>;
type Database = Map<string, Records>;

function request<T>(result: T) {
  return {
    result,
    error: new DOMException('Injected failure', 'AbortError'),
    onsuccess: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onblocked: null as (() => void) | null,
  };
}

// Which object owns `setItem` depends on the runtime: jsdom keeps it on
// Storage.prototype, where a spy on the instance never takes, while newer Node
// versions hand the test a storage whose own method is the one called.
function mockSetItem(implementation: (key: string, value: string) => void) {
  const spies = [
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(implementation),
    vi.spyOn(localStorage, 'setItem').mockImplementation(implementation),
  ];
  return { mockRestore: () => spies.forEach((spy) => spy.mockRestore()) };
}

function installIndexedDb() {
  const databases = new Map<string, Database>();
  const connections = new Map<string, number>();
  const blockedDeletes = new Set<string>();
  const stalledOpens = new Set<string>();
  const abortedWrites = new Set<string>();
  const failedOpens = new Set<string>();
  const failedReads = new Set<string>();
  const heldOpens = new Map<string, Promise<void>>();
  const heldWrites = new Map<string, Promise<void>>();

  function objectStore(records: Records, owner: string) {
    return {
      keyPath: null,
      autoIncrement: false,
      openCursor: () => {
        const entries = records.entries();
        const cursor = request<{ key: string; value: unknown; continue: () => void } | null>(null);
        if (failedReads.has(owner)) {
          queueMicrotask(() => cursor.onerror?.());
          return cursor;
        }
        const next = () => queueMicrotask(() => {
          const row = entries.next();
          cursor.result = row.done ? null : { key: row.value[0], value: row.value[1], continue: next };
          cursor.onsuccess?.();
        });
        next();
        return cursor;
      },
      getKey: (key: string) => {
        const lookup = request(records.has(key) ? key : undefined);
        queueMicrotask(() => lookup.onsuccess?.());
        return lookup;
      },
      add: (value: unknown, key: string) => {
        if (records.has(key)) throw new Error(`Duplicate key ${key}`);
        records.set(key, value);
        return request(key);
      },
      put: (value: unknown, key: string) => records.set(key, value),
    };
  }

  const open = vi.fn((name: string) => {
    let aborted = false;
    let stores = new Map<string, Records>();
    const db = {
      version: 1,
      get objectStoreNames() {
        return Object.assign([...stores.keys()], { contains: (key: string) => stores.has(key) });
      },
      close: () => connections.set(name, (connections.get(name) ?? 1) - 1),
      createObjectStore: (key: string) => {
        const rows: Records = new Map();
        stores.set(key, rows);
        return objectStore(rows, name);
      },
      transaction: (names: string | string[], mode: IDBTransactionMode) => {
        const pending: Database = new Map();
        for (const key of typeof names === 'string' ? [names] : names) {
          const rows = stores.get(key);
          if (!rows) throw new DOMException('Missing store', 'NotFoundError');
          pending.set(key, mode === 'readwrite' ? new Map(rows) : rows);
        }
        let cancelled = false;
        const tx = {
          error: new DOMException('Injected write failure', 'AbortError'),
          onabort: null as (() => void) | null,
          oncomplete: null as (() => void) | null,
          abort: () => { cancelled = true; },
          objectStore: (key: string) => objectStore(pending.get(key)!, name),
        };
        if (mode === 'readwrite') {
          const commit = () => {
            if (cancelled || abortedWrites.has(name)) {
              tx.onabort?.();
            } else {
              for (const [key, rows] of pending) stores.set(key, rows);
              tx.oncomplete?.();
            }
          };
          const hold = heldWrites.get(name);
          if (hold) void hold.then(commit);
          else setTimeout(commit, 0);
        }
        return tx;
      },
    };
    const opened = {
      ...request(db),
      transaction: { abort: () => { aborted = true; } },
      onupgradeneeded: null as (() => void) | null,
    };
    const settle = () => {
      // An open behind a blocked delete receives no events while it is queued.
      if (blockedDeletes.has(name) || stalledOpens.has(name)) return;
      if (failedOpens.has(name)) return opened.onerror?.();
      const existing = databases.get(name);
      if (existing) {
        stores = existing;
      } else {
        opened.onupgradeneeded?.();
        if (aborted) return opened.onerror?.();
        databases.set(name, stores);
      }
      connections.set(name, (connections.get(name) ?? 0) + 1);
      opened.onsuccess?.();
    };
    const hold = heldOpens.get(name);
    if (hold) void hold.then(settle);
    else queueMicrotask(settle);
    return opened;
  });

  const deleteDatabase = vi.fn((name: string) => {
    const deleted = request(undefined);
    queueMicrotask(() => {
      if (connections.get(name)) {
        blockedDeletes.add(name);
        deleted.onblocked?.();
      } else {
        databases.delete(name);
        deleted.onsuccess?.();
      }
    });
    return deleted;
  });

  vi.stubGlobal('indexedDB', { open, deleteDatabase });
  return {
    open, deleteDatabase, blockedDeletes, stalledOpens, abortedWrites, failedOpens, failedReads, heldOpens, heldWrites,
    seed(name: string, entries: Array<[string, unknown]>, keepOpen = false) {
      databases.set(name, new Map([['history', new Map(entries)]]));
      if (keepOpen) connections.set(name, 1);
    },
    records: (name: string) => databases.get(name)?.get('history'),
  };
}

describe('legacy IndexedDB migration', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('skips opening a copied legacy database on reload while its delete is blocked', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy']], true);

    await (await boot()).legacyStorageMigrated;
    expect(db.records(targetDb)?.get('saved')).toBe('legacy');
    expect(db.blockedDeletes.has(legacyDb)).toBe(true);

    db.open.mockClear();
    const reloaded = await boot();
    expect(db.open).not.toHaveBeenCalledWith(legacyDb);
    await reloaded.legacyStorageMigrated;
  });

  it('releases persistence when an IndexedDB open never fires an event', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb();
    db.stalledOpens.add(legacyDb);
    const settled = vi.fn();
    void (await boot()).legacyStorageMigrated.then(settled);

    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(8000);
    expect(settled).toHaveBeenCalledOnce();
    expect(db.deleteDatabase).not.toHaveBeenCalledWith(legacyDb);
  });

  it('replaces the records of an existing same-version database with the old ones', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy'], ['shared', 'older'], ['undefined', 'older']]);
    db.seed(targetDb, [['shared', 'fresh'], ['undefined', undefined], ['extra', 'fresh']]);

    await (await boot()).legacyStorageMigrated;

    expect(db.records(targetDb)).toEqual(new Map([
      ['saved', 'legacy'], ['shared', 'older'], ['undefined', 'older'], ['extra', 'fresh'],
    ]));
    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).not.toBeNull();
    expect(db.records(legacyDb)).toBeUndefined();
  });

  it('only adds missing keys when the marker cannot be written', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy'], ['shared', 'older']]);
    db.seed(targetDb, [['shared', 'fresh']]);
    const setItem = mockSetItem(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });

    await (await boot()).legacyStorageMigrated;
    setItem.mockRestore();

    expect(db.records(targetDb)).toEqual(new Map([['saved', 'legacy'], ['shared', 'fresh']]));
  });

  it('skips the write when another tab marked the copy during the dump', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy']]);
    let release!: () => void;
    db.heldOpens.set(legacyDb, new Promise<void>((resolve) => { release = resolve; }));
    const migrated = (await boot()).legacyStorageMigrated;
    localStorage.setItem('cueforge-idb-migrated:' + legacyDb, '1');
    release();
    await migrated;

    expect(db.open).not.toHaveBeenCalledWith(targetDb, expect.anything());
    expect(db.records(targetDb)).toBeUndefined();
  });

  it('does not mark or delete a copy that finishes after the release', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy']]);
    db.seed(targetDb, [['shared', 'fresh']]);
    let release!: () => void;
    db.heldOpens.set(targetDb, new Promise<void>((resolve) => { release = resolve; }));
    const settled = vi.fn();
    void (await boot()).legacyStorageMigrated.then(settled);
    await vi.advanceTimersByTimeAsync(8000);
    expect(settled).toHaveBeenCalledOnce();

    release();
    await vi.advanceTimersByTimeAsync(100);

    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).toBeNull();
    expect(db.deleteDatabase).not.toHaveBeenCalledWith(legacyDb);
    expect(db.records(legacyDb)?.get('saved')).toBe('legacy');
  });

  it('keeps the legacy database when the target transaction aborts', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy']]);
    db.seed(targetDb, []);
    db.abortedWrites.add(targetDb);

    await (await boot()).legacyStorageMigrated;

    expect(db.records(legacyDb)?.get('saved')).toBe('legacy');
    expect(db.records(targetDb)?.size).toBe(0);
    expect(db.deleteDatabase).not.toHaveBeenCalledWith(legacyDb);
  });

  it('copies a clean upgrade before deleting the legacy database', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy']]);

    await (await boot()).legacyStorageMigrated;

    expect(db.records(targetDb)?.get('saved')).toBe('legacy');
    expect(db.records(legacyDb)).toBeUndefined();
  });

  function hold(map: Map<string, Promise<void>>, name: string): () => void {
    let release!: () => void;
    map.set(name, new Promise<void>((resolve) => { release = resolve; }));
    return release;
  }

  it('marks and deletes a fresh-target copy that commits after the release, so the next boot keeps the app write', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344']]);
    const release = hold(db.heldOpens, targetDb);
    const settled = vi.fn();
    void (await boot()).legacyStorageMigrated.then(settled);
    await vi.advanceTimersByTimeAsync(8000);
    expect(settled).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(100);

    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).not.toBeNull();
    expect(db.records(legacyDb)).toBeUndefined();
    db.records(targetDb)!.set('state', 'edited-in-app');

    const second = vi.fn();
    void (await boot()).legacyStorageMigrated.then(second);
    await vi.advanceTimersByTimeAsync(100);
    expect(db.records(targetDb)?.get('state')).toBe('edited-in-app');
  });

  it('does not let a second tab with a pending target open overwrite what the first tab saved', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344']]);
    db.seed(targetDb, [['other', 'fresh']]);
    const releaseA = hold(db.heldOpens, targetDb);
    void (await boot()).legacyStorageMigrated;
    await vi.advanceTimersByTimeAsync(100);
    db.heldOpens.delete(targetDb);

    void (await boot()).legacyStorageMigrated;
    await vi.advanceTimersByTimeAsync(100);
    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).not.toBeNull();
    db.records(targetDb)!.set('state', 'edited-in-app');

    releaseA();
    await vi.advanceTimersByTimeAsync(100);
    expect(db.records(targetDb)?.get('state')).toBe('edited-in-app');
  });

  it('abandons an overwrite of an existing target when the release came before the transaction', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344'], ['shared', 'older']]);
    db.seed(targetDb, [['shared', 'fresh']]);
    const release = hold(db.heldOpens, targetDb);
    void (await boot()).legacyStorageMigrated;
    await vi.advanceTimersByTimeAsync(8000);
    db.records(targetDb)!.set('shared', 'edited-in-app');
    release();
    await vi.advanceTimersByTimeAsync(100);

    expect(db.records(targetDb)).toEqual(new Map([['shared', 'edited-in-app']]));
    expect(db.records(legacyDb)?.get('state')).toBe('v344');

    // The next boot only adds what the target lacks and finishes the copy.
    void (await boot()).legacyStorageMigrated;
    await vi.advanceTimersByTimeAsync(100);
    expect(db.records(targetDb)).toEqual(new Map([['shared', 'edited-in-app'], ['state', 'v344']]));
    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).not.toBeNull();
    expect(db.records(legacyDb)).toBeUndefined();
  });

  it('marks and deletes a write transaction created before the release that commits after it', async () => {
    vi.useFakeTimers();
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344']]);
    db.seed(targetDb, [['shared', 'fresh']]);
    const release = hold(db.heldWrites, targetDb);
    const settled = vi.fn();
    void (await boot()).legacyStorageMigrated.then(settled);
    await vi.advanceTimersByTimeAsync(8000);
    expect(settled).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(100);

    expect(db.records(targetDb)?.get('state')).toBe('v344');
    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).not.toBeNull();
    expect(db.records(legacyDb)).toBeUndefined();
  });

  it('adds only missing keys when the real marker key cannot be written, even if a short key fits', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy'], ['shared', 'older']]);
    db.seed(targetDb, [['shared', 'fresh']]);
    const original = localStorage.setItem.bind(localStorage);
    const setItem = mockSetItem((key, value) => {
      if (key.startsWith('cueforge-idb-migrated:' + legacyDb)) {
        throw new DOMException('Full', 'QuotaExceededError');
      }
      original(key, value);
    });

    await (await boot()).legacyStorageMigrated;
    setItem.mockRestore();

    expect(db.records(targetDb)).toEqual(new Map([['saved', 'legacy'], ['shared', 'fresh']]));
  });

  it('keeps work done in the target after a failed copy and still brings over what it lacks', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344'], ['older', 'v344']]);
    db.seed(targetDb, []);
    db.abortedWrites.add(targetDb);
    await (await boot()).legacyStorageMigrated;
    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).toBeNull();

    db.records(targetDb)!.set('state', 'edited-in-app');
    db.abortedWrites.delete(targetDb);
    await (await boot()).legacyStorageMigrated;

    expect(db.records(targetDb)).toEqual(new Map([['state', 'edited-in-app'], ['older', 'v344']]));
    expect(localStorage.getItem('cueforge-idb-migrated:' + legacyDb)).not.toBeNull();
    expect(db.records(legacyDb)).toBeUndefined();
  });

  it('keeps the app state on the next boot when the first boot could not open the legacy database', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344'], ['older', 'v344']]);
    db.failedOpens.add(legacyDb);
    await (await boot()).legacyStorageMigrated;
    expect(db.records(targetDb)).toBeUndefined();

    // The app creates the target and saves.
    db.failedOpens.delete(legacyDb);
    db.seed(targetDb, [['state', 'edited-in-app']]);
    await (await boot()).legacyStorageMigrated;

    expect(db.records(targetDb)).toEqual(new Map([['state', 'edited-in-app'], ['older', 'v344']]));
  });

  it('keeps newer state when the legacy open throws before returning a request', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344']]);
    const open = db.open.getMockImplementation()!;
    db.open.mockImplementation((name: string, version?: number) => {
      if (name === legacyDb) throw new DOMException('IndexedDB access unavailable', 'SecurityError');
      return (open as (n: string, v?: number) => ReturnType<typeof open>)(name, version);
    });
    await (await boot()).legacyStorageMigrated;
    db.open.mockImplementation(open);
    db.seed(targetDb, [['state', 'edited-in-app']]);
    await (await boot()).legacyStorageMigrated;
    expect(db.records(targetDb)?.get('state')).toBe('edited-in-app');
  });

  it('keeps the app state on the next boot when the first boot failed reading the legacy records', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344']]);
    db.failedReads.add(legacyDb);
    await (await boot()).legacyStorageMigrated;

    db.failedReads.delete(legacyDb);
    db.seed(targetDb, [['state', 'edited-in-app']]);
    await (await boot()).legacyStorageMigrated;

    expect(db.records(targetDb)?.get('state')).toBe('edited-in-app');
  });

  it('leaves no diverged flag when there is simply no legacy database', async () => {
    const db = installIndexedDb();
    await (await boot()).legacyStorageMigrated;
    expect(localStorage.getItem('cueforge-idb-diverged:' + legacyDb)).toBeNull();
    expect(db.open).toHaveBeenCalledWith(legacyDb);
  });

  it('does not overwrite when another tab marked the copy diverged after this one chose to overwrite', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['state', 'v344']]);
    db.seed(targetDb, [['state', 'fresh']]);
    const release = hold(db.heldOpens, targetDb);
    const migrated = (await boot()).legacyStorageMigrated;
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The other tab released its app, which then saved.
    localStorage.setItem('cueforge-idb-diverged:' + legacyDb, '1');
    db.records(targetDb)!.set('state', 'edited-in-app');
    release();
    await migrated;

    expect(db.records(targetDb)?.get('state')).toBe('edited-in-app');
  });

  it('keeps the legacy database when the marker cannot be written after the copy', async () => {
    const db = installIndexedDb();
    db.seed(legacyDb, [['saved', 'legacy']], true);
    const setItem = mockSetItem(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    });
    await (await boot()).legacyStorageMigrated;

    expect(db.records(targetDb)?.get('saved')).toBe('legacy');
    expect(db.deleteDatabase).not.toHaveBeenCalledWith(legacyDb);

    // The next boot opens the legacy database straight away instead of queueing behind a delete.
    db.open.mockClear();
    await (await boot()).legacyStorageMigrated;
    setItem.mockRestore();
    expect(db.open).toHaveBeenCalledWith(legacyDb);
    expect(db.blockedDeletes.has(legacyDb)).toBe(false);
  });
});
