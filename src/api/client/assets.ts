import { responseErrorMessage } from './errorMessage';
import type { Workflow } from '../types';
import { getImageUrl, getMediaThumbnailUrl } from './base';
import { uploadRefusal } from './uploadRefusal';

export async function uploadImageFile(
  file: File,
  options?: { type?: string; subfolder?: string; overwrite?: boolean }
): Promise<{ name: string; subfolder: string; type: string }> {
  const form = new FormData();
  form.append('image', file);
  if (options?.type) {
    form.append('type', options.type);
  }
  if (options?.subfolder) {
    form.append('subfolder', options.subfolder);
  }
  if (options?.overwrite !== undefined) {
    form.append('overwrite', options.overwrite ? 'true' : 'false');
  }

  const response = await fetch(`/upload/image`, {
    method: 'POST',
    body: form
  });

  if (!response.ok) {
    throw (await uploadRefusal(response)) ?? new Error('Failed to upload image');
  }

  return response.json();
}

/**
 * Upload one layer of a mask edit.
 *
 * `/upload/mask` is not a plain upload: the server opens the file named by
 * `original_ref`, copies the uploaded image's alpha channel onto it, and saves
 * the merge (preserving the original's PNG text chunks, so an embedded workflow
 * survives). That is why `original_ref` has to name the image the mask was
 * drawn over rather than the file being written -- get it wrong and the mask is
 * applied to the wrong picture.
 */
export async function uploadMaskFile(
  blob: Blob,
  filename: string,
  originalRef: { filename: string; subfolder: string; type: string },
  options?: { subfolder?: string; type?: string }
): Promise<{ name: string; subfolder: string; type: string }> {
  return uploadClipspaceLayer('/upload/mask', blob, filename, originalRef, options);
}

/**
 * Upload a mask-editor layer that needs no server-side merge (the paint layer
 * and the flattened painted image). Same multipart shape as `/upload/mask` so
 * both calls stay symmetrical; `original_ref` is ignored by this endpoint but
 * the desktop frontend sends it too.
 */
export async function uploadClipspaceImage(
  blob: Blob,
  filename: string,
  originalRef: { filename: string; subfolder: string; type: string },
  options?: { subfolder?: string; type?: string }
): Promise<{ name: string; subfolder: string; type: string }> {
  return uploadClipspaceLayer('/upload/image', blob, filename, originalRef, options);
}

async function uploadClipspaceLayer(
  endpoint: string,
  blob: Blob,
  filename: string,
  originalRef: { filename: string; subfolder: string; type: string },
  options?: { subfolder?: string; type?: string }
): Promise<{ name: string; subfolder: string; type: string }> {
  const form = new FormData();
  form.append('image', blob, filename);
  form.append('original_ref', JSON.stringify(originalRef));
  form.append('type', options?.type ?? 'input');
  form.append('subfolder', options?.subfolder ?? 'clipspace');

  const response = await fetch(endpoint, { method: 'POST', body: form });
  if (!response.ok) {
    const refusal = await uploadRefusal(response);
    if (refusal) throw refusal;
    let detail = response.statusText || `HTTP ${response.status}`;
    try {
      const text = await response.text();
      if (text.trim()) detail = text.trim();
    } catch {
      // Keep the status text fallback.
    }
    throw new Error(`Failed to upload ${filename} (${response.status}): ${detail}`);
  }

  const data = await response.json().catch(() => null) as
    { name?: string; subfolder?: string; type?: string } | null;

  // The server may rename on collision, so the response is authoritative for
  // what the node should end up pointing at.
  return {
    name: data?.name ?? filename,
    subfolder: data?.subfolder ?? options?.subfolder ?? 'clipspace',
    type: data?.type ?? options?.type ?? 'input',
  };
}

export async function copyFileToInput(
  path: string,
  source: Extract<AssetSource, 'output' | 'temp'>,
  options?: { overwrite?: boolean },
): Promise<{ name: string; subfolder: string; type: string }> {
  const response = await fetch(`/mobile/api/files/copy-to-input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path,
      source,
      overwrite: options?.overwrite ?? true,
    }),
  });

  if (!response.ok) {
    const refusal = await uploadRefusal(response);
    if (refusal) throw refusal;
    let detail = response.statusText || `HTTP ${response.status}`;
    try {
      const data = await response.clone().json();
      detail = responseErrorMessage(data) ?? detail;
    } catch {
      try {
        const text = await response.text();
        if (text.trim()) detail = text.trim();
      } catch {
        // Keep the status text fallback.
      }
    }
    throw new Error(`Failed to copy file to inputs (${response.status}): ${detail}`);
  }

  return response.json();
}

/** The server's answer to a value that names no input file. */
export class NotAnInputFileError extends Error {}
export class InputFileNotFoundError extends NotAnInputFileError {}

export async function createInputAliases(paths: string[]): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const response = await fetch('/mobile/api/input-aliases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const message = responseErrorMessage(error) ?? 'Failed to create input aliases';
    // Access-controlled servers conceal the path. Otherwise the alias route
    // reports FileNotFoundError as 400 and includes the relative path.
    if ((response.status === 404 && message === 'Input file not found')
      || (response.status === 400 && message.startsWith('Input file not found: '))) {
      throw new InputFileNotFoundError(message);
    }
    if (response.status === 400) throw new NotAnInputFileError(message);
    throw new Error(message);
  }
  const data = await response.json() as { aliases?: Record<string, string> };
  return data.aliases ?? {};
}

export async function resolveInputAliases(aliases: string[]): Promise<Record<string, string>> {
  if (aliases.length === 0) return {};
  const response = await fetch('/mobile/api/input-aliases/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aliases }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(responseErrorMessage(error) ?? 'Failed to resolve input aliases');
  }
  const data = await response.json() as { resolved?: Record<string, string> };
  return data.resolved ?? {};
}

export async function createFilePrefixAliases(prefixes: string[]): Promise<Record<string, string>> {
  if (prefixes.length === 0) return {};
  const response = await fetch('/mobile/api/file-prefix-aliases', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(responseErrorMessage(error) ?? 'Failed to create filename prefix aliases');
  }
  const data = await response.json() as { aliases?: Record<string, string> };
  return data.aliases ?? {};
}

export async function resolveFilePrefixAliases(aliases: string[]): Promise<Record<string, string>> {
  if (aliases.length === 0) return {};
  const response = await fetch('/mobile/api/file-prefix-aliases/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aliases }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(responseErrorMessage(error) ?? 'Failed to resolve filename prefix aliases');
  }
  const data = await response.json() as { resolved?: Record<string, string> };
  return data.resolved ?? {};
}


/** Ownership badge shipped by the server: globe = published, owned picks
 * green vs grey, avatarUserId is the attribution mark. Absent = auth off. */
export interface OwnershipBadge {
  globe: boolean;
  owned: boolean;
  avatarUserId: string | null;
}

export interface FileItem {
  id: string;
  name: string;
  type: 'image' | 'video' | 'model' | 'folder';
  previewUrl?: string;
  fullUrl?: string;
  date?: number;
  createdDate?: number;
  modifiedDate?: number;
  // Filesystem identity returned by the listing API. Included in media URLs so
  // a replacement at the same path cannot inherit the prior browser cache.
  cacheToken?: string;
  size?: number;
  // Only populated for synthetic folder entries surfaced by the prompt-search
  // projection — counts descendant files in this folder that match the
  // active search. Lets the UI label "→ N matches" on filtered folders.
  matchCount?: number;
  // Only populated while the favorites filter is on, for folders kept because
  // they contain favorites rather than being favorited themselves — counts the
  // favorites nested beneath them, so the card can say "N favorites inside"
  // instead of a total item count the filter doesn't apply to.
  favoriteCount?: number;
  // Only populated while the rejects filter is on, for folders containing
  // rejected descendants. Keeps nested rejects reachable from the current view.
  rejectCount?: number;
  // Only populated for folder entries during normal navigation — recursive
  // count of all descendant files (computed server-side). Drives the folder
  // subtitle and the top-bar item total for the focused location.
  count?: number;
  imageCount?: number;
  videoCount?: number;
  // True when this item is effectively hidden (its own state OR inherited from a
  // hidden ancestor folder). Drives the dimmed/vignette + italic display.
  hidden?: boolean;
  // True only when this exact item is in the hidden set (not merely inherited),
  // so it can be unhidden directly. Drives the Hide/Unhide menu label.
  hiddenSelf?: boolean;
  favorite?: boolean;
  // True when this exact item is in the reject set. File-only, exact-match (no
  // folder inheritance) — mirrors favorite in that respect, unlike hidden.
  rejected?: boolean;
  // Relative path within the source, used by the publish action.
  path?: string;
  ownership?: OwnershipBadge;
}

export type AssetSource = 'output' | 'input' | 'temp';
export type SortMode =
  | 'created'
  | 'created-reverse'
  | 'modified'
  | 'modified-reverse'
  | 'name'
  | 'name-reverse'
  | 'size'
  | 'size-reverse';

// Mobile Files API - browse output/input directories
interface MobileFileItem {
  name: string;
  path: string;
  type: 'image' | 'video' | 'model' | 'dir';
  size?: number;
  date: number;
  createdDate?: number;
  modifiedDate?: number;
  cacheToken?: string;
  folder?: string;
  imageCount?: number;
  videoCount?: number;
  count?: number; // for directories
  hidden?: boolean; // effectively hidden (self or inherited); only present when showHidden
  hiddenSelf?: boolean; // this exact item is in the hidden set
  favorite?: boolean;
  rejected?: boolean; // this exact item is in the reject set (file-only, exact-match)
  ownership?: OwnershipBadge;
}

interface MobileFilesResponse {
  files: MobileFileItem[];
  total: number;
  offset: number;
  limit: number;
}

function mediaUrlsForListedFile(
  file: MobileFileItem,
  folder: string,
  source: AssetSource,
): Pick<FileItem, 'previewUrl' | 'fullUrl' | 'cacheToken'> {
  // Date+size keeps a mixed-version deployment safe before the backend restart
  // that adds cacheToken. `date` is raw file mtime, unlike modifiedDate, which
  // may advance for favorite/rename activity without content changing.
  const cacheToken = file.cacheToken ?? `${file.date}-${file.size ?? ''}`;
  return {
    previewUrl: file.type === 'model' ? undefined : getMediaThumbnailUrl(file.name, folder, source, cacheToken),
    fullUrl: getImageUrl(file.name, folder, source, cacheToken),
    cacheToken,
  };
}

async function fetchMobileFiles(
  path: string = '',
  recursive: boolean = false,
  source: AssetSource = 'output',
  showHidden?: boolean,
  options: { search?: string; prompt?: string; q?: string; dirsOnly?: boolean; signal?: AbortSignal } = {},
): Promise<MobileFilesResponse> {
  const params = new URLSearchParams();
  if (path) params.set('path', path);
  if (recursive) params.set('recursive', 'true');
  if (source) params.set('source', source);
  if (showHidden) params.set('showHidden', 'true');
  if (options.search) params.set('search', options.search);
  if (options.prompt) params.set('prompt', options.prompt);
  if (options.q) params.set('q', options.q);
  if (options.dirsOnly) params.set('dirsOnly', 'true');

  const url = `/mobile/api/files?${params}`;
  const response = await (options.signal ? fetch(url, { signal: options.signal }) : fetch(url));
  if (!response.ok) throw new Error('Failed to fetch files');
  return response.json();
}

/**
 * List every folder nested under `folder` (recursively) for the given source.
 * Used by the move picker's folder search. Hidden folders are included only
 * when `showHidden` is set, and carry the same `hidden`/`hiddenSelf` flags.
 */
export async function getRecursiveFolders(
  source: AssetSource,
  folder: string | null = null,
  showHidden?: boolean,
): Promise<FileItem[]> {
  const result = await fetchMobileFiles(folder || '', false, source, showHidden, { dirsOnly: true });
  return result.files
    .filter((f) => f.type === 'dir')
    .map((f) => ({
      id: `${source}/${f.path}`,
      name: f.name,
      type: 'folder' as const,
      date: f.modifiedDate ?? f.date,
      createdDate: f.createdDate ?? f.date,
      modifiedDate: f.modifiedDate ?? f.date,
      hidden: f.hidden,
      hiddenSelf: f.hiddenSelf,
    }));
}

/**
 * Search outputs by combined filename-or-prompt-metadata match. Recurses from
 * the given folder (or the source root when `folder` is omitted). The server
 * caches PNG prompt metadata by mtime so repeat searches are cheap.
 */
export async function searchUserImagesByPrompt(
  source: AssetSource,
  query: string,
  folder: string | null = null,
  showHidden?: boolean,
): Promise<FileItem[]> {
  const searchRoot = folder || '';
  const result = await fetchMobileFiles(searchRoot, true, source, showHidden, { q: query });

  return result.files.filter((f) => f.type !== 'dir').map((f) => {
    const folderPath = f.folder || (f.path.includes('/') ? f.path.substring(0, f.path.lastIndexOf('/')) : '');
    return {
      id: `${source}/${f.path}`,
      name: f.name,
      type: f.type as 'image' | 'video' | 'model',
      ...mediaUrlsForListedFile(f, folderPath, source),
      date: f.modifiedDate ?? f.date,
      createdDate: f.createdDate ?? f.date,
      modifiedDate: f.modifiedDate ?? f.date,
      size: f.size,
      hidden: f.hidden,
      hiddenSelf: f.hiddenSelf,
      favorite: f.favorite,
      rejected: f.rejected,
      path: f.path,
      ownership: f.ownership,
    };
  });
}

export async function getUserImages(
  mode: AssetSource,
  // Note: count, offset, sort params kept for API compatibility but not used by mobile backend
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _count = 1000,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _offset = 0,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _sort: SortMode = 'created',
  includeSubfolders = false,
  subfolder: string | null = null,
  showHidden?: boolean,
  signal?: AbortSignal,
): Promise<FileItem[]> {
  const result = await fetchMobileFiles(subfolder || '', includeSubfolders, mode, showHidden, { signal });

  // Convert mobile API response to FileItem array
  return result.files.map(f => {
    if (f.type === 'dir') {
      return {
        id: `${mode}/${f.path}`,
        name: f.name,
        type: 'folder' as const,
        date: f.modifiedDate ?? f.date,
        createdDate: f.createdDate ?? f.date,
        modifiedDate: f.modifiedDate ?? f.date,
        size: f.size,
        count: f.count,
        imageCount: f.imageCount,
        videoCount: f.videoCount,
        hidden: f.hidden,
        hiddenSelf: f.hiddenSelf,
        favorite: f.favorite,
      };
    }

    // For images/videos, construct preview and full URLs
    const folder = f.folder || (f.path.includes('/') ? f.path.substring(0, f.path.lastIndexOf('/')) : '');
    return {
      id: `${mode}/${f.path}`,
      name: f.name,
      type: f.type as 'image' | 'video',
      ...mediaUrlsForListedFile(f, folder, mode),
      date: f.modifiedDate ?? f.date,
      createdDate: f.createdDate ?? f.date,
      modifiedDate: f.modifiedDate ?? f.date,
      size: f.size,
      hidden: f.hidden,
      hiddenSelf: f.hiddenSelf,
      favorite: f.favorite,
      rejected: f.rejected,
      path: f.path,
      ownership: f.ownership,
    };
  });
}

export type FileStateName = 'favorite' | 'reject' | 'hidden';

export interface FileStateLists {
  favorite: string[];
  reject: string[];
  hidden: string[];
}

/**
 * Load the full favorite/reject/hidden state for a source in one call.
 * Replaces the old favorites-only endpoint.
 */
export async function loadFileState(source: AssetSource = 'output'): Promise<FileStateLists> {
  const params = new URLSearchParams({ source });
  const response = await fetch(`/mobile/api/files/state?${params.toString()}`);
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(responseErrorMessage(error) ?? 'Failed to load file state');
  }
  const data = await response.json() as Partial<FileStateLists> | null;
  const isPathList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((path) => typeof path === 'string');
  if (!isPathList(data?.favorite) || !isPathList(data?.reject)
      || (data.hidden !== undefined && !isPathList(data.hidden))) {
    throw new Error('Invalid file state response');
  }
  return { favorite: data.favorite, reject: data.reject, hidden: data.hidden ?? [] };
}

/**
 * Set one of favorite/reject/hidden for a single item. The server enforces
 * favorite/reject mutual-exclusivity itself and does not return an updated
 * list — callers update optimistically and rely on the next listing/hydration
 * for ground truth. Replaces the old favorites/hidden endpoints.
 */
// One write should never outlive the user's patience with the panel.
export const FILE_STATE_REQUEST_TIMEOUT_MS = 15000;

/**
 * True pixel dimensions for a batch of images, keyed by the relative path you
 * asked for. Paths that aren't readable images are simply absent.
 *
 * The queue card and outputs grid render a downscaled preview, so they cannot
 * measure a large output's real size from what they display. Batched and
 * on-demand because the listing endpoint returns a whole folder at once —
 * measuring every file there would add an image open per entry to a request
 * that can carry thousands.
 */
export async function getFileDimensions(
  source: AssetSource,
  paths: string[],
): Promise<Record<string, { width: number; height: number }>> {
  if (paths.length === 0) return {};
  // Never rejects: this only decorates media with a size label, so a dropped
  // connection or a malformed body means no badge, not a broken card.
  try {
    const response = await fetch(`/mobile/api/file-dimensions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, paths }),
    });
    if (!response.ok) return {};
    const data = await response.json() as {
      dimensions?: Record<string, { width: number; height: number }>;
    };
    return data.dimensions ?? {};
  } catch {
    return {};
  }
}

/** Duration in seconds for a batch of videos, keyed by relative asset path. */
export async function getVideoDurations(
  source: AssetSource,
  paths: string[],
): Promise<Record<string, number>> {
  if (paths.length === 0) return {};
  try {
    const response = await fetch('/mobile/api/video-durations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, paths }),
    });
    if (!response.ok) return {};
    const data = await response.json() as { durations?: Record<string, number> };
    return data.durations ?? {};
  } catch {
    // Duration is decorative metadata; a failed probe should not break browse.
    return {};
  }
}

export async function setFileState(
  source: AssetSource,
  path: string,
  state: FileStateName,
  value: boolean,
): Promise<void> {
  // Bounded: writes for one path are chained onto each other, and the outputs
  // listing waits on that chain before it renders. A request that never settles
  // — routine on a dropped mobile/Tailscale link — would block every later
  // favorite/reject/hidden write for the file and stall the listing behind it.
  // Failing after the timeout lets the chain drain and the error surface.
  const response = await fetch(`/mobile/api/files/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, path, state, value }),
    signal: AbortSignal.timeout(FILE_STATE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new FileStateError(responseErrorMessage(error) ?? 'Failed to update file state', response.status);
  }
}

/**
 * A file-state write that the server answered.
 *
 * `status` matters because 404 is terminal: the server found nothing on disk at
 * the path, so retrying can only fail the same way unless the file is still
 * being written. 409 is a file that changed while it was read, and a network
 * error carries no status; both are worth retrying.
 */
export class FileStateError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'FileStateError';
    this.status = status;
  }
}

/** With `fileOnly` the server refuses a path that turns out to be a folder. */
export async function deleteFile(path: string, source: AssetSource = 'output', fileOnly = false): Promise<void> {
  const response = await fetch(`/mobile/api/files`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, source, ...(fileOnly && { fileOnly }) })
  });
  if (response.ok) return;
  const error = await response.json().catch(() => ({}));
  // "File not found" means the target is already gone, and deleting is
  // idempotent — bulk "delete rejected" must not choke on a transient preview or
  // an output someone removed in another tab. Any OTHER 404 (a path that no
  // longer resolves, a source mismatch) is a real failure: swallowing it would
  // strip the entry from the viewer and grid as though it worked while the file
  // is still on disk, and it reappears on the next listing.
  const alreadyGone =
    response.status === 404 && /not found/i.test(String(error.error ?? ''));
  if (alreadyGone) return;
  throw new Error(responseErrorMessage(error) ?? 'Failed to delete file');
}

export interface FileWorkflowMetadata {
  workflow: Workflow;
  prompt?: unknown;
}

/**
 * The message for a refused file read. comfyui-multiuser answers a read of a
 * file the viewer may not see exactly like a missing one, `404 {"error":
 * "not_found"}`, so it reads as the mobile route's own missing-file answer
 * rather than the bare code.
 */
function fileReadErrorMessage(error: { error?: unknown } | null, fallback: string): string {
  if (error?.error === 'not_found') return 'File not found';
  return responseErrorMessage(error) ?? fallback;
}

export async function getFileWorkflowMetadata(
  path: string,
  source: AssetSource = 'output',
  options?: { signal?: AbortSignal },
): Promise<FileWorkflowMetadata> {
  const params = new URLSearchParams({ path, source });
  const response = await fetch(`/mobile/api/file-metadata?${params.toString()}`, {
    signal: options?.signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(fileReadErrorMessage(error, 'Failed to load file metadata'));
  }
  const data = await response.json();
  if (!data.workflow) {
    throw new Error('No workflow metadata found');
  }
  return {
    workflow: data.workflow as Workflow,
    ...(data.prompt !== undefined ? { prompt: data.prompt } : {}),
  };
}

export async function getFileWorkflowAvailability(
  path: string,
  source: AssetSource = 'output',
  options?: { signal?: AbortSignal },
): Promise<boolean> {
  const params = new URLSearchParams({ path, source });
  const response = await fetch(`/mobile/api/workflow-availability?${params.toString()}`, {
    signal: options?.signal,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(fileReadErrorMessage(error, 'Failed to load workflow availability'));
  }
  const data = await response.json();
  return Boolean(data.available);
}

export async function getImageMetadata(
  path: string,
  source: AssetSource = 'output'
): Promise<{ prompt?: unknown; workflow?: unknown }> {
  const params = new URLSearchParams({ path, source });
  const response = await fetch(`/mobile/api/image-metadata?${params.toString()}`);
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(fileReadErrorMessage(error, 'Failed to load image metadata'));
  }
  return response.json();
}

export interface MoveFileConflict {
  // Relative source path, matching an entry in moveFiles' `paths` argument —
  // used as the key when resubmitting per-file resolutions.
  source: string;
  name: string;
  // False when the file in the destination can't be replaced (a folder on
  // either side): only "keep both" is offered. Absent from an older server: offered as before.
  canOverwrite?: boolean;
}

// Thrown instead of a plain Error when the destination already has a file
// with the same name as one being moved. Nothing was moved when this is
// thrown — the caller resolves each conflict and resubmits via `resolutions`.
export class MoveConflictError extends Error {
  conflicts: MoveFileConflict[];
  constructor(conflicts: MoveFileConflict[]) {
    super('Move requires conflict resolution');
    this.name = 'MoveConflictError';
    this.conflicts = conflicts;
  }
}

export async function moveFiles(
  paths: string[],
  destination: string | null,
  source: AssetSource = 'output',
  resolutions?: Record<string, 'overwrite' | 'rename'>,
): Promise<void> {
  const response = await fetch(`/mobile/api/files/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sources: paths,
      destination: destination ?? '',
      source,
      ...(resolutions && Object.keys(resolutions).length > 0 ? { resolutions } : {}),
    })
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    if (response.status === 409 && error.error === 'conflict' && Array.isArray(error.conflicts)) {
      throw new MoveConflictError(error.conflicts);
    }
    throw new Error(responseErrorMessage(error) ?? 'Failed to move files');
  }
}

export async function createFolder(path: string, source: AssetSource = 'output'): Promise<void> {
  const response = await fetch(`/mobile/api/files/mkdir`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, source })
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(responseErrorMessage(error) ?? 'Failed to create folder');
  }
}

export async function renameFile(
  path: string,
  newName: string,
  source: AssetSource = 'output'
): Promise<void> {
  const response = await fetch(`/mobile/api/files/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, newName, source })
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(responseErrorMessage(error) ?? 'Failed to rename file');
  }
}
