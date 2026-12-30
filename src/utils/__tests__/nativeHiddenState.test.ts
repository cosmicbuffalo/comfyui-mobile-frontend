import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useShowHiddenStore } from '@/hooks/useShowHidden';
import { installNativeHiddenState } from '@/utils/nativeHiddenState';

const MINUTE = 60_000;

describe('reporting hidden files to the iOS app', () => {
  const postMessage = vi.fn();
  let frames: FrameRequestCallback[] = [];
  let uninstall = () => {};

  const paint = async () => {
    for (let i = 0; i < 2; i += 1) {
      const due = frames;
      frames = [];
      due.forEach((frame) => frame(0));
    }
    await Promise.resolve();
    await Promise.resolve();
  };

  beforeEach(() => {
    frames = [];
    postMessage.mockClear();
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal('webkit', { messageHandlers: { cueforgeHiddenFiles: { postMessage } } });
    useShowHiddenStore.setState({
      showHidden: false, autoHideMinutes: 5, backgroundedAt: null, seenAt: null, lastActiveAt: null,
    });
  });

  afterEach(() => {
    uninstall();
    uninstall = () => {};
    vi.unstubAllGlobals();
  });

  it('reports the starting state', async () => {
    uninstall = installNativeHiddenState();
    await paint();
    expect(postMessage.mock.calls).toEqual([[{ showHidden: false }]]);
  });

  it('reports turning on at once, and off only after the page has repainted', async () => {
    uninstall = installNativeHiddenState();
    await paint();
    postMessage.mockClear();

    useShowHiddenStore.getState().setShowHidden(true);
    expect(postMessage.mock.calls).toEqual([[{ showHidden: true }]]);

    useShowHiddenStore.getState().setShowHidden(false);
    expect(postMessage).toHaveBeenCalledTimes(1);
    await paint();
    expect(postMessage).toHaveBeenLastCalledWith({ showHidden: false });
  });

  it('never reports off when it was turned back on before the repaint', async () => {
    useShowHiddenStore.setState({ showHidden: true });
    uninstall = installNativeHiddenState();
    useShowHiddenStore.getState().setShowHidden(false);
    useShowHiddenStore.getState().setShowHidden(true);
    await paint();
    expect(postMessage).not.toHaveBeenCalledWith({ showHidden: false });
  });

  it('expires a wait that ran out while away, and answers after the repaint', async () => {
    useShowHiddenStore.setState({ showHidden: true, backgroundedAt: Date.now() - 6 * MINUTE });
    uninstall = installNativeHiddenState();
    const settled = vi.fn();
    void window.__cueforgeSettleHidden!().then(settled);

    expect(useShowHiddenStore.getState().showHidden).toBe(false);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    await paint();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(false));
  });

  it('leaves the files showing on a return inside the wait', async () => {
    useShowHiddenStore.setState({ showHidden: true, backgroundedAt: Date.now() - MINUTE });
    uninstall = installNativeHiddenState();
    const settled = window.__cueforgeSettleHidden!();
    await paint();
    await expect(settled).resolves.toBe(true);
  });

  it('does nothing without the bridge', () => {
    vi.stubGlobal('webkit', undefined);
    uninstall = installNativeHiddenState();
    expect(window.__cueforgeSettleHidden).toBeUndefined();
  });
});
