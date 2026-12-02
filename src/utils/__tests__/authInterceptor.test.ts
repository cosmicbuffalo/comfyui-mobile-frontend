import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/hooks/useAuth';
import { setTabAccountId } from '@/utils/accountSync';
import {
  installAuthInterceptor,
  resetAuthInterceptorForTests,
} from '@/utils/authInterceptor';

function response(status: number) {
  return { ok: status < 400, status, json: async () => ({}) } as Response;
}

describe('installAuthInterceptor', () => {
  let originalFetch: typeof window.fetch;
  let inner: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetAuthInterceptorForTests();
    originalFetch = window.fetch;
    inner = vi.fn(async () => response(200));
    window.fetch = inner as unknown as typeof window.fetch;
    useAuthStore.setState({ status: 'signed-in', user: null, error: null, busy: false });
  });

  afterEach(() => {
    setTabAccountId(null);
    window.fetch = originalFetch;
    resetAuthInterceptorForTests();
  });

  it('forwards arguments and returns the original response untouched', async () => {
    installAuthInterceptor();
    const expected = response(200);
    inner.mockResolvedValue(expected);
    const init = { method: 'POST', body: '{}' };
    const actual = await window.fetch('/mobile/api/files', init);
    expect(actual).toBe(expected);
    expect(inner).toHaveBeenCalledWith('/mobile/api/files', init);
  });

  it('binds account requests to the tab while preserving existing headers', async () => {
    setTabAccountId('u1');
    installAuthInterceptor();
    await window.fetch('/api/userdata/workflows', { headers: { Accept: 'application/json' } });
    const sent = inner.mock.calls[0] as unknown as [string, RequestInit];
    const headers = new Headers(sent[1].headers);
    expect(headers.get('X-CueForge-Account')).toBe('u1');
    expect(headers.get('Accept')).toBe('application/json');

    await window.fetch('/auth/me');
    await window.fetch('https://example.invalid/file');
    expect(inner).toHaveBeenNthCalledWith(2, '/auth/me', undefined);
    expect(inner).toHaveBeenNthCalledWith(3, 'https://example.invalid/file', undefined);
  });

  it('signs the user out when any API call 401s', async () => {
    installAuthInterceptor();
    inner.mockResolvedValue(response(401));
    await window.fetch('/mobile/api/files');
    // Confirmed through /auth/me, which 401s here too.
    await vi.waitFor(() => expect(useAuthStore.getState().status).toBe('signed-out'));
    expect(inner).toHaveBeenCalledWith('/auth/me', expect.anything());
  });

  it('keeps the session when only another pack\'s route 401s', async () => {
    installAuthInterceptor();
    inner.mockImplementation(async (input: RequestInfo | URL) =>
      response(String(input) === '/auth/me' ? 200 : 401));
    await window.fetch('/api/lm/download-model');
    await vi.waitFor(() => expect(inner).toHaveBeenCalledWith('/auth/me', expect.anything()));
    await Promise.resolve();
    await Promise.resolve();
    expect(useAuthStore.getState().status).toBe('signed-in');
  });

  it('ignores a 401 from another origin', async () => {
    installAuthInterceptor();
    inner.mockResolvedValue(response(401));
    await window.fetch('https://civitai.example/api/v1/models');
    expect(inner).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().status).toBe('signed-in');
  });

  it('leaves a single-user install alone', async () => {
    useAuthStore.setState({ status: 'disabled' });
    installAuthInterceptor();
    inner.mockResolvedValue(response(401));
    await window.fetch('/mobile/api/files');
    expect(useAuthStore.getState().status).toBe('disabled');
  });

  it.each(['/auth/login', '/auth/me', '/auth/config'])(
    'ignores the expected 401 from %s, which the auth flow handles itself',
    async (path) => {
      installAuthInterceptor();
      inner.mockResolvedValue(response(401));
      await window.fetch(path);
      // A wrong password must render as a form error, not tear down the screen
      // the user is typing into.
      expect(useAuthStore.getState().status).toBe('signed-in');
    },
  );

  it('handles Request and URL inputs, not just strings', async () => {
    installAuthInterceptor();
    inner.mockResolvedValue(response(401));
    await window.fetch(new URL('/auth/login', window.location.origin));
    expect(useAuthStore.getState().status).toBe('signed-in');

    await window.fetch(new URL('/mobile/api/files', window.location.origin));
    await vi.waitFor(() => expect(useAuthStore.getState().status).toBe('signed-out'));
  });

  it('does not react to ordinary failures', async () => {
    installAuthInterceptor();
    for (const status of [400, 403, 404, 500]) {
      inner.mockResolvedValue(response(status));
      await window.fetch('/mobile/api/files');
      expect(useAuthStore.getState().status).toBe('signed-in');
    }
  });

  it('propagates a rejected fetch rather than swallowing it', async () => {
    installAuthInterceptor();
    inner.mockRejectedValue(new TypeError('offline'));
    await expect(window.fetch('/mobile/api/files')).rejects.toThrow('offline');
  });

  it('only wraps once even if called again', async () => {
    installAuthInterceptor();
    const wrapped = window.fetch;
    installAuthInterceptor();
    expect(window.fetch).toBe(wrapped);
  });
});
