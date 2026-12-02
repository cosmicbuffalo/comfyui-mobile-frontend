// Web Push API client. The browser subscribes via its vendor push service using
// the VAPID public key from the backend; we hand the resulting subscription back
// to the node, which sends notifications on generation completion.

interface PushConfig {
  enabled: boolean;
  vapidPublicKey?: string;
  subscriptions?: number;
  reason?: string;
}

interface PushSendResult {
  sent: number;
  pruned: number;
  total: number;
}

export async function getPushConfig(): Promise<PushConfig> {
  const response = await fetch('/mobile/api/push/config');
  if (!response.ok) throw new Error('Failed to fetch push config');
  return response.json();
}

/**
 * The server refused this browser's push service: its host is not on the
 * server's allowlist. Only the server's operator can fix that, so the caller
 * should say which host and which setting.
 */
export class PushEndpointNotAllowedError extends Error {
  readonly host: string;

  constructor(host: string) {
    super(`Push service ${host} is not allowed by this server`);
    this.host = host;
    this.name = 'PushEndpointNotAllowedError';
  }
}

export async function sendSubscription(
  subscription: PushSubscription,
  locale?: string,
): Promise<{ subscriptions: number }> {
  const response = await fetch('/mobile/api/push/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subscription: subscription.toJSON(), locale }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (body?.error === 'endpoint_not_allowed' && typeof body.host === 'string') {
      throw new PushEndpointNotAllowedError(body.host);
    }
    throw new Error('Failed to register subscription');
  }
  return response.json();
}

export async function removeSubscription(endpoint: string, signal?: AbortSignal): Promise<void> {
  await fetch('/mobile/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint }),
    signal,
  });
}

export async function sendTestPush(): Promise<PushSendResult> {
  const response = await fetch('/mobile/api/push/test', { method: 'POST' });
  if (!response.ok) throw new Error('Failed to send test notification');
  return response.json();
}

// --- Native app push targets (paired automatically by the app) ---

export interface AppTarget {
  label: string;
  relay_url: string;
  code_hint: string;
  added?: number | null;
}

export async function getAppTargets(): Promise<{ targets: AppTarget[] }> {
  const response = await fetch('/mobile/api/push/app-targets');
  if (!response.ok) throw new Error('Failed to fetch app targets');
  return response.json();
}

/**
 * Unpair the signed-in account's native-app devices from this server.
 *
 * The fallback for signing out inside an iOS app too old to have the
 * `cueforgeSignOut` bridge: the page has no way to learn this device's pairing
 * code, so it removes every pairing the departing account holds here. The
 * server ignores this on a server without accounts.
 */
export async function removeMyAppTargets(): Promise<void> {
  const response = await fetch('/mobile/api/push/app-targets/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all_mine: true }),
  });
  if (!response.ok) throw new Error('Failed to remove app targets');
}

export async function sendAppTestPush(): Promise<PushSendResult> {
  const response = await fetch('/mobile/api/push/app-test', { method: 'POST' });
  if (!response.ok) throw new Error('Failed to send test notification');
  return response.json();
}

// --- Notification preferences (server-side; apply to web + app push) ---

export interface PushPreferences {
  notifyOnComplete: boolean;
  notifyOnError: boolean;
  includeThumbnail: boolean;
}

export async function getPushPreferences(): Promise<PushPreferences> {
  const response = await fetch('/mobile/api/push/preferences');
  if (!response.ok) throw new Error('Failed to fetch notification preferences');
  return response.json();
}

export async function setPushPreferences(updates: Partial<PushPreferences>): Promise<PushPreferences> {
  const response = await fetch('/mobile/api/push/preferences', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  });
  if (!response.ok) throw new Error('Failed to save notification preferences');
  return response.json();
}
