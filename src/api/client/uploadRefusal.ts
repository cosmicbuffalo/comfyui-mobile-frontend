import { t } from '@/i18n';

/**
 * The auth node's upload refusals, in words.
 *
 * comfyui-multiuser answers an upload it won't let through with a code:
 * `upload_route_admin_only` (a pack upload route members may not use),
 * `not_your_file` (an upload whose destination the node couldn't check; an
 * upload onto someone else's file is renamed by the node, not refused),
 * and `upload_destination_refused` (a name that leaves the input folder). Each gets a
 * sentence saying who can do it or why, instead of a generic failure.
 */

export class UploadRefusedError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'UploadRefusedError';
    this.code = code;
    this.status = status;
  }
}

function message(code: string): string | null {
  switch (code) {
    case 'upload_route_admin_only':
      return t('Only an administrator can upload through this route. Ask an administrator, or use a standard image upload instead.');
    case 'not_your_file':
      return t('A file with this name belongs to another account, so it can’t be replaced. Rename the file and upload it again.');
    case 'upload_destination_refused':
      return t('This upload names a place outside the input folder, so it was refused.');
    default:
      return null;
  }
}

/** The sentence for a refusal body's code, in the app's language; null for a code this build doesn't know. */
export function refusalMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : record.error;
  if (typeof code !== 'string') return null;
  switch (code) {
    case 'auth_required':
      return t("Sign in to continue.");
    case 'auth_unavailable':
      return t("Sign-in is unavailable right now. Try again shortly.");
    case 'server_busy':
      return t("The server is busy. Try again shortly.");
    case 'upload_attribution_failed':
      return t("Upload ownership could not be recorded. Contact an administrator before retrying.");
    case 'auth_disabled':
      return t("This server has no accounts.");
    case 'admin_required':
      return t("This needs an administrator account.");
    case 'password_change_required':
      return t("Choose a new password to continue.");
    case 'too_many_attempts':
      return t("Too many attempts. Wait a few minutes.");
    case 'config_invalid':
      return t("This server's access-control settings are unreadable, so it is refusing every request. An administrator has to repair them on the server itself.");
    case 'cross_origin_denied':
      return t("That request came from another site and was refused.");
    case 'not_owner':
      return t("That is not yours to change.");
    case 'not_your_file':
      return t("You do not have access to that file.");
    case 'not_your_job':
      return t("That job belongs to another account.");
    case 'not_your_queue_item':
      return t("That job belongs to another account.");
    case 'not_your_history_item':
      return t("That job belongs to another account.");
    case 'not_shared_with_you':
      return t("That workflow has not been shared with you.");
    case 'shared_workflows_are_read_only':
      return t("Shared workflows are read-only. Save a copy to edit it.");
    case 'model_not_visible':
      return t("That model is not available to your account.");
    case 'token_cannot_do_that':
      return t("An API token cannot change how this account is secured. Sign in to do that.");
    case 'token_scope_required':
      return t("This API token was not given the scope that action needs.");
    case 'publication_blocked':
      return t("This server does not allow results made with that resource to be shared.");
    case 'socket_id_in_use':
      return t("That client id is already connected to another session. Reload the page to get a new one.");
    case 'pack_route_admin_only':
      return typeof record.pack === 'string'
        ? t('This item belongs to {pack}. An administrator can manage its access in Admin portal, Custom nodes.', { pack: record.pack })
        : t('This custom node pack is not scoped per account, so only administrators can use it until an administrator opens it.');
    case 'queue_limit_reached': {
      const queued = record.queued;
      if (typeof queued !== 'number') return t("You are at this server's queue limit. Wait for one to finish.");
      return queued === 1
        ? t("You already have 1 job queued, which is this server's limit. Wait for one to finish.")
        : t("You already have {count} jobs queued, which is this server's limit. Wait for one to finish.", { count: queued });
    }
    default:
      return message(code);
  }
}

/** The refusal this answer is, or null for any other failure. Reads a clone. */
export async function uploadRefusal(response: Response): Promise<UploadRefusedError | null> {
  if (response.status !== 403) return null;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : record.error;
  if (typeof code !== 'string') return null;
  const text = message(code);
  return text ? new UploadRefusedError(code, response.status, text) : null;
}

/** A refusal's own sentence, or `fallback` for any other error. */
export function uploadFailureMessage(error: unknown, fallback: string): string {
  return error instanceof UploadRefusedError ? error.message : fallback;
}
