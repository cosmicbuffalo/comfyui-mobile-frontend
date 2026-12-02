import { afterEach, describe, expect, it, vi } from 'vitest';
import { importPack } from '../loader';
import { app, invokeAsync, setHookLimitHandler } from '../runtime/app';

// A pack script whose module never finishes evaluating.
vi.mock('/extensions/hang_pack/never.js', () => new Promise(() => {}));

afterEach(() => { vi.useRealTimers(); setHookLimitHandler(null); });

describe('how long the host waits on a pack', () => {
  it('reports a pack whose scripts never finish loading as a load error', async () => {
    vi.useFakeTimers();
    const waiting = importPack('hang_pack', ['/extensions/hang_pack/never.js']);
    let result: Awaited<typeof waiting> | undefined;
    void waiting.then((r) => { result = r; });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(result?.error).toMatch(/did not finish loading within 120 seconds/);
  });

  it('stops waiting for an awaited hook that never settles and names its extension', async () => {
    vi.useFakeTimers();
    const limited: string[] = [];
    setHookLimitHandler((_pack, message) => limited.push(message));
    app.registerExtension({ name: 'Hangs', setup: () => new Promise(() => {}) });
    let done = false;
    void invokeAsync('setup').then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(119_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(done).toBe(true);
    expect(limited[0]).toMatch(/Hangs\.setup/);
  });
});
