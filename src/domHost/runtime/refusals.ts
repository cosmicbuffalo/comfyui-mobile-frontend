// The sign-in add-on (comfyui-multiuser) refuses some pack uploads to member
// accounts: admin-only upload routes, and uploads naming another account's file.
// Hosted panels show only their own generic failure ("Convert failed", "the
// server answered 403", or nothing), so the host says why in a toast. The app's
// own requests are left to the app, which words these refusals itself.

import { refusalMessage, uploadRefusal } from '@/api/client/uploadRefusal';
import { showToast } from './chrome';

// The refusals a pack can't resolve itself.
const PACK_REFUSALS = new Set([
  'upload_route_admin_only',
  'not_your_file',
  'upload_destination_refused',
]);

async function packRefusalMessage(response: Response): Promise<string | null> {
  const upload = await uploadRefusal(response);
  if (upload && PACK_REFUSALS.has(upload.code)) return upload.message;
  if (response.status !== 403) return null;
  try {
    const body = await response.clone().json();
    if ((body?.code ?? body?.error) !== 'pack_route_admin_only') return null;
    return refusalMessage(body) ?? (typeof body.reason === 'string' && body.reason.trim() ? body.reason : null);
  } catch {
    return null;
  }
}

const REPEAT_MS = 30_000;

/**
 * The pack whose script is on this call stack, from its `/extensions/<pack>/`
 * URL (Chrome's `at f (url:1:2)` and Safari's and Firefox's `f@url:1:2` alike).
 * A pack calls fetch synchronously, so its frame is there without async stacks.
 */
export function packInStack(stack: string | undefined): string | null {
  const m = stack?.match(/\/extensions\/([^/?#\s:]+)\//);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/**
 * A pack's page-relative address ("./pack/api/x", "pack/api/x"), as it resolves
 * on desktop, whose page is the server's root; this app's page is one folder down.
 */
export function fromServerRoot(input: Parameters<typeof fetch>[0]): Parameters<typeof fetch>[0] {
  if (typeof input !== 'string' || !input || /^([a-z][a-z0-9+.-]*:|[/?#])/i.test(input)) return input;
  return `/${input.replace(/^(\.\.?\/)+/, '')}`;
}

/**
 * The fetch packs get: a page-relative address goes to the server's root, and
 * the sign-in add-on's refusals of a pack's requests are reported.
 */
export function watchRefusals(
  inner: typeof fetch,
  caller: () => string | null = () => packInStack(new Error().stack),
  toast: (message: unknown) => void = showToast,
): typeof fetch {
  const shown = new Map<string, number>();
  return function fetchWithRefusals(this: unknown, ...args: Parameters<typeof fetch>) {
    const pack = caller();
    if (!pack) return inner.apply(this, args);
    const [input, ...rest] = args;
    const pending = inner.apply(this, [fromServerRoot(input), ...rest] as Parameters<typeof fetch>);
    void pending.then(async (response) => {
      const message = await packRefusalMessage(response);
      if (!message) return;
      const now = Date.now();
      // A panel can make the same request for every item it shows.
      if (now - (shown.get(message) ?? -Infinity) < REPEAT_MS) return;
      shown.set(message, now);
      toast({ severity: 'warn', detail: message, life: 8000 });
    }, () => {});
    return pending;
  } as typeof fetch;
}

let installed = false;

/** Wraps window.fetch once, when the host starts. */
export function installRefusalWatch() {
  if (installed || typeof window === 'undefined' || typeof window.fetch !== 'function') return;
  installed = true;
  window.fetch = watchRefusals(window.fetch.bind(window));
}
