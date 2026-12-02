import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_SCOPED_LOCAL_STORAGE_KEYS,
  ACTIVE_MOBILE_USER_KEY,
  INDEXED_DB_STORE_KEYS,
  reconcileMobileAccount,
} from '@/utils/accountState';
import { clearModelThumbnails } from '@/utils/modelThumbnails';
import { clearCachedNodeTypes } from '@/utils/nodeTypesCache';
import { clearUndoHistoryStorage } from '@/utils/undoHistoryStorage';
import { clearPersistedMaskHistory } from '@/utils/maskEditor/historyStorage';
import { teardownPushSubscription } from '@/hooks/usePushNotifications';

vi.mock('@/utils/modelThumbnails', () => ({ clearModelThumbnails: vi.fn(async () => {}) }));
vi.mock('@/utils/nodeTypesCache', () => ({ clearCachedNodeTypes: vi.fn(async () => {}) }));
vi.mock('@/utils/undoHistoryStorage', () => ({ clearUndoHistoryStorage: vi.fn(async () => {}) }));
vi.mock('@/utils/maskEditor/historyStorage', () => ({
  clearPersistedMaskHistory: vi.fn(async () => {}),
}));
vi.mock('@/hooks/usePushNotifications', () => ({ teardownPushSubscription: vi.fn(async () => {}) }));

/**
 * Where localStorage's methods live. jsdom's Storage keeps them on the
 * prototype (an instance assignment is swallowed as a stored item); without a
 * working jsdom/Node storage, vitest.setup.ts installs a plain object that owns
 * them itself, and spying on its prototype throws.
 */
function storageMethodOwner<K extends 'setItem' | 'removeItem'>(method: K): Pick<Storage, K> {
  return Object.prototype.hasOwnProperty.call(localStorage, method)
    ? localStorage
    : Object.getPrototypeOf(localStorage);
}

describe('reconcileMobileAccount', () => {
  beforeEach(() => {
    vi.mocked(clearModelThumbnails).mockClear();
    localStorage.clear();
    // The failed-marker-write reload guard lives here; a leftover from one
    // test must not decide another's outcome.
    sessionStorage.clear();
  });

  it('adopts legacy single-user state for the first authenticated account', async () => {
    localStorage.setItem('workflow-storage', 'legacy workflow');
    localStorage.setItem('navigation-storage', 'legacy panel');

    await expect(reconcileMobileAccount('u1')).resolves.toBe(false);

    expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('u1');
    expect(localStorage.getItem('workflow-storage')).toBe('legacy workflow');
    expect(localStorage.getItem('navigation-storage')).toBe('legacy panel');
  });

  it('keeps state when the same account reauthenticates', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('outputs-storage', 'mine');

    await expect(reconcileMobileAccount('u1')).resolves.toBe(false);

    expect(localStorage.getItem('outputs-storage')).toBe('mine');
  });

  it('drops the browser push registration only when the account changes', async () => {
    vi.mocked(teardownPushSubscription).mockClear();

    await reconcileMobileAccount('u1');
    await reconcileMobileAccount('u1');
    expect(teardownPushSubscription).not.toHaveBeenCalled();

    await expect(reconcileMobileAccount('u2')).resolves.toBe(true);
    expect(teardownPushSubscription).toHaveBeenCalledTimes(1);
  });

  it('clears mobile caches when a different account signs in', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('workflow-storage', 'workflow');
    localStorage.setItem('queue-storage', 'queue');
    localStorage.setItem('outputs-storage', 'outputs');
    localStorage.setItem('navigation-storage', 'panel');
    localStorage.setItem('comfyui-mobile-client-id', 'mobile-old');
    localStorage.setItem('outputs-folders-collapsed', 'true');
    window.name = 'mobile-tabid';

    await expect(reconcileMobileAccount('u2')).resolves.toBe(true);

    // The tab's websocket id goes too, as stock's resetSocket drops it.
    expect(window.name).toBe('');

    expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('u2');
    expect(localStorage.getItem('workflow-storage')).toBeNull();
    expect(localStorage.getItem('queue-storage')).toBeNull();
    expect(localStorage.getItem('outputs-storage')).toBeNull();
    expect(localStorage.getItem('navigation-storage')).toBeNull();
    expect(localStorage.getItem('comfyui-mobile-client-id')).toBeNull();
    expect(localStorage.getItem('outputs-folders-collapsed')).toBeNull();
  });

  it('drops the previous account\'s rendered 3D thumbnails, and only on a switch', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    await reconcileMobileAccount('u1');
    expect(clearModelThumbnails).not.toHaveBeenCalled();

    await reconcileMobileAccount('u2');
    expect(clearModelThumbnails).toHaveBeenCalledTimes(1);
  });

  it('clears the previous user\'s workflow lineage and show-hidden toggle', async () => {
    // Both leaked across an account switch: lineage carries the previous
    // user's workflow names, and show-hidden is the previous viewer's choice
    // about *their* hidden files.
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('workflow-lineage-storage', '{"state":{"registry":{}}}');
    localStorage.setItem('show-hidden-storage', '{"state":{"showHidden":true}}');

    await expect(reconcileMobileAccount('u2')).resolves.toBe(true);

    expect(localStorage.getItem('workflow-lineage-storage')).toBeNull();
    expect(localStorage.getItem('show-hidden-storage')).toBeNull();
  });

  it('does not clear vanilla-frontend or device integration settings', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('Comfy.Settings.Comfy.UseNewMenu', 'Top');
    localStorage.setItem('workflow', 'desktop graph');
    localStorage.setItem('comfyui-mobile-device-integration', 'https://example.test');

    await reconcileMobileAccount('u2');

    expect(localStorage.getItem('Comfy.Settings.Comfy.UseNewMenu')).toBe('Top');
    expect(localStorage.getItem('workflow')).toBe('desktop graph');
    expect(localStorage.getItem('comfyui-mobile-device-integration')).toBe('https://example.test');
  });

  // Storage that refuses writes (private mode, quota) must not escalate into a
  // failed sign-in: the caller reads a rejection here as "no session", so
  // throwing would strand the user on a login screen that fails again on every
  // retry — while the caches have in fact already been cleared.
  describe('when localStorage refuses to write', () => {
    // jsdom swallows `localStorage.setItem = fn` as a named-property
    // assignment — an item stored under the key "setItem" — so the real
    // method stays in place and the failure was never exercised. The stub
    // must replace the prototype method, the way the passing sessionStorage
    // test below already does. Both storages share that one prototype, and
    // the guard these tests describe lives in sessionStorage, so the mock
    // refuses only the localStorage instance and forwards the rest.
    const proto = storageMethodOwner('setItem');

    /** Seed first, then make localStorage writes fail; returns the restore. */
    const refuseWrites = () => {
      const original = proto.setItem;
      const spy = vi.spyOn(proto, 'setItem').mockImplementation(
        function (this: Storage, key: string, value: string) {
          if (this === localStorage) {
            throw new DOMException('quota', 'QuotaExceededError');
          }
          return original.call(this, key, value);
        },
      );
      return spy.mockRestore.bind(spy);
    };

    it('still reports the switch so the caller reloads', async () => {
      localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
      localStorage.setItem('workflow-storage', 'workflow');
      const restore = refuseWrites();

      try {
        await expect(reconcileMobileAccount('u2')).resolves.toBe(true);

        expect(localStorage.getItem('workflow-storage')).toBeNull();
      } finally {
        restore();
      }
    });

    it('adopting an unmarked browser stays a no-op rather than throwing', async () => {
      localStorage.setItem('workflow-storage', 'legacy');
      const restore = refuseWrites();

      try {
        await expect(reconcileMobileAccount('u1')).resolves.toBe(false);

        expect(localStorage.getItem('workflow-storage')).toBe('legacy');
      } finally {
        restore();
      }
    });

    // The loop this guard closes: old marker present, setItem persistently
    // throwing (quota) while getItem works. Every boot then clears, fails to
    // write the marker, and asks for a reload — which boots into exactly the
    // same state, forever. The reload must happen at most once per session.
    it('asks for the reload only once per session when the marker cannot be written', async () => {
      localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
      const restore = refuseWrites();

      try {
        // First boot: clears, cannot mark, reloads once.
        await expect(reconcileMobileAccount('u2')).resolves.toBe(true);
        // The reload changed nothing (marker still unwritten), so the next
        // boot reconciles again — and must not reload again.
        await expect(reconcileMobileAccount('u2')).resolves.toBe(false);
        await expect(reconcileMobileAccount('u2')).resolves.toBe(false);
      } finally {
        restore();
      }
    });

    it('refuses the reload outright when the guard itself cannot be recorded', async () => {
      localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
      const restore = refuseWrites();
      // sessionStorage here is a real jsdom Storage: assigning to
      // `sessionStorage.setItem` is swallowed by the named-property setter
      // (stored as an *item*), so the stub must go on its prototype — and
      // its prototype belongs to the jsdom realm, not the global `Storage`.
      const sessionSet = vi
        .spyOn(
          Object.getPrototypeOf(sessionStorage) as { setItem: Storage['setItem'] },
          'setItem',
        )
        .mockImplementation(() => {
          throw new DOMException('quota', 'QuotaExceededError');
        });

      try {
        // With no way to remember that a reload already happened, reloading
        // at all would risk the unbreakable loop — stale in-memory state is
        // the lesser harm.
        await expect(reconcileMobileAccount('u2')).resolves.toBe(false);
      } finally {
        sessionSet.mockRestore();
        restore();
      }
    });

    it('forgets the guard once a marker write succeeds again', async () => {
      localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
      let restore = refuseWrites();

      try {
        await expect(reconcileMobileAccount('u2')).resolves.toBe(true);

        // Storage recovers; the same switch now completes normally…
        restore();
        await expect(reconcileMobileAccount('u2')).resolves.toBe(true);
        expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('u2');
        // …and a later genuine switch may reload again: the guard is gone.
        restore = refuseWrites();
        await expect(reconcileMobileAccount('u3')).resolves.toBe(true);
      } finally {
        restore();
      }
    });
  });

  it('finishes the clear and refuses the switch when an account key cannot be removed', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('outputs-storage', 'outputs');
    localStorage.setItem('seed-storage', 'seeds');
    // Same prototype caveat as the tests above: replace the prototype method
    // and refuse only the localStorage instance.
    const proto = storageMethodOwner('removeItem');
    const original = proto.removeItem;
    const spy = vi.spyOn(proto, 'removeItem').mockImplementation(
      function (this: Storage, key: string) {
        if (this === localStorage && key === 'outputs-storage') {
          throw new DOMException('nope');
        }
        return original.call(this, key);
      },
    );

    try {
      await expect(reconcileMobileAccount('u2')).rejects.toThrow('Browser storage is unavailable');
      // The unreachable key survives, but everything after it still went.
      expect(localStorage.getItem('seed-storage')).toBeNull();
      expect(localStorage.getItem('outputs-storage')).toBe('outputs');
      expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('u1');
      await expect(reconcileMobileAccount('u1')).resolves.toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * The write suspension is page-lifetime module state, so a test that asserts it
 * starts from modules no earlier switch in this file has suspended already.
 */
async function freshModules() {
  vi.resetModules();
  return {
    accountState: await import('@/utils/accountState'),
    idb: await import('@/utils/idbStorage'),
  };
}

describe('the account-switch clear', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('drops the model bookmarks added in 4.0.0', async () => {
    // B's Models browser painted A's bookmarks, and a toggle before the
    // server sync landed saved A's list plus B's toggle to B's userdata.
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('cueforge-model-favorites', '{"state":{"favorites":["loras/a.safetensors"]}}');

    await expect(reconcileMobileAccount('u2')).resolves.toBe(true);

    expect(localStorage.getItem('cueforge-model-favorites')).toBeNull();
  });

  it('empties the undo snapshots and painted mask history', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');

    await reconcileMobileAccount('u2');

    expect(clearUndoHistoryStorage).toHaveBeenCalledTimes(1);
    // No session filter: every record goes, not just one tab's.
    expect(clearPersistedMaskHistory).toHaveBeenCalledWith();
  });

  it('keeps the previous account\'s still-mounted stores from writing back mid-switch', async () => {
    const { accountState, idb } = await freshModules();
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    localStorage.setItem('queue-storage', 'previous queue');

    const switching = accountState.reconcileMobileAccount('u2');
    // The stores hydrated for u1 keep calling set() until the reload lands.
    idb.idbStorage.setItem('queue-storage', 'previous queue, persisted again');
    await expect(switching).resolves.toBe(true);
    idb.idbStorage.setItem('queue-storage', 'previous queue, on the way out');

    expect(localStorage.getItem('queue-storage')).toBeNull();
  });

  it('keeps still-mounted localStorage stores from writing the previous account back after the clear', async () => {
    const { accountState } = await freshModules();
    const { useShowHiddenStore } = await import('@/hooks/useShowHidden');
    const { useNavigationStore } = await import('@/hooks/useNavigation');
    const { useOutputsStore } = await import('@/hooks/useOutputs');
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    useShowHiddenStore.setState({ showHidden: true });
    expect(localStorage.getItem('show-hidden-storage')).not.toBeNull();

    await expect(accountState.reconcileMobileAccount('u2')).resolves.toBe(true);
    // What the old page's stores do before the reload lands (a pagehide
    // handler, a late timer, another tab's broadcast).
    useShowHiddenStore.setState({ showHidden: true, backgroundedAt: Date.now() });
    useNavigationStore.setState({});
    useOutputsStore.setState({});

    for (const key of ['show-hidden-storage', 'navigation-storage', 'outputs-storage']) {
      expect(localStorage.getItem(key), key).toBeNull();
    }
  });
});

/**
 * Every persisted store must be either cleared on an account switch or
 * explicitly device-wide. This reads the source, so a store added later fails
 * here until someone decides which it is.
 */
describe('persisted store registry', () => {
  const sources = import.meta.glob(['/src/**/*.{ts,tsx}', '!/src/**/__tests__/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;

  // Device-wide by design, each with the reason.
  const DEVICE_SCOPED_LOCAL_STORAGE_KEYS = new Set([
    ACTIVE_MOBILE_USER_KEY, // the marker itself; reconcile rewrites it
    'cueforge-locale', // the device's language
    'cueforge-mask-editor-settings', // brush size and opacity
    'server-logs-window', // a floating window's geometry
    'desk-layout-storage', // desktop drawers' open state and widths: screen layout
    'model-picker-prefs', // whether the model picker shows file paths: screen room
    'krea_moodboards:favorites', // pack-owned browser favorites, shared with desktop
  ]);
  // Databases (and their localStorage fallbacks), mapped to the clear the
  // account switch runs for them.
  const INDEXED_DB_CLEARS: Record<string, () => unknown> = {
    'cueforge-frontend': () => undefined, // INDEXED_DB_STORE_KEYS, checked below
    'cueforge-cache': clearCachedNodeTypes,
    'cueforge-model-thumbnails': clearModelThumbnails,
    'cueforge-undo': clearUndoHistoryStorage,
    'cueforge-undo:': clearUndoHistoryStorage,
    'cueforge-mask-history': clearPersistedMaskHistory,
  };

  /** A string literal, or an UPPER_CASE/camelCase const resolved within the file. */
  function resolve(source: string, expression: string): string | null {
    const literal = /^['"`]([^'"`$]+)['"`]$/.exec(expression);
    if (literal) return literal[1];
    // `${PREFIX}${id}`: the prefix identifies the family.
    const prefixed = /^`\$\{(\w+)\}/.exec(expression);
    if (prefixed) return resolve(source, prefixed[1]);
    if (!/^\w+$/.test(expression)) return null;
    const declared = new RegExp(`const ${expression}\\s*=\\s*['"]([^'"]+)['"]`).exec(source);
    return declared?.[1] ?? null;
  }

  function found(pattern: RegExp, filter: (source: string) => boolean = () => true) {
    const names = new Set<string>();
    for (const source of Object.values(sources)) {
      if (!filter(source)) continue;
      for (const match of source.matchAll(pattern)) {
        const name = resolve(source, match[1].trim());
        if (name) names.add(name);
      }
    }
    return names;
  }

  const persistNames = found(/^\s*name:\s*(['"][^'"]+['"]|[A-Z_]+),/gm, (source) => source.includes('persist('));
  const localStorageKeys = found(/(?:localStorage\.setItem|setAccountLocalItem)\(\s*([^,]+),/g);
  const rawLocalStorageKeys = found(/localStorage\.setItem\(\s*([^,]+),/g);
  const databases = found(/indexedDB\.open\(\s*([^,)]+)/g);

  it('finds the stores it is meant to guard', () => {
    // A scan that silently matches nothing would pass everything below.
    expect(persistNames).toContain('workflow-storage');
    expect(localStorageKeys).toContain('outputs-folders-collapsed');
    expect(databases).toContain('cueforge-mask-history');
  });

  it('classifies every persisted localStorage and zustand key', () => {
    const cleared = new Set<string>([...ACCOUNT_SCOPED_LOCAL_STORAGE_KEYS, ...INDEXED_DB_STORE_KEYS]);
    const unclassified = [...persistNames, ...localStorageKeys].filter((name) =>
      !cleared.has(name)
      && !DEVICE_SCOPED_LOCAL_STORAGE_KEYS.has(name)
      && !(name in INDEXED_DB_CLEARS));
    expect(unclassified).toEqual([]);
  });

  it('writes every account-scoped localStorage key through the suspend guard', () => {
    const scoped = new Set<string>(ACCOUNT_SCOPED_LOCAL_STORAGE_KEYS);
    expect([...rawLocalStorageKeys].filter((name) => scoped.has(name))).toEqual([]);
    const unguardedStores = Object.entries(sources).filter(([, source]) => {
      if (!source.includes('persist(')) return false;
      const names = [...source.matchAll(/^\s*name:\s*['"]([^'"]+)['"],/gm)].map((match) => match[1]);
      return names.some((name) => scoped.has(name))
        && !source.includes('accountLocalStorage') && !source.includes('persistedWritesSuspended');
    }).map(([path]) => path);
    expect(unguardedStores).toEqual([]);
  });

  it('clears every IndexedDB database on a switch', async () => {
    expect([...databases].filter((name) => !(name in INDEXED_DB_CLEARS))).toEqual([]);
    vi.clearAllMocks();
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    await reconcileMobileAccount('u2');
    for (const clear of new Set(Object.values(INDEXED_DB_CLEARS))) {
      if (vi.isMockFunction(clear)) expect(clear).toHaveBeenCalled();
    }
  });
});

describe('watchAccountChanges', () => {
  let stop: (() => void) | null = null;
  // Fresh per test: an earlier switch in this file leaves its module instance
  // mid-clear (it would have reloaded), and that instance ignores every change.
  let accountState: typeof import('@/utils/accountState');

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    ({ accountState } = await freshModules());
  });

  afterEach(() => {
    stop?.();
    stop = null;
  });

  const markerEvent = (oldValue: string | null, newValue: string | null) =>
    new StorageEvent('storage', {
      key: ACTIVE_MOBILE_USER_KEY,
      oldValue,
      newValue,
    });

  it('reloads when another tab switches the browser to a different account', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    await accountState.reconcileMobileAccount('u1');
    const onChange = vi.fn();
    stop = accountState.watchAccountChanges(onChange);

    window.dispatchEvent(markerEvent('u1', 'u2'));

    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('stops this tab persisting the old account before the reload', async () => {
    const idb = await import('@/utils/idbStorage');
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    await accountState.reconcileMobileAccount('u1');
    idb.idbStorage.setItem('workflow-storage', 'u1 sessions');
    expect(localStorage.getItem('workflow-storage')).toBe('u1 sessions');
    localStorage.removeItem('workflow-storage');
    stop = accountState.watchAccountChanges(() => {});

    window.dispatchEvent(markerEvent('u1', 'u2'));
    // What tab 1's still-mounted stores do next: without the suspension this
    // rewrote shared storage with u1's state, under u2's marker.
    idb.idbStorage.setItem('workflow-storage', 'u1 sessions');

    expect(localStorage.getItem('workflow-storage')).toBeNull();
  });

  it('hears the warning another tab sends before it starts clearing', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    await accountState.reconcileMobileAccount('u1');
    const onChange = vi.fn();
    stop = accountState.watchAccountChanges(onChange);

    // The other tab, as a second module instance posting on the same channel.
    vi.resetModules();
    const otherTab = await import('@/utils/accountState');
    await otherTab.clearAccountScopedState('u2');

    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  });

  it('leaves the reload to the caller when this tab is the one clearing', async () => {
    const onChange = vi.fn();
    stop = accountState.watchAccountChanges(onChange);

    // The clear-cache button: it still has caches and cookies to clear, and
    // a reload from its own announcement would cut that short.
    await accountState.clearAccountScopedState(null);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(onChange).not.toHaveBeenCalled();
  });

  it('reloads when another tab clears all cache', () => {
    const onChange = vi.fn();
    stop = accountState.watchAccountChanges(onChange);

    window.dispatchEvent(new StorageEvent('storage', { key: null }));

    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('ignores another tab adopting unowned state, or marking this tab\'s own account', async () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    await accountState.reconcileMobileAccount('u1');
    const onChange = vi.fn();
    stop = accountState.watchAccountChanges(onChange);

    window.dispatchEvent(markerEvent(null, 'u1'));
    window.dispatchEvent(markerEvent('u0', 'u1'));
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'outputs-storage', oldValue: 'a', newValue: 'b',
    }));

    expect(onChange).not.toHaveBeenCalled();
  });
});
