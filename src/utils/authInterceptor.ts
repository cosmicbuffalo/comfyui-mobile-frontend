import { useAuthStore } from '@/hooks/useAuth';
import { getTabAccountId } from './accountSync';
import { suspendPersistedWrites } from './idbStorage';

// Tie same-origin requests to the tab's reconciled account. Cookies belong to
// the entire origin and another tab can change them before storage events arrive.
// `/auth/login` answers 401 for a wrong password — that is a form error the
// login screen renders itself, not an expired session. `/auth/config` is public
// and `/auth/me` returning 401 is how the boot probe learns there's no session.
const SELF_HANDLED = /^\/auth\//;

/** The same-origin path requested, or null for another origin's request. */
function pathOf(input: RequestInfo | URL): string | null {
  try {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin ? url.pathname : null;
  } catch {
    return null;
  }
}

let installed = false;

export function installAuthInterceptor(): void {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') {
    return;
  }
  installed = true;
  const originalFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = pathOf(input);
    const accountId = getTabAccountId();
    let options = init;
    if (accountId && path !== null && path !== '/auth/me') {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set('X-CueForge-Account', accountId);
      options = { ...init, headers };
    }
    const response = await originalFetch(input, options);
    if (accountId && path !== null && response.status === 409
        && response.headers.get('X-CueForge-Account-Changed') === '1') {
      suspendPersistedWrites();
      window.location.reload();
    } else if (response.status === 401 && path !== null && !SELF_HANDLED.test(path)) {
      useAuthStore.getState().handleUnauthorized();
    }
    return response;
  };
}

/** Test seam — lets a suite reinstall against a fresh fetch stub. */
export function resetAuthInterceptorForTests(): void {
  installed = false;
}
