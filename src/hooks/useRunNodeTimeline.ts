import { create } from 'zustand';

/**
 * Per-node timings for the runs this tab has watched, for the desktop Queue
 * panel's Progress / Run sections. ComfyUI's history keeps no per-node times,
 * so they are recorded here off the progress socket: an `executing` frame
 * starts a node (and ends the one before it), `execution_cached` marks nodes
 * that were skipped, and the final `executing(null)` ends the run.
 *
 * Memory only: a reload, or a run watched from another device, has no
 * timeline, and the panel falls back to the run's total time.
 */

export type RunNodeStatus = 'cached' | 'running' | 'done';

export interface RunNodeEntry {
  status: RunNodeStatus;
  startedAt?: number;
  endedAt?: number;
}

export interface RunTimeline {
  startedAt: number;
  endedAt?: number;
  /** Node ids in the order the server reported them. */
  order: string[];
  nodes: Record<string, RunNodeEntry>;
}

// Enough for a long session's visible history without growing without bound.
const MAX_TIMELINES = 60;

interface RunNodeTimelineState {
  byPrompt: Record<string, RunTimeline>;
  recordCached: (promptId: string, nodeIds: string[], now?: number) => void;
  recordExecuting: (promptId: string, nodeId: string | null, now?: number) => void;
}

function trim(byPrompt: Record<string, RunTimeline>): Record<string, RunTimeline> {
  const ids = Object.keys(byPrompt);
  if (ids.length <= MAX_TIMELINES) return byPrompt;
  const keep = ids
    .sort((a, b) => byPrompt[b].startedAt - byPrompt[a].startedAt)
    .slice(0, MAX_TIMELINES);
  return Object.fromEntries(keep.map((id) => [id, byPrompt[id]]));
}

function ensure(byPrompt: Record<string, RunTimeline>, promptId: string, now: number): RunTimeline {
  return byPrompt[promptId] ?? { startedAt: now, order: [], nodes: {} };
}

function closeRunning(timeline: RunTimeline, now: number): Record<string, RunNodeEntry> {
  const nodes = { ...timeline.nodes };
  for (const [id, entry] of Object.entries(nodes)) {
    if (entry.status === 'running') nodes[id] = { ...entry, status: 'done', endedAt: now };
  }
  return nodes;
}

export const useRunNodeTimelineStore = create<RunNodeTimelineState>((set) => ({
  byPrompt: {},
  recordCached: (promptId, nodeIds, now = Date.now()) => {
    if (!promptId || nodeIds.length === 0) return;
    set((state) => {
      const timeline = ensure(state.byPrompt, promptId, now);
      const nodes = { ...timeline.nodes };
      const order = [...timeline.order];
      for (const id of nodeIds) {
        if (!nodes[id]) order.push(id);
        nodes[id] = { status: 'cached' };
      }
      return { byPrompt: trim({ ...state.byPrompt, [promptId]: { ...timeline, nodes, order } }) };
    });
  },
  recordExecuting: (promptId, nodeId, now = Date.now()) => {
    if (!promptId) return;
    set((state) => {
      const timeline = ensure(state.byPrompt, promptId, now);
      const nodes = closeRunning(timeline, now);
      if (nodeId === null) {
        return {
          byPrompt: { ...state.byPrompt, [promptId]: { ...timeline, nodes, endedAt: now } },
        };
      }
      const order = nodes[nodeId] ? timeline.order : [...timeline.order, nodeId];
      nodes[nodeId] = { status: 'running', startedAt: now };
      return { byPrompt: trim({ ...state.byPrompt, [promptId]: { ...timeline, nodes, order } }) };
    });
  },
}));
