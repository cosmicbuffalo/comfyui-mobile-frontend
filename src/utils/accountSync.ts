import { persistedWritesSuspended } from '@/utils/idbStorage';

/**
 * Which account this tab's server-synced stores belong to, and when they may
 * talk to the server.
 *
 * The stores that roam through the user's own server files (bookmarks, hidden
 * marks, the lineage registry, recent workflows) hydrate from localStorage at
 * module load, which is before the auth probe has had a chance to reconcile the
 * browser with the signed-in account. Syncing at that point merged the previous
 * account's local copy into the new account's server file. So the stores only
 * register their sync here, and `useAuth` starts them once the account is
 * settled (or known to be absent).
 */

// Kept separate from the vanilla frontend's marker. Both apps share an origin
// (and therefore localStorage), and each must independently reconcile its own
// caches when an account changes.
export const ACTIVE_MOBILE_USER_KEY = 'cueforge-active-user';

// The account this tab's in-memory state belongs to, once known.
let tabAccountId: string | null = null;

export function setTabAccountId(userId: string | null): void {
  tabAccountId = userId;
}

export function getTabAccountId(): string | null {
  return tabAccountId;
}

function readActiveMarker(): string | null {
  try {
    return localStorage.getItem(ACTIVE_MOBILE_USER_KEY);
  } catch {
    return null;
  }
}

/**
 * Whether a store may still send its state to the server: persistence has not
 * been suspended for an account change, and no other tab has moved this
 * browser to a different account since this tab settled on one.
 */
export function accountSyncAllowed(): boolean {
  if (persistedWritesSuspended()) return false;
  if (tabAccountId === null) return true;
  const marker = readActiveMarker();
  return marker === null || marker === tabAccountId;
}

/** The account a blob written now belongs to, or null with no accounts. */
export function currentPersistOwner(): string | null {
  return tabAccountId ?? readActiveMarker();
}

/**
 * Whether a persisted blob may be loaded by this tab. A blob carries the
 * account it was written for; one written for another account (by a tab that
 * kept going after this browser switched accounts) is dropped. A blob without
 * an owner predates the field and is trusted, as before.
 */
export function persistedBlobIsOwn(owner: unknown): boolean {
  if (typeof owner !== 'string') return true;
  const current = tabAccountId ?? readActiveMarker();
  return current === null || current === owner;
}

/**
 * The persist options every account-owned store shares: `owner` is written
 * into the blob, and a blob owned by someone else hydrates as nothing. The
 * owner seen at hydration is kept so the first sync can refuse to push a blob
 * the settled account turns out not to own.
 */
export function createOwnedPersist<S, P extends object>(partialize: (state: S) => P) {
  let hydratedOwner: string | null = null;
  return {
    partialize: (state: S): P & { owner: string | null } => ({
      ...partialize(state),
      owner: currentPersistOwner(),
    }),
    /** Returns the persisted fields to apply, or null to keep the defaults. */
    accept: (persisted: unknown): Partial<S> | null => {
      if (!persisted || typeof persisted !== 'object') return null;
      const { owner, ...rest } = persisted as { owner?: unknown };
      if (!persistedBlobIsOwn(owner)) return null;
      hydratedOwner = typeof owner === 'string' ? owner : null;
      return rest as Partial<S>;
    },
    /** True when what hydrated belongs to an account other than the tab's. */
    hydratedForeign: (): boolean =>
      hydratedOwner !== null && tabAccountId !== null && hydratedOwner !== tabAccountId,
    /** Forget the hydrated owner once the local state has been reset or adopted. */
    settle: () => {
      hydratedOwner = null;
    },
  };
}

type AccountSync = () => unknown;

const syncs = new Set<AccountSync>();
let startedFor: string | null | undefined;

function runSync(sync: AccountSync): void {
  try {
    void Promise.resolve(sync()).catch(() => {});
  } catch {
    // A store's sync is best-effort; one failing must not stop the others.
  }
}

/**
 * Register a store's server sync. It runs when `startAccountSyncs` next runs,
 * or straight away if the account has already been settled (a store whose
 * module loads late).
 */
export function registerAccountSync(sync: AccountSync): () => void {
  syncs.add(sync);
  if (startedFor !== undefined) runSync(sync);
  return () => {
    syncs.delete(sync);
  };
}

/**
 * Start (or restart) every registered sync for the settled account: a user id
 * when signed in, null on a server without accounts. Called by `useAuth` only
 * after `reconcileMobileAccount` has run, and again when the account changes,
 * so a sync that failed before sign-in (a 401) is retried once it can work.
 */
export function startAccountSyncs(account: string | null): void {
  if (startedFor === account) return;
  startedFor = account;
  for (const sync of syncs) runSync(sync);
}

/**
 * The session ended without a reload (sign-out, an expired session). Nothing
 * new starts until the next `startAccountSyncs`, which then runs every sync
 * again even for the same account.
 */
export function stopAccountSyncs(): void {
  startedFor = undefined;
}

/** @internal tests only */
export function resetAccountSyncsForTest(): void {
  startedFor = undefined;
  tabAccountId = null;
}

interface HydrationApi {
  hasHydrated: () => boolean;
  onFinishHydration: (listener: () => void) => () => void;
}

/** `registerAccountSync` for a persisted store: the sync waits for hydration. */
export function registerHydratedAccountSync(
  persist: HydrationApi,
  sync: () => Promise<void>,
): () => void {
  return registerAccountSync(() => {
    if (persist.hasHydrated()) return sync();
    return new Promise<void>((resolve) => {
      const unsubscribe = persist.onFinishHydration(() => {
        unsubscribe();
        resolve(sync());
      });
    });
  });
}
