import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromServerRoot, packInStack, watchRefusals } from '../runtime/refusals';

const refused = (status: number, body: Record<string, unknown>) =>
  async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const adminOnly = refused(403, { error: 'upload_route_admin_only', code: 'upload_route_admin_only', why: 'writes into host folders' });
const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.useRealTimers());

describe('pack refusals', () => {
  it('finds the pack whose script made the call, in Chrome and Safari stacks', () => {
    expect(packInStack('Error\n    at watch (http://h/mobile/assets/index.js:1:2)\n    at saveNow (http://h/extensions/ExamplePack/js/save_3d/index.js:123:29)')).toBe('ExamplePack');
    expect(packInStack('watch@http://h/mobile/assets/index.js:1:2\nsaveNow@http://h/extensions/my%20pack/a.js:3:4')).toBe('my pack');
    expect(packInStack('Error\n    at save (http://h/mobile/assets/index.js:1:2)')).toBeNull();
  });

  it('sends a pack\'s page-relative address to the server\'s root, and leaves every other address and the app\'s own alone', async () => {
    expect(fromServerRoot('./example/api/list')).toBe('/example/api/list');
    expect(fromServerRoot('example/api/list?x=1')).toBe('/example/api/list?x=1');
    expect(fromServerRoot('../example/api/list')).toBe('/example/api/list');
    for (const kept of ['/api/x', '//h/x', 'https://h/x', 'data:text/plain,x', 'blob:http://h/1', '?x=1', '']) expect(fromServerRoot(kept)).toBe(kept);
    const url = new URL('http://h/x');
    expect(fromServerRoot(url)).toBe(url);
    const inner = vi.fn(async () => new Response('{}'));
    await watchRefusals(inner, () => 'ExamplePack', vi.fn())('./example/api/list', { cache: 'no-store' });
    expect(inner).toHaveBeenLastCalledWith('/example/api/list', { cache: 'no-store' });
    await watchRefusals(inner, () => null, vi.fn())('./own/file.json');
    expect(inner).toHaveBeenLastCalledWith('./own/file.json');
  });

  it('says why a pack\'s request was refused, once, and hands the answer back untouched', async () => {
    const toast = vi.fn();
    const f = watchRefusals(adminOnly, () => 'ExamplePack', toast);
    const response = await f('/api/example/upload', { method: 'POST' });
    expect(response.status).toBe(403);
    expect((await response.json()).why).toBe('writes into host folders');
    await f('/api/example/upload');
    await settle();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toMatchObject({ severity: 'warn', detail: expect.stringContaining('Only an administrator can upload') });
  });

  it('says it again after a while', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const toast = vi.fn();
    const f = watchRefusals(adminOnly, () => 'p', toast);
    await f('/x');
    await settle();
    vi.setSystemTime(Date.now() + 31_000);
    await f('/x');
    await settle();
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('leaves the app\'s own requests, and other failures alone', async () => {
    const toast = vi.fn();
    await watchRefusals(adminOnly, () => null, toast)('/x');
    await watchRefusals(refused(403, { error: 'forbidden' }), () => 'p', toast)('/x');
    await watchRefusals(async () => new Response('not json', { status: 403 }), () => 'p', toast)('/x');
    await settle();
    expect(toast).not.toHaveBeenCalled();
  });

});
