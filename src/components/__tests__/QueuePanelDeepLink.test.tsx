import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueuePanel } from '@/components/QueuePanel';
import { resetHistoryModuleState, useHistoryStore } from '@/hooks/useHistory';
import { resetQueueModuleState } from '@/hooks/useQueue';
import { useNavigationStore } from '@/hooks/useNavigation';
import { useOutputsStore } from '@/hooks/useOutputs';
import {
  useNotificationDeepLinkListeners,
  useNotificationDeepLinkStore,
} from '@/hooks/useNotificationDeepLink';

// App mounts the listeners; the panel only consumes what they arm.
function Harness(props: Parameters<typeof QueuePanel>[0]) {
  useNotificationDeepLinkListeners();
  return <QueuePanel {...props} />;
}

// App's real shape: the queue panel is lazy and only exists once the queue is
// the current (or a previously visited) panel.
function LazyQueueApp(props: Parameters<typeof QueuePanel>[0]) {
  useNotificationDeepLinkListeners();
  const currentPanel = useNavigationStore((s) => s.currentPanel);
  return currentPanel === 'queue' ? <QueuePanel {...props} /> : <div>workflow</div>;
}

// KNOWN ISSUE — this file is order-dependent. It passes alone and in the
// default order; under `vitest --sequence.shuffle` roughly three of its cases
// can still fail, always with "expected 'Queue is empty…' to contain
// 'Loading...'" — the panel's first fetch resolves when the test wants it to
// stall. Clearing the two modules' scope-level caches below removed most of it
// (nine failures down to three); the remainder was not isolated. Resetting the
// history store's other fields was tried and made it *worse* (three up to
// five), so something in the current shape is compensating and the obvious next
// guess is wrong. Left as-is rather than papered over: a test that passes for a
// reason nobody understands is worse than one that is honestly flaky.
//
// Exercise the ?prompt_id=<id> push-notification deep link end-to-end at the
// component level: the panel must switch navigation to the queue, strip the
// param from the URL, and — once the prompt's history entry is present — open
// the viewer (via onImageClick) at that prompt's first image. Errored prompts
// (no outputs) must NOT open the viewer.

const emptyJson = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

function makeHistoryEntry(promptId: string, withOutputs: boolean) {
  return {
    prompt_id: promptId,
    timestamp: 100,
    outputs: withOutputs
      ? { images: [{ filename: `${promptId}.png`, subfolder: '', type: 'output' }] }
      : { images: [] },
    prompt: {},
    success: withOutputs,
  };
}

describe('QueuePanel prompt_id deep link', () => {
  let container: HTMLDivElement;
  let root: Root;
  let serviceWorkerMessages: EventTarget;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    serviceWorkerMessages = new EventTarget();
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        addEventListener: serviceWorkerMessages.addEventListener.bind(serviceWorkerMessages),
        removeEventListener: serviceWorkerMessages.removeEventListener.bind(serviceWorkerMessages),
      },
    });
    // Backend endpoints the panel touches on mount (queue + history + metadata).
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/queue')) {
        return emptyJson({ queue_running: [], queue_pending: [] });
      }
      if (url.startsWith('/mobile/api/files/state?')) {
        return emptyJson({ favorite: [], reject: [], hidden: [] });
      }
      return emptyJson({});
    }));
    useHistoryStore.setState({ history: [] });
    useOutputsStore.setState({ hiddenIds: [] });
    useNavigationStore.setState({ currentPanel: 'workflow' });
    useNotificationDeepLinkStore.setState({ pendingPromptId: null });
    // Both hooks memoise at module scope — an in-flight fetch and a signature of
    // the last /history payload — which is deliberate (the caches must survive
    // component remounts within a session) and which also means they survive a
    // whole test FILE. Whichever file happens to run before this one leaves a
    // signature behind, and the panel's first fetch then short-circuits as
    // "nothing changed" and never shows its loading state. Clearing the state
    // this file depends on belongs here rather than in a global hook: a dozen
    // other files `vi.mock` these modules, and reaching into their registries
    // would break them.
    resetHistoryModuleState();
    resetQueueModuleState();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState({}, '', '/');
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('keeps loading and retries when the initial history request is canceled', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let historyAttempts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/mobile/api/history-page')) {
        historyAttempts += 1;
        if (historyAttempts === 1) throw new TypeError('Load failed');
        return emptyJson({ history: {}, has_more: false, cursor_found: true });
      }
      if (url.includes('/queue')) {
        return emptyJson({ queue_running: [], queue_pending: [] });
      }
      if (url.startsWith('/mobile/api/files/state?')) {
        return emptyJson({ favorite: [], reject: [], hidden: [] });
      }
      return emptyJson({});
    }));

    await act(async () => {
      root.render(<Harness visible />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Loading...');
    expect(container.textContent).not.toContain('Queue is empty');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(historyAttempts).toBe(2);
    expect(container.textContent).toContain('Queue is empty');
    errorSpy.mockRestore();
  });

  it('waits for the first completed card media before revealing the next card', async () => {
    const rawHistory = Object.fromEntries(['newer', 'older'].map((promptId, index) => [
      promptId,
      {
        prompt: [1, promptId, {}, {}, []],
        outputs: {
          '9': {
            images: [{ filename: `${promptId}.png`, subfolder: '', type: 'output' }],
          },
        },
        status: {
          status_str: 'success',
          completed: true,
          messages: [
            ['execution_start', { timestamp: 200 - index * 100 }],
            ['execution_success', { timestamp: 250 - index * 100 }],
          ],
        },
      },
    ]));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/mobile/api/history-page')) {
        return emptyJson({ history: rawHistory, has_more: false, cursor_found: true });
      }
      if (url.includes('/queue')) {
        return emptyJson({ queue_running: [], queue_pending: [] });
      }
      if (url.startsWith('/mobile/api/files/state?')) {
        return emptyJson({ favorite: [], reject: [], hidden: [] });
      }
      return emptyJson({});
    }));

    await act(async () => {
      root.render(<Harness visible />);
      await Promise.resolve();
    });

    expect(container.querySelectorAll('[data-queue-item-id]')).toHaveLength(1);
    const firstImage = container.querySelector<HTMLImageElement>('img[alt="Generation"]');
    expect(firstImage).not.toBeNull();

    await act(async () => {
      firstImage?.dispatchEvent(new Event('load'));
      await Promise.resolve();
    });

    expect(container.querySelectorAll('[data-queue-item-id]')).toHaveLength(2);
  });

  it('opens the viewer on the deep-linked prompt outputs and strips the param', async () => {
    window.history.replaceState({}, '', '/?prompt_id=notified');
    // Newer unrelated entry first: the deep-linked prompt must be found by id,
    // not by position.
    useHistoryStore.setState({
      history: [
        { ...makeHistoryEntry('other', true), timestamp: 200 },
        makeHistoryEntry('notified', true),
      ] as never,
    });
    const onImageClick = vi.fn();

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
    });

    // Param consumed so a manual reload doesn't replay the deep link.
    expect(window.location.search).not.toContain('prompt_id');
    // Navigation forced to the queue panel.
    expect(useNavigationStore.getState().currentPanel).toBe('queue');

    expect(onImageClick).toHaveBeenCalledTimes(1);
    const [images, index, enableFollowQueue] = onImageClick.mock.calls[0];
    expect(images[index].promptId).toBe('notified');
    // 'other' is newer, so 'notified' is not the top done item.
    expect(enableFollowQueue).toBe(false);
  });

  it('fetches history for a prompt that was not in the loaded window', async () => {
    // The real notification-click path: the app was on another panel when the
    // run finished, so its history poll (gated on `visible`) never fetched it.
    // The panel's initial load must be COMPLETE and the prompt absent at
    // dispatch — that is the state in which the old code concluded, from its own
    // load flag, that the prompt would never arrive and dropped the deep link.
    const onImageClick = vi.fn();
    const fetchHistory = vi
      .spyOn(useHistoryStore.getState(), 'fetchHistory')
      .mockResolvedValue(true);

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
    fetchHistory.mockClear();

    // Only now does the run land server-side.
    fetchHistory.mockImplementation(async () => {
      useHistoryStore.setState({
        history: [makeHistoryEntry('late-arrival', true)] as never,
      });
      return true;
    });

    await act(async () => {
      serviceWorkerMessages.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mobile-notification-click',
          url: `${window.location.origin}/mobile/?prompt_id=late-arrival`,
        },
      }));
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    expect(fetchHistory).toHaveBeenCalled();
    expect(onImageClick).toHaveBeenCalledTimes(1);
    expect(onImageClick.mock.calls[0][0][onImageClick.mock.calls[0][1]].promptId)
      .toBe('late-arrival');
  });

  it('re-arms for a second tap on the same notification', async () => {
    // The first tap gives up (the run has aged out of history). Tapping the same
    // still-present notification again must try again rather than silently
    // doing nothing for the rest of the session.
    const onImageClick = vi.fn();
    const fetchHistory = vi
      .spyOn(useHistoryStore.getState(), 'fetchHistory')
      .mockResolvedValue(true);

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    const tap = async () => {
      await act(async () => {
        serviceWorkerMessages.dispatchEvent(new MessageEvent('message', {
          data: {
            type: 'mobile-notification-click',
            url: `${window.location.origin}/mobile/?prompt_id=twice`,
          },
        }));
        await Promise.resolve();
      });
      await act(async () => { await Promise.resolve(); });
    };

    await tap();
    fetchHistory.mockClear();

    // Second tap: this time the run is there.
    fetchHistory.mockImplementation(async () => {
      useHistoryStore.setState({ history: [makeHistoryEntry('twice', true)] as never });
      return true;
    });
    await tap();

    expect(fetchHistory).toHaveBeenCalled();
    expect(onImageClick).toHaveBeenCalledTimes(1);
  });

  it('gives up when the fetch comes back without the prompt', async () => {
    // Cleared history, or a notification from another server: stop waiting
    // rather than leaving the deep link armed forever.
    const onImageClick = vi.fn();
    vi.spyOn(useHistoryStore.getState(), 'fetchHistory').mockResolvedValue(true);

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });
    await act(async () => {
      serviceWorkerMessages.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mobile-notification-click',
          url: `${window.location.origin}/mobile/?prompt_id=never-existed`,
        },
      }));
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    expect(onImageClick).not.toHaveBeenCalled();

    // Disarmed means the user can leave the queue and stay gone — an armed
    // deep link would snap the panel back on the next render.
    await act(async () => {
      useNavigationStore.getState().setCurrentPanel('workflow');
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
    expect(useNavigationStore.getState().currentPanel).toBe('workflow');
  });

  it('disarms the deep link even if fetchHistory rejects (contract-drift guard)', async () => {
    // fetchHistory's contract is to never reject — it catches internally and
    // resolves false, and that real blip path is covered by "gives up when the
    // fetch comes back without the prompt" below. This deliberately violates
    // the contract to pin the fail-open behavior: the one-shot fetch guard has
    // already latched this prompt id, so if the store ever started rejecting
    // and the deep link stayed armed, the re-assert effect would snap the
    // panel back to the queue on every render for the rest of the session.
    const onImageClick = vi.fn();
    // Fail only the deep link's own fetch. The panel's routine refreshes call
    // fetchHistory too, and blanket-rejecting those just adds unhandled
    // rejections unrelated to what this test is pinning down.
    let failFetch = false;
    vi.spyOn(useHistoryStore.getState(), 'fetchHistory')
      .mockImplementation(async () => {
        if (failFetch) throw new Error('network down');
        return true;
      });

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });
    failFetch = true;
    await act(async () => {
      serviceWorkerMessages.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mobile-notification-click',
          url: `${window.location.origin}/mobile/?prompt_id=unreachable`,
        },
      }));
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });
    failFetch = false;

    expect(useNavigationStore.getState().currentPanel).toBe('queue');

    // The user can now leave, and stay gone.
    await act(async () => {
      useNavigationStore.getState().setCurrentPanel('workflow');
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    expect(useNavigationStore.getState().currentPanel).toBe('workflow');
    expect(onImageClick).not.toHaveBeenCalled();
  });

  it('handles a notification deep link posted to an already-open app window', async () => {
    const onImageClick = vi.fn();
    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });

    await act(async () => {
      useHistoryStore.setState({
        history: [makeHistoryEntry('posted-notification', true)] as never,
      });
      serviceWorkerMessages.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'mobile-notification-click',
          url: `${window.location.origin}/mobile/?prompt_id=posted-notification`,
        },
      }));
    });

    expect(useNavigationStore.getState().currentPanel).toBe('queue');
    expect(onImageClick).toHaveBeenCalledTimes(1);
    const [images, index] = onImageClick.mock.calls[0];
    expect(images[index].promptId).toBe('posted-notification');
  });

  it('handles a native-app deep link posted through the window bridge', async () => {
    // WKWebView has no service worker to relay through, so the app calls
    // window.__cueforgeDeepLinkPromptId directly on an already-booted page
    // (WebViewPool.swift) rather than forcing a full reload with the param.
    const onImageClick = vi.fn();
    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });

    const bridge = (window as unknown as { __cueforgeDeepLinkPromptId?: (id: string) => void })
      .__cueforgeDeepLinkPromptId;
    expect(typeof bridge).toBe('function');

    await act(async () => {
      useHistoryStore.setState({
        history: [makeHistoryEntry('native-notification', true)] as never,
      });
      bridge!('native-notification');
    });

    expect(useNavigationStore.getState().currentPanel).toBe('queue');
    expect(onImageClick).toHaveBeenCalledTimes(1);
    const [images, index] = onImageClick.mock.calls[0];
    expect(images[index].promptId).toBe('native-notification');
  });

  it('ignores an empty prompt id from the native bridge and leaves the panel alone', async () => {
    const onImageClick = vi.fn();
    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });

    await act(async () => {
      (window as unknown as { __cueforgeDeepLinkPromptId: (id: string) => void })
        .__cueforgeDeepLinkPromptId('');
    });

    expect(useNavigationStore.getState().currentPanel).toBe('workflow');
    expect(onImageClick).not.toHaveBeenCalled();
  });

  it('removes the native bridge on unmount so a stale page cannot be driven', async () => {
    await act(async () => {
      root.render(<Harness visible />);
      await Promise.resolve();
    });
    expect('__cueforgeDeepLinkPromptId' in window).toBe(true);

    await act(async () => {
      root.unmount();
    });
    expect('__cueforgeDeepLinkPromptId' in window).toBe(false);

    // afterEach unmounts too; re-root so that stays a no-op.
    root = createRoot(container);
  });

  it('falls back to just the queue panel when the prompt has no outputs', async () => {
    window.history.replaceState({}, '', '/?prompt_id=errored');
    useHistoryStore.setState({
      history: [makeHistoryEntry('errored', false)] as never,
    });
    const onImageClick = vi.fn();

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
    });

    expect(useNavigationStore.getState().currentPanel).toBe('queue');
    expect(onImageClick).not.toHaveBeenCalled();
  });

  it('opens the viewer from a cold load that boots on the workflow panel', async () => {
    // The native app's relaunch path: a full page load with the param, while
    // the persisted panel is 'workflow', so the queue panel isn't mounted yet.
    // Reading the link inside the panel meant nobody read it at all.
    window.history.replaceState({}, '', '/?prompt_id=cold');
    useHistoryStore.setState({ history: [makeHistoryEntry('cold', true)] as never });
    const onImageClick = vi.fn();

    await act(async () => {
      root.render(<LazyQueueApp visible onImageClick={onImageClick} />);
    });

    expect(window.location.search).not.toContain('prompt_id');
    expect(useNavigationStore.getState().currentPanel).toBe('queue');
    expect(onImageClick).toHaveBeenCalledTimes(1);
    const [images, index] = onImageClick.mock.calls[0];
    expect(images[index].promptId).toBe('cold');
    expect(useNotificationDeepLinkStore.getState().pendingPromptId).toBeNull();
  });

  it('handles the native bridge while the queue panel has never been mounted', async () => {
    const onImageClick = vi.fn();
    await act(async () => {
      root.render(<LazyQueueApp visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe('workflow');

    await act(async () => {
      useHistoryStore.setState({ history: [makeHistoryEntry('warm', true)] as never });
      (window as unknown as { __cueforgeDeepLinkPromptId: (id: string) => void })
        .__cueforgeDeepLinkPromptId('warm');
    });

    expect(useNavigationStore.getState().currentPanel).toBe('queue');
    expect(onImageClick).toHaveBeenCalledTimes(1);
  });

  it('opens a second notification tapped right after the first', async () => {
    useHistoryStore.setState({
      history: [makeHistoryEntry('first', true), makeHistoryEntry('second', true)] as never,
    });
    const onImageClick = vi.fn();
    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
      await Promise.resolve();
    });
    const bridge = (window as unknown as { __cueforgeDeepLinkPromptId: (id: string) => void })
      .__cueforgeDeepLinkPromptId;

    await act(async () => {
      bridge('first');
      bridge('second');
    });

    const opened = onImageClick.mock.calls.map(([images, index]) => images[index].promptId);
    expect(opened.at(-1)).toBe('second');
    expect(useNotificationDeepLinkStore.getState().pendingPromptId).toBeNull();
  });

  it('does nothing without the query param', async () => {
    useHistoryStore.setState({
      history: [makeHistoryEntry('plain', true)] as never,
    });
    const onImageClick = vi.fn();

    await act(async () => {
      root.render(<Harness visible onImageClick={onImageClick} />);
    });

    expect(useNavigationStore.getState().currentPanel).toBe('workflow');
    expect(onImageClick).not.toHaveBeenCalled();
  });
});
