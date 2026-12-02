import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/hooks/useAuth';
import { ACTIVE_MOBILE_USER_KEY } from '@/utils/accountState';
import { startAccountSyncs } from '@/utils/accountSync';

// The server-synced stores this pulls in start their syncs on a settled
// account; these tests count auth requests only (accountSyncBoot covers that).
vi.mock('@/utils/accountSync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/accountSync')>()),
  startAccountSyncs: vi.fn(),
}));

// Each auth case represents a fresh page; accountState.test.ts covers
// suspending storage and reloading after a failed switch within one page.
vi.mock('@/utils/idbStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/idbStorage')>()),
  persistedWritesSuspended: () => false,
}));

// The soft dependency, from the client side. The property that matters most:
// a server without the auth node installed must land in 'disabled' and stay
// there, because every other status paints a login screen the user of a
// single-user install can neither satisfy nor dismiss.

const ME = {
  id: 'u1',
  username: 'alice',
  role: 'admin' as const,
  groups: [],
  enabled: true,
};

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

/** Route fetch by pathname so tests read as "what the server answers". */
function stubServer(routes: Record<string, () => Response | Promise<Response>>) {
  // The `init` parameter is unused here but must exist in the signature so
  // tests can read back what was posted via fetchMock.mock.calls[n][1].
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = typeof input === 'string' ? input : String(input);
    const path = new URL(url, 'http://localhost').pathname;
    const route = routes[path];
    if (!route) throw new Error(`unstubbed request: ${path}`);
    return route();
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('useAuthStore', () => {
  beforeEach(() => {
    localStorage.clear();
    useAuthStore.setState({ status: 'unknown', user: null, error: null, busy: false, configIndeterminate: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('boot probe', () => {
    it('lands on disabled when the auth node is not installed (404)', async () => {
      stubServer({ '/auth/config': () => jsonResponse({}, 404) });
      await useAuthStore.getState().probe();
      expect(useAuthStore.getState().status).toBe('disabled');
    });

    it('lands on disabled when the node is installed but switched off', async () => {
      stubServer({ '/auth/config': () => jsonResponse({ enabled: false }) });
      await useAuthStore.getState().probe();
      expect(useAuthStore.getState().status).toBe('disabled');
    });

    it('keeps auth unknown when a network failure interrupts the startup probe', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
      await useAuthStore.getState().probe();
      expect(useAuthStore.getState()).toMatchObject({ status: 'unknown', configIndeterminate: true });
    });

    it('signs in from an existing session cookie', async () => {
      stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/me': () => jsonResponse(ME),
      });
      await useAuthStore.getState().probe();
      expect(useAuthStore.getState().status).toBe('signed-in');
      expect(useAuthStore.getState().user?.username).toBe('alice');
    });

    it('shows the login screen when enabled with no session', async () => {
      stubServer({
        '/auth/config': () => jsonResponse({}, 401),
        '/auth/me': () => jsonResponse({}, 401),
      });
      // A 401 on the public config route leaves the authentication mode unknown.
      await useAuthStore.getState().probe();
      expect(useAuthStore.getState().status).toBe('unknown');

      stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/me': () => jsonResponse({}, 401),
      });
      await useAuthStore.getState().probe();
      expect(useAuthStore.getState().status).toBe('signed-out');
    });

    it('prefers the login screen over the app when /auth/me errors on a gated server', async () => {
      stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/me': () => jsonResponse({}, 500),
      });
      await useAuthStore.getState().probe();
      // Rendering the app here would fire a burst of requests that all 401.
      expect(useAuthStore.getState().status).toBe('signed-out');
    });
  });

  describe('sign in', () => {
    it('waits for a verified account before syncing after an indeterminate boot', async () => {
      vi.mocked(startAccountSyncs).mockClear();
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
      await useAuthStore.getState().probe();
      expect(startAccountSyncs).not.toHaveBeenCalled();
      stubServer({ '/auth/login': () => jsonResponse(ME) });
      await useAuthStore.getState().signIn('alice', 'pw', true);
      expect(startAccountSyncs).toHaveBeenLastCalledWith('u1');
    });

    it('stores the user on success', async () => {
      stubServer({ '/auth/login': () => jsonResponse(ME) });
      const ok = await useAuthStore.getState().signIn('alice', 'pw', true);
      expect(ok).toBe(true);
      expect(useAuthStore.getState().status).toBe('signed-in');
      expect(useAuthStore.getState().error).toBeNull();
    });

    it('reports a bad password without distinguishing it from an unknown user', async () => {
      stubServer({ '/auth/login': () => jsonResponse({}, 401) });
      const ok = await useAuthStore.getState().signIn('alice', 'wrong', true);
      expect(ok).toBe(false);
      expect(useAuthStore.getState().status).not.toBe('signed-in');
      expect(useAuthStore.getState().error).toBe('Incorrect username or password.');
    });

    it('passes remember-me through to the server', async () => {
      const fetchMock = stubServer({ '/auth/login': () => jsonResponse(ME) });
      await useAuthStore.getState().signIn('alice', 'pw', false);
      const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
      expect(body).toEqual({ username: 'alice', password: 'pw', remember_me: false });
    });

    it('ignores a second submit while one is in flight', async () => {
      const fetchMock = stubServer({ '/auth/login': () => jsonResponse(ME) });
      const first = useAuthStore.getState().signIn('alice', 'pw', true);
      const second = useAuthStore.getState().signIn('alice', 'pw', true);
      expect(await second).toBe(false);
      await first;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('clears a previous error when retrying', async () => {
      stubServer({ '/auth/login': () => jsonResponse({}, 401) });
      await useAuthStore.getState().signIn('alice', 'wrong', true);
      expect(useAuthStore.getState().error).not.toBeNull();
      stubServer({ '/auth/login': () => jsonResponse(ME) });
      await useAuthStore.getState().signIn('alice', 'right', true);
      expect(useAuthStore.getState().error).toBeNull();
    });
  });

  describe('sign out', () => {
    it('drops the session even when the request fails', async () => {
      useAuthStore.setState({ status: 'signed-in', user: ME });
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
      await useAuthStore.getState().signOut();
      expect(useAuthStore.getState().status).toBe('signed-out');
      expect(useAuthStore.getState().user).toBeNull();
    });

    describe('inside the iOS app', () => {
      const asNativeApp = () => vi.spyOn(navigator, 'userAgent', 'get')
        .mockReturnValue('Mozilla/5.0 (iPhone) CueForgeiOS/4.0');
      const setBridge = (handler: unknown) => {
        (window as unknown as { webkit?: unknown }).webkit = handler === undefined
          ? undefined
          : { messageHandlers: { cueforgeSignOut: handler } };
      };
      afterEach(() => setBridge(undefined));

      it('hands sign-out to the app when it has the bridge, and does nothing else', async () => {
        asNativeApp();
        const postMessage = vi.fn();
        setBridge({ postMessage });
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await useAuthStore.getState().signOut();

        expect(postMessage).toHaveBeenCalledWith({});
        expect(fetchMock).not.toHaveBeenCalled();
        // The app ends the session and reloads the page; until then nothing changes.
        expect(useAuthStore.getState().status).toBe('signed-in');
      });

      it('without the bridge, unpairs the account\'s app devices before logging out', async () => {
        asNativeApp();
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const fetchMock = stubServer({
          '/mobile/api/push/app-targets/remove': () => jsonResponse({ ok: true, removed: 1 }),
          '/auth/logout': () => jsonResponse({}),
        });

        await useAuthStore.getState().signOut();

        const paths = fetchMock.mock.calls.map((call) =>
          new URL(String(call[0]), 'http://localhost').pathname,
        );
        const removeAt = paths.indexOf('/mobile/api/push/app-targets/remove');
        expect(removeAt).toBeGreaterThanOrEqual(0);
        expect(removeAt).toBeLessThan(paths.indexOf('/auth/logout'));
        expect(JSON.parse(String((fetchMock.mock.calls[removeAt][1] as RequestInit).body)))
          .toEqual({ all_mine: true });
        expect(useAuthStore.getState().status).toBe('signed-out');
      });

      it('uses the bridge whenever the app installed it, even without the UA marker', async () => {
        const postMessage = vi.fn();
        setBridge({ postMessage });
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await useAuthStore.getState().signOut();

        // A page logout first would revoke the token the app unpairs with.
        expect(postMessage).toHaveBeenCalledWith({});
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it('in a browser, never calls the app-device removal', async () => {
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const fetchMock = stubServer({ '/auth/logout': () => jsonResponse({}) });

        await useAuthStore.getState().signOut();

        expect(fetchMock.mock.calls.some((call) =>
          String(call[0]).includes('app-targets'))).toBe(false);
        expect(useAuthStore.getState().status).toBe('signed-out');
      });
    });

    it('does nothing on a single-user install', async () => {
      useAuthStore.setState({ status: 'disabled', user: null });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      await useAuthStore.getState().signOut();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(useAuthStore.getState().status).toBe('disabled');
    });

    /**
     * A push registration left behind on a shared device keeps delivering the
     * departing account's notifications to whoever picks the device up next —
     * presence-grade state, so it goes with the session. But it goes
     * best-effort: nothing about push may ever block a sign-out.
     */
    describe('the push registration', () => {
      const stubServiceWorker = (value: unknown) => {
        Object.defineProperty(globalThis.navigator, 'serviceWorker', {
          configurable: true,
          value,
        });
        return () => {
          delete (globalThis.navigator as { serviceWorker?: unknown }).serviceWorker;
        };
      };

      it('is deleted server-side and unsubscribed before the session dies', async () => {
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const unsubscribe = vi.fn(async () => true);
        const subscription = { endpoint: 'https://push.example/ep', unsubscribe };
        const restore = stubServiceWorker({
          getRegistration: vi.fn(async () => ({
            pushManager: { getSubscription: async () => subscription },
          })),
        });
        const fetchMock = stubServer({
          '/mobile/api/push/unsubscribe': () => jsonResponse({}),
          '/auth/logout': () => jsonResponse({}),
        });

        try {
          await useAuthStore.getState().signOut();
        } finally {
          restore();
        }

        expect(unsubscribe).toHaveBeenCalled();
        const paths = fetchMock.mock.calls.map((call) =>
          new URL(String(call[0]), 'http://localhost').pathname,
        );
        // The server delete needs the session cookie, so it must run before
        // /auth/logout invalidates it.
        expect(paths.indexOf('/mobile/api/push/unsubscribe'))
          .toBeLessThan(paths.indexOf('/auth/logout'));
        expect(useAuthStore.getState().status).toBe('signed-out');
      });

      it('cannot block the sign-out when the teardown rejects', async () => {
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const getRegistration = vi.fn(async () => {
          throw new Error('service worker gone');
        });
        const restore = stubServiceWorker({ getRegistration });
        const fetchMock = stubServer({ '/auth/logout': () => jsonResponse({}) });

        try {
          await useAuthStore.getState().signOut();
        } finally {
          restore();
        }

        expect(getRegistration).toHaveBeenCalled();
        expect(fetchMock.mock.calls.some((call) =>
          String(call[0]).includes('/auth/logout'),
        )).toBe(true);
        expect(useAuthStore.getState().status).toBe('signed-out');
      });

      it('still signs out when only the server delete fails', async () => {
        useAuthStore.setState({ status: 'signed-in', user: ME });
        const unsubscribe = vi.fn(async () => true);
        const restore = stubServiceWorker({
          getRegistration: vi.fn(async () => ({
            pushManager: {
              getSubscription: async () => ({
                endpoint: 'https://push.example/ep',
                unsubscribe,
              }),
            },
          })),
        });
        const fetchMock = stubServer({
          '/mobile/api/push/unsubscribe': () => jsonResponse({}, 500),
          '/auth/logout': () => jsonResponse({}),
        });

        try {
          await useAuthStore.getState().signOut();
        } finally {
          restore();
        }

        // The browser-side subscription still goes, and so does the session.
        expect(unsubscribe).toHaveBeenCalled();
        expect(fetchMock.mock.calls.some((call) =>
          String(call[0]).includes('/auth/logout'),
        )).toBe(true);
        expect(useAuthStore.getState().status).toBe('signed-out');
      });
    });
  });

  describe('handleUnauthorized', () => {
    it('bounces a signed-in user back to the login screen', async () => {
      stubServer({ '/auth/me': () => jsonResponse({}, 401) });
      useAuthStore.setState({ status: 'signed-in', user: ME });
      useAuthStore.getState().handleUnauthorized();
      await vi.waitFor(() => expect(useAuthStore.getState().status).toBe('signed-out'));
      expect(useAuthStore.getState().user).toBeNull();
    });

    it('says why the login form is suddenly back', async () => {
      stubServer({ '/auth/me': () => jsonResponse({}, 401) });
      useAuthStore.setState({ status: 'signed-in', user: ME, error: null });
      useAuthStore.getState().handleUnauthorized();
      await vi.waitFor(() => expect(useAuthStore.getState().error).toContain('session expired'));
    });

    // Lora Manager's early-access downloads and ComfyUI-Manager answer 401
    // for their own reasons; signing out on those read as a random logout.
    it('keeps a session /auth/me still vouches for', async () => {
      const fetchMock = stubServer({ '/auth/me': () => jsonResponse(ME) });
      useAuthStore.setState({ status: 'signed-in', user: ME, error: null });
      useAuthStore.getState().handleUnauthorized();
      useAuthStore.getState().handleUnauthorized();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await Promise.resolve();
      await Promise.resolve();
      expect(useAuthStore.getState().status).toBe('signed-in');
      // A burst of 401s asks once.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps the session when the check itself cannot reach the server', async () => {
      const fetchMock = vi.fn(async () => { throw new TypeError('offline'); });
      vi.stubGlobal('fetch', fetchMock);
      useAuthStore.setState({ status: 'signed-in', user: ME, error: null });
      useAuthStore.getState().handleUnauthorized();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await Promise.resolve();
      await Promise.resolve();
      expect(useAuthStore.getState().status).toBe('signed-in');
    });

    it('is inert on a single-user install', () => {
      useAuthStore.setState({ status: 'disabled', user: null });
      useAuthStore.getState().handleUnauthorized();
      expect(useAuthStore.getState().status).toBe('disabled');
    });

    it('is inert before the boot probe has finished', () => {
      useAuthStore.setState({ status: 'unknown', user: null });
      useAuthStore.getState().handleUnauthorized();
      expect(useAuthStore.getState().status).toBe('unknown');
    });
  });
});

/**
 * The link between the server's flag and the UI's state.
 *
 * The auth node refuses everything except `/auth/me` and `/auth/change-password`
 * for an account on a temporary password. If the store maps that account to
 * 'signed-in', the app mounts and every request 403s with no explanation — so
 * this mapping is the whole feature, on the client side.
 */
describe('a temporary password', () => {
  const TEMP_ME = { ...ME, mustChangePassword: true };

  beforeEach(() => {
    useAuthStore.setState({ status: 'unknown', user: null, error: null, busy: false });
  });

  it('lands in must-change-password when probing', async () => {
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/me': () => jsonResponse(TEMP_ME),
    });
    await useAuthStore.getState().probe();
    expect(useAuthStore.getState().status).toBe('must-change-password');
    expect(useAuthStore.getState().user?.username).toBe('alice');
  });

  it('lands there straight after signing in, too', async () => {
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/login': () => jsonResponse(TEMP_ME),
    });
    await useAuthStore.getState().signIn('alice', 'temporary-one', true);
    expect(useAuthStore.getState().status).toBe('must-change-password');
  });

  describe('straight from the sign-in form', () => {
    const reload = vi.fn();
    const original = window.location;

    beforeEach(() => {
      reload.mockReset();
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { ...original, reload },
      });
    });

    afterEach(() => {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    });

    // The server redirects a page load on a temporary password to its own
    // login page, so the account-switch reload would leave CueForge for a form
    // that asks the user to sign in again.
    it('does not reload for an account switch until the password is replaced', async () => {
      localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'previous-user');
      localStorage.setItem('outputs-storage', '{"their":"stuff"}');
      let cleared = false;
      stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/login': () => jsonResponse(TEMP_ME),
        '/auth/me': () => jsonResponse(cleared ? ME : TEMP_ME),
        '/auth/change-password': () => {
          cleared = true;
          return jsonResponse({ ok: true });
        },
      });
      await useAuthStore.getState().signIn('ada', 'temporary-one', true);
      expect(reload).not.toHaveBeenCalled();
      expect(useAuthStore.getState().status).toBe('must-change-password');
      expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('previous-user');

      await useAuthStore.getState().changePassword('', 'a-real-one');
      expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('u1');
      expect(localStorage.getItem('outputs-storage')).toBeNull();
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('reuses the sign-in password as the current one, once', async () => {
      const fetchMock = stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/login': () => jsonResponse(TEMP_ME),
        '/auth/me': () => jsonResponse(ME),
        '/auth/change-password': () => jsonResponse({ ok: true }),
      });
      await useAuthStore.getState().signIn('ada', 'temporary-one', true);
      expect(useAuthStore.getState().temporaryPasswordHeld).toBe(true);

      await useAuthStore.getState().changePassword('', 'a-real-one');
      const call = fetchMock.mock.calls.find(([input]) => String(input).includes('/auth/change-password'))!;
      expect(JSON.parse(String(call[1]?.body))).toMatchObject({
        current_password: 'temporary-one',
        new_password: 'a-real-one',
      });
      expect(useAuthStore.getState().temporaryPasswordHeld).toBe(false);
    });

    it('asks for the password itself after a refused change', async () => {
      stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/login': () => jsonResponse(TEMP_ME),
        '/auth/change-password': () => jsonResponse({ error: 'password_too_short' }, 400),
      });
      await useAuthStore.getState().signIn('ada', 'temporary-one', true);
      expect(await useAuthStore.getState().changePassword('', 'short')).toBe(false);
      expect(useAuthStore.getState().temporaryPasswordHeld).toBe(false);
    });

    it('holds nothing for an ordinary sign-in', async () => {
      stubServer({
        '/auth/config': () => jsonResponse({ enabled: true }),
        '/auth/login': () => jsonResponse(ME),
      });
      await useAuthStore.getState().signIn('ada', 'a-real-password', true);
      expect(useAuthStore.getState().temporaryPasswordHeld).toBe(false);
    });
  });

  it('signs in normally when the flag is absent', async () => {
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/login': () => jsonResponse(ME),
    });
    await useAuthStore.getState().signIn('alice', 'a-real-password', true);
    expect(useAuthStore.getState().status).toBe('signed-in');
  });

  it('lets the user back in once the server says the flag is gone', async () => {
    let cleared = false;
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/me': () => jsonResponse(cleared ? ME : TEMP_ME),
      '/auth/change-password': () => {
        cleared = true;
        return jsonResponse({ ok: true });
      },
    });
    await useAuthStore.getState().probe();
    expect(useAuthStore.getState().status).toBe('must-change-password');

    const ok = await useAuthStore.getState().changePassword('temporary-one', 'a-real-one');
    expect(ok).toBe(true);
    expect(useAuthStore.getState().status).toBe('signed-in');
  });

  it('keeps a "stay signed in" sign-in through the replacement', async () => {
    const fetchMock = stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/me': () => jsonResponse({ ...TEMP_ME, rememberMe: true }),
      '/auth/change-password': () => jsonResponse({ ok: true }),
    });
    await useAuthStore.getState().probe();
    await useAuthStore.getState().changePassword('temporary-one', 'a-real-one');
    const call = fetchMock.mock.calls.find(([input]) => String(input).includes('/auth/change-password'))!;
    expect(JSON.parse(String(call[1]?.body))).toMatchObject({ remember_me: true });
  });

  it('asks the server rather than assuming the change cleared the flag', async () => {
    // The flag lives on the server: a 200 from change-password means "password
    // replaced", not necessarily "you are free" — an admin can re-flag an
    // account, and only `/auth/me` knows. Assuming would mount an app whose
    // every request 403s, which is the exact failure this status exists to
    // prevent.
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/me': () => jsonResponse(TEMP_ME),   // still flagged, deliberately
      '/auth/change-password': () => jsonResponse({ ok: true }),
    });
    await useAuthStore.getState().probe();

    const ok = await useAuthStore.getState().changePassword('temporary-one', 'a-real-one');
    expect(ok).toBe(true);
    expect(useAuthStore.getState().status).toBe('must-change-password');
  });

  it('stays put and reports why when the change is refused', async () => {
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/me': () => jsonResponse(TEMP_ME),
      '/auth/change-password': () =>
        jsonResponse({ error: 'invalid_credentials' }, 400),
    });
    await useAuthStore.getState().probe();
    const ok = await useAuthStore.getState().changePassword('wrong', 'a-real-one');
    expect(ok).toBe(false);
    expect(useAuthStore.getState().status).toBe('must-change-password');
    expect(useAuthStore.getState().error).toContain('Current password is incorrect');
  });
});

describe('recovering from a config probe that could not reach the server', () => {
  beforeEach(() => {
    useAuthStore.setState({
      status: 'unknown', user: null, error: null, configIndeterminate: false,
    });
  });

  it('a 401 reopens the question when disabled was only a guess', async () => {
    // /auth/config timed out (ComfyUI's loop blocks longer than 4s whenever it
    // loads a model), so the app rendered as if ungated. Every request is now
    // being denied, and before this the UI just sat there empty.
    stubServer({
      '/auth/config': () => jsonResponse({ enabled: true }),
      '/auth/me': () => jsonResponse({ error: 'unauthorized' }, 401),
    });
    useAuthStore.setState({ status: 'unknown', configIndeterminate: true });

    useAuthStore.getState().handleUnauthorized();
    await vi.waitFor(() => expect(useAuthStore.getState().status).toBe('signed-out'));

    expect(useAuthStore.getState().error).toMatch(/sign in/i);
    // Cleared, so a later stray 401 does not re-trigger the recovery.
    expect(useAuthStore.getState().configIndeterminate).toBe(false);
  });

  it('a 401 from another route keeps a single-user server ungated once the config answers', async () => {
    // Other packs answer 401 for reasons of their own; on a server with no
    // auth node that must not strand the user on a login screen.
    const fetchMock = stubServer({
      '/auth/config': () => jsonResponse({}, 404),
      '/auth/me': () => jsonResponse({}, 404),
    });
    useAuthStore.setState({ status: 'unknown', configIndeterminate: true });

    useAuthStore.getState().handleUnauthorized();
    useAuthStore.getState().handleUnauthorized();
    await vi.waitFor(() => expect(useAuthStore.getState().configIndeterminate).toBe(false));

    expect(useAuthStore.getState().status).toBe('disabled');
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/auth/config'))).toHaveLength(1);
  });

  it('asks /auth/config again until the server answers, then runs the account check', async () => {
    vi.useFakeTimers();
    try {
      let configReachable = false;
      stubServer({
        '/auth/config': () => {
          if (!configReachable) throw new DOMException('timed out', 'TimeoutError');
          return jsonResponse({ enabled: true });
        },
        '/auth/me': () => jsonResponse(ME),
      });

      await useAuthStore.getState().probe();
      expect(useAuthStore.getState()).toMatchObject({ status: 'unknown', configIndeterminate: true });

      // Still busy on the first retry: back off and keep asking.
      await vi.advanceTimersByTimeAsync(2000);
      expect(useAuthStore.getState().status).toBe('unknown');

      configReachable = true;
      await vi.advanceTimersByTimeAsync(4000);
      // A valid session never 401s, so before the re-probe this stayed
      // 'disabled' for the page's life: no Account section, no Sign out, and
      // no reconcile of the cached state against the account.
      expect(useAuthStore.getState()).toMatchObject({
        status: 'signed-in', configIndeterminate: false,
      });
      expect(useAuthStore.getState().user?.id).toBe('u1');
      expect(localStorage.getItem(ACTIVE_MOBILE_USER_KEY)).toBe('u1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops asking once the server gives a real answer', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = stubServer({ '/auth/config': () => jsonResponse({}, 404) });
      await useAuthStore.getState().probe();
      await vi.advanceTimersByTimeAsync(60000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(useAuthStore.getState()).toMatchObject({ status: 'disabled', configIndeterminate: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 401 is still ignored when the server really said disabled', () => {
    // A single-user install must never be thrown a login screen by a 401 from
    // some unrelated endpoint.
    useAuthStore.setState({ status: 'disabled', configIndeterminate: false });

    useAuthStore.getState().handleUnauthorized();

    expect(useAuthStore.getState().status).toBe('disabled');
  });
});
