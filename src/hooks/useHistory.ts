import { isHiddenControlsEnabled } from '@/hooks/useHiddenControls';
import { create } from 'zustand';
import { model3dMetadata, standardize3dOutput } from '@/utils/model3d';
import * as api from '@/api/client';
import type { History, HistoryItem, HistoryOutputImage, Workflow } from '@/api/types';
import type { PromptQueueRequest } from '@/api/client';
import { useWorkflowStore, getWorkflowSignature } from '@/hooks/useWorkflow';
import { useQueueStore } from '@/hooks/useQueue';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { HIDDEN_WORKFLOW_EXTRA_DATA_KEY } from '@/utils/workflowHidden';
import { useOutputsStore } from '@/hooks/useOutputs';
import { bustImageCache } from '@/utils/imageCacheBust';
import { getHistoryImageFileId } from '@/utils/viewerImages';
import { forgetModelThumbnails } from '@/utils/modelThumbnails';
import { isMediaMissing, useMissingMediaStore, type MissingMediaRef } from '@/hooks/useMissingMedia';
import { t } from '@/i18n';

// Invalidate the browser cache for a deleted entry's output images so a later
// generation that reuses the same filename doesn't show the stale deleted image.
function bustHistoryEntryImages(entry: HistoryEntry | undefined): void {
  if (!entry) return;
  for (const image of entry.outputs.images) {
    bustImageCache(image.filename, image.subfolder, image.type);
  }
}

// Cheap content signature for a history list. Used to skip the `set({history})`
// when a poll rebuilt an identical list — otherwise every ~2s poll during a run
// hands all queue cards new object identities and re-renders the whole list.
function historySignature(entries: HistoryEntry[]): string {
  const parts: string[] = [];
  for (const e of entries) {
    const imgs = e.outputs.images
      .map((i) => `${i.filename}/${i.subfolder}/${i.type}`)
      .join(',');
    parts.push(
      `${e.prompt_id}:${e.timestamp}:${e.success ? 1 : 0}:${e.interrupted ? 1 : 0}:${e.hidden ? 1 : 0}:${e.hiddenOutput ? 1 : 0}:${e.errorMessage ?? ''}:${imgs}`,
    );
  }
  return parts.join('|');
}

// History hydration can encounter a stale automatic `false` written while an
// item was still pending. Completed items default open; only the separate user
// toggle marker makes a stored fold authoritative.
function ensureHistoryItemExpandedByDefault(promptId: string): void {
  const queueStore = useQueueStore.getState();
  if (
    !queueStore.queueItemUserToggled[promptId] &&
    queueStore.queueItemExpanded[promptId] !== true
  ) {
    queueStore.setQueueItemExpanded(promptId, true);
  }
}

export interface HistoryEntry {
  prompt_id: string;
  timestamp: number;
  durationSeconds?: number;
  success?: boolean;
  interrupted?: boolean;
  errorMessage?: string | null;
  outputs: {
    images: HistoryOutputImage[];
  };
  prompt: Record<string, unknown>;
  workflow?: Workflow;
  hidden?: boolean;
  hiddenOutput?: boolean;
  queueRequest?: PromptQueueRequest;
  outputsToExecute?: string[];
}

interface HistoryState {
  history: HistoryEntry[];
  isLoading: boolean;
  // How many runs the loaded list spans: the newest page plus every older page
  // requested. Changes on each successful page.
  historyLimit: number;
  // False once the server says no older runs remain to load.
  hasMoreHistory: boolean;
  // Real total run count from the backend (independent of how many pages are
  // loaded). Null until first resolved / when the count endpoint is unavailable.
  historyTotal: number | null;
  // How many of `historyTotal` came from a hidden workflow. Null on a server
  // that doesn't report the tally. Counting hidden runs client-side would only
  // ever see the loaded page, so the header count would drift from the list.
  historyHiddenTotal: number | null;
  // One older run loaded by id (a ⌘K history pick) and kept listed beside the
  // newest-N window, so showing it never widens the window.
  pinnedRunId: string | null;

  // Actions
  // Resolves true only after a response was fetched and processed. Failures are
  // reported as false (rather than thrown) because websocket handlers also call
  // this fire-and-forget; the queue panel uses the flag to retry initial load.
  fetchHistory: (maxItems?: number) => Promise<boolean>;
  // Fetch the next older page and append it. Callers may request a smaller page for
  // latency-sensitive surfaces (the fullscreen viewer uses five); the queue
  // panel defaults to the standard ten-item page.
  loadMoreHistory: (pageSize?: number) => Promise<void>;
  // Load one run by id and keep it listed (replacing any earlier pinned run).
  // Resolves false when the run is not in the viewer's history.
  showHistoryRun: (promptId: string) => Promise<boolean>;
  // Internal: the actual fetch bodies, wrapped by the in-flight serialization.
  _runFetchHistory: (maxItems: number) => Promise<boolean>;
  _runLoadOlderHistory: (pageSize: number) => Promise<boolean>;
  deleteItem: (promptId: string) => Promise<void>;
  // Reverse lookup for deleted output files. Given the file ids
  // (`type/subfolder/filename`, matching getHistoryImageFileId) of outputs that
  // have been deleted, drop those images from every history entry that holds
  // them. Entries left with no images are deleted outright (server + store) so
  // no orphaned queue card lingers; entries that still have images are updated
  // in place so the card re-renders with only the survivors.
  removeOutputImages: (fileIds: string[]) => Promise<void>;
  clearHistory: () => Promise<void>;
  clearEmptyItems: () => Promise<void>;
  addHistoryEntry: (entry: HistoryEntry) => void;
}

// Two-phase history load: paint the newest few items immediately, then backfill
// the rest in the background. The full /history payload carries every embedded
// workflow and is parsed + post-processed on the main thread, which dominated
// the queue's ~16s initial load.
export const INITIAL_HISTORY_PAGE_SIZE = 10;
// How many more items each "load more" (scroll near the bottom) pulls in.
const HISTORY_PAGE_SIZE = 10;

// Only one history request may be in flight. A newest-page refresh racing an
// older-page fetch could interleave their merges, and two newest-page requests
// of different sizes would let the smaller response land last. A larger
// newest-page request waits for the active one, then runs; a smaller one shares
// the active larger result; anything waits for an older-page fetch.
let historyFetchInFlight: { kind: 'newest' | 'older'; limit: number; promise: Promise<boolean> } | null = null;

// How "load more" reaches older runs. 'cursor': the mobile backend's
// history-page route returns just the page older than the client's oldest runs,
// and the periodic refresh fetches only the newest page and merges it above the
// older pages already loaded. 'window': the route is missing (a server not
// restarted after an update), so every page refetches core's newest-N /history
// window with a larger max_items, as before the route existed.
let historyPagingMode: 'cursor' | 'window' = 'cursor';
// Restricted viewers receive a revision that changes when a scoped run is
// denied or restored, including ones outside the newest page.
let historyVisibilityRevision: string | undefined;

// The cursor sent with an older-page request: this many of the oldest loaded
// runs. The server anchors on the earliest one still present, so a few of them
// being deleted between pages neither skips nor repeats runs.
const HISTORY_CURSOR_CANDIDATES = 5;
// All candidates deleted: drop them locally and retry with the next oldest,
// at most this many times per "load more".
const HISTORY_CURSOR_RETRIES = 3;

// Cheap signature of the latest RAW newest-page payload, so the recurring
// ~2s poll during a run can bail out before the expensive part — building
// HistoryEntry objects (each parsing an embedded workflow), the per-entry
// side-effect pass, and the two list signatures — whenever nothing changed.
// Captures exactly the fields that gate that work: which prompts exist, their
// completion status, and their output count. A real change (a run finishing,
// an item cleared) flips the signature and the full rebuild runs as before.
// Keyed by the requested size: a refetch of another size must not match it.
let lastRawHistorySignature: { limit: number; value: string } | null = null;

/**
 * Test seam: forget the in-flight fetch, the payload signature, and the
 * per-session dedupe sets.
 *
 * These live at module scope on purpose — they must survive component remounts
 * within a session — which also means they survive a *test file* within a
 * worker. A previous file that fetched history leaves a signature here, and the
 * next file's first fetch short-circuits as "nothing changed" and never enters
 * its loading state. That is a test-order bug, not a product one, and it only
 * shows up when the runner happens to pick that order.
 */
export function resetHistoryModuleState(): void {
  historyFetchInFlight = null;
  historyPagingMode = 'cursor';
  historyVisibilityRevision = undefined;
  lastRawHistorySignature = null;
  notifiedFailedHistoryPromptIds.clear();
  markedHiddenOutputIds.clear();
  pendingHiddenOutputIds.clear();
  abandonedHiddenOutputIds.clear();
}

function rawHistorySignature(data: History): string {
  const parts: string[] = [];
  for (const id of Object.keys(data)) {
    const item = data[id];
    const status = item.status;
    const completed = status?.completed === false ? 0 : 1;
    const outputCount = item.outputs ? Object.keys(item.outputs).length : 0;
    parts.push(`${id}:${status?.status_str ?? ''}:${completed}:${outputCount}:${item.mobile_hidden_output === true ? 1 : 0}`);
  }
  return parts.join('|');
}

function isHistoryOutputImage(value: unknown): value is HistoryOutputImage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<HistoryOutputImage>;
  return (
    typeof candidate.filename === 'string' &&
    typeof candidate.subfolder === 'string' &&
    typeof candidate.type === 'string'
  );
}

/**
 * Queue media comes from the standard UI keys (`images`, `gifs`, `videos`,
 * `3d`). Extensions publish other file arrays with the same descriptor
 * shape — Image Compare's `a_images`/`b_images` temp copies (already handled
 * by the dedicated comparer store), audio and text — and none of those
 * belong on queue cards.
 */
const HISTORY_MEDIA_KEYS = ['images', 'gifs', 'videos', '3d'] as const;

function collectHistoryOutputImages(
  outputs: HistoryItem['outputs'],
  executionCacheToken: string,
  promptId: string,
): HistoryOutputImage[] {
  const images: HistoryOutputImage[] = [];
  const seen = new Set<string>();

  for (const rawOutput of Object.values(outputs)) {
    const output = standardize3dOutput(rawOutput);
    for (const key of HISTORY_MEDIA_KEYS) {
      const value = output[key];
      if (!Array.isArray(value)) continue;
      for (const [index, candidate] of value.entries()) {
        if (!isHistoryOutputImage(candidate)) continue;
        const id = getHistoryImageFileId(candidate);
        if (seen.has(id)) continue;
        seen.add(id);
        // A deleted output stays in ComfyUI's history forever: only an entry
        // that lost all of its media is deleted server-side. Keyed by run, so
        // a later run that reuses this filename is never hidden with it.
        if (isMediaMissing(promptId, id)) continue;
        // ComfyUI can reuse an output path after the previous file is moved or
        // deleted outside this app. Tie the media URL to the prompt that wrote
        // it so a new run never inherits the older run's browser cache entry.
        images.push({
          ...candidate,
          ...(key === '3d' ? { model3d: model3dMetadata(output, index) } : {}),
          cacheToken: candidate.cacheToken ?? executionCacheToken,
        });
      }
    }
  }

  return images;
}

type DeferredDurationStat = { workflow: Workflow; durationMs: number };

const scheduleIdle: (cb: () => void) => void =
  typeof requestIdleCallback === 'function'
    ? (cb) => { requestIdleCallback(() => cb(), { timeout: 1000 }); }
    : (cb) => { setTimeout(cb, 0); };

// Duration stats only feed run-time estimates, never first paint. Each one is a
// full-workflow sort + JSON.stringify (getWorkflowSignature), so doing ~50 of
// them inline during fetchHistory blocked the load. Defer + chunk them off the
// critical path instead.
function scheduleDurationStatUpdates(updates: DeferredDurationStat[]): void {
  if (updates.length === 0) return;
  const queue = updates.slice();
  const process = () => {
    const store = useWorkflowStore.getState();
    const CHUNK = 8;
    for (let i = 0; i < CHUNK && queue.length > 0; i++) {
      const { workflow, durationMs } = queue.shift()!;
      store.updateWorkflowDuration(getWorkflowSignature(workflow), durationMs);
    }
    if (queue.length > 0) scheduleIdle(process);
  };
  scheduleIdle(process);
}

// Bounded so a long-running session with repeated failures can't leak; it only
// needs to dedupe error toasts for recent prompts.
const NOTIFIED_FAILED_CAP = 200;
const notifiedFailedHistoryPromptIds = new Set<string>();
const markedHiddenOutputIds = new Set<string>();
const pendingHiddenOutputIds = new Set<string>();
// Keys whose write was given up on. Kept separately from the marked set: these
// were never persisted, so they must not be reported as hidden — they only need
// to stop being retried for the rest of the session.
const abandonedHiddenOutputIds = new Set<string>();
const MARKED_HIDDEN_OUTPUT_CAP = 1000;
const HIDDEN_OUTPUT_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000, 4000, 8000] as const;
// ≈10 minutes at the capped delay — generous for slow/remote storage, but a
// write that still fails by then (e.g. the file was deleted out-of-band) will
// never succeed, and retrying it for the rest of the session is pure waste.
const MAX_HIDDEN_OUTPUT_PERSIST_ATTEMPTS = 75;
// A file still missing this long after its run ended was deleted, not delayed.
const HIDDEN_OUTPUT_MISSING_GRACE_MS = 60_000;

function markFailedNotified(promptId: string): void {
  notifiedFailedHistoryPromptIds.add(promptId);
  // Sets preserve insertion order, so the first entry is the oldest to evict.
  while (notifiedFailedHistoryPromptIds.size > NOTIFIED_FAILED_CAP) {
    const oldest = notifiedFailedHistoryPromptIds.values().next().value;
    if (oldest === undefined) break;
    notifiedFailedHistoryPromptIds.delete(oldest);
  }
}

function persistHiddenOutput(key: string, path: string, endedAt: number, attempt = 0): void {
  if (markedHiddenOutputIds.has(key) || abandonedHiddenOutputIds.has(key)) {
    pendingHiddenOutputIds.delete(key);
    return;
  }
  pendingHiddenOutputIds.add(key);
  void api.setFileState('output', path, 'hidden', true)
    .then(() => {
      pendingHiddenOutputIds.delete(key);
      markedHiddenOutputIds.add(key);
      while (markedHiddenOutputIds.size > MARKED_HIDDEN_OUTPUT_CAP) {
        const oldest = markedHiddenOutputIds.values().next().value;
        if (oldest === undefined) break;
        markedHiddenOutputIds.delete(oldest);
      }
      useOutputsStore.getState().markItemHiddenLocally(key);
    })
    .catch((error) => {
      // File creation can lag history substantially on slow disks or remote
      // storage. After the fast retry window, keep retrying at the capped delay
      // instead of dropping the pending marker at the first hiccup — but give
      // up eventually so a permanently failing write doesn't poll all session.
      const gone = error instanceof api.FileStateError && error.status === 404
        && Date.now() - endedAt > HIDDEN_OUTPUT_MISSING_GRACE_MS;
      if (gone || attempt + 1 >= MAX_HIDDEN_OUTPUT_PERSIST_ATTEMPTS) {
        pendingHiddenOutputIds.delete(key);
        // Record the give-up. Dropping only the pending marker makes the
        // caller's dedupe guard false again, so the next history rebuild starts
        // the whole chain over at attempt 0 — the all-session polling this cap
        // exists to stop.
        abandonedHiddenOutputIds.add(key);
        while (abandonedHiddenOutputIds.size > MARKED_HIDDEN_OUTPUT_CAP) {
          const oldest = abandonedHiddenOutputIds.values().next().value;
          if (oldest === undefined) break;
          abandonedHiddenOutputIds.delete(oldest);
        }
        if (!gone) console.warn('Failed to hide output from hidden workflow after retries:', error);
        return;
      }
      const delay = HIDDEN_OUTPUT_RETRY_DELAYS_MS[
        Math.min(attempt, HIDDEN_OUTPUT_RETRY_DELAYS_MS.length - 1)
      ];
      if (attempt === HIDDEN_OUTPUT_RETRY_DELAYS_MS.length) {
        console.warn('Still waiting to hide output from hidden workflow; retries will continue:', error);
      }
      window.setTimeout(() => persistHiddenOutput(key, path, endedAt, attempt + 1), delay);
    });
}

/** One /history item as a queue entry. */
function toHistoryEntry(prompt_id: string, item: HistoryItem): HistoryEntry {
  const asText = (value: unknown): string | null => {
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value.toString();
    }
    return null;
  };
  const getExecutionErrorMessage = (msgData: Record<string, unknown>): string | null => {
    const direct = asText(msgData.exception_message) ??
      asText(msgData.error) ??
      asText(msgData.message) ??
      asText(msgData.exception_type);
    if (direct) return direct;
    const details = asText((msgData as { details?: unknown }).details);
    if (details) return details;
    const traceback = asText(msgData.traceback);
    const node = asText(msgData.node_id) || asText(msgData.node);
    if (traceback && node) return `${node}: ${traceback}`;
    if (traceback) return traceback;
    if (node) return `${node}: execution error`;
    return null;
  };

  const images = collectHistoryOutputImages(item.outputs, prompt_id, prompt_id);

  // Extract timestamp and duration from status messages if available
  let timestamp = Date.now();
  let startTime: number | null = null;
  let endTime: number | null = null;
  let failed = false;
  let interrupted = false;
  let errorMessage: string | null = null;
  if (item.status?.messages) {
    for (const [msgType, msgData] of item.status.messages) {
      if (msgType === 'execution_start' && msgData.timestamp) {
        timestamp = msgData.timestamp as number;
        startTime = msgData.timestamp as number;
      }
      if ((msgType === 'execution_end' || msgType === 'execution_success') && msgData.timestamp) {
        endTime = msgData.timestamp as number;
      }
      if (msgType === 'execution_error') {
        failed = true;
        if (typeof msgData === 'object' && msgData !== null && !Array.isArray(msgData)) {
          const nextError = getExecutionErrorMessage(msgData as Record<string, unknown>);
          if (nextError) errorMessage = nextError;
        } else {
          const nextError = asText(msgData as unknown);
          if (nextError) errorMessage = nextError;
        }
      }
      if (msgType === 'execution_interrupted') {
        interrupted = true;
      }
    }
  }

  if (startTime === null && timestamp) {
    startTime = timestamp;
  }

  const durationSeconds = (startTime !== null && endTime !== null && endTime >= startTime)
    ? (endTime - startTime) / 1000
    : undefined;
  const statusStr = item.status?.status_str?.toLowerCase() || '';
  const success =
    !failed &&
    !interrupted &&
    item.status?.completed !== false &&
    !statusStr.includes('error');
  if (!success && !errorMessage) {
    const displayStatus = interrupted
      ? t('interrupted')
      : item.status?.status_str?.trim();
    errorMessage = displayStatus
      ? t('Execution did not complete ({status}). Some outputs may be missing.', { status: displayStatus })
      : t('Execution did not complete. Some outputs may be missing.');
  }
  const executedPrompt = item.prompt[2] as Record<string, unknown>;
  const workflow = (item.prompt?.[3] as { extra_pnginfo?: { workflow?: Workflow } } | undefined)?.extra_pnginfo?.workflow;
  const extraData = (item.prompt?.[3] ?? {}) as Record<string, unknown>;
  const hidden = extraData[HIDDEN_WORKFLOW_EXTRA_DATA_KEY] === true;

  return {
    prompt_id,
    timestamp,
    durationSeconds,
    success,
    interrupted,
    errorMessage,
    outputs: { images },
    prompt: executedPrompt,
    workflow,
    hidden,
    hiddenOutput: item.mobile_hidden_output === true,
    queueRequest: {
      prompt: item.prompt[2] as Record<string, unknown>,
      extra_data: extraData,
    },
    outputsToExecute: item.prompt[4],
  };
}

function buildHistoryEntries(data: History): HistoryEntry[] {
  const entries = Object.entries(data).map(([prompt_id, item]) => toHistoryEntry(prompt_id, item));
  entries.sort((a, b) => b.timestamp - a.timestamp);
  return entries;
}

function activeQueuePromptIds(): Set<string> {
  const { running, pending } = useQueueStore.getState();
  return new Set([...running, ...pending].map((item) => item.prompt_id));
}

// The newest page laid over the loaded list: runs it holds replace theirs,
// loaded runs newer than its oldest known run but missing from it were
// deleted, and everything older (earlier pages) is kept as it is. Null when the
// page shares no run with the list (first load, or more new runs than one page
// holds), so the caller restarts from this page instead of leaving a gap.
function mergeNewestPage(current: HistoryEntry[], newest: HistoryEntry[]): HistoryEntry[] | null {
  const position = new Map(current.map((entry, index) => [entry.prompt_id, index]));
  let anchor = -1;
  for (let i = newest.length - 1; i >= 0 && anchor < 0; i--) {
    anchor = position.get(newest[i].prompt_id) ?? -1;
  }
  if (anchor < 0) return null;
  const newestIds = new Set(newest.map((entry) => entry.prompt_id));
  const older = current.slice(anchor + 1).filter((entry) => !newestIds.has(entry.prompt_id));
  return older.length === 0 ? newest : [...newest, ...older].sort((a, b) => b.timestamp - a.timestamp);
}

// First-appearance work for freshly fetched entries. Idempotent, so running it
// again for an unchanged entry is harmless.
function ingestHistoryEntries(entries: HistoryEntry[], queuePromptIds: Set<string>): void {
  const queueStore = useQueueStore.getState();
  const durationUpdates: DeferredDurationStat[] = [];
  for (const entry of entries) {
    if (entry.hidden) {
      const endedAt = entry.timestamp + (entry.durationSeconds ?? 0) * 1000;
      for (const output of entry.outputs.images) {
        if (output.type !== 'output') continue;
        const path = output.subfolder
          ? `${output.subfolder}/${output.filename}`
          : output.filename;
        const key = `output/${path}`;
        if (markedHiddenOutputIds.has(key) || pendingHiddenOutputIds.has(key)) continue;
        persistHiddenOutput(key, path, endedAt);
      }
    }
    queueStore.markPromptCompleted(entry.prompt_id);
    // Only surface a failure toast for a prompt the user is actively
    // tracking in the queue (running/pending) — never for past history items.
    // Re-fetching history (e.g. the two-phase initial load, or a websocket
    // refresh) must not resurface an old item's error and mislead the user
    // into thinking it relates to their current workflow. Real-time errors
    // for the current run still come through the websocket execution_error
    // handler.
    if (
      entry.success === false &&
      !entry.interrupted &&
      !notifiedFailedHistoryPromptIds.has(entry.prompt_id) &&
      queuePromptIds.has(entry.prompt_id)
    ) {
      markFailedNotified(entry.prompt_id);
      useWorkflowErrorsStore
        .getState()
        .setError(entry.errorMessage || t('Execution did not complete. Some outputs may be missing.'));
    }
    ensureHistoryItemExpandedByDefault(entry.prompt_id);
    if (entry.workflow && entry.durationSeconds) {
      durationUpdates.push({ workflow: entry.workflow, durationMs: entry.durationSeconds * 1000 });
    }
  }
  scheduleDurationStatUpdates(durationUpdates);
}

export const useHistoryStore = create<HistoryState>((set, get) => ({
  history: [],
  isLoading: false,
  historyLimit: INITIAL_HISTORY_PAGE_SIZE,
  hasMoreHistory: true,
  historyTotal: null,
  historyHiddenTotal: null,
  pinnedRunId: null,

  addHistoryEntry: (entry) => {
    set((state) => {
      // Check if exists
      if (state.history.some(h => h.prompt_id === entry.prompt_id)) {
        return state;
      }
      // Add to top
      return { history: [entry, ...state.history] };
    });
    ensureHistoryItemExpandedByDefault(entry.prompt_id);
    if (entry.workflow && entry.durationSeconds) {
      const signature = getWorkflowSignature(entry.workflow);
      useWorkflowStore.getState().updateWorkflowDuration(signature, entry.durationSeconds * 1000);
    }
  },

  fetchHistory: async (maxItems) => {
    // No explicit size → refresh the newest page (cursor paging) or the whole
    // loaded window (window paging), so background polls and post-run
    // refreshes never shrink what the user already scrolled to.
    const limit = maxItems ?? (historyPagingMode === 'window' ? get().historyLimit : INITIAL_HISTORY_PAGE_SIZE);
    const active = historyFetchInFlight;
    if (active) {
      const success = await active.promise;
      if (active.kind === 'newest' && active.limit >= limit) return success;
      // A larger window, or anything after an older-page fetch: run it only
      // after the active request settles, through fetchHistory again so a
      // newer caller can share it.
      return get().fetchHistory(maxItems);
    }

    const run = get()._runFetchHistory(limit);
    const record = { kind: 'newest' as const, limit, promise: run };
    historyFetchInFlight = record;
    try {
      return await run;
    } finally {
      if (historyFetchInFlight === record) historyFetchInFlight = null;
    }
  },

  loadMoreHistory: async (pageSize) => {
    const { historyLimit, hasMoreHistory, isLoading } = get();
    if (!hasMoreHistory || isLoading || historyFetchInFlight) return;
    const increment = typeof pageSize === 'number' && Number.isFinite(pageSize)
      ? Math.max(1, Math.floor(pageSize))
      : HISTORY_PAGE_SIZE;
    if (historyPagingMode === 'window') {
      await get().fetchHistory(historyLimit + increment);
      return;
    }
    const run = get()._runLoadOlderHistory(increment);
    const record = { kind: 'older' as const, limit: 0, promise: run };
    historyFetchInFlight = record;
    try {
      await run;
    } finally {
      if (historyFetchInFlight === record) historyFetchInFlight = null;
    }
  },

  showHistoryRun: async (promptId) => {
    if (get().history.some((entry) => entry.prompt_id === promptId)) return true;
    let item: HistoryItem | undefined;
    try {
      item = (await api.getHistoryItem(promptId, isHiddenControlsEnabled()))[promptId];
    } catch (err) {
      console.error('Failed to fetch history item:', err);
      return false;
    }
    if (!item) return false;
    const entry = toHistoryEntry(promptId, item);
    set((state) => {
      const pinnedId = state.pinnedRunId;
      const kept = state.history.filter(
        (existing) => existing.prompt_id !== promptId && existing.prompt_id !== pinnedId,
      );
      if (state.history.some((existing) => existing.prompt_id === promptId)) {
        return { pinnedRunId: null };
      }
      return {
        pinnedRunId: promptId,
        history: [...kept, entry].sort((a, b) => b.timestamp - a.timestamp),
      };
    });
    ensureHistoryItemExpandedByDefault(promptId);
    return true;
  },

  _runFetchHistory: async (maxItems: number) => {
    set({ isLoading: true });
    try {
      const queuePromptIds = activeQueuePromptIds();
      let data: History | null = null;
      let hasMore = false;
      let visibilityChanged = false;
      if (historyPagingMode === 'cursor') {
        // No cursor: the newest page, scoped to the viewer like /history.
        const page = await api.getHistoryPage([], maxItems);
        if (page) {
          data = page.history;
          hasMore = page.hasMore;
          visibilityChanged = page.visibilityRevision !== historyVisibilityRevision;
          historyVisibilityRevision = page.visibilityRevision;
        } else {
          if (!isHiddenControlsEnabled()) return false;
          historyPagingMode = 'window';
        }
      }
      if (data === null) {
        if (!isHiddenControlsEnabled()) return false;
        data = await api.getHistory(maxItems);
        // The endpoint returns the newest min(total, maxItems); fewer than
        // requested ⇒ no more.
        hasMore = Object.keys(data).length >= maxItems;
      }
      const windowed = historyPagingMode === 'window';
      if (windowed) set({ historyLimit: maxItems, hasMoreHistory: hasMore });

      // Refresh the real total run count (cheap len-only endpoint) so the header
      // can show it rather than just the loaded page count. Fire-and-forget; a
      // missing endpoint resolves to null and the UI falls back to loaded count.
      void Promise.resolve(api.getHistoryCount?.()).then((counts) => {
        if (counts != null) {
          set({ historyTotal: counts.total, historyHiddenTotal: counts.hidden });
        }
      });

      // Skip the heavy rebuild when this page's payload is byte-for-byte
      // equivalent to the last one we processed (the common case for the 2s
      // poll between completions). First appearance of any prompt flips the
      // signature, so completion side-effects still fire exactly once.
      const rawSignature = `${hasMore ? 1 : 0}|${rawHistorySignature(data)}`;
      if (
        !visibilityChanged && lastRawHistorySignature?.limit === maxItems &&
        lastRawHistorySignature.value === rawSignature &&
        get().history.length > 0
      ) {
        return true;
      }
      lastRawHistorySignature = { limit: maxItems, value: rawSignature };

      const entries = buildHistoryEntries(data);
      const current = visibilityChanged ? [] : get().history;
      if (visibilityChanged) set({ pinnedRunId: null });
      const pinnedId = get().pinnedRunId;
      let listed = entries;
      if (windowed) {
        // A pinned older run stays listed until the window itself reaches it.
        if (pinnedId) {
          const pinned = entries.some((entry) => entry.prompt_id === pinnedId)
            ? undefined
            : current.find((entry) => entry.prompt_id === pinnedId);
          if (pinned) listed = [...entries, pinned].sort((a, b) => b.timestamp - a.timestamp);
          else set({ pinnedRunId: null });
        }
      } else {
        // A newest page that is all of history replaces the list outright.
        const merged = hasMore ? mergeNewestPage(current, entries) : null;
        if (merged) {
          listed = merged;
          if (maxItems > get().historyLimit) set({ historyLimit: maxItems });
        } else {
          set({ historyLimit: maxItems, hasMoreHistory: hasMore });
        }
        if (pinnedId && !entries.some((entry) => entry.prompt_id === pinnedId)) {
          const pinned = current.find((entry) => entry.prompt_id === pinnedId);
          if (!hasMore || !pinned) {
            set({ pinnedRunId: null });
          } else if (!listed.some((entry) => entry.prompt_id === pinnedId)) {
            listed = [...listed, pinned].sort((a, b) => b.timestamp - a.timestamp);
          }
        } else if (pinnedId) {
          set({ pinnedRunId: null });
        }
      }

      // Only replace the array (new object identities → re-renders every memoized
      // queue card) when the content actually changed. Completed entries are
      // stable, so a poll mid-run won't churn the list.
      if (historySignature(listed) !== historySignature(get().history)) {
        set({ history: listed });
      }
      ingestHistoryEntries(entries, queuePromptIds);
      return true;
    } catch (err) {
      console.error('Failed to fetch history:', err);
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  _runLoadOlderHistory: async (pageSize: number) => {
    set({ isLoading: true });
    try {
      for (let attempt = 0; attempt < HISTORY_CURSOR_RETRIES; attempt++) {
        const pinnedId = get().pinnedRunId;
        const before = get().history
          .filter((entry) => entry.prompt_id !== pinnedId)
          .slice(-HISTORY_CURSOR_CANDIDATES)
          .map((entry) => entry.prompt_id);
        const page = await api.getHistoryPage(before, pageSize);
        if (!page) {
          if (!isHiddenControlsEnabled()) return false;
          historyPagingMode = 'window';
          return await get()._runFetchHistory(get().historyLimit + pageSize);
        }
        if (page.visibilityRevision !== historyVisibilityRevision) {
          return await get()._runFetchHistory(INITIAL_HISTORY_PAGE_SIZE);
        }
        if (!page.cursorFound) {
          // Every candidate was deleted since it was loaded: drop them here too
          // and anchor on the next oldest runs.
          const gone = new Set(before);
          set((state) => ({ history: state.history.filter((entry) => !gone.has(entry.prompt_id)) }));
          continue;
        }
        const pageEntries = buildHistoryEntries(page.history);
        set((state) => {
          const pinned = state.pinnedRunId;
          const reachedPin = pinned !== null && pageEntries.some((entry) => entry.prompt_id === pinned);
          const kept = reachedPin
            ? state.history.filter((entry) => entry.prompt_id !== pinned)
            : state.history;
          const known = new Set(kept.map((entry) => entry.prompt_id));
          const fresh = pageEntries.filter((entry) => !known.has(entry.prompt_id));
          return {
            history: fresh.length === 0
              ? kept
              : [...kept, ...fresh].sort((a, b) => b.timestamp - a.timestamp),
            historyLimit: state.historyLimit + pageSize,
            hasMoreHistory: page.hasMore,
            ...(reachedPin ? { pinnedRunId: null } : {}),
          };
        });
        ingestHistoryEntries(pageEntries, activeQueuePromptIds());
        return true;
      }
      return false;
    } catch (err) {
      console.error('Failed to fetch older history:', err);
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  deleteItem: async (promptId) => {
    try {
      await api.deleteHistoryItem(promptId);
      const removed = get().history.find((item) => item.prompt_id === promptId);
      bustHistoryEntryImages(removed);
      set((state) => ({
        history: state.history.filter((item) => item.prompt_id !== promptId),
        historyTotal: state.historyTotal != null ? Math.max(0, state.historyTotal - 1) : null,
        historyHiddenTotal:
          state.historyHiddenTotal != null && removed?.hidden
            ? Math.max(0, state.historyHiddenTotal - 1)
            : state.historyHiddenTotal,
      }));
    } catch (err) {
      console.error('Failed to delete history item:', err);
    }
  },

  removeOutputImages: async (fileIds) => {
    if (fileIds.length === 0) return;
    forgetModelThumbnails(fileIds);
    const deleted = new Set(fileIds);
    const history = get().history;

    // First pass over the snapshot: bust the caches of the removed images and
    // collect the prompt_ids of entries that lose their last image (so they can
    // be deleted server-side). The actual store mutation happens below against
    // the latest state.
    const emptiedPromptIds: string[] = [];
    const removedRefs: MissingMediaRef[] = [];
    let changed = false;

    for (const entry of history) {
      let removedHere = 0;
      for (const img of entry.outputs.images) {
        if (deleted.has(getHistoryImageFileId(img))) {
          removedHere += 1;
          removedRefs.push({ promptId: entry.prompt_id, fileId: getHistoryImageFileId(img) });
          bustImageCache(img.filename, img.subfolder, img.type);
        }
      }
      if (removedHere === 0) continue;
      changed = true;
      // A prompt is no longer a useful history item when either all of its media
      // was explicitly deleted, or its last durable output was deleted and only
      // transient previews remain. The first case matters for PreviewImage,
      // Image Compare, and video extensions that intentionally publish `temp`
      // files: Delete Rejected is allowed to delete those files, so retaining
      // their prompt produced a queue card pointing at a broken asset.
      const hadSavedOutput = entry.outputs.images.some((img) => img.type === 'output');
      const savedOutputRemains = entry.outputs.images.some(
        (img) => img.type === 'output' && !deleted.has(getHistoryImageFileId(img)),
      );
      const mediaRemains = entry.outputs.images.some(
        (img) => !deleted.has(getHistoryImageFileId(img)),
      );
      if (!mediaRemains || (hadSavedOutput && !savedOutputRemains)) {
        emptiedPromptIds.push(entry.prompt_id);
      }
    }

    if (!changed) return;

    // Remember each deletion beyond this prune, for the run it came from. An
    // entry that keeps some of its outputs is never deleted server-side, so the
    // next history fetch returns every descriptor again -- including these.
    useMissingMediaStore.getState().markMediaMissing(removedRefs);

    // Delete the now-empty entries server-side too, so they don't reappear on
    // the next history fetch. Best-effort: even if the API call fails we still
    // drop them locally (they're broken cards either way).
    if (emptiedPromptIds.length > 0) {
      try {
        await api.deleteHistoryItems(emptiedPromptIds);
      } catch (err) {
        console.error('Failed to delete emptied history items:', err);
      }
    }

    // Re-derive from the latest state rather than reusing the pre-await snapshot,
    // so an entry a poll added during the await isn't clobbered.
    const emptied = new Set(emptiedPromptIds);
    set((state) => {
      let removedCount = 0;
      let removedHiddenCount = 0;
      const filtered: HistoryEntry[] = [];
      for (const entry of state.history) {
        if (emptied.has(entry.prompt_id)) {
          removedCount += 1;
          if (entry.hidden) removedHiddenCount += 1;
          continue;
        }
        const surviving = entry.outputs.images.filter(
          (img) => !deleted.has(getHistoryImageFileId(img)),
        );
        filtered.push(
          surviving.length === entry.outputs.images.length
            ? entry
            : { ...entry, outputs: { ...entry.outputs, images: surviving } },
        );
      }
      return {
        history: filtered,
        historyTotal:
          state.historyTotal != null
            ? Math.max(0, state.historyTotal - removedCount)
            : null,
        historyHiddenTotal:
          state.historyHiddenTotal != null
            ? Math.max(0, state.historyHiddenTotal - removedHiddenCount)
            : null,
      };
    });
  },

  clearHistory: async () => {
    const loaded = get().history;
    let deletedLoadedOnly = false;
    try {
      await api.clearHistory();
    } catch (err) {
      console.error('Failed to clear history:', err);
      try {
        await api.deleteHistoryItems(loaded.map((item) => item.prompt_id));
        deletedLoadedOnly = true;
      } catch (deleteErr) {
        // Nothing was deleted, so the runs stay listed.
        console.error('Failed to delete history items:', deleteErr);
        useQueueStore.setState({ actionError: t('Failed to clear history') });
        return;
      }
    }
    loaded.forEach(bustHistoryEntryImages);
    set({ history: [], historyTotal: 0, historyHiddenTotal: 0, pinnedRunId: null });
    // Older runs that were never loaded are still on the server.
    if (deletedLoadedOnly) void get().fetchHistory();
  },
  clearEmptyItems: async () => {
    const promptIds = get().history
      .filter((item) => item.outputs.images.length === 0)
      .map((item) => item.prompt_id);
    if (promptIds.length === 0) return;
    try {
      await api.deleteHistoryItems(promptIds);
      const removedHidden = get().history.filter(
        (item) => promptIds.includes(item.prompt_id) && item.hidden,
      ).length;
      set((state) => ({
        history: state.history.filter((item) => !promptIds.includes(item.prompt_id)),
        historyTotal: state.historyTotal != null
          ? Math.max(0, state.historyTotal - promptIds.length)
          : null,
        historyHiddenTotal: state.historyHiddenTotal != null
          ? Math.max(0, state.historyHiddenTotal - removedHidden)
          : null,
      }));
    } catch (err) {
      console.error('Failed to delete empty history items:', err);
    }
  }
}));
