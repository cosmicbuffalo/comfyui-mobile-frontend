import { afterEach, describe, expect, it, vi } from 'vitest';
import { queueThroughDomHost, registerDomHostBridge, takeRunArgs, type DomHostBridge } from '../bridge';

describe('queueThroughDomHost', () => {
  afterEach(() => { registerDomHostBridge(null); takeRunArgs(); vi.restoreAllMocks(); });

  it('drops the run arguments when the wrapper chain throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    registerDomHostBridge({ queueThrough: () => { throw new Error('boom'); } } as unknown as DomHostBridge);
    expect(queueThroughDomHost(1, false, { sessionId: 'a' })).toBeNull();
    expect(takeRunArgs()).toEqual({});
  });
});

describe('listExtensions', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  it('asks again after a failed read instead of keeping an empty list', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, json: async () => ['/extensions/pack/a.js'] });
    vi.stubGlobal('fetch', fetchMock);
    const { listExtensions } = await import('../loader');
    expect(await listExtensions()).toEqual([]);
    expect(await listExtensions()).toEqual(['/extensions/pack/a.js']);
    expect(await listExtensions()).toEqual(['/extensions/pack/a.js']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks again after an error status', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ['/extensions/pack/a.js'] });
    vi.stubGlobal('fetch', fetchMock);
    const { listExtensions } = await import('../loader');
    expect(await listExtensions()).toEqual([]);
    expect(await listExtensions()).toEqual(['/extensions/pack/a.js']);
  });
});
