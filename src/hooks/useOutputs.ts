import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { accountLocalStorage } from '@/utils/accountLocalStorage';
import { t } from '@/i18n';
import * as api from '@/api/client';
import type { FileItem, AssetSource, SortMode } from '@/api/client';
import { useShowHiddenStore } from '@/hooks/useShowHidden';

let fetchFilesRequestSequence = 0;

/**
 * The deepest ancestor of `path` that is still visible with hidden files off.
 *
 * Two ways a folder is hidden, and the walk has to stop at either. A
 * dot-prefixed segment is hidden by its name; a folder the user marked hidden
 * has an ordinary name and is only known from the listing that showed it
 * (`hiddenFolderPaths`, which accumulates as you browse). Reading the name
 * alone left the panel sitting inside a marked folder — showing its contents —
 * after the auto-hide timer had turned hidden files back off, which is exactly
 * what the timer exists to prevent.
 */
function getVisibleParentPath(
  path: string | null,
  hiddenFolderPaths: readonly string[] = [],
): string | null {
  if (!path) return null;
  const hidden = new Set(hiddenFolderPaths);
  const visibleParts: string[] = [];
  for (const part of path.split('/')) {
    if (part.startsWith('.')) break;
    const candidate = [...visibleParts, part].join('/');
    if (hidden.has(candidate)) break;
    visibleParts.push(part);
  }
  return visibleParts.length > 0 ? visibleParts.join('/') : null;
}

/**
 * Every remembered browse location, moved out of any folder that is hidden.
 *
 * `currentFolder` is not the only one: the inactive tabs each park a folder,
 * and `folderBySource` parks one per source, so correcting only what is on
 * screen leaves the panel one tap from walking straight back in.
 *
 * `hiddenFolderPaths` describes the source currently being browsed and nothing
 * else — the paths are relative to their source, so `album/personal` in the
 * outputs says nothing about the same path in the inputs. Locations belonging
 * to another source are therefore judged by name alone, which still catches
 * every dot-hidden folder.
 */
function correctHiddenLocations(state: {
  source: AssetSource;
  currentFolder: string | null;
  tabs: OutputsTab[];
  folderBySource: Record<AssetSource, string | null>;
  hiddenFolderPaths: string[];
}): {
  currentFolder: string | null;
  tabs: OutputsTab[];
  folderBySource: Record<AssetSource, string | null>;
  changed: boolean;
} {
  const marksFor = (source: AssetSource) =>
    source === state.source ? state.hiddenFolderPaths : [];

  const currentFolder = getVisibleParentPath(state.currentFolder, marksFor(state.source));
  let changed = currentFolder !== state.currentFolder;

  const tabs = state.tabs.map((tab) => {
    const folder = getVisibleParentPath(tab.folder, marksFor(tab.source));
    if (folder === tab.folder) return tab;
    changed = true;
    return { ...tab, folder };
  });

  const folderBySource = { ...state.folderBySource };
  for (const [source, folder] of Object.entries(state.folderBySource) as Array<
    [AssetSource, string | null]
  >) {
    const next = getVisibleParentPath(folder, marksFor(source));
    if (next === folder) continue;
    folderBySource[source] = next;
    changed = true;
  }

  return { currentFolder, tabs, folderBySource, changed };
}

function hasHiddenPathSegment(file: FileItem, source: AssetSource): boolean {
  if (file.name.startsWith('.')) return true;
  const sourcePrefix = `${source}/`;
  const relativePath = file.id.startsWith(sourcePrefix)
    ? file.id.slice(sourcePrefix.length)
    : file.id;
  return relativePath.split('/').some((part) => part.startsWith('.'));
}

function sourcePrefix(source: AssetSource): string {
  return `${source}/`;
}

function splitFileId(id: string, fallbackSource: AssetSource): { source: AssetSource; path: string } {
  for (const source of ['output', 'input', 'temp'] as const) {
    const prefix = sourcePrefix(source);
    if (id.startsWith(prefix)) {
      return { source, path: id.slice(prefix.length) };
    }
  }
  return { source: fallbackSource, path: id };
}

function favoriteIdsForSource(source: AssetSource, paths: string[]): string[] {
  const prefix = sourcePrefix(source);
  return paths.map((path) => `${prefix}${path}`);
}

function replaceSourceFavorites(
  favorites: string[],
  source: AssetSource,
  nextSourceFavorites: string[],
): string[] {
  const prefix = sourcePrefix(source);
  const next = new Set(favorites.filter((id) => !id.startsWith(prefix)));
  nextSourceFavorites.forEach((id) => next.add(id));
  const values = Array.from(next);
  // A quiet refresh with unchanged state should not invalidate the sorted
  // listing memo or rerender every card's favorite/reject controls.
  return favorites.length === values.length && values.every((id, index) => favorites[index] === id)
    ? favorites
    : values;
}

function reconcileReturnedFileState(
  existing: string[],
  files: FileItem[],
  flaggedIds: string[],
): string[] {
  const returnedFileIds = new Set(
    files.filter((file) => file.type !== 'folder').map((file) => file.id),
  );
  const next = new Set(existing.filter((id) => !returnedFileIds.has(id)));
  flaggedIds.forEach((id) => next.add(id));
  return Array.from(next);
}

function sameFileValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameFile(a: FileItem, b: FileItem): boolean {
  const aKeys = Object.keys(a) as Array<keyof FileItem>;
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((key) => sameFileValue(a[key], b[key]));
}

/**
 * A fresh listing, with every entry that did not change swapped for the object
 * already on screen. Cards are memoized on their file, so without this a
 * refetch re-renders every card even when one item changed -- and returns the
 * previous array outright when nothing did.
 */
export function reuseUnchangedFiles(previous: FileItem[], next: FileItem[]): FileItem[] {
  if (previous.length === 0) return next;
  const byId = new Map(previous.map((file) => [file.id, file]));
  let allReused = previous.length === next.length;
  const merged = next.map((file, index) => {
    const prior = byId.get(file.id);
    if (prior && sameFile(prior, file)) {
      if (previous[index] !== prior) allReused = false;
      return prior;
    }
    allReused = false;
    return file;
  });
  return allReused ? previous : merged;
}

/**
 * Hide or unhide items in a listing the moment it is asked for, rather than
 * waiting for the server round trip and a refetch. A hidden item leaves the
 * listing unless hidden items are shown, where it is marked instead.
 */
function applyHiddenLocally(
  files: FileItem[],
  ids: ReadonlySet<string>,
  hidden: boolean,
  showHidden: boolean,
): FileItem[] {
  let changed = false;
  const next: FileItem[] = [];
  for (const file of files) {
    if (!ids.has(file.id)) {
      next.push(file);
      continue;
    }
    changed = true;
    if (hidden && !showHidden) continue;
    next.push({
      ...file,
      hiddenSelf: hidden,
      // An item inside a hidden folder stays hidden when its own mark goes.
      // Whether a self-hidden item is also inside one isn't known here; the
      // quiet refetch that follows settles it.
      hidden: hidden || (file.hidden === true && !file.hiddenSelf),
    });
  }
  return changed ? next : files;
}

function touchFileModifiedDates(
  files: FileItem[],
  ids: string[],
  modifiedDate: number,
): FileItem[] {
  if (ids.length === 0) return files;

  // A child's state change also changes the contents of every folder above it,
  // so keep those folder cards in the same modified-date ordering immediately.
  const touchedIds = new Set<string>();
  ids.forEach((id) => {
    let current = id;
    while (current) {
      touchedIds.add(current);
      const separator = current.lastIndexOf('/');
      if (separator < 0) break;
      current = current.slice(0, separator);
    }
  });

  let changed = false;
  const next = files.map((file) => {
    if (!touchedIds.has(file.id)) return file;
    changed = true;
    return { ...file, date: modifiedDate, modifiedDate };
  });
  return changed ? next : files;
}

const fileStateMutationTails = new Map<string, Promise<void>>();
const fileStateHydrationInFlight = new Map<AssetSource, Promise<boolean>>();
let promptSearchRequestId = 0;
const fileStateMutationVersions = new Map<AssetSource, number>();
// When the user last changed each file's mark (by prefixed id). A listing
// requested before that moment describes the old state and must not overwrite it.
const fileStateChangeStamps = new Map<string, number>();
// Hidden changes tracked apart from favorite/reject: only they make a server's
// hidden fields stale.
const hiddenChangeStamps = new Map<string, number>();
const hiddenWritesPending = new Map<string, number>();
let fileStateChangeCounter = 0;
// Mark writes that failed, by prefixed id, with the order they failed in. The
// server never saw those changes, so what it reports no longer says what the
// user last chose.
const rejectWriteFailures = new Map<string, number>();
let rejectWriteFailureCounter = 0;
// Same idea for files deleted locally: a listing requested earlier still names them.
const fileDeleteStamps = new Map<string, number>();

/**
 * A listing or search result requested at `stamp` describes the state of that
 * moment. Files deleted since are dropped; marks changed since keep the store's
 * value.
 */
function reconcileStaleListing(
  listed: FileItem[],
  stamp: number,
  state: { favorites: string[]; rejected: string[]; hiddenIds: string[] },
  showHidden: boolean,
): FileItem[] {
  // A write still in flight means the server may not have seen it when it
  // answered, so the local mark stays authoritative whatever the stamps say.
  const changedSince = (id: string) =>
    (fileStateChangeStamps.get(id) ?? 0) > stamp || fileStateMutationTails.has(id);
  const hiddenMarks = new Set(state.hiddenIds);
  let files = listed
    .filter((file) => (fileDeleteStamps.get(file.id) ?? 0) <= stamp)
    .map((file) => changedSince(file.id)
      ? {
          ...file,
          favorite: state.favorites.includes(file.id),
          rejected: state.rejected.includes(file.id),
        }
      : file);
  const hiddenChangedSince = (id: string) =>
    (hiddenChangeStamps.get(id) ?? 0) > stamp || hiddenWritesPending.has(id);
  const changedIds = files.filter((file) => hiddenChangedSince(file.id)).map((file) => file.id);
  for (const marked of [true, false]) {
    const ids = new Set(changedIds.filter((id) => hiddenMarks.has(id) === marked));
    if (ids.size > 0) files = applyHiddenLocally(files, ids, marked, showHidden);
  }
  return files;
}

function queueFileStateMutation(
  source: AssetSource,
  path: string,
  state: 'favorite' | 'reject' | 'hidden',
  value: boolean,
): Promise<void> {
  const key = `${source}/${path}`;
  fileStateChangeStamps.set(key, ++fileStateChangeCounter);
  fileStateMutationVersions.set(source, (fileStateMutationVersions.get(source) ?? 0) + 1);
  if (state === 'hidden') {
    hiddenChangeStamps.set(key, fileStateChangeCounter);
    hiddenWritesPending.set(key, (hiddenWritesPending.get(key) ?? 0) + 1);
  }
  const previous = fileStateMutationTails.get(key);
  const request = previous
    ? previous.catch(() => undefined).then(() => api.setFileState(source, path, state, value))
    : api.setFileState(source, path, state, value);
  fileStateMutationTails.set(key, request);
  const cleanup = () => {
    // Settling is a change too: a snapshot read before it describes the old mark.
    fileStateMutationVersions.set(source, (fileStateMutationVersions.get(source) ?? 0) + 1);
    if (state === 'hidden') {
      const left = (hiddenWritesPending.get(key) ?? 1) - 1;
      if (left > 0) hiddenWritesPending.set(key, left);
      else hiddenWritesPending.delete(key);
      hiddenChangeStamps.set(key, ++fileStateChangeCounter);
    }
    if (fileStateMutationTails.get(key) === request) {
      fileStateMutationTails.delete(key);
      // A read issued while the write was in flight may carry the old mark and
      // can still land after this; re-stamp so it counts as older than the write.
      fileStateChangeStamps.set(key, ++fileStateChangeCounter);
    }
  };
  request.then(cleanup, () => {
    // Any mark, not only reject: favoriting a rejected file clears its reject
    // mark too, and that write failing leaves the server calling it rejected.
    rejectWriteFailures.set(key, ++rejectWriteFailureCounter);
    cleanup();
  });
  return request;
}

// The listing waits on this drain before it renders, and setFileState is a
// plain fetch with no timeout — on a link that drops mid-request (mobile,
// Tailscale) the promise never settles. Without a bound, one hung write leaves
// the Outputs panel on a spinner with no files and no error, unrecoverable
// short of reloading the app. Waiting is only an ordering nicety, so give up
// after a beat and render: the write is still in flight and its own retry path
// is unaffected.
const FILE_STATE_FLUSH_TIMEOUT_MS = 4000;

/** Position in the order of failed mark writes; pair with rejectWriteFailedSince. */
export function rejectWriteFailureMark(): number {
  return rejectWriteFailureCounter;
}

/** True if a mark write for this file id failed after `mark` was taken. */
export function rejectWriteFailedSince(id: string, mark: number): boolean {
  return (rejectWriteFailures.get(id) ?? 0) > mark;
}

/** True while a mark write for this file id has not settled. */
export function hasPendingFileStateMutation(id: string): boolean {
  return fileStateMutationTails.has(id);
}

export async function flushFileStateMutations(source?: AssetSource): Promise<void> {
  const prefix = source ? sourcePrefix(source) : null;
  const deadline = Date.now() + FILE_STATE_FLUSH_TIMEOUT_MS;
  while (true) {
    const pending = Array.from(fileStateMutationTails.entries())
      .filter(([key]) => !prefix || key.startsWith(prefix))
      .map(([, request]) => request);
    if (pending.length === 0) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), remaining);
    });
    const outcome = await Promise.race([
      Promise.allSettled(pending).then(() => 'settled' as const),
      expired,
    ]);
    clearTimeout(timer);
    if (outcome === 'timeout') return;
  }
}

/** `only` narrows the listing to that status; `exclude` hides it instead. */
export type StatusFilterMode = 'off' | 'only' | 'exclude';

export type StatusFilterKey = 'favoritesMode' | 'rejectsMode';

export interface FilterState {
  search: string;
  favoritesMode: StatusFilterMode;
  rejectsMode: StatusFilterMode;
  type: 'all' | 'image' | 'video';
}

export function mergeOutputsFilter(
  current: FilterState,
  next: Partial<FilterState>,
): FilterState {
  return { ...current, ...next };
}

const OTHER_STATUS_KEY: Record<StatusFilterKey, StatusFilterKey> = {
  favoritesMode: 'rejectsMode',
  rejectsMode: 'favoritesMode',
};

/**
 * Advance one status filter a step, honoring how the two interact.
 *
 * Each button cycles off → only → exclude → off. The pair constrains that:
 * favorite and reject are mutually exclusive states on a file, so `only` +
 * `only` is always an empty listing, and `only` + `exclude` is redundant
 * (only-favorites already excludes rejects). So turning one on from `off`
 * clears the other, EXCEPT when the other is excluding — there, the clicked
 * filter joins it at `exclude`, which is the one genuinely useful pairing:
 * hide favorites and rejects at once and browse what's left.
 */
export function cycleStatusFilter(
  current: FilterState,
  key: StatusFilterKey,
): FilterState {
  const otherKey = OTHER_STATUS_KEY[key];
  const other = current[otherKey];
  const next = { ...current };

  if (current[key] === 'only') {
    next[key] = 'exclude';
  } else if (current[key] === 'exclude') {
    next[key] = 'off';
  } else if (other === 'exclude') {
    next[key] = 'exclude';
  } else {
    next[key] = 'only';
    next[otherKey] = 'off';
  }
  return next;
}

/** Nothing filtered: what Clear and Reset to defaults return to. */
export const DEFAULT_OUTPUTS_FILTER: FilterState = {
  search: '',
  favoritesMode: 'off',
  rejectsMode: 'off',
  type: 'all',
};

/** Newest first. */
export const DEFAULT_OUTPUTS_SORT: SortState = { mode: 'created' };

// A browsing "tab" within the outputs panel, rendered as its own breadcrumb
// row. Each tab independently tracks its source + folder; the active tab's
// values mirror the live `source`/`currentFolder` fields.
export interface OutputsTab {
  id: string;
  source: AssetSource;
  folder: string | null;
}

interface OutputsTabView {
  search: string;
  searchOpen: boolean;
  searchDraft: string;
  promptSearchActive: boolean;
  promptSearchResults: FileItem[];
  promptSearchQuery: string;
  promptSearchError: string | null;
  pendingQuery: string | null;
  selectionMode: boolean;
  selectedIds: string[];
}

const EMPTY_TAB_VIEW: OutputsTabView = {
  search: '', searchOpen: false, searchDraft: '',
  promptSearchActive: false, promptSearchResults: [], promptSearchQuery: '',
  promptSearchError: null, pendingQuery: null, selectionMode: false, selectedIds: [],
};

function snapshotTabView(state: OutputsState): OutputsTabView {
  return {
    search: state.filter.search,
    searchOpen: state.searchOpen,
    searchDraft: state.searchDraft,
    promptSearchActive: state.promptSearchActive,
    promptSearchResults: state.promptSearchResults,
    promptSearchQuery: state.promptSearchQuery,
    promptSearchError: state.promptSearchError,
    pendingQuery: state.promptSearchLoading ? state.promptSearchPendingQuery : null,
    selectionMode: state.selectionMode,
    selectedIds: state.selectedIds,
  };
}

let outputsTabSeq = 0;
const newOutputsTabId = (tabs: OutputsTab[]) => {
  const existing = new Set(tabs.map((tab) => tab.id));
  let id: string;
  do {
    id = `otab-${outputsTabSeq++}`;
  } while (existing.has(id));
  return id;
};

// Memoizes getDisplayedFiles by reference-equality of its store-field inputs, so
// the full filter+sort over (up to 1000) files isn't recomputed on every render
// that merely reads the displayed list. The store sets these fields immutably,
// so === on the references is a correct cache key.
let displayedFilesMemo: { key: readonly unknown[]; value: FileItem[] } | null = null;

export interface SortState {
  mode: SortMode;
}

interface OutputsState {
  // Current view state
  source: AssetSource;
  currentFolder: string | null;  // null = root, else path string like 'foo/bar'
  files: FileItem[];
  /**
   * Folder paths (relative to `source`) the listing reported as hidden while
   * browsing. Drives the breadcrumb's dim styling for an ancestor already
   * navigated past, and tells the auto-hide walk which ordinary-looking folder
   * it must climb out of. Cleared whenever the source changes, so it always
   * describes the source currently being browsed.
   */
  hiddenFolderPaths: string[];
  folderBySource: Record<AssetSource, string | null>;  // last folder per source, so switching restores location
  tabs: OutputsTab[];  // breadcrumb-row tabs; the active one mirrors source/currentFolder
  activeTabId: string;
  /** Session-only search/selection snapshots; directory data stays shared. */
  tabViews: Record<string, OutputsTabView>;

  // UI state
  isLoading: boolean;
  /** A run saved into the viewed folder while Outputs was off screen. */
  listingStale: boolean;
  error: string | null;
  /**
   * Failure of a user-initiated action (publish, unpublish, hide). Kept
   * separate from `error` because `refresh()` — which every mutation ends
   * with — clears `error` the moment fetchFiles starts, so an action failure
   * parked there vanished before it could be read. Shown as a dismissible
   * banner in the panel; cleared only by the user or the next failure.
   */
  actionError: string | null;
  viewMode: 'grid' | 'list';
  filter: FilterState;
  sort: SortState;
  favorites: string[];
  // Sources whose legacy client-side favorites have been migrated to the server
  // (3.0.3 favorites-sync). Guards fetchFiles from re-uploading legacy ids.
  migratedFavoriteSources: AssetSource[];
  // Images explicitly marked "rejected". Mutually exclusive with favorites: an
  // id is never in both lists at once (the mutation actions enforce this).
  rejected: string[];
  /**
   * Files and folders the user marked hidden, as prefixed ids
   * (`input/private/a.png`). Read back from the same server index favourites
   * and rejects come from, and kept because hiding is not only a display
   * concern: a generation that consumes a hidden input inherits its hiddenness.
   * Mostly that is recorded when the file is picked, from the listing's own
   * `hidden` flag; at queue time the prompt's file-picker inputs are also
   * checked against this set (`promptLoadsHiddenFile`), each in its own source,
   * to catch typed paths and files hidden after they were picked.
   *
   * Marks on FOLDERS are stored as the folder's own path; the files beneath it
   * are hidden by inheritance and are not listed individually.
   */
  hiddenIds: string[];
  searchOpen: boolean;
  searchDraft: string;

  // Prompt-search overlay state. When active, getDisplayedFiles projects the
  // server-resolved match list (filename/folder OR embedded prompt JSON) into
  // the current folder view. Submitted via runPromptSearch from Enter in the
  // search bar; cleared when the user edits or clears the query or switches
  // source.
  promptSearchActive: boolean;
  promptSearchResults: FileItem[];
  promptSearchQuery: string;
  promptSearchLoading: boolean;
  // Set when a prompt search request fails, so a failed search is
  // distinguishable from one with no matches.
  promptSearchError: string | null;
  promptSearchPendingQuery: string | null;

  // Selection
  selectionMode: boolean;
  selectedIds: string[];
  selectionActionOpen: boolean;
  filterModalOpen: boolean;
  newFolderModalOpen: boolean;
  outputsViewerOpen: boolean;
  /**
   * File id of the image currently open in the outputs viewer, or null.
   *
   * The viewer's own index is local to OutputsPanel, but the bottom bar's
   * selection button needs to know what is on screen so entering select mode
   * from inside the viewer can select it.
   */
  outputsViewerFileId: string | null;

  // Actions
  setSource: (source: AssetSource, folder?: string | null) => void;
  setCurrentFolder: (folder: string | null) => void;
  navigateToPath: (path: string | null) => void;
  navigateUp: () => void;
  hydrateFileState: (source?: AssetSource) => Promise<boolean>;
  /**
   * Reload the current folder's listing. `quiet` skips the loading flag, so a
   * reconcile that follows a change the client has already applied corrects
   * the counts in the background instead of blanking the grid to arrive at a
   * list the user is already looking at.
   */
  fetchFiles: (options?: { quiet?: boolean }) => Promise<void>;
  /**
   * Drop files the server has already deleted, in place.
   *
   * A delete knows exactly what it removed, so the listing can be corrected
   * without asking for it again. Refetching instead throws the grid away and
   * rebuilds it behind `isLoading` — a round trip and a flicker to reach a
   * list the client could compute. Callers that also want the derived counts
   * on subfolder cards refreshed follow this with a quiet `fetchFiles`.
   */
  removeFilesLocally: (ids: string[]) => void;
  setFilter: (filter: Partial<FilterState>) => void;
  cycleStatusFilter: (key: StatusFilterKey) => void;
  setSearchOpen: (open: boolean) => void;
  setSearchDraft: (query: string) => void;
  setSort: (sort: SortState) => void;
  setViewMode: (mode: 'grid' | 'list') => void;
  syncShowHidden: (showHidden: boolean) => void;
  toggleFavorite: (id: string) => void;
  // Mark an id favorited (idempotent — never unfavorites) and clear any
  // rejected state. Backs the `f` key and the heart button: favoriting is
  // "sticky" so it can't be accidentally undone; unfavoriting goes through the
  // reject/`x` affordance instead.
  favoriteItem: (id: string) => void;
  unfavoriteItem: (id: string) => void;
  // Toggle rejected. Marking rejected clears any favorited state.
  toggleRejected: (id: string) => void;
  // Clear every rejected mark at once. Deliberately NOT what the bulk "Delete
  // rejected" action uses: that clears only the ids whose delete actually
  // succeeded, so a file that failed to delete keeps its mark rather than
  // silently becoming invisible. Consumed by the 3.1.1 flows.
  clearRejected: () => void;
  setItemHidden: (id: string, hidden: boolean) => Promise<void>;
  setItemsHidden: (ids: string[], hidden: boolean) => Promise<void>;
  setActionError: (message: string | null) => void;
  markItemHiddenLocally: (id: string) => void;
  addTab: () => void;
  closeTab: (tabId: string) => void;
  switchToTab: (tabId: string, folder?: string | null) => void;
  toggleSelectionMode: () => void;
  setOutputsViewerFileId: (id: string | null) => void;
  /** Enter selection mode with exactly these ids selected. */
  enterSelectionModeWith: (ids: string[]) => void;
  toggleSelection: (id: string) => void;
  selectAll: () => void;
  selectIds: (ids: string[], mode?: 'add' | 'replace') => void;
  deselectIds: (ids: string[]) => void;
  clearSelection: () => void;
  exitSelectionMode: () => void;
  setSelectionActionOpen: (open: boolean) => void;
  setFilterModalOpen: (open: boolean) => void;
  setNewFolderModalOpen: (open: boolean) => void;
  setOutputsViewerOpen: (open: boolean) => void;
  addFavorites: (ids: string[]) => void;
  removeFavorites: (ids: string[]) => void;
  refresh: () => void;
  runPromptSearch: (query: string) => Promise<void>;
  clearPromptSearch: () => void;
  getDisplayedFiles: () => FileItem[];
}

export const useOutputsStore = create<OutputsState>()(
  persist(
    (set, get) => ({
      source: 'output',
      currentFolder: null,
      files: [],
      hiddenFolderPaths: [],
      folderBySource: { output: null, input: null, temp: null },
      tabs: [{ id: 'otab-initial', source: 'output', folder: null }],
      activeTabId: 'otab-initial',
      tabViews: {},
      isLoading: false,
      error: null,
      actionError: null,
      viewMode: 'grid',
      filter: DEFAULT_OUTPUTS_FILTER,
      sort: DEFAULT_OUTPUTS_SORT,
      favorites: [],
      migratedFavoriteSources: [],
      rejected: [],
      hiddenIds: [],
      searchOpen: false,
      searchDraft: '',
      promptSearchActive: false,
      promptSearchResults: [],
      promptSearchQuery: '',
      promptSearchLoading: false,
      promptSearchError: null,
      promptSearchPendingQuery: null,
      selectionMode: false,
      selectedIds: [],
      outputsViewerFileId: null,
      selectionActionOpen: false,
      filterModalOpen: false,
      newFolderModalOpen: false,
      outputsViewerOpen: false,
      listingStale: false,

      setSource: (source, folder) => {
        const { source: prevSource, currentFolder, folderBySource, tabs, activeTabId } = get();
        if (folder === undefined && (source === prevSource || get().isLoading)) return;
        promptSearchRequestId += 1;
        // Stash where we were in the source we're leaving, and restore where we
        // last were in the source we're entering.
        const nextFolderBySource = { ...folderBySource, [prevSource]: currentFolder };
        const restored = folder === undefined ? nextFolderBySource[source] ?? null : folder;
        set({
          source,
          currentFolder: restored,
          folderBySource: nextFolderBySource,
          // Only the active tab's breadcrumb trail changes source; other tabs
          // keep their own source/folder.
          tabs: tabs.map((t) => (t.id === activeTabId ? { ...t, source, folder: restored } : t)),
          files: [],
          ...(folder !== undefined ? { filter: { ...get().filter, search: '' } } : {}),
          hiddenFolderPaths: [],
          selectionMode: false,
          selectedIds: [],
          promptSearchActive: false,
          promptSearchResults: [],
          promptSearchQuery: '',
          promptSearchLoading: false,
          searchOpen: false,
          searchDraft: '',
        });
        get().fetchFiles();
      },

      addTab: () => {
        const state = get();
        // Snapshot the active tab from live state, then append a duplicate that
        // becomes the new active tab (same source + folder, highlighted below).
        const synced = state.tabs.map((t) =>
          t.id === state.activeTabId ? { ...t, source: state.source, folder: state.currentFolder } : t
        );
        const id = newOutputsTabId(synced);
        set({
          tabs: [...synced, { id, source: state.source, folder: state.currentFolder }],
          activeTabId: id,
          tabViews: { ...state.tabViews, [state.activeTabId]: snapshotTabView(state) },
        });
        // The new tab duplicates the current view, so its files stay valid.
      },

      closeTab: (tabId) => {
        const state = get();
        if (state.tabs.length <= 1) return;
        const index = state.tabs.findIndex((t) => t.id === tabId);
        if (index < 0) return;
        if (tabId === state.activeTabId) {
          // Closing the tab you're on lands you on its neighbour: the one
          // opened before it, or after it when it was the first.
          if (state.isLoading) return;
          const neighbour = state.tabs[index - 1] ?? state.tabs[index + 1];
          get().switchToTab(neighbour.id);
        }
        set((s) => {
          const tabViews = { ...s.tabViews };
          delete tabViews[tabId];
          return { tabs: s.tabs.filter((t) => t.id !== tabId), tabViews };
        });
      },

      switchToTab: (tabId, folder) => {
        const state = get();
        if (state.isLoading || (tabId === state.activeTabId && folder === undefined)) return;
        // Sync the outgoing active tab from live state first.
        const synced = state.tabs.map((t) =>
          t.id === state.activeTabId ? { ...t, source: state.source, folder: state.currentFolder } : t
        );
        const target = synced.find((t) => t.id === tabId);
        if (!target) return;
        const nextFolder = folder !== undefined ? folder : target.folder;
        promptSearchRequestId += 1;
        const sameSource = target.source === state.source;
        const sameLocation = sameSource && nextFolder === state.currentFolder;
        const tabViews = { ...state.tabViews, [state.activeTabId]: snapshotTabView(state) };
        // A breadcrumb override navigates the target tab to a different view.
        const view = nextFolder === target.folder ? tabViews[tabId] ?? EMPTY_TAB_VIEW : EMPTY_TAB_VIEW;
        // Don't blank out the listing here — leave the old tab's contents on
        // screen until the new tab's data loads, so switching doesn't flash an
        // empty panel. fetchFiles replaces them when ready.
        set({
          activeTabId: tabId,
          source: target.source,
          currentFolder: nextFolder,
          tabs: synced.map((t) => (t.id === tabId ? { ...t, folder: nextFolder } : t)),
          tabViews,
          // Preserve known hidden-folder paths across same-source tab switches so
          // hidden breadcrumb crumbs keep their dim styling through the color
          // transition (a reset would briefly mis-color them). Cross-source
          // switches reset to avoid path collisions between sources.
          hiddenFolderPaths: sameSource ? state.hiddenFolderPaths : [],
          selectionMode: view.selectionMode,
          selectedIds: view.selectedIds,
          selectionActionOpen: false,
          filter: view.search === state.filter.search ? state.filter : { ...state.filter, search: view.search },
          promptSearchActive: view.promptSearchActive,
          promptSearchResults: view.promptSearchResults,
          promptSearchQuery: view.promptSearchQuery,
          promptSearchError: view.promptSearchError,
          promptSearchLoading: false,
          promptSearchPendingQuery: null,
          searchOpen: view.searchOpen,
          searchDraft: view.searchDraft,
        });
        // Reuse directory data even when the tabs have different view state.
        if (!sameLocation) void get().fetchFiles();
        if (view.pendingQuery) void get().runPromptSearch(view.pendingQuery);
      },

      setCurrentFolder: (folder) => {
        const { currentFolder, filter, promptSearchActive, isLoading } = get();
        if (isLoading) return;
        promptSearchRequestId += 1;
        const newPath = currentFolder ? `${currentFolder}/${folder}` : folder;
        set({
          currentFolder: newPath,
          promptSearchLoading: false,
          files: [],
          selectionMode: false,
          selectedIds: [],
          // Preserve the prompt-search overlay across navigation (the user is
          // exploring filtered results). Without prompt search, drop the
          // live filename filter so the user sees the new folder's full
          // contents instead of an immediate empty state.
          ...(promptSearchActive ? {} : { filter: { ...filter, search: '' } }),
        });
        get().fetchFiles();
      },

      navigateToPath: (path) => {
        const { filter, promptSearchActive, isLoading } = get();
        if (isLoading) return;
        promptSearchRequestId += 1;
        set({
          currentFolder: path,
          promptSearchLoading: false,
          files: [],
          selectionMode: false,
          selectedIds: [],
          ...(promptSearchActive ? {} : { filter: { ...filter, search: '' } }),
        });
        get().fetchFiles();
      },

      navigateUp: () => {
        const { currentFolder, filter, promptSearchActive, isLoading } = get();
        if (!currentFolder || isLoading) return;
        promptSearchRequestId += 1;
        const parts = currentFolder.split('/');
        parts.pop();
        const newPath = parts.length > 0 ? parts.join('/') : null;
        set({
          currentFolder: newPath,
          promptSearchLoading: false,
          files: [],
          selectionMode: false,
          selectedIds: [],
          ...(promptSearchActive ? {} : { filter: { ...filter, search: '' } }),
        });
        get().fetchFiles();
      },

      hydrateFileState: async (requestedSource = get().source) => {
        // Queue cards need favorite/reject state even when the Outputs panel has
        // never been opened. Keep this independent from the much heavier folder
        // listing and share concurrent Queue/Outputs hydration requests.
        const existing = fileStateHydrationInFlight.get(requestedSource);
        if (existing) return existing;

        const request = (async (): Promise<boolean> => {
          const state = get();
          const migratedFavoriteSources = state.migratedFavoriteSources ?? [];
          const legacyIds = state.favorites.filter(
            (id) => id.startsWith(sourcePrefix(requestedSource)),
          );
          let migrationFailed = false;

          if (!migratedFavoriteSources.includes(requestedSource)) {
            for (const id of legacyIds) {
              const { path } = splitFileId(id, requestedSource);
              await queueFileStateMutation(requestedSource, path, 'favorite', true).catch((err) => {
                // 404 means the server found nothing on disk at that path — a
                // favorite whose file was since deleted. That can never be
                // migrated, and treating it as a failure pins the whole source
                // as unmigrated, so the entire favorites list is re-POSTed
                // sequentially before every listing for the rest of time.
                if (err instanceof api.FileStateError && err.status === 404) {
                  console.warn('Skipping favorite migration for a missing file:', path);
                  return;
                }
                console.warn('Failed to migrate file favorite:', err);
                migrationFailed = true;
              });
            }
            // Only mark migrated once every legacy favorite made it to the
            // server — otherwise an offline migration must be retried later.
            if (!migrationFailed) {
              set((s) => ({
                migratedFavoriteSources: s.migratedFavoriteSources.includes(requestedSource)
                  ? s.migratedFavoriteSources
                  : [...s.migratedFavoriteSources, requestedSource],
              }));
            }
          }

          try {
            // Let optimistic writes settle before taking the authoritative
            // snapshot. If the user taps favorite/reject while the GET is in
            // flight, reload after that write settles rather than rolling the
            // optimistic UI back to a stale snapshot.
            let serverState: Awaited<ReturnType<typeof api.loadFileState>> | null = null;
            for (let attempt = 0; attempt < 3; attempt += 1) {
              await flushFileStateMutations(requestedSource);
              const mutationVersion = fileStateMutationVersions.get(requestedSource) ?? 0;
              const candidate = await api.loadFileState(requestedSource);
              await flushFileStateMutations(requestedSource);
              if ((fileStateMutationVersions.get(requestedSource) ?? 0) === mutationVersion) {
                serverState = candidate;
                break;
              }
            }
            if (!serverState) {
              // Continuous interaction kept every snapshot stale. Preserve the
              // optimistic state and let the panel's normal retry obtain a quiet
              // snapshot instead of applying known-old data.
              return false;
            }
            const favoriteIds = favoriteIdsForSource(requestedSource, serverState.favorite);
            // Preserve legacy favorites whose migration failed. Dropping them
            // here would also remove the data needed to retry that migration.
            if (migrationFailed) favoriteIds.push(...legacyIds);
            const prefix = sourcePrefix(requestedSource);
            // A write still unresolved keeps its local mark whatever the snapshot says.
            const keepLocal = (current: string[], incoming: string[]) => {
              const unresolved = new Set(
                [...fileStateMutationTails.keys()].filter((key) => key.startsWith(prefix)),
              );
              if (unresolved.size === 0) return incoming;
              return [
                ...incoming.filter((id) => !unresolved.has(id)),
                ...current.filter((id) => unresolved.has(id)),
              ];
            };
            set((s) => ({
              favorites: keepLocal(
                s.favorites,
                replaceSourceFavorites(s.favorites, requestedSource, favoriteIds),
              ),
              rejected: keepLocal(
                s.rejected,
                replaceSourceFavorites(
                  s.rejected,
                  requestedSource,
                  favoriteIdsForSource(requestedSource, serverState.reject),
                ),
              ),
              hiddenIds: keepLocal(
                s.hiddenIds,
                replaceSourceFavorites(
                  s.hiddenIds,
                  requestedSource,
                  favoriteIdsForSource(requestedSource, serverState.hidden),
                ),
              ),
            }));
            return true;
          } catch (err) {
            console.warn('Failed to load file state:', err);
            // Preserve the last successful snapshot while the caller retries.
            return false;
          }
        })();

        fileStateHydrationInFlight.set(requestedSource, request);
        try {
          return await request;
        } finally {
          if (fileStateHydrationInFlight.get(requestedSource) === request) {
            fileStateHydrationInFlight.delete(requestedSource);
          }
        }
      },

      fetchFiles: async (options) => {
        const { source, currentFolder } = get();
        const showHidden = useShowHiddenStore.getState().showHidden;
        const requestSequence = ++fetchFilesRequestSequence;
        const requestStillCurrent = () => {
          const current = get();
          return requestSequence === fetchFilesRequestSequence
            && current.source === source
            && current.currentFolder === currentFolder
            && useShowHiddenStore.getState().showHidden === showHidden;
        };
        set(options?.quiet ? { error: null, listingStale: false } : { isLoading: true, error: null, listingStale: false });

        try {
          // Hydrate the same lightweight state index Queue uses before fetching
          // the directory contents. Reject has no client→server migration;
          // the server is its source of truth.
          await get().hydrateFileState(source);
          if (!requestStillCurrent()) {
            if (requestSequence === fetchFilesRequestSequence) set({ isLoading: false });
            return;
          }
          const prefix = sourcePrefix(source);
          // The mobile backend returns the full folder listing (no server-side
          // limit/offset/sort — those positional args are ignored by
          // getUserImages); the grid sorts/filters client-side and renders
          // incrementally, so there is no file-count cap here.
          const listingStamp = fileStateChangeCounter;
          const listed = await api.getUserImages(
            source,
            undefined, // count (ignored)
            undefined, // offset (ignored)
            undefined, // sort (ignored)
            false,     // includeSubfolders
            currentFolder,
            showHidden
          );
          if (!requestStillCurrent()) {
            if (requestSequence === fetchFilesRequestSequence) set({ isLoading: false });
            return;
          }
          const hydratedState = get();
          const files = reconcileStaleListing(listed, listingStamp, hydratedState, showHidden);
          const backendFavoriteIds = new Set(
            hydratedState.favorites.filter((id) => id.startsWith(prefix)),
          );
          const backendRejectedIds = new Set(
            hydratedState.rejected.filter((id) => id.startsWith(prefix)),
          );
          for (const file of files) {
            if (file.favorite) backendFavoriteIds.add(file.id);
            if (file.rejected) backendRejectedIds.add(file.id);
          }
          // Remember hidden folders we encounter so breadcrumb ancestors can be
          // italicized even once we've navigated down into them.
          const seenHiddenFolders = files
            .filter((f) => f.type === 'folder' && f.hidden)
            .map((f) => (f.id.startsWith(prefix) ? f.id.slice(prefix.length) : f.id));
          set((s) => ({
            files: reuseUnchangedFiles(s.files, files),
            isLoading: false,
            favorites: replaceSourceFavorites(s.favorites, source, Array.from(backendFavoriteIds)),
            rejected: replaceSourceFavorites(s.rejected, source, Array.from(backendRejectedIds)),
            hiddenFolderPaths: seenHiddenFolders.length
              ? Array.from(new Set([...s.hiddenFolderPaths, ...seenHiddenFolders]))
              : s.hiddenFolderPaths,
          }));
        } catch (err) {
          if (requestStillCurrent()) {
            set({ error: (err as Error).message, isLoading: false });
          } else if (requestSequence === fetchFilesRequestSequence) {
            // The location changed without launching a replacement request.
            // Do not strand the panel in the loading state owned by this one.
            set({ isLoading: false });
          }
        }
      },

      setFilter: (next) => {
        set((s) => {
          const filter = mergeOutputsFilter(s.filter, next);
          // Any edit to the search text invalidates an active prompt-search
          // overlay — the results no longer match the visible query and
          // resurrecting them on Enter is the user's call.
          const searchChanged = next.search !== undefined && next.search !== s.promptSearchQuery;
          if (s.promptSearchActive && searchChanged) {
            return {
              filter,
              promptSearchActive: false,
              promptSearchResults: [],
              promptSearchQuery: '',
            };
          }
          return { filter };
        });
      },

      cycleStatusFilter: (key) => {
        set((s) => ({ filter: cycleStatusFilter(s.filter, key) }));
      },

      setSearchOpen: (open) => {
        set((s) => ({
          searchOpen: open,
          searchDraft: open ? (s.filter.search || s.promptSearchQuery) : s.searchDraft,
        }));
      },

      setSearchDraft: (query) => {
        set({ searchDraft: query });
      },

      runPromptSearch: async (query) => {
        const trimmed = query.trim();
        if (!trimmed) {
          get().clearPromptSearch();
          return;
        }
        const { source, currentFolder } = get();
        const showHidden = useShowHiddenStore.getState().showHidden;
        const requestId = ++promptSearchRequestId;
        const isCurrent = () => requestId === promptSearchRequestId
          && get().source === source && get().currentFolder === currentFolder;
        set({ promptSearchLoading: true, promptSearchError: null, promptSearchPendingQuery: trimmed });
        try {
          await flushFileStateMutations(source);
          if (!isCurrent()) return;
          const searchStamp = fileStateChangeCounter;
          const found = await api.searchUserImagesByPrompt(
            source,
            trimmed,
            currentFolder,
            showHidden,
          );
          if (!isCurrent()) return;
          const results = reconcileStaleListing(found, searchStamp, get(), showHidden);
          const backendFavoriteIds = results
            .filter((file) => file.favorite)
            .map((file) => file.id);
          const backendRejectedIds = results
            .filter((file) => file.rejected)
            .map((file) => file.id);
          set((s) => ({
            filter: { ...s.filter, search: trimmed },
            searchDraft: trimmed,
            promptSearchActive: true,
            promptSearchResults: results,
            promptSearchQuery: trimmed,
            promptSearchLoading: false,
            promptSearchPendingQuery: null,
            favorites: reconcileReturnedFileState(s.favorites, results, backendFavoriteIds),
            rejected: reconcileReturnedFileState(s.rejected, results, backendRejectedIds),
          }));
        } catch (err) {
          if (!isCurrent()) return;
          console.error('Prompt search failed:', err);
          // Distinguish "the search failed" from "no matches".
          set({
            promptSearchLoading: false,
            promptSearchError: (err as Error).message || t('Prompt search failed'),
            promptSearchPendingQuery: null,
          });
        }
      },

      clearPromptSearch: () => {
        promptSearchRequestId += 1;
        set((s) => ({
          filter: { ...s.filter, search: '' },
          searchDraft: '',
          promptSearchActive: false,
          promptSearchResults: [],
          promptSearchQuery: '',
          promptSearchLoading: false,
          promptSearchError: null,
          promptSearchPendingQuery: null,
        }));
      },

      setSort: (sort) => {
        // Sorting is purely client-side (the backend ignores the sort arg and
        // the displayed-files memo re-sorts on this key), so just update state —
        // no need to re-download the whole folder listing and flash the spinner.
        set({ sort });
      },

      setViewMode: (mode) => {
        set({ viewMode: mode });
      },

      syncShowHidden: (showHidden) => {
        const state = get();
        const { currentFolder, promptSearchActive, promptSearchQuery } = state;
        promptSearchRequestId += 1;
        const corrected = showHidden ? null : correctHiddenLocations(state);
        const nextFolder = corrected ? corrected.currentFolder : currentFolder;
        set((s) => ({
          currentFolder: nextFolder,
          // Global visibility changes invalidate parked results/selections too.
          tabViews: {},
          // The parked tabs and per-source folders move with it, or switching
          // tab and back would walk right back into what was just left.
          ...(corrected?.changed
            ? { tabs: corrected.tabs, folderBySource: corrected.folderBySource }
            : {}),
          promptSearchLoading: false,
          files: [],
          selectionMode: false,
          selectedIds: [],
          filter: nextFolder === currentFolder || promptSearchActive
            ? s.filter
            : { ...s.filter, search: '' },
        }));
        get().fetchFiles();
        if (promptSearchActive && promptSearchQuery.trim()) {
          void get().runPromptSearch(promptSearchQuery);
        }
      },

      toggleFavorite: (id) => {
        const exists = get().favorites.includes(id);
        const modifiedDate = Date.now();
        set((s) => ({
          favorites: exists
            ? s.favorites.filter(p => p !== id)
            : [...s.favorites, id],
          // Favoriting clears rejected — the two states are mutually exclusive.
          rejected: exists ? s.rejected : s.rejected.filter(p => p !== id),
          files: touchFileModifiedDates(s.files, [id], modifiedDate),
          promptSearchResults: touchFileModifiedDates(
            s.promptSearchResults,
            [id],
            modifiedDate,
          ),
        }));
        const { source, path } = splitFileId(id, get().source);
        void queueFileStateMutation(source, path, 'favorite', !exists).catch((err) => {
          console.warn('Failed to update file favorite:', err);
        });
      },

      favoriteItem: (id) => {
        const modifiedDate = Date.now();
        set((s) => ({
          favorites: s.favorites.includes(id) ? s.favorites : [...s.favorites, id],
          rejected: s.rejected.filter(p => p !== id),
          files: touchFileModifiedDates(s.files, [id], modifiedDate),
          promptSearchResults: touchFileModifiedDates(
            s.promptSearchResults,
            [id],
            modifiedDate,
          ),
        }));
        const { source, path } = splitFileId(id, get().source);
        void queueFileStateMutation(source, path, 'favorite', true).catch((err) => {
          console.warn('Failed to update file favorite:', err);
        });
      },

      unfavoriteItem: (id) => {
        const modifiedDate = Date.now();
        set((s) => ({
          favorites: s.favorites.filter(p => p !== id),
          files: touchFileModifiedDates(s.files, [id], modifiedDate),
          promptSearchResults: touchFileModifiedDates(
            s.promptSearchResults,
            [id],
            modifiedDate,
          ),
        }));
        const { source, path } = splitFileId(id, get().source);
        void queueFileStateMutation(source, path, 'favorite', false).catch((err) => {
          console.warn('Failed to update file favorite:', err);
        });
      },

      toggleRejected: (id) => {
        const exists = get().rejected.includes(id);
        const modifiedDate = Date.now();
        set((s) => ({
          rejected: exists
            ? s.rejected.filter(p => p !== id)
            : [...s.rejected, id],
          // Rejecting clears favorited — mutually exclusive.
          favorites: exists ? s.favorites : s.favorites.filter(p => p !== id),
          files: touchFileModifiedDates(s.files, [id], modifiedDate),
          promptSearchResults: touchFileModifiedDates(
            s.promptSearchResults,
            [id],
            modifiedDate,
          ),
        }));
        const { source, path } = splitFileId(id, get().source);
        void queueFileStateMutation(source, path, 'reject', !exists).catch((err) => {
          console.warn('Failed to update file reject state:', err);
        });
      },

      clearRejected: () => {
        const ids = get().rejected;
        const modifiedDate = Date.now();
        set((s) => ({
          rejected: [],
          files: touchFileModifiedDates(s.files, ids, modifiedDate),
          promptSearchResults: touchFileModifiedDates(
            s.promptSearchResults,
            ids,
            modifiedDate,
          ),
        }));
        const fallbackSource = get().source;
        ids.forEach((id) => {
          const { source, path } = splitFileId(id, fallbackSource);
          void queueFileStateMutation(source, path, 'reject', false).catch((err) => {
            console.warn('Failed to clear file reject state:', err);
          });
        });
      },

      setItemHidden: (id, hidden) => get().setItemsHidden([id], hidden),

      markItemHiddenLocally: (id) => {
        set((s) => (s.hiddenIds.includes(id) ? {} : { hiddenIds: [...s.hiddenIds, id] }));
        const mark = (file: FileItem) => file.id === id
          ? { ...file, hidden: true, hiddenSelf: true }
          : file;
        const showHidden = useShowHiddenStore.getState().showHidden;
        set((state) => ({
          files: showHidden
            ? state.files.map(mark)
            : state.files.filter((file) => file.id !== id),
          promptSearchResults: showHidden
            ? state.promptSearchResults.map(mark)
            : state.promptSearchResults.filter((file) => file.id !== id),
        }));
      },

      removeFilesLocally: (ids) => {
        if (ids.length === 0) return;
        const gone = new Set(ids);
        const deletedAt = ++fileStateChangeCounter;
        for (const id of ids) fileDeleteStamps.set(id, deletedAt);
        const keep = (file: FileItem) => !gone.has(file.id);
        const without = (list: string[]) => {
          const next = list.filter((id) => !gone.has(id));
          // Same array back when nothing matched, so a delete that touched no
          // marks doesn't invalidate every selector reading these.
          return next.length === list.length ? list : next;
        };
        set((state) => {
          // Parked tabs restore their own selection on return, so prune those too.
          let tabViews = state.tabViews;
          for (const [tabId, view] of Object.entries(state.tabViews)) {
            const selectedIds = without(view.selectedIds);
            if (selectedIds === view.selectedIds) continue;
            if (tabViews === state.tabViews) tabViews = { ...state.tabViews };
            tabViews[tabId] = { ...view, selectedIds };
          }
          return {
            files: state.files.filter(keep),
            promptSearchResults: state.promptSearchResults.filter(keep),
            // The marks and the selection are keyed by the same ids. A file that
            // no longer exists must not keep a heart, a reject badge or a place
            // in a bulk action it would silently fail.
            favorites: without(state.favorites),
            rejected: without(state.rejected),
            hiddenIds: without(state.hiddenIds),
            selectedIds: without(state.selectedIds),
            tabViews,
          };
        });
      },

      setItemsHidden: async (ids, hidden) => {
        if (ids.length === 0) return;
        const { source } = get();
        const prefix = `${source}/`;
        // Applied before the writes land, so a generation queued in the next
        // breath already inherits the mark. The quiet refetch below re-reads
        // the server's view and corrects anything that was refused - including
        // a mark the account gate would not take for this viewer.
        const targets = new Set(ids);
        const showHidden = useShowHiddenStore.getState().showHidden;
        set((s) => {
          const marked = new Set(s.hiddenIds);
          for (const id of ids) {
            if (hidden) marked.add(id);
            else marked.delete(id);
          }
          return {
            hiddenIds: [...marked],
            files: applyHiddenLocally(s.files, targets, hidden, showHidden),
            promptSearchResults: applyHiddenLocally(s.promptSearchResults, targets, hidden, showHidden),
          };
        });
        const results = await Promise.all(ids.map((id) => {
          const path = id.startsWith(prefix) ? id.slice(prefix.length) : id;
          return queueFileStateMutation(source, path, 'hidden', hidden).catch((err) => {
            console.error('Failed to update hidden state:', err);
            return err as Error;
          });
        }));
        // The refresh below re-reads the server's view, so a refused write
        // simply reappears unhidden with no explanation. Say what happened:
        // set_state refuses a path with nothing on disk, which is what a file
        // deleted in another tab looks like.
        const failure = results.find((result): result is Error => result instanceof Error);
        // Quietly: a loud refresh takes the whole grid down behind a loading
        // state and rebuilds it, for a change already on screen.
        const reconciled = get().fetchFiles({ quiet: true });
        if (failure) {
          await reconciled;
          set({ actionError: `Could not ${hidden ? 'hide' : 'unhide'} every item: ${failure.message}` });
        }
      },

      setActionError: (message) => {
        set({ actionError: message });
      },

      toggleSelectionMode: () => {
        set((s) => ({
          selectionMode: !s.selectionMode,
          selectedIds: [],
          selectionActionOpen: false
        }));
      },

      setOutputsViewerFileId: (id) => {
        set({ outputsViewerFileId: id });
      },

      enterSelectionModeWith: (ids) => {
        set({ selectionMode: true, selectedIds: [...ids], selectionActionOpen: false });
      },

      toggleSelection: (id) => {
        set((s) => {
          const selected = s.selectedIds.includes(id)
            ? s.selectedIds.filter(p => p !== id)
            : [...s.selectedIds, id];
          return { selectedIds: selected };
        });
      },

      selectAll: () => {
        const displayed = get().getDisplayedFiles();
        set({ selectedIds: displayed.map(f => f.id) });
      },

      selectIds: (ids, mode = 'add') => {
        set((s) => {
          if (mode === 'replace') return { selectedIds: [...ids] };
          const next = new Set(s.selectedIds);
          ids.forEach((id) => next.add(id));
          return { selectedIds: Array.from(next) };
        });
      },

      deselectIds: (ids) => {
        set((s) => {
          if (ids.length === 0) return {};
          const remove = new Set(ids);
          return { selectedIds: s.selectedIds.filter((id) => !remove.has(id)) };
        });
      },

      clearSelection: () => {
        set({ selectedIds: [], selectionActionOpen: false });
      },

      exitSelectionMode: () => {
        set({
          selectionMode: false,
          selectedIds: [],
          selectionActionOpen: false,
        });
      },

      setSelectionActionOpen: (open) => {
        set({ selectionActionOpen: open });
      },

      setFilterModalOpen: (open) => {
        set({ filterModalOpen: open });
      },

      setNewFolderModalOpen: (open) => {
        set({ newFolderModalOpen: open });
      },

      setOutputsViewerOpen: (open) => {
        set({ outputsViewerOpen: open });
      },

      addFavorites: (ids) => {
        const modifiedDate = Date.now();
        set((s) => {
          const next = new Set(s.favorites);
          ids.forEach((id) => next.add(id));
          const idSet = new Set(ids);
          return {
            favorites: Array.from(next),
            rejected: s.rejected.filter((id) => !idSet.has(id)),
            files: touchFileModifiedDates(s.files, ids, modifiedDate),
            promptSearchResults: touchFileModifiedDates(
              s.promptSearchResults,
              ids,
              modifiedDate,
            ),
          };
        });
        // Fire-and-forget: the POST no longer returns an authoritative list to
        // reconcile against (the server enforces favorite/reject mutual
        // exclusivity itself), so a stale optimistic update self-corrects on
        // the next fetchFiles hydration.
        const fallbackSource = get().source;
        ids.forEach((id) => {
          const { source, path } = splitFileId(id, fallbackSource);
          void queueFileStateMutation(source, path, 'favorite', true).catch((err) => {
            console.warn('Failed to add file favorite:', err);
          });
        });
      },

      removeFavorites: (ids) => {
        const modifiedDate = Date.now();
        set((s) => ({
          favorites: s.favorites.filter((id) => !ids.includes(id)),
          files: touchFileModifiedDates(s.files, ids, modifiedDate),
          promptSearchResults: touchFileModifiedDates(
            s.promptSearchResults,
            ids,
            modifiedDate,
          ),
        }));
        const fallbackSource = get().source;
        ids.forEach((id) => {
          const { source, path } = splitFileId(id, fallbackSource);
          void queueFileStateMutation(source, path, 'favorite', false).catch((err) => {
            console.warn('Failed to remove file favorite:', err);
          });
        });
      },

      refresh: () => {
        get().fetchFiles();
      },

      getDisplayedFiles: () => {
        const {
          files,
          filter,
          favorites,
          rejected,
          sort,
          source: assetSource,
          currentFolder,
          promptSearchActive,
          promptSearchResults,
        } = get();
        const showHidden = useShowHiddenStore.getState().showHidden;

        const memoKey = [
          files, filter, favorites, rejected, showHidden, sort, assetSource,
          currentFolder, promptSearchActive, promptSearchResults,
        ] as const;
        if (
          displayedFilesMemo &&
          displayedFilesMemo.key.length === memoKey.length &&
          displayedFilesMemo.key.every((v, i) => v === memoKey[i])
        ) {
          return displayedFilesMemo.value;
        }

        // Prompt-search overlay: rebuild a navigable tree-style view from the
        // recursive match list. Show only (a) matching files that live
        // directly in the current folder, and (b) synthetic folder entries
        // for immediate subfolders whose descendants contain matches.
        let result: FileItem[];
        if (promptSearchActive) {
          const folderPrefix = currentFolder ? `${currentFolder}/` : '';
          const folderEntries = new Map<string, {
            createdDate: number;
            modifiedDate: number;
            count: number;
          }>();
          const directFiles: FileItem[] = [];

          for (const file of promptSearchResults) {
            if (file.type === 'folder') continue;
            // Each match's id is `${source}/${relativePath}`; the relative
            // path is everything after the source prefix.
            const relPath = file.id.startsWith(`${assetSource}/`)
              ? file.id.slice(assetSource.length + 1)
              : file.id;
            if (!relPath.startsWith(folderPrefix)) continue;
            const sub = relPath.slice(folderPrefix.length);
            if (!sub) continue;
            const slashIdx = sub.indexOf('/');
            if (slashIdx === -1) {
              directFiles.push(file);
            } else {
              const childFolderName = sub.slice(0, slashIdx);
              const existing = folderEntries.get(childFolderName);
              const createdDate = file.createdDate ?? file.date ?? 0;
              const modifiedDate = file.modifiedDate ?? file.date ?? 0;
              if (existing) {
                existing.count += 1;
                if (createdDate > existing.createdDate) existing.createdDate = createdDate;
                if (modifiedDate > existing.modifiedDate) existing.modifiedDate = modifiedDate;
              } else {
                folderEntries.set(childFolderName, { createdDate, modifiedDate, count: 1 });
              }
            }
          }

          const syntheticFolders: FileItem[] = Array.from(folderEntries.entries()).map(
            ([childFolderName, info]) => ({
              id: `${assetSource}/${folderPrefix}${childFolderName}`,
              name: childFolderName,
              type: 'folder' as const,
              date: info.modifiedDate,
              createdDate: info.createdDate,
              modifiedDate: info.modifiedDate,
              matchCount: info.count,
            }),
          );

          result = [...syntheticFolders, ...directFiles];
        } else {
          result = [...files];
        }

        // Hidden files filter
        if (!showHidden) {
          result = result.filter(f => !hasHiddenPathSegment(f, assetSource));
        }

        // Search filter (only when prompt search isn't overriding the view)
        if (!promptSearchActive && filter.search) {
          const search = filter.search.toLowerCase();
          result = result.filter(f => f.name.toLowerCase().includes(search));
        }

        // Status-subset filters (favorites / rejects). Files must carry the
        // state themselves, but a folder also survives when a member lives
        // anywhere beneath it — the grid only ever lists one folder at a time,
        // so dropping those folders makes every nested member unreachable. The
        // `favorites`/`rejected` arrays hold the whole set for this source
        // (fetchFiles loads them from the server, not just the current
        // listing), so descendants are a path walk over ids. Folders kept only
        // for their contents carry the count, so the card can say what's inside
        // rather than showing a total item count the filter doesn't apply to.
        //
        // `keepMatchingFolders` differs per state: a folder can be favorited
        // itself, but reject is file-only, so a rejects-filtered folder only
        // survives on its nested count.
        //
        // `exclude` is the mirror: drop whatever carries the state, of either
        // type — a folder that is itself favorited is kept by `only` for being
        // a member, so excluding has to drop it for the same reason.
        //
        // A folder is NOT dropped merely for containing excluded descendants.
        // The listing has no reliable count of what survives beneath a folder
        // (server counts and the member ids disagree about hidden items), and
        // hiding a folder the user could still usefully navigate into would
        // take unrelated files down with it.
        const applyStatusFilter = (
          files: FileItem[],
          memberIds: string[],
          countKey: 'favoriteCount' | 'rejectCount',
          keepMatchingFolders: boolean,
          mode: StatusFilterMode,
        ) => {
          if (mode === 'off') return files;
          if (mode === 'exclude') {
            const excludedIds = new Set(memberIds);
            return files.filter((file) => {
              if (file.type === 'folder' && !keepMatchingFolders) return true;
              return !excludedIds.has(file.id);
            });
          }

          const nestedCounts = new Map<string, number>();
          const prefix = sourcePrefix(assetSource);
          const folderPrefix = currentFolder ? `${currentFolder}/` : '';
          for (const memberId of memberIds) {
            if (!memberId.startsWith(prefix)) continue;
            const relativePath = memberId.slice(prefix.length);
            if (!relativePath.startsWith(folderPrefix)) continue;
            const sub = relativePath.slice(folderPrefix.length);
            const slashIndex = sub.indexOf('/');
            // No slash ⇒ a file sitting directly in this folder, not nested.
            if (slashIndex === -1) continue;
            // Don't count what the current view can't reach: a member behind a
            // dot-folder stays invisible while hidden items are off, so counting
            // it would surface a folder that looks empty once entered.
            if (!showHidden && sub.split('/').some((part) => part.startsWith('.'))) continue;
            const childId = `${prefix}${folderPrefix}${sub.slice(0, slashIndex)}`;
            nestedCounts.set(childId, (nestedCounts.get(childId) ?? 0) + 1);
          }

          const memberIdSet = new Set(memberIds);
          return files.reduce<FileItem[]>((kept, file) => {
            if (file.type !== 'folder') {
              if (memberIdSet.has(file.id)) kept.push(file);
              return kept;
            }
            const nested = nestedCounts.get(file.id) ?? 0;
            if (nested > 0) kept.push({ ...file, [countKey]: nested });
            else if (keepMatchingFolders && memberIdSet.has(file.id)) kept.push(file);
            return kept;
          }, []);
        };

        result = applyStatusFilter(result, favorites, 'favoriteCount', true, filter.favoritesMode);
        result = applyStatusFilter(result, rejected, 'rejectCount', false, filter.rejectsMode);

        // Type filter
        if (filter.type !== 'all') {
          result = result.filter(f => f.type === 'folder' || f.type === filter.type);
        }

        // Sort after filtering to keep search/favorites predictable
        const direction = sort.mode.endsWith('-reverse') ? -1 : 1;
        if (sort.mode.startsWith('name')) {
          result.sort((a, b) => a.name.localeCompare(b.name) * direction);
        } else if (sort.mode.startsWith('size')) {
          result.sort((a, b) => ((a.size ?? 0) - (b.size ?? 0)) * direction);
        } else if (sort.mode.startsWith('created')) {
          result.sort((a, b) => (
            ((a.createdDate ?? a.date ?? 0) - (b.createdDate ?? b.date ?? 0)) * -1 * direction
          ));
        } else {
          result.sort((a, b) => (
            ((a.modifiedDate ?? a.date ?? 0) - (b.modifiedDate ?? b.date ?? 0)) * -1 * direction
          ));
        }

        displayedFilesMemo = { key: memoKey, value: result };
        return result;
      }
    }),
    {
      name: 'outputs-storage',
      storage: createJSONStorage(accountLocalStorage),
      version: 7,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      migrate: (persistedState: any, version: number) => {
        // Visibility moved to the app-wide show-hidden store. Never let the
        // legacy Outputs-only value reintroduce a second source of truth.
        delete persistedState.showHidden;
        if (version === 0) {
          // Migration from old sort { field, order } to { mode }
          if (persistedState.sort && !persistedState.sort.mode) {
            const { field, order } = persistedState.sort;
            if (field === 'name') {
              persistedState.sort = { mode: order === 'asc' ? 'name' : 'name-reverse' };
            } else {
              persistedState.sort = { mode: order === 'desc' ? 'modified' : 'modified-reverse' };
            }
          }
          // Ensure filter has 'type'
          if (persistedState.filter && !persistedState.filter.type) {
            persistedState.filter.type = 'all';
          }
        }
        if (persistedState.filter) {
          const filter = persistedState.filter;
          filter.search = '';
          // v5 turned the two boolean status toggles into off/only/exclude
          // modes. An old `true` only ever meant "only".
          const STATUS_MODES = ['off', 'only', 'exclude'];
          if (!STATUS_MODES.includes(filter.favoritesMode)) {
            filter.favoritesMode = filter.favoritesOnly === true ? 'only' : 'off';
          }
          if (!STATUS_MODES.includes(filter.rejectsMode)) {
            filter.rejectsMode = filter.rejectsOnly === true ? 'only' : 'off';
          }
          delete filter.favoritesOnly;
          delete filter.rejectsOnly;
          // The pair never both narrows; a stale combination would show nothing.
          if (filter.favoritesMode === 'only' && filter.rejectsMode === 'only') {
            filter.rejectsMode = 'off';
          }
        }
        // Reject state moved to the server in v3. Never hydrate the old
        // client-only list: doing so could briefly expose destructive "delete
        // rejected" actions for files the server does not consider rejected.
        if (version < 3) {
          delete persistedState.rejected;
        }
        // Creation date replaced modified date as the default in v6. Existing
        // stores using the former descending default should move with it;
        // reverse-modified remains an intentional, explicit choice. This runs
        // after the v0 block on purpose, so a store old enough to still hold
        // the `{field, order}` shape lands here through the same rule rather
        // than a second copy of it.
        if (version < 6 && persistedState.sort?.mode === 'modified') {
          persistedState.sort = { mode: 'created' };
        }
        return persistedState;
      },
      partialize: (state) => ({
        source: state.source,
        // Persist the browse location so a refresh lands the user back where they
        // were instead of at the root of the output folder. currentFolder and the
        // active tab's folder/source are kept in lockstep by every mutation, so a
        // single snapshot restores consistently. folderBySource keeps per-source
        // folders so switching source after a refresh also restores its location.
        currentFolder: state.currentFolder,
        folderBySource: state.folderBySource,
        tabs: state.tabs,
        activeTabId: state.activeTabId,
        // Persisted for the same reason `currentFolder` is. A folder hidden by
        // a mark rather than by a leading dot is only knowable from the listing
        // that showed it, so a cold start into a restored `currentFolder` had
        // no way to tell it was inside one — and the auto-hide walk, which is
        // what stops that folder's contents being on screen with hidden files
        // off, could not act. Belongs to the persisted `source` above, which is
        // the source it will be read against.
        hiddenFolderPaths: state.hiddenFolderPaths,
        viewMode: state.viewMode,
        sort: state.sort,
        // Never persist the search text.
        filter: { ...state.filter, search: '' },
        favorites: state.favorites,
        migratedFavoriteSources: state.migratedFavoriteSources,
        // `rejected` is server-backed now (see fetchFiles) — no localStorage
        // persistence, so it never goes stale relative to the server.
      })
    }
  )
);

// A cold start is the one case `syncShowHidden` cannot see: it fires when the
// preference CHANGES, and after a reload it has not changed — it was already
// off, restored from localStorage along with the browse location, which may
// well be the hidden folder the user was in when they closed the app. Apply
// the same correction once, here, before any panel has mounted to fetch it.
//
// `useShowHidden` settles its own preference at module scope (it expires a
// wait that ran out while the app was closed), and this module imports it, so
// the value read here is the settled one.
if (!useShowHiddenStore.getState().showHidden) {
  const corrected = correctHiddenLocations(useOutputsStore.getState());
  if (corrected.changed) {
    useOutputsStore.setState({
      currentFolder: corrected.currentFolder,
      tabs: corrected.tabs,
      folderBySource: corrected.folderBySource,
    });
  }
}
