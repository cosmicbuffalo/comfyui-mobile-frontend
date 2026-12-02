import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useGenerationSettings', () => ({
  useGenerationSettingsStore: { getState: () => ({ webpPreviewEnabled: true }) },
}));

const LEGACY_KEY = 'comfyui-mobile-client-id';

beforeEach(() => {
  vi.resetModules();
  window.name = '';
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.name = '';
  localStorage.clear();
});

describe('client identity when browser storage is unavailable', () => {
  it.each(['getItem', 'removeItem'] as const)('loads the API client when %s throws', async (method) => {
    const storage = { getItem: vi.fn(() => 'mobile-legacy'), setItem: vi.fn(), removeItem: vi.fn() };
    storage[method].mockImplementation(() => {
      throw new DOMException('Browser storage is unavailable', 'SecurityError');
    });
    vi.stubGlobal('localStorage', storage);

    const { clientId } = await import('../client/base');

    expect(clientId).toMatch(/^mobile-[a-z0-9]+$/);
    expect((await import('../client/base')).clientId).toBe(clientId);
  });
});

describe('client identity per tab', () => {
  it('keeps the id across a reload of the same tab', async () => {
    const first = (await import('../client/base')).clientId;
    vi.resetModules();
    expect((await import('../client/base')).clientId).toBe(first);
  });

  it('gives a second tab its own id instead of sharing one through localStorage', async () => {
    const tabA = (await import('../client/base')).clientId;
    // A new tab shares localStorage but starts with an empty window.name.
    window.name = '';
    vi.resetModules();
    const tabB = (await import('../client/base')).clientId;

    expect(tabB).not.toBe(tabA);
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
  });

  it('lets the first tab after an update take over the old browser-wide id, once', async () => {
    localStorage.setItem(LEGACY_KEY, 'mobile-legacy');

    expect((await import('../client/base')).clientId).toBe('mobile-legacy');
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();

    window.name = '';
    vi.resetModules();
    expect((await import('../client/base')).clientId).not.toBe('mobile-legacy');
  });

  it('ignores a window name it could not have written', async () => {
    window.name = 'some other page&clientId=x';
    const { clientId } = await import('../client/base');
    expect(clientId).toMatch(/^mobile-[a-z0-9]+$/);
  });

  it('takes a fresh id on rotation, keeps it for a reload, and exposes it live', async () => {
    const base = await import('../client/base');
    const before = base.clientId;
    const next = base.rotateClientId();

    expect(next).not.toBe(before);
    expect(base.clientId).toBe(next);
    vi.resetModules();
    expect((await import('../client/base')).clientId).toBe(next);
  });

  it('forgets the id so the next load picks a new one', async () => {
    const base = await import('../client/base');
    const before = base.clientId;
    base.forgetClientId();
    vi.resetModules();
    expect((await import('../client/base')).clientId).not.toBe(before);
  });
});

describe('isClientIdInUse', () => {
  it('reads the multiuser gate refusing a second socket for the id', async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ error: 'socket_id_in_use', code: 'socket_id_in_use' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const { isClientIdInUse } = await import('../client/base');

    await expect(isClientIdInUse('mobile-a b')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/ws?clientId=mobile-a%20b', expect.anything());
  });

  it.each([
    ['stock rejecting a non-upgrade request', 400, 'No WebSocket UPGRADE hdr'],
    ['a signed-out session', 401, '{"error":"auth_required"}'],
    ['another 409', 409, '{"error":"something_else"}'],
  ])('is false for %s', async (_label, status, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));
    const { isClientIdInUse } = await import('../client/base');
    await expect(isClientIdInUse('mobile-x')).resolves.toBe(false);
  });

  it('is false when the server cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const { isClientIdInUse } = await import('../client/base');
    await expect(isClientIdInUse('mobile-x')).resolves.toBe(false);
  });
});

describe('reconnectDelayMs', () => {
  it('backs off from 2 s and caps at 10 s', async () => {
    const { reconnectDelayMs } = await import('../client/base');
    expect([1, 2, 3, 4, 5, 6, 20].map(reconnectDelayMs)).toEqual([2000, 4000, 8000, 10000, 10000, 10000, 10000]);
  });
});
