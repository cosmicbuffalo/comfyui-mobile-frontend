import { afterEach, describe, expect, it, vi } from 'vitest';
import { getComfySettings, setComfySetting } from '@/api/comfySettingsClient';

describe('comfySettingsClient', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('reads all settings from GET /api/settings', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ 'a.b': 'value' })));
    vi.stubGlobal('fetch', fetchMock);
    await expect(getComfySettings()).resolves.toEqual({ 'a.b': 'value' });
    expect(fetchMock).toHaveBeenCalledWith('/api/settings', { cache: 'no-store' });
  });

  it('writes one setting with POST /api/settings/{id} and the JSON value as body', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await setComfySetting('a.b', 'value');
    expect(fetchMock).toHaveBeenCalledWith('/api/settings/a.b', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '"value"',
    });
  });

  it('throws on a failed request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
    await expect(getComfySettings()).rejects.toThrow('Failed to read ComfyUI settings');
    await expect(setComfySetting('a.b', '')).rejects.toThrow('Failed to save ComfyUI setting a.b');
  });
});
