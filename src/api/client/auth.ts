// Client for the upcoming comfyui-multiuser auth node.
//
// This frontend takes a *soft* dependency on that node: when it isn't installed,
// `/auth/config` 404s and everything here reports "disabled", which is the
// single-user behaviour this app has always had. Nothing in this module may
// throw on a missing auth node — a server without it must boot exactly as
// before.
//
// These endpoints live on the root app (`/auth/*`), not under `/mobile`, because
// the auth node gates the whole server including the vanilla frontend.


export interface AuthConfig {
  /** Whether the auth node is installed AND switched on. */
  enabled: boolean;
  /**
   * The /auth/config probe got no usable answer (timeout, 5xx, bad body), so
   * the app can't tell yet whether sign-in is on. The gate shows the boot
   * splash and probes again.
   */
  indeterminate?: boolean;
  /**
   * The auth node's compatibility floor. Absent on a node predating the
   * versioned handshake, and on a server with no auth node at all — so treat
   * `undefined` as "assume the oldest contract", never as "incompatible".
   */
  apiVersion?: number;
  /** The auth node's own release, for display and for update prompts. */
  nodeVersion?: string;
  /** Credential types this server will accept, in preference order. */
  authMethods?: string[];
}

export interface AuthPermissions {
  /** Full administrative access to this server. */
  admin: boolean;
  /** May reach ComfyUI-Manager, i.e. install custom nodes. */
  install_nodes: boolean;
  /** May hide and unhide items; withheld from `public`-role accounts. */
  manage_hidden: boolean;
}

export interface AuthUser {
  id: string;
  username: string;
  /** Many-to-many roles. Optional: an auth node predating them sends none. */
  roles?: string[];
  /** Compatibility account type; authorization uses `roles` server-side. */
  role: 'admin' | 'user';
  groups: string[];
  /** What this account may do, as flags. Absent on a single-user server or when signed out. */
  permissions?: AuthPermissions;
  /**
   * The identity assigned by whatever created this account elsewhere — how the
   * same person on two servers is recognisable as one person. Null for
   * accounts the server made on its own, absent on an older auth node.
   */
  external_id?: string | null;
  /** The publishes-as persona (admins only), when one is configured. */
  publicPersona?: { id: string; username: string } | null;
  /** Set when an admin is driving this account via impersonation. */
  impersonatedBy?: { id: string; username: string } | null;
  /**
   * The account is on a temporary password and the server will refuse
   * everything except reading `/auth/me` and replacing it. Optional because
   * older auth nodes did not send it.
   */
  mustChangePassword?: boolean;
  /**
   * This browser's own session is a "stay signed in" one. Absent for a bearer
   * token, while an admin is viewing as the account, and on older auth nodes,
   * which can't change it after sign-in.
   */
  rememberMe?: boolean;
}

export interface AuthMe extends AuthUser {
  enabled: boolean;
}

/** Raised for a 401 so callers can tell "wrong password" from "server is down". */
export class AuthRequiredError extends Error {
  constructor(message = 'auth_required') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

/**
 * Probe whether auth is switched on. Safe to call unauthenticated — it is on
 * the auth node's public allowlist, which is what lets the app decide whether
 * to show a login screen at all.
 *
 * A 404 means the optional route is absent. Other failures leave auth status
 * unknown until a retry verifies it.
 */
export async function getAuthConfig(): Promise<AuthConfig> {
  try {
    const response = await fetch('/auth/config', {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(4000),
    });
    // 404 is a real answer: no auth node here. Anything else that failed
    // (5xx, a proxy error) leaves the question genuinely open.
    if (!response.ok) {
      return { enabled: false, indeterminate: response.status !== 404 };
    }
    let body: { enabled?: unknown; api_version?: unknown; node_version?: unknown; auth_methods?: unknown };
    // A failure reading the body is a transport problem and falls to the outer
    // catch (indeterminate); only text that completed and is not JSON is a
    // fallback page.
    const text = await response.text();
    try {
      body = JSON.parse(text);
    } catch {
      // A 2xx that is not JSON is a proxy's fallback page (the SPA index or a
      // login redirect): the auth node's route is not there.
      return { enabled: false, indeterminate: false };
    }
    if (typeof body?.enabled !== 'boolean') return { enabled: false, indeterminate: true };
    return {
      enabled: body?.enabled === true,
      // snake_case on the wire: 08-node-side-contract.md spells the handshake
      // that way, and it is read by clients that are not this one.
      apiVersion:
        typeof body?.api_version === 'number' ? body.api_version : undefined,
      nodeVersion:
        typeof body?.node_version === 'string' ? body.node_version : undefined,
      authMethods: Array.isArray(body?.auth_methods)
        ? body.auth_methods.filter((m: unknown) => typeof m === 'string')
        : undefined,
    };
  } catch {
    // Timeout or network failure: ComfyUI's single event loop routinely blocks
    // longer than this while loading a model or running a generation, so a cold
    // open against a busy server lands here on a perfectly healthy install.
    return { enabled: false, indeterminate: true };
  }
}

/**
 * The signed-in user, the pending shape for a session still owing its second
 * factor, or null when there is no valid session.
 */
export async function getAuthMe(): Promise<AuthMe | null> {
  const response = await fetch('/auth/me', { credentials: 'same-origin' });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error('Failed to fetch the signed-in user');
  return response.json();
}

export async function login(
  username: string,
  password: string,
  rememberMe: boolean,
): Promise<AuthMe> {
  const response = await fetch('/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, remember_me: rememberMe }),
  });
  if (response.status === 401) {
    // The server deliberately does not distinguish unknown-user from
    // wrong-password, so neither do we.
    throw new AuthRequiredError('Incorrect username or password.');
  }
  if (response.status === 429) {
    throw new AuthRequiredError('Too many attempts. Wait a few minutes and try again.');
  }
  if (!response.ok) throw new Error('Sign-in failed. Please try again.');
  return response.json();
}

/**
 * Replace the signed-in user's password.
 *
 * Shared by the account panel and the forced-change screen so the two cannot
 * disagree about what the server's error codes mean — the forced-change path is
 * reached by someone locked out of everything else, which is the worst place for
 * a confusing message.
 */
export async function changePassword(
  currentPassword: string,
  newPassword: string,
  /** This session's "stay signed in": the server replaces the session and
   * gives the new one whatever lifetime this asks for. */
  rememberMe?: boolean,
): Promise<void> {
  const response = await fetch('/auth/change-password', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      current_password: currentPassword,
      new_password: newPassword,
      ...(rememberMe === undefined ? {} : { remember_me: rememberMe }),
    }),
  });
  if (response.ok) return;
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  // Every code the auth node sends here gets a sentence; anything else (a
  // malformed body, a denial from the gate) is the generic one rather than
  // the raw code.
  throw new Error(
    body.error === 'invalid_credentials'
      ? 'Current password is incorrect.'
      : body.error === 'password_unchanged'
        ? 'New password must differ from the current one.'
        : body.error === 'password_too_short'
          ? 'New password must be at least 8 characters.'
          : 'Could not change password.',
  );
}

export async function logout(): Promise<void> {
  await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
}
