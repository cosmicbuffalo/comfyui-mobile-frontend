// The websocket client id this tab sends as `/ws?clientId=` and as `client_id`
// on every prompt it queues.
//
// One id per tab, kept across reloads in `window.name` as stock's frontend
// does (src/scripts/api.ts createSocket and its `status` handler): a reload
// reconnects under the same id, so ComfyUI keeps sending the running job's
// events to it, while another tab gets its own id. ComfyUI moves an id's
// events to the newest socket that uses it, so two tabs must never share one.
//
// Before 3.5.0 the id lived in localStorage, shared by every tab. The first
// tab to load after the update takes that id over and removes it, so a job it
// queued before the update still reports back to it.

const LEGACY_STORAGE_KEY = 'comfyui-mobile-client-id';

// Interpolated into the socket URL and echoed by the server; anything else in
// window.name was not written by us or by stock.
const VALID_ID = /^[A-Za-z0-9_-]{1,128}$/;

function generateClientId(): string {
  return 'mobile-' + Math.random().toString(36).substring(2, 15);
}

function readWindowName(): string {
  try {
    return typeof window === 'undefined' ? '' : window.name;
  } catch {
    return '';
  }
}

function writeWindowName(value: string): void {
  try {
    if (typeof window !== 'undefined') window.name = value;
  } catch {
    // Without it the id lasts for this page only, which still keeps tabs apart.
  }
}

function claimLegacyClientId(): string | null {
  try {
    const saved = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!saved || !VALID_ID.test(saved)) return null;
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    return saved;
  } catch {
    return null;
  }
}

function initialClientId(): string {
  const existing = readWindowName();
  if (VALID_ID.test(existing)) return existing;
  const id = claimLegacyClientId() ?? generateClientId();
  writeWindowName(id);
  return id;
}

export let clientId = initialClientId();

/** Take a fresh id for this tab, e.g. when the server says the current one is held by another socket. */
export function rotateClientId(): string {
  let next = generateClientId();
  while (next === clientId) next = generateClientId();
  clientId = next;
  writeWindowName(next);
  return next;
}

/** Forget this tab's id, as stock's resetSocket does on an identity change; the next load picks a new one. */
export function forgetClientId(): void {
  writeWindowName('');
}

/**
 * Whether comfyui-multiuser refused `/ws` because another socket holds `id`.
 * A browser WebSocket cannot read a refused handshake's status, so this asks
 * the same route over plain HTTP: the gate answers 409 `socket_id_in_use`
 * before any handler runs, and without the gate ComfyUI's handler rejects a
 * request that is not an upgrade (400) without touching its sockets.
 */
export async function isClientIdInUse(id: string): Promise<boolean> {
  try {
    const response = await fetch(`/ws?clientId=${encodeURIComponent(id)}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (response.status !== 409) return false;
    const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown } | null;
    return body?.error === 'socket_id_in_use' || body?.code === 'socket_id_in_use';
  } catch {
    return false;
  }
}

const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 10000;

/** Delay before reconnect attempt `failures` (1 = the first retry after a drop). */
export function reconnectDelayMs(failures: number): number {
  const exponent = Math.max(0, Math.min(failures - 1, 10));
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** exponent);
}
