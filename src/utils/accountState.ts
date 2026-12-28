import { clearPersistedStoreKeys, persistedWritesSuspended, suspendPersistedWrites } from '@/utils/idbStorage';
import { clearCachedNodeTypes } from '@/utils/nodeTypesCache';
import { clearModelThumbnails } from '@/utils/modelThumbnails';
import { clearUndoHistoryStorage } from '@/utils/undoHistoryStorage';
import { clearPersistedMaskHistory } from '@/utils/maskEditor/historyStorage';
import { teardownPushSubscription } from '@/hooks/usePushNotifications';
import { forgetClientId } from '@/api/client/clientIdentity';
import { ACTIVE_MOBILE_USER_KEY, getTabAccountId, setTabAccountId } from '@/utils/accountSync';

export { ACTIVE_MOBILE_USER_KEY };

export class AccountStorageUnavailableError extends Error {
  constructor() {
    super('Browser storage is unavailable. Account data could not be cleared. Please retry.');
  }
}

/** Zustand stores persisted through `idbStorage`. */
export const INDEXED_DB_STORE_KEYS = [
  'workflow-storage',
  'queue-storage',
] as const;

// Exact keys rather than localStorage.clear(): the vanilla ComfyUI frontend is
// served from the same origin, so clearing the whole origin would destroy its
// unrelated graph and settings state too. accountState.test.ts scans the source
// for persisted keys, so a new one must be listed here or there as device-wide.
export const ACCOUNT_SCOPED_LOCAL_STORAGE_KEYS = [
  'bookmark-bar-storage',
  'comfyui-mobile-client-id', // read by 3.x; 3.5.0 keeps the id per tab (clientIdentity.ts)
  'connection-overflow-storage',
  'connection-section-folds-storage',
  'generation-settings-storage',
  'cueforge-model-favorites',
  'cueforge-named-values-restore',
  'navigation-storage',
  'outputs-folders-collapsed',
  'outputs-storage',
  'parameter-section-folds-storage',
  'pinned-widget-storage',
  'recent-workflows-storage',
  'seed-storage',
  'show-hidden-storage',
  'template-favorites-storage',
  'workflow-errors-storage',
  'workflow-favorites-storage',
  'workflow-hidden-storage',
  'workflow-lineage-storage',
] as const;

// Tells this browser's other tabs that the mobile state they hydrated is about
// to stop belonging to the account the browser holds.
const ACCOUNT_CHANNEL_NAME = 'cueforge-account';

// Set while this tab runs the clear itself. Its own announcement reaches its
// own watcher (BroadcastChannel only skips the posting instance), and the
// clearing caller reloads when it is done.
let clearingHere = false;

function announceAccountChange(userId: string | null): void {
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(ACCOUNT_CHANNEL_NAME);
  channel.postMessage({ userId });
  channel.close();
}

/**
 * Drop every piece of mobile state that belongs to an account, in this tab
 * and on the device. Persistence stays off afterwards, so the caller must
 * reload: the module-level stores still hold the old values in memory and
 * would otherwise write them straight back.
 */
export async function clearAccountScopedState(nextUserId: string | null): Promise<boolean> {
  clearingHere = true;
  suspendPersistedWrites();
  // Before the clear, not after: another tab still holding the previous
  // account's stores has to stop persisting them before they are deleted.
  announceAccountChange(nextUserId);

  const [persistedCleared] = await Promise.all([
    clearPersistedStoreKeys(INDEXED_DB_STORE_KEYS),
    clearCachedNodeTypes(),
    clearModelThumbnails(),
    clearUndoHistoryStorage(),
    clearPersistedMaskHistory(),
  ]);

  let localCleared = true;
  for (const key of ACCOUNT_SCOPED_LOCAL_STORAGE_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      localCleared = false;
    }
  }  // This tab's websocket id, kept in window.name; the reload picks a new one.
  forgetClientId();
  return persistedCleared && localCleared;
}

/**
 * Notice another tab switching this browser to a different account, or
 * clearing its state. This tab's stores then belong to nobody: persistence
 * stops at once and `onChange` (a reload) rebuilds them from what the other
 * tab left behind. Returns the unsubscribe.
 */
export function watchAccountChanges(onChange: () => void): () => void {
  const changed = (userId: string | null) => {
    if (clearingHere || (userId !== null && userId === getTabAccountId())) return;
    suspendPersistedWrites();
    onChange();
  };
  const onStorage = (event: StorageEvent) => {
    // sessionStorage is per tab; only a same-tab frame could fire one.
    if (event.storageArea === sessionStorage) return;
    // A null key is a localStorage.clear() — the clear-cache button.
    if (event.key === null) {
      changed(null);
      return;
    }
    if (event.key !== ACTIVE_MOBILE_USER_KEY) return;
    // Adoption of unowned state clears nothing, so there is nothing to defend.
    if (event.oldValue === null) return;
    changed(event.newValue);
  };
  window.addEventListener('storage', onStorage);
  const channel = typeof BroadcastChannel === 'undefined'
    ? null
    : new BroadcastChannel(ACCOUNT_CHANNEL_NAME);
  if (channel) {
    channel.onmessage = (event: MessageEvent<{ userId: string | null }>) => {
      changed(event.data?.userId ?? null);
    };
  }
  return () => {
    window.removeEventListener('storage', onStorage);
    channel?.close();
  };
}

/**
 * Reconcile this browser's cached mobile state with an authenticated user.
 *
 * The first authenticated user adopts existing single-user state so enabling
 * the optional auth node is not itself destructive. Seeing a different user
 * later clears only mobile-owned state. The caller must reload when this
 * returns true so module-level Zustand stores cannot retain the previous
 * user's already-hydrated values in memory.
 */
export async function reconcileMobileAccount(userId: string): Promise<boolean> {
  let previous: string | null;
  try {
    previous = localStorage.getItem(ACTIVE_MOBILE_USER_KEY);
  } catch {
    throw new AccountStorageUnavailableError();
  }

  if (previous === null || previous === userId) {
    setTabAccountId(userId);
    // A failed switch can leave this tab suspended and only some keys cleared.
    // Rebuild the stores even when the user returns to the original account.
    if (previous === userId) return persistedWritesSuspended();
    // Adoption only: nothing was cleared, so a failed write costs nothing but
    // a repeat of this same no-op next boot.
    markActiveUser(userId);
    return false;
  }

  // The browser's push registration still belongs to the previous account
  // (a session that expired without sign-out, or either end of "View as"), and
  // the next subscribe from this browser would hand that endpoint to this one.
  suspendPersistedWrites();
  await teardownPushSubscription({ removeOnServer: false }).catch(() => {});
  if (!(await clearAccountScopedState(userId))) throw new AccountStorageUnavailableError();

  // Write the marker last. If an unexpected clear failure escapes, the next
  // boot sees the old account again and retries rather than accepting stale
  // state as reconciled.
  if (markActiveUser(userId)) return true;
  // The marker write failed (quota, private mode) while the clears above went
  // through. Reloading is still right — the in-memory stores holding the
  // previous user's values need dropping — but only once: the next boot will
  // see the old marker again, clear again, fail the write again, and without a
  // guard that is an infinite reload loop. sessionStorage survives the reload
  // within this tab, so it can carry the "already tried" bit across it.
  const reload = noteReloadAttempted();
  if (!reload) setTabAccountId(userId);
  return reload;
}

/**
 * True exactly once per browsing session: the first reload prompted by a
 * failed marker write proceeds, every later one is refused. If the guard
 * itself cannot be recorded, refuse the reload — a possibly-stale in-memory
 * store beats a reload loop nothing can break out of.
 */
const RELOAD_GUARD_KEY = 'cueforge-account-reconcile-reloaded';

function noteReloadAttempted(): boolean {
  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY) !== null) return false;
    sessionStorage.setItem(RELOAD_GUARD_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

/** Record the account this browser's mobile state belongs to. Best-effort:
 * storage can be full or unavailable, and neither is worth failing a
 * sign-in over. */
function markActiveUser(userId: string): boolean {
  try {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, userId);
  } catch {
    return false;
  }
  // The marker stuck, so any earlier failed-write reload guard is stale —
  // clear it so a genuine future account switch may reload again.
  try {
    sessionStorage.removeItem(RELOAD_GUARD_KEY);
  } catch {
    /* best-effort */
  }
  return true;
}
