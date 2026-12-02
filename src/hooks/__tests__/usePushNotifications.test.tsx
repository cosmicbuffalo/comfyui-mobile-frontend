import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getPushConfig,
  PushEndpointNotAllowedError,
  removeSubscription,
  sendSubscription,
  sendTestPush,
} from '@/api/client/push';
import { teardownPushSubscription, usePushNotifications } from '../usePushNotifications';

// A real VAPID key is a base64url-encoded 65-byte EC point; the hook atob()s it,
// so a placeholder that isn't valid base64 throws before it ever subscribes.
const VAPID_KEY =
  'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0-P0A';

vi.mock('@/api/client/push', async (importActual) => ({
  PushEndpointNotAllowedError: (await importActual<typeof import('@/api/client/push')>())
    .PushEndpointNotAllowedError,
  getPushConfig: vi.fn(async () => ({ enabled: true, vapidPublicKey: VAPID_KEY })),
  sendSubscription: vi.fn(async () => undefined),
  removeSubscription: vi.fn(async () => undefined),
  sendTestPush: vi.fn(async () => ({ sent: 1 })),
}));

const mockConfig = vi.mocked(getPushConfig);
const mockSend = vi.mocked(sendSubscription);
const mockTest = vi.mocked(sendTestPush);

let subscription: { endpoint: string; unsubscribe: () => Promise<boolean> } | null = null;
let requestPermissionResult: NotificationPermission = 'granted';
const subscribe = vi.fn(async () => {
  subscription = { endpoint: 'https://push.example/abc', unsubscribe: async () => true };
  return subscription;
});

function installBrowserPushStubs() {
  const pushManager = {
    getSubscription: async () => subscription,
    subscribe,
  };
  const registration = { pushManager };
  Object.defineProperty(globalThis.navigator, 'serviceWorker', {
    configurable: true,
    value: {
      ready: Promise.resolve(registration),
      register: vi.fn(async () => registration),
    },
  });
  (globalThis as unknown as { PushManager: unknown }).PushManager = function PushManager() {};
  (globalThis as unknown as { Notification: unknown }).Notification = Object.assign(
    function Notification() {},
    {
      permission: 'default' as NotificationPermission,
      requestPermission: vi.fn(async () => requestPermissionResult),
    },
  );
}

// Drive the hook through a host component so effects and state settle. The
// snapshot is published from an effect, not during render, so the harness itself
// stays a pure component.
const hook: { current: ReturnType<typeof usePushNotifications> | null } = { current: null };
function Harness() {
  const state = usePushNotifications();
  useEffect(() => {
    hook.current = state;
  });
  return null;
}

describe('usePushNotifications', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    subscription = null;
    requestPermissionResult = 'granted';
    subscribe.mockClear();
    mockConfig.mockReset();
    mockConfig.mockResolvedValue({ enabled: true, vapidPublicKey: VAPID_KEY } as never);
    mockSend.mockReset();
    mockSend.mockResolvedValue({ subscriptions: 1 } as never);
    mockTest.mockReset();
    mockTest.mockResolvedValue({ sent: 1 } as never);
    installBrowserPushStubs();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    hook.current = null;
  });

  it('reports support and no existing subscription', () => {
    expect(hook.current!.supported).toBe(true);
    expect(hook.current!.subscribed).toBe(false);
  });

  it('subscribes and registers with the server when permission is granted', async () => {
    await act(async () => { await hook.current!.enable(); });

    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: 'https://push.example/abc' }),
      expect.any(String),
    );
    expect(hook.current!.subscribed).toBe(true);
    expect(hook.current!.error).toBeNull();
  });

  it('explains a blocked permission instead of subscribing', async () => {
    requestPermissionResult = 'denied';

    await act(async () => { await hook.current!.enable(); });

    expect(subscribe).not.toHaveBeenCalled();
    expect(hook.current!.subscribed).toBe(false);
    expect(hook.current!.error).toMatch(/blocked/i);
  });

  it('surfaces the server reason when push is unavailable', async () => {
    // pywebpush missing is the common case here, and the user can't fix it from
    // the browser — so the server's own reason has to reach the UI.
    mockConfig.mockResolvedValue({ enabled: false, reason: 'pywebpush is not installed' } as never);

    await act(async () => { await hook.current!.enable(); });

    expect(subscribe).not.toHaveBeenCalled();
    expect(hook.current!.error).toBe('pywebpush is not installed');
  });

  it('names the refused push service and the setting that allows it', async () => {
    // Only the server's operator can fix this, so the message has to carry
    // what they need: the host and the env var.
    mockSend.mockRejectedValue(new PushEndpointNotAllowedError('push.example'));

    await act(async () => { await hook.current!.enable(); });

    expect(hook.current!.subscribed).toBe(false);
    expect(hook.current!.error).toContain('push.example');
    expect(hook.current!.error).toContain('COMFYUI_MOBILE_WEB_PUSH_HOSTS');
  });

  it('drops the browser subscription the server refused', async () => {
    let unsubscribed = false;
    subscribe.mockImplementationOnce(async () => {
      subscription = {
        endpoint: 'https://push.example/abc',
        unsubscribe: async () => { unsubscribed = true; return true; },
      };
      return subscription;
    });
    mockSend.mockRejectedValue(new PushEndpointNotAllowedError('push.example'));

    await act(async () => { await hook.current!.enable(); });

    expect(unsubscribed).toBe(true);
  });

  it('keeps the browser subscription when registration fails for another reason', async () => {
    let unsubscribed = false;
    subscribe.mockImplementationOnce(async () => {
      subscription = {
        endpoint: 'https://push.example/abc',
        unsubscribe: async () => { unsubscribed = true; return true; },
      };
      return subscription;
    });
    mockSend.mockRejectedValue(new Error('Failed to register subscription'));

    await act(async () => { await hook.current!.enable(); });

    expect(unsubscribed).toBe(false);
    expect(hook.current!.error).toBe('Failed to register subscription');
  });

  it('does not claim success when the server delivered nothing', async () => {
    mockTest.mockResolvedValue({ sent: 0 } as never);

    await act(async () => { await hook.current!.sendTest(); });

    expect(hook.current!.error).toMatch(/no notification was delivered/i);
  });

  it('reports a failed test push', async () => {
    mockTest.mockRejectedValue(new Error('relay unreachable'));

    await act(async () => { await hook.current!.sendTest(); });

    expect(hook.current!.error).toBe('relay unreachable');
  });

  it('unsubscribes both server-side and in the browser', async () => {
    await act(async () => { await hook.current!.enable(); });
    const unsubscribeSpy = vi.spyOn(subscription!, 'unsubscribe');

    await act(async () => { await hook.current!.disable(); });

    expect(unsubscribeSpy).toHaveBeenCalled();
    expect(hook.current!.subscribed).toBe(false);
  });
});

/**
 * The sign-out half of the machinery. A push registration is presence-grade
 * state on a shared device, so `signOut` tears it down — best-effort, before
 * the session cookie dies. These pin the contract the auth store relies on:
 * the server delete comes first (it needs the cookie), the browser
 * subscription goes second, and no failure anywhere may reject.
 */
describe('teardownPushSubscription', () => {
  const removeMock = vi.mocked(removeSubscription);

  beforeEach(() => {
    removeMock.mockReset();
    removeMock.mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    delete (globalThis.navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  function stubRegistration(sub: unknown) {
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration: vi.fn(async () => ({
        pushManager: { getSubscription: async () => sub },
      })) },
    });
  }

  it('deletes the server registration, then the browser subscription', async () => {
    const order: string[] = [];
    removeMock.mockImplementation(async () => { order.push('server'); });
    stubRegistration({
      endpoint: 'https://push.example/abc',
      unsubscribe: vi.fn(async () => { order.push('browser'); return true; }),
    });

    await teardownPushSubscription();

    expect(removeMock).toHaveBeenCalledWith('https://push.example/abc', expect.any(AbortSignal));
    expect(order).toEqual(['server', 'browser']);
  });

  it('still unsubscribes the browser when the server delete rejects', async () => {
    removeMock.mockRejectedValue(new Error('session already dead'));
    const unsubscribe = vi.fn(async () => true);
    stubRegistration({ endpoint: 'https://push.example/abc', unsubscribe });

    await expect(teardownPushSubscription()).resolves.toBeUndefined();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('gives up on a stalled server delete and still unsubscribes the browser', async () => {
    vi.useFakeTimers();
    try {
      removeMock.mockImplementation((_endpoint, signal) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }));
      const unsubscribe = vi.fn(async () => true);
      stubRegistration({ endpoint: 'https://push.example/abc', unsubscribe });

      const done = vi.fn();
      void teardownPushSubscription().then(done);
      await vi.advanceTimersByTimeAsync(3900);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);

      expect(unsubscribe).toHaveBeenCalled();
      expect(done).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves quietly with no service worker and with no subscription', async () => {
    await expect(teardownPushSubscription()).resolves.toBeUndefined();

    stubRegistration(null);
    await expect(teardownPushSubscription()).resolves.toBeUndefined();
    expect(removeMock).not.toHaveBeenCalled();
  });

  it('never rejects, even when the whole registration lookup throws', async () => {
    Object.defineProperty(globalThis.navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration: vi.fn(async () => { throw new Error('gone'); }) },
    });

    await expect(teardownPushSubscription()).resolves.toBeUndefined();
  });
});
