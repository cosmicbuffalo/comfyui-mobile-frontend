/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/comfySettingsClient', () => ({
  getComfySettings: vi.fn(async () => ({ 'Some.Setting': 7 })),
  setComfySetting: vi.fn(async () => {}),
}));

import { clientId } from '@/api/client/clientIdentity';
import { setDomHostSocket } from '../bridge';
import { api, app, loadSettings, passPromptThrough } from '../runtime/app';

const originals = { graphToPrompt: app.graphToPrompt, apiQueue: api.queuePrompt };
afterEach(() => {
  (app as any).graphToPrompt = originals.graphToPrompt;
  (api as any).queuePrompt = originals.apiQueue;
});

describe('extension runtime state', () => {
  it.each([
    ['/api/history?max_items=50', '/api/history?max_items=50'],
    ['/history?max_items=50', '/api/history?max_items=50'],
  ])('builds the stock URL for fetchApi(%s)', async (route, expected) => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await api.fetchApi(route);
      expect((fetchMock.mock.calls[0] as unknown[])[0]).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tells packs which websocket and client id the app queues and listens with, as stock\'s api does', () => {
    const socket = { readyState: WebSocket.OPEN } as WebSocket;
    setDomHostSocket(socket);
    expect(api.socket).toBe(socket);
    setDomHostSocket(null);
    expect(api.socket).toBeNull();
    expect(api.clientId).toBe(clientId);
  });

  it('keeps app.ui.settings.settingsLookup in step with loaded settings', async () => {
    const lookup = (app as any).ui.settings.settingsLookup;
    await loadSettings();
    expect((app as any).ui.settings.settingsLookup['Some.Setting']).toBe(7);
    expect(lookup['Some.Setting']).toBe(7);
  });

  it('gives each of two overlapping runs its own prompt and response', async () => {
    const graphToPrompt = app.graphToPrompt;
    const gates: Array<() => void> = [];
    (app as any).graphToPrompt = async function (this: unknown, ...args: unknown[]) {
      await new Promise<void>((resolve) => gates.push(resolve));
      return (graphToPrompt as any).apply(this, args);
    };
    const queuePrompt = api.queuePrompt;
    (api as any).queuePrompt = async function (number: number, data: any) {
      return queuePrompt.call(api, number, data);
    };
    const sent: string[] = [];
    const send = (id: string) => async (data: any) => {
      sent.push(`${id}:${Object.keys(data.output).join()}`);
      return new Response(JSON.stringify({ prompt_id: id }), { status: 200 });
    };
    const first = passPromptThrough({ output: { a: {} }, workflow: {} }, 0, send('A'));
    const second = passPromptThrough({ output: { b: {} }, workflow: {} }, 0, send('B'));
    for (let i = 0; i < 20 && gates.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 0));
      gates.shift()?.();
    }
    while (gates.length) gates.shift()!();
    const [ra, rb] = await Promise.all([first, second]);
    expect(await ra!.response!.json()).toEqual({ prompt_id: 'A' });
    expect(await rb!.response!.json()).toEqual({ prompt_id: 'B' });
    expect(sent).toEqual(['A:a', 'B:b']);
  });
});
