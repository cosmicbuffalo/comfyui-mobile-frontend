/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, app, passPromptThrough, queueThrough, setLoadingPack, setQueueHandlers } from '../runtime/app';

const originals = { appQueue: app.queuePrompt, graphToPrompt: app.graphToPrompt, apiQueue: api.queuePrompt };

afterEach(() => {
  setLoadingPack(null);
  (app as any).queuePrompt = originals.appQueue;
  (app as any).graphToPrompt = originals.graphToPrompt;
  (api as any).queuePrompt = originals.apiQueue;
  setQueueHandlers(null);
});

const ok = () => new Response(JSON.stringify({ prompt_id: 'p1' }), { status: 200 });

describe('queue wrappers', () => {
  it('sends the prompt as is when no extension wrapped anything', async () => {
    expect(await passPromptThrough({ output: {}, workflow: {} }, 0, async () => ok())).toBeNull();
    expect(queueThrough(1, false)).toBeNull();
  });

  it('hands the prompt through graphToPrompt and api.queuePrompt wrappers to the app\'s send', async () => {
    // The way VHS and Easy-Use wrap them.
    const graphToPrompt = app.graphToPrompt;
    (app as any).graphToPrompt = async function (this: unknown, ...args: unknown[]) {
      const res = await (graphToPrompt as any).apply(this, args);
      res.workflow.extra = { ...(res.workflow.extra ?? {}), VHS_MetadataImage: true };
      return res;
    };
    const queuePrompt = api.queuePrompt;
    let returned: unknown;
    (api as any).queuePrompt = async function (number: number, data: any) {
      data.workflow.seed_widgets = { 3: 0 };
      returned = await queuePrompt.call(api, number, data);
      return returned;
    };
    const send = vi.fn(async () => ok());
    const result = await passPromptThrough({ output: { 3: { inputs: {} } }, workflow: { nodes: [] } }, 0, send);
    expect(send).toHaveBeenCalledWith({ output: { 3: { inputs: {} } }, workflow: { nodes: [], extra: { VHS_MetadataImage: true }, seed_widgets: { 3: 0 } } }, 0, undefined);
    expect(result!.response!.status).toBe(200);
    expect(returned).toEqual({ prompt_id: 'p1' });
  });

  it('reports a run a wrapper declined to queue, and leaves a rejection to the app', async () => {
    (api as any).queuePrompt = async () => undefined;
    expect(await passPromptThrough({ output: {}, workflow: {} }, 0, async () => ok())).toEqual({ response: null });
    const queuePrompt = originals.apiQueue;
    (api as any).queuePrompt = async (n: number, d: any) => queuePrompt.call(api, n, d);
    const rejected = await passPromptThrough({ output: {}, workflow: {} }, 0, async () => new Response('{"error":"bad"}', { status: 400 }));
    expect(rejected!.response!.status).toBe(400);
  });

  it('runs Run through a wrapped app.queuePrompt, whose bottom is the app\'s own queue', async () => {
    const calls: string[] = [];
    setQueueHandlers({
      queue: async (count, front) => {
        calls.push(`app queue ${count} front=${front}`);
        // The app's queue, called from inside the chain, is not routed again.
        expect(queueThrough(count, front)).toBeNull();
        return true;
      },
      graphToPrompt: async () => ({ output: {}, workflow: {} }),
    });
    const queuePrompt = app.queuePrompt;
    (app as any).queuePrompt = async function (this: unknown, number: number, batchCount: number) {
      calls.push(`before ${number} x${batchCount}`);
      const r = await (queuePrompt as any).call(this, number, batchCount);
      calls.push('after');
      return r;
    };
    expect(await queueThrough(2, true)).toBe(true);
    expect(calls).toEqual(['before -1 x2', 'app queue 2 front=true', 'after']);
  });

  it('keeps out the wrappers of a pack whose queue behaviour the app ports itself', () => {
    const wrapper = async () => ({ output: {}, workflow: {} });
    setLoadingPack('feihou-toolbox');
    (app as any).graphToPrompt = wrapper;
    setLoadingPack('comfyui-videohelpersuite');
    expect(app.graphToPrompt).toBe(originals.graphToPrompt);
    (app as any).graphToPrompt = wrapper;
    expect(app.graphToPrompt).toBe(wrapper);
  });
});
