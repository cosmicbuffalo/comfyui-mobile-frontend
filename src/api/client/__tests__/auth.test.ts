import { afterEach, describe, expect, it, vi } from 'vitest';
import { changePassword, getAuthConfig } from '@/api/client/auth';

/**
 * The boot probe. Every install — including the single-user majority with no
 * auth node at all — blocks its first paint on this answer, so the two
 * properties that matter are: it can never throw, and it can never wait
 * forever. A wedged server without the timeout meant an infinite anonymous
 * splash on every boot.
 */
describe('getAuthConfig', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bounds the wait with an abort signal so a wedged server cannot hang boot', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // Parameters exist so the call tuple is typed and `init` can be read
      // back below.
      void input;
      void init;
      return { ok: true, text: async () => JSON.stringify({ enabled: false }) } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    await getAuthConfig();

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    // A timeout signal (AbortSignal.timeout) fires on its own; asserting the
    // deadline itself would mean waiting it out in real time, so the degrade
    // path is covered by the TimeoutError test below instead.
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });

  it('reports disabled when the request times out', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      // What undici raises when an AbortSignal.timeout signal fires.
      void init;
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }));

    // Disabled, but flagged as a guess: a gated server that was merely busy
    // will deny everything next, and the 401 handler needs to know it may
    // reopen the question.
    await expect(getAuthConfig()).resolves.toEqual({
      enabled: false, indeterminate: true,
    });
  });

  it('reports disabled on a plain network failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await expect(getAuthConfig()).resolves.toEqual({
      enabled: false, indeterminate: true,
    });
  });

  it('treats a 404 as a definite answer, not a guess', async () => {
    // No auth node on this server. Nothing will 401 later, and marking it
    // indeterminate would arm a recovery path that can never be right.
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
    await expect(getAuthConfig()).resolves.toEqual({
      enabled: false, indeterminate: false,
    });
  });

  it('treats a 2xx that is not JSON as no auth node', async () => {
    // A reverse proxy's fallback page answers every unknown path with 200 HTML.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '<!doctype html><html></html>',
    })));
    await expect(getAuthConfig()).resolves.toEqual({
      enabled: false, indeterminate: false,
    });
  });

  it('keeps startup indeterminate when the body stream fails after a 200', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => { throw new TypeError('body stream aborted'); },
    })));
    await expect(getAuthConfig()).resolves.toEqual({
      enabled: false, indeterminate: true,
    });
  });

  it('flags a server error as a guess', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 502 })));
    await expect(getAuthConfig()).resolves.toEqual({
      enabled: false, indeterminate: true,
    });
  });
});

describe('changePassword', () => {
  afterEach(() => vi.unstubAllGlobals());

  const refuse = (body: unknown) =>
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400, json: async () => body }) as Response));

  it('words the length refusal instead of showing its code', async () => {
    refuse({ error: 'password_too_short', minimum: 8 });
    await expect(changePassword('old', 'short')).rejects.toThrow('New password must be at least 8 characters.');
  });

  it('falls back to a sentence for a code it does not know', async () => {
    refuse({ error: 'invalid_body' });
    await expect(changePassword('old', 'new-password')).rejects.toThrow('Could not change password.');
  });
});
