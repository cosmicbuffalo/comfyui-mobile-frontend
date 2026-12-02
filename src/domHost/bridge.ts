// A dependency-free seam between the app and the extension host.
//
// The host (controller.ts and the runtime) is loaded lazily, only once a
// workflow needs a desktop panel, so nothing in the store, the websocket hook
// or the node card imports it. Those call through here instead; until the
// host registers itself every call is a no-op.

import type { LGraphNode } from './runtime/litegraph';

export interface DomHostBridge {
  flush(): void;
  message(type: string, data: unknown): void;
  binary(type: string, data: unknown): void;
  nodeFor(itemKey: string): LGraphNode | null;
  touched(itemKey: string): void;
  queueThrough(count: number, front: boolean): Promise<boolean> | null;
  applyVirtualNodes(): void;
  runQueueHook?(name: 'beforeQueued' | 'afterQueued'): void;
  serializePrompt?(output: Record<string, unknown>, queued?: unknown, resolved?: ResolvedPrompt): Promise<void>;
  passPromptThrough(prompt: QueuedPrompt, number: number, send: SendQueuedPrompt): Promise<{ response: Response | null } | null>;
}

/** The send a wrapper chain ends in: the final queue number and stock's options go with the prompt. */
export type SendQueuedPrompt = (data: QueuedPrompt, number: number, options?: { partialExecutionTargets?: string[]; previewMethod?: string }) => Promise<Response>;

// The workflow is the app's Workflow; wrappers add their own keys to it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface QueuedPrompt { output: Record<string, unknown>; workflow: any }

/** What the Run that went into extensions' app.queuePrompt was for. */
export interface RunArgs { sessionId?: string | null; isInfiniteReEnqueue?: boolean; /** The outer Run already shows its queue placeholder. */ preparing?: boolean }
// One Run at a time is inside the wrapper chain: the browser has no async
// context to tie a call at the bottom of the chain to the Run that made it, so
// later Runs wait their turn. Every call that reaches the bottom while the
// entry is inside belongs to its Run (a wrapper may queue once per row); a
// call when no Run is inside is an extension's own.
export interface ChainEntry {
  args: RunArgs;
  /** Left the chain: the wrapper settled, or ran out of time. */
  done: boolean;
  /** Ran out of time: a call it still makes at the bottom queues nothing. */
  expired: boolean;
  /** Calls inside the app's own queue right now. */
  bottoms: number;
  reached: boolean;
  queued: boolean;
  /** The wrapper's own work finished, settled or not. */
  settled: boolean;
  /** Told when the app's own queue starts and stops, so the wrapper's time limit can pause. */
  onBottom?: (active: boolean) => void;
  leaveWhenIdle: boolean;
  idleWaiters: Array<() => void>;
}
let inChain: ChainEntry | null = null;
const waitingRuns: Array<() => void> = [];
export function takeRunArgs(): RunArgs {
  return inChain && !inChain.expired ? inChain.args : {};
}

/** The entry whose wrapper chain is being entered, for the runtime's time limit. */
export function currentChainEntry(): ChainEntry | null {
  return inChain && !inChain.done ? inChain : null;
}

export interface ChainBottomCall { refused: boolean; end(queued: boolean): void }

/**
 * A call reached the bottom of app.queuePrompt. Null when no Run is inside
 * (an extension's own call). Refused when the Run it belongs to already ran
 * out of time: its caller was told the Run failed, so nothing may queue.
 */
export function beginChainBottom(): ChainBottomCall | null {
  const entry = inChain;
  if (!entry) return null;
  if (entry.expired) {
    console.warn('[mobile extension host] app.queuePrompt call refused: the Run that owns it already timed out waiting for an extension');
    return { refused: true, end() {} };
  }
  entry.bottoms += 1;
  entry.reached = true;
  entry.onBottom?.(true);
  return {
    refused: false,
    end(queued) {
      entry.bottoms -= 1;
      if (queued) entry.queued = true;
      if (entry.bottoms > 0) return;
      entry.onBottom?.(false);
      entry.idleWaiters.splice(0).forEach((resolve) => resolve());
      if (entry.leaveWhenIdle) leaveChain(entry);
    },
  };
}

/** How long a timed-out entry keeps refusing late calls before it gives up ownership. */
export const EXPIRED_OWNER_GRACE_MS = 30_000;

/**
 * Marks the entry as out of time; it stays the owner of late calls until its
 * wrapper settles or the grace period ends. A wrapper that never settles must
 * not make an extension's own later calls look like the timed-out Run's.
 */
export function expireChainEntry(entry: ChainEntry) {
  entry.expired = true;
  entry.onBottom = undefined;
  setTimeout(() => { if (inChain === entry) inChain = null; }, EXPIRED_OWNER_GRACE_MS);
}

/** The wrapper's own work finished (or never will be waited for again). */
export function settleChainEntry(entry: ChainEntry) {
  entry.settled = true;
  if (entry.done && inChain === entry) inChain = null;
}

/** Resolves once no call of the entry is inside the app's own queue. */
export function chainIdle(entry: ChainEntry): Promise<void> {
  return entry.bottoms === 0 ? Promise.resolve() : new Promise((resolve) => entry.idleWaiters.push(resolve));
}

function leaveChain(entry: ChainEntry) {
  if (entry.done) return;
  // The next Run must not start while this one's queueing is still posting.
  if (entry.bottoms > 0) { entry.leaveWhenIdle = true; return; }
  entry.done = true;
  // A timed-out wrapper may still call through; it stays the owner (to refuse
  // that call) until the next Run enters or the wrapper settles.
  if (inChain === entry && !(entry.expired && !entry.settled)) inChain = null;
  waitingRuns.shift()?.();
}

let bridge: DomHostBridge | null = null;

// The app's websocket, which stock's api.socket is: packs ask whether it is open.
let socket: WebSocket | null = null;
export function setDomHostSocket(next: WebSocket | null) { socket = next; }
export function domHostSocket() { return socket; }

// Nodes the app just added, by location key, with the state they were added
// with. Stock builds an added node (constructor, onNodeCreated, graph.add)
// without configuring it from saved state; the host needs to know which nodes
// those are, and may load after the node was added, so the note lives here.
const addedNodes = new Map<string, string>();

interface AddedState { widgets_values?: unknown; properties?: unknown }

const addedState = (node: AddedState) => {
  try { return JSON.stringify([node.widgets_values ?? null, node.properties ?? null]); } catch { return ''; }
};

/** The app added this node itself; it has no desktop-saved state yet. */
export function noteNodeAdded(itemKey: string, node: AddedState) {
  addedNodes.set(itemKey, addedState(node));
}

/**
 * True once for a node noted as added, and only while it still holds what it
 * was added with: once the user has edited it, it is loaded like any other.
 */
export function takeAddedNode(itemKey: string, node: AddedState): boolean {
  const noted = addedNodes.get(itemKey);
  if (noted === undefined) return false;
  addedNodes.delete(itemKey);
  return noted === addedState(node);
}

export function registerDomHostBridge(next: DomHostBridge | null) {
  bridge = next;
}

function safely<T>(label: string, fn: () => T, fallback: T): T {
  try { return fn(); } catch (error) {
    console.error(`[mobile extension host] ${label} failed`, error);
    return fallback;
  }
}

/** Writes panel edits that are still debounced. Queue and save call this first. */
export function flushDomHosts() {
  if (bridge) safely('flush', () => bridge!.flush(), undefined);
}

/**
 * Before a prompt is built: frontend-only nodes push their values into the
 * graph (stock's applyToGraph). Throws what they throw, so the queue stops.
 */
export function applyDomHostVirtualNodes() {
  bridge?.applyVirtualNodes();
}

/**
 * Stock's app.queuePrompt calls every widget's beforeQueued before it builds a
 * prompt and afterQueued once the server took it. Throws what a hook throws,
 * so the Run stops.
 */
export function runDomHostQueueHook(name: 'beforeQueued' | 'afterQueued') {
  bridge?.runQueueHook?.(name);
}

/** The seeds the run resolved, keyed as the canonical workflow scopes them, for token replacement. */
export interface ResolvedPrompt { seedOverrides: Record<string, number> }

/** Stock's graphToPrompt: a widget's serializeValue stands in for its value in the prompt. */
export async function serializeDomHostPrompt(output: Record<string, unknown>, queued?: unknown, resolved?: ResolvedPrompt) {
  await bridge?.serializePrompt?.(output, queued, resolved);
}

export function dispatchDomHostMessage(type: string, data: unknown) {
  if (bridge) safely(`event ${type}`, () => bridge!.message(type, data), undefined);
}

export function dispatchDomHostBinary(type: string, data: unknown) {
  if (bridge) safely(`event ${type}`, () => bridge!.binary(type, data), undefined);
}

export function domHostNode(itemKey: string): LGraphNode | null {
  return bridge ? safely('lookup', () => bridge!.nodeFor(itemKey), null) : null;
}

export function touchDomHost(itemKey: string) {
  if (bridge) safely('touch', () => bridge!.touched(itemKey), undefined);
}

/**
 * Runs the app's Run through the app.queuePrompt wrappers extensions
 * installed, whose bottom calls queueWorkflow again. Null when there are
 * none (or this is that inner call): the caller queues as usual. A Run that
 * had to wait for another resolves null when `stillRoutable` no longer holds
 * or the wrappers are gone. A wrapper that throws rejects.
 */
export function queueThroughDomHost(count: number, front: boolean, args: RunArgs, stillRoutable?: () => boolean): Promise<boolean | null> | null {
  if (!bridge) return null;
  const enter = (): Promise<boolean> | null => {
    const entry: ChainEntry = { args, done: false, expired: false, bottoms: 0, reached: false, queued: false, settled: false, leaveWhenIdle: false, idleWaiters: [] };
    inChain = entry;
    let routed: Promise<boolean> | null = null;
    try {
      routed = bridge!.queueThrough(count, front);
    } catch (error) {
      console.error('[mobile extension host] queue failed', error);
    }
    // A chain that throws, declines or fails never reaches the inner Run, so
    // the entry must not wait for the next extension-initiated queue.
    if (!routed) { leaveChain(entry); return null; }
    const leave = () => leaveChain(entry);
    routed.then(leave, leave);
    return routed;
  };
  if ((!inChain || inChain.done) && waitingRuns.length === 0) return enter();
  return new Promise<boolean | null>((resolve, reject) => {
    waitingRuns.push(() => {
      if (stillRoutable && !stillRoutable()) { if (inChain?.done && !inChain.expired) inChain = null; resolve(null); waitingRuns.shift()?.(); return; }
      try {
        const routed = enter();
        if (routed) routed.then(resolve, reject); else resolve(null);
      } catch (error) { reject(error); }
    });
  });
}

/**
 * Offers a prompt about to be sent to extensions' graphToPrompt and
 * api.queuePrompt wrappers. Null when none are installed; otherwise the
 * response of the send their chain made, or null when it did not queue.
 */
export async function passPromptThroughDomHost(prompt: QueuedPrompt, number: number, send: SendQueuedPrompt) {
  if (!bridge) return null;
  return bridge.passPromptThrough(prompt, number, send);
}
