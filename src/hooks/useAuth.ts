import { create } from 'zustand';
import {
  AuthRequiredError,
  changePassword as changePasswordRequest,
  getAuthConfig,
  getAuthMe,
  login as loginRequest,
  logout as logoutRequest,
  type AuthMe,
  type AuthUser,
} from '@/api/client/auth';
import { AccountStorageUnavailableError, reconcileMobileAccount } from '@/utils/accountState';
import { startAccountSyncs, stopAccountSyncs } from '@/utils/accountSync';
import { teardownPushSubscription } from '@/hooks/usePushNotifications';
import { removeMyAppTargets } from '@/api/client/push';
import { isInNativeApp } from '@/utils/nativeApp';

/**
 * The iOS app's sign-out bridge. When the app has it,
 * signing out is the app's job: it unpairs this device's push and Live
 * Activity registration with its own pairing code, then ends the session.
 */
function nativeSignOutBridge(): { postMessage: (message: unknown) => void } | null {
  // Keyed on the handler alone, not the User-Agent marker: when the app has
  // installed it, a page logout must never run first (it would revoke the
  // token the app unpairs with).
  if (typeof window === 'undefined') return null;
  const handler = (window as unknown as {
    webkit?: { messageHandlers?: { cueforgeSignOut?: { postMessage?: unknown } } };
  }).webkit?.messageHandlers?.cueforgeSignOut;
  return handler && typeof handler.postMessage === 'function'
    ? (handler as { postMessage: (message: unknown) => void })
    : null;
}

/**
 * Soft-dependency auth state.
 *
 * `status` is deliberately explicit rather than derived from `user == null`,
 * because "we haven't asked yet" and "asked, no session" must render
 * differently — the first is a splash, the second is a login screen. Guessing
 * wrong flashes a login form at every single-user install on every boot.
 */
export type AuthStatus =
  | 'unknown'        // boot probe hasn't finished
  | 'disabled'       // auth node absent or switched off — behave as single-user
  | 'signed-out'     // enabled, no valid session
  | 'must-change-password'  // signed in, but on a temporary password
  | 'signed-in';

/**
 * A session exists, but the server refuses everything except `/auth/me` and
 * `/auth/change-password` until the temporary password is replaced. Rendering
 * the app in this state would show a UI whose every request 403s, which is why
 * it is a distinct status rather than a flag on 'signed-in'.
 */
/**
 * Settle the app on an account the browser has been reconciled with. The
 * server-synced stores only start talking to the server from here: syncing
 * any earlier would send the previous account's local state to this one.
 */
function enterAccount(me: AuthMe): AuthStatus {
  const status = statusFor(me);
  // The other statuses are refused everything but the auth routes; the syncs
  // start when they clear.
  if (status === 'signed-in') startAccountSyncs(me.id);
  return status;
}

function statusFor(me: Pick<AuthMe, 'mustChangePassword'>): AuthStatus {
  return me.mustChangePassword ? 'must-change-password' : 'signed-in';
}

/**
 * Reconcile this browser's mobile state with the account, unless it is on a
 * temporary password. A reconcile that switches accounts reloads the page, and
 * the server answers that navigation with a redirect to its own login page
 * until the password is replaced. The app is not rendered meanwhile, so the
 * reconcile can wait for the probe that follows the change.
 */
async function reconcileUnlessTemporary(me: AuthMe): Promise<boolean> {
  if (me.mustChangePassword) return false;
  return reconcileMobileAccount(me.id);
}

// The password just typed at sign-in, while the account still has to replace
// it, so the change step does not ask for it a second time. Memory only, and
// dropped as soon as that step is over.
let heldTemporaryPassword: string | null = null;

interface AuthState {
  status: AuthStatus;
  user: AuthUser | null;
  /** Set when a sign-in attempt failed; cleared on the next attempt. */
  error: string | null;
  busy: boolean;

  probe: () => Promise<void>;
  signIn: (username: string, password: string, rememberMe: boolean) => Promise<boolean>;
  /**
   * Replace a temporary password, then re-enter the app. An empty current
   * password uses the one given at sign-in, when it is still held.
   */
  changePassword: (currentPassword: string, newPassword: string) => Promise<boolean>;
  /** The sign-in password is held for the change step, so it need not be asked again. */
  temporaryPasswordHeld: boolean;
  signOut: () => Promise<void>;
  /** True while startup is waiting for a definitive answer from /auth/config. */
  configIndeterminate: boolean;
  /** Called by the 401 interceptor when a session dies mid-session. */
  handleUnauthorized: () => void;
}

// Retry an inconclusive startup probe with backoff.
const REPROBE_FIRST_MS = 2000;
const REPROBE_MAX_MS = 30000;
let reprobeDelayMs = REPROBE_FIRST_MS;
let reprobeTimer: ReturnType<typeof setTimeout> | null = null;

// One /auth/me check shared by a burst of 401s.
let sessionCheck: Promise<boolean> | null = null;
// One config re-probe shared by a burst of 401s during startup.
let unauthorizedProbe: Promise<void> | null = null;

export const useAuthStore = create<AuthState>()((set, get) => ({
  status: 'unknown',
  user: null,
  error: null,
  busy: false,
  configIndeterminate: false,
  temporaryPasswordHeld: false,

  probe: async () => {
    if (reprobeTimer) clearTimeout(reprobeTimer);
    reprobeTimer = null;
    const { enabled, indeterminate } = await getAuthConfig();
    if (!enabled) {
      set({
        status: indeterminate ? 'unknown' : 'disabled',
        user: null,
        error: null,
        configIndeterminate: Boolean(indeterminate),
      });
      if (!indeterminate) {
        startAccountSyncs(null);
        reprobeDelayMs = REPROBE_FIRST_MS;
        return;
      }
      reprobeTimer = setTimeout(() => {
        reprobeTimer = null;
        // A 401 may have settled the question in the meantime.
        if (get().configIndeterminate) void get().probe();
      }, reprobeDelayMs);
      reprobeDelayMs = Math.min(reprobeDelayMs * 2, REPROBE_MAX_MS);
      return;
    }
    reprobeDelayMs = REPROBE_FIRST_MS;
    set({ configIndeterminate: false });
    try {
      const me = await getAuthMe();
      if (!me) {
        set({ status: 'signed-out', user: null });
        return;
      }
      if (await reconcileUnlessTemporary(me)) {
        window.location.reload();
        return;
      }
      set({ status: enterAccount(me), user: me });
    } catch (err) {
      // Auth is on but /auth/me is unreachable or erroring. Signed-out is the
      // safe read: it shows a login screen the user can retry from, whereas
      // 'disabled' would render the full UI whose every request will 401.
      set({
        status: 'signed-out', user: null,
        error: err instanceof AccountStorageUnavailableError ? err.message : null,
      });
    }
  },

  signIn: async (username, password, rememberMe) => {
    if (get().busy) return false;
    set({ busy: true, error: null });
    holdTemporaryPassword(null);
    try {
      const me = await loginRequest(username, password, rememberMe);
      holdTemporaryPassword(me.mustChangePassword ? password : null);
      if (await reconcileUnlessTemporary(me)) {
        window.location.reload();
        return true;
      }
      set({ status: enterAccount(me), user: me, busy: false, error: null });
      return true;
    } catch (err) {
      if (err instanceof AccountStorageUnavailableError) {
        stopAccountSyncs();
        set({ status: 'signed-out', user: null, busy: false, error: err.message });
        return false;
      }
      set({
        busy: false,
        error:
          err instanceof AuthRequiredError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Sign-in failed. Please try again.',
      });
      return false;
    }
  },

  changePassword: async (currentPassword, newPassword) => {
    if (get().busy) return false;
    set({ busy: true, error: null });
    try {
      await changePasswordRequest(
        currentPassword || heldTemporaryPassword || '',
        newPassword,
        get().user?.rememberMe,
      );
    } catch (err) {
      // Whatever went wrong, the form asks for the password itself from now
      // on, so a held one that the server refused cannot be retried blind.
      holdTemporaryPassword(null);
      set({
        busy: false,
        error: err instanceof Error ? err.message : 'Could not change password.',
      });
      return false;
    }
    // Re-probe rather than assuming: the flag lives on the server, and this is
    // the one transition where guessing wrong locks the user out of the app.
    holdTemporaryPassword(null);
    set({ busy: false, error: null });
    await get().probe();
    return true;
  },

  signOut: async () => {
    if (get().status === 'disabled') return;
    const bridge = nativeSignOutBridge();
    if (bridge) {
      try {
        bridge.postMessage({});
      } catch {
        // Nothing to fall back to that would not race the app's own sign-out.
      }
      return;
    }
    set({ busy: true });
    try {
      if (isInNativeApp()) {
        // An app without the bridge: its device pairing would outlive the
        // session and keep this account's notifications on the device.
        await removeMyAppTargets().catch(() => {});
      }
      // Drop this browser's push registration first, while the session cookie
      // is still valid for the server-side delete: a registration that
      // survives sign-out keeps sending this account's notifications to
      // whoever holds a shared device next. Best-effort — the teardown
      // swallows its own failures, and even a rejection must not stop the
      // sign-out itself.
      await teardownPushSubscription().catch(() => {});
      await logoutRequest();
    } catch {
      // Swallowed, not rethrown: the callers are click handlers that fire this
      // as `void signOut()`, so a rejection here surfaces as an unhandled
      // promise rejection and nothing else. There is no recovery to offer.
    } finally {
      // Drop the local session even if the request failed — leaving the user
      // apparently signed in after they asked to leave is the worse outcome,
      // and the next request will 401 anyway.
      holdTemporaryPassword(null);
      set({ status: 'signed-out', user: null, busy: false, error: null });
      stopAccountSyncs();
    }
  },

  handleUnauthorized: () => {
    // An in-flight request can get a 401 while the startup probe is retrying.
    if (get().configIndeterminate) {
      unauthorizedProbe ??= get().probe().finally(() => { unauthorizedProbe = null; });
      void unauthorizedProbe.then(() => {
        if (get().status === 'signed-out') set({ error: 'Could not reach the server at startup. Please sign in.' });
      });
      return;
    }
    // Only meaningful once we know auth is on. A 401 while really 'disabled'
    // comes from something else (an unrelated endpoint) and must not throw up
    // a login screen on a single-user install.
    const status = get().status;
    if (status === 'disabled' || status === 'unknown' || status === 'signed-out') return;
    // Other packs' routes answer 401 for reasons of their own (Lora Manager's
    // early-access downloads, Manager while busy), so only /auth/me can say
    // the session is gone. An unreachable server keeps the session.
    sessionCheck ??= getAuthMe()
      .then((me) => me === null, () => false)
      .finally(() => { sessionCheck = null; });
    void sessionCheck.then((lost) => {
      if (!lost || get().status !== status) return;
      holdTemporaryPassword(null);

      stopAccountSyncs();
      // Say why the login form is suddenly back: a bare form after hours of
      // use reads as a bug, not as an expiry.
      set({
        status: 'signed-out',
        user: null,
        error: 'Your session expired. Please sign in again.',
      });
    });
  },
}));

function holdTemporaryPassword(password: string | null): void {
  heldTemporaryPassword = password;
  useAuthStore.setState({ temporaryPasswordHeld: password !== null });
}
