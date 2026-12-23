import { refusalMessage } from './uploadRefusal';

const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null);

/**
 * The server's explanation for a refused operation. Error bodies come in
 * three shapes, tried in this order:
 *   - an upload refusal this app words itself (see uploadRefusal.ts);
 *   - `{ reason }` or `{ error: "text" }`, what this pack's own routes send;
 *   - `{ error: { message, details } }`, what stock's /prompt sends.
 */
export function responseErrorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const { reason, error } = body as { reason?: unknown; error?: unknown };
  // The server logged the details; the caller says what failed.
  if (error === 'internal_error') return null;
  const flat = refusalMessage(body) ?? text(reason) ?? text(error);
  if (flat || !error || typeof error !== 'object') return flat;
  const { message, error: inner, details } = error as { message?: unknown; error?: unknown; details?: unknown };
  return text(message) ?? text(inner) ?? text(details);
}
