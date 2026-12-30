import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetManagerQueue, startManagerQueue } from '../customNodesManagerClient';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('manager queue-control request shape', () => {
  it('declares its POST as JSON, which Manager 3.43.2 requires, and sends the GET without a body', async () => {
    const calls: RequestInit[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(init);
      return new Response('', { status: init.method === 'POST' ? 405 : 200 });
    }));
    await startManagerQueue();
    expect(new Headers(calls[0].headers).get('Content-Type')).toBe('application/json');
    expect(calls[0].body).toBe('{}');
    expect(calls[1].method).toBe('GET');
    expect(calls[1].body).toBeUndefined();
  });
});

describe('manager queue-control method fallback', () => {
  it('falls back to GET when POST returns 405 (Manager registers it as GET)', async () => {
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts?: { method?: string }) => {
        methods.push(opts?.method ?? 'GET');
        return opts?.method === 'POST'
          ? new Response('405: Method Not Allowed', { status: 405 })
          : new Response('', { status: 200 });
      }),
    );
    await resetManagerQueue();
    expect(methods).toEqual(['POST', 'GET']);
  });

  it('uses POST directly when it succeeds (no fallback)', async () => {
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts?: { method?: string }) => {
        methods.push(opts?.method ?? 'GET');
        return new Response('', { status: 200 });
      }),
    );
    await startManagerQueue();
    expect(methods).toEqual(['POST']);
  });

  it('throws on a non-405 failure without retrying', async () => {
    const methods: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, opts?: { method?: string }) => {
        methods.push(opts?.method ?? 'GET');
        return new Response('boom', { status: 500 });
      }),
    );
    await expect(resetManagerQueue()).rejects.toThrow();
    expect(methods).toEqual(['POST']);
  });
});
