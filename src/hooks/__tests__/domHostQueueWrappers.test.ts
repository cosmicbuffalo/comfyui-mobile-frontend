/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';
import { registerDomHostBridge, takeRunArgs } from '@/domHost/bridge';
import { PREPARING_RUN_DELAY_MS, usePreparingRunsStore } from '../usePreparingRuns';
import { api, app, EXTENSION_WAIT_LIMIT_MS, passPromptThrough, queueThrough, setQueueHandlers } from '@/domHost/runtime/app';

/**
 * Run goes through the queue wrappers desktop extensions install
 * (app.queuePrompt, app.graphToPrompt, api.queuePrompt), as on desktop:
 * what reaches /api/prompt is what their chain sent.
 */

function pointer(nodeId: number): string {
  return makeLocationPointer({ type: 'node', nodeId, subgraphId: null });
}

function makeNode(id: number): WorkflowNode {
  return {
    id,
    itemKey: pointer(id),
    type: 'Any',
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
  };
}

const NODE_TYPES: NodeTypes = {
  Any: {
    input: { required: {}, optional: {} },
    input_order: { required: [], optional: [] },
    output: ['LATENT'],
    output_name: ['LATENT'],
    name: 'Any',
    display_name: 'Any',
    description: '',
    python_module: '',
    category: 'test',
  } as unknown as NodeTypes[string],
};

function loadWorkflow(nodes: WorkflowNode[]) {
  const itemKeyByPointer: Record<string, string> = {};
  const pointerByHierarchicalKey: Record<string, string> = {};
  for (const node of nodes) {
    itemKeyByPointer[pointer(node.id)] = pointer(node.id);
    pointerByHierarchicalKey[pointer(node.id)] = pointer(node.id);
  }
  useWorkflowStore.setState({
    workflow: {
      last_node_id: Math.max(0, ...nodes.map((n) => n.id)),
      last_link_id: 0,
      nodes,
      links: [],
      groups: [],
      config: {},
      version: 1,
    } as unknown as Workflow,
    nodeTypes: NODE_TYPES,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  });
}

const realSetTimeout = globalThis.setTimeout;
const originals = { appQueue: app.queuePrompt, graphToPrompt: app.graphToPrompt, apiQueue: api.queuePrompt };

function stubPrompt() {
  const bodies: any[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/prompt')) {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ prompt_id: `p${bodies.length}`, number: bodies.length }), { status: 200 });
    }
    if (url.includes('/api/queue')) return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }));
    return new Response('{}');
  }) as unknown as typeof fetch);
  return bodies;
}

beforeEach(() => {
  useWorkflowStore.setState({
    workflow: null, nodeTypes: null, hiddenItems: {}, collapsedItems: {}, mobileLayout: createEmptyMobileLayout(),
    itemKeyByPointer: {}, pointerByHierarchicalKey: {}, scopeStack: [{ type: 'root' }], sessions: [], activeSessionId: null,
    parkedSessions: {}, promptToSession: {}, isLoadingBySession: {},
  });
  useWorkflowErrorsStore.setState({ error: null, errorKind: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false });
  // What the controller registers.
  registerDomHostBridge({
    flush() {}, message() {}, binary() {}, nodeFor: () => null, touched() {},
    queueThrough, passPromptThrough, applyVirtualNodes() {},
  });
  setQueueHandlers({
    queue: (count, front) => {
      const { sessionId, isInfiniteReEnqueue, preparing } = takeRunArgs();
      return useWorkflowStore.getState().queueWorkflow(count, sessionId, isInfiniteReEnqueue ?? false, front, undefined, preparing ?? true);
    },
    graphToPrompt: async () => ({ output: {}, workflow: {} }),
  });
});

afterEach(() => {
  (app as any).queuePrompt = originals.appQueue;
  (app as any).graphToPrompt = originals.graphToPrompt;
  (api as any).queuePrompt = originals.apiQueue;
  registerDomHostBridge(null);
  setQueueHandlers(null);
  vi.unstubAllGlobals();
});

describe('Run through desktop extensions\' queue wrappers', () => {
  it('sends what the graphToPrompt and api.queuePrompt wrappers made of the prompt', async () => {
    loadWorkflow([makeNode(1)]);
    const bodies = stubPrompt();
    const graphToPrompt = app.graphToPrompt;
    (app as any).graphToPrompt = async (...args: unknown[]) => {
      const res = await (graphToPrompt as any)(...args);
      res.workflow.extra = { ...res.workflow.extra, VHS_MetadataImage: false };
      return res;
    };
    const queuePrompt = api.queuePrompt;
    (api as any).queuePrompt = async (number: number, data: any) => {
      data.workflow.widget_idx_map = { 1: {} };
      return queuePrompt.call(api, number, data);
    };
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(Object.keys(bodies[0].prompt)).toEqual(['1']);
    expect(bodies[0].extra_data.extra_pnginfo.workflow).toMatchObject({ widget_idx_map: { 1: {} }, extra: { VHS_MetadataImage: false } });
  });

  it('sends the queue number and options an api.queuePrompt wrapper passed on', async () => {
    loadWorkflow([makeNode(1)]);
    const bodies = stubPrompt();
    const queuePrompt = api.queuePrompt as any;
    (api as any).queuePrompt = async (_number: number, data: any) =>
      queuePrompt.call(api, -1, data, { partialExecutionTargets: ['1'], previewMethod: 'taesd' });
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].front).toBe(true);
    expect(bodies[0].partial_execution_targets).toEqual(['1']);
    expect(bodies[0].extra_data.preview_method).toBe('taesd');
    expect(bodies[0].extra_data.extra_pnginfo.workflow).toBeTruthy();
  });

  it('builds a direct api.queuePrompt body from the number and options, as stock does', async () => {
    const bodies = stubPrompt();
    await api.queuePrompt(5, { output: {}, workflow: {} }, { partialExecutionTargets: ['2'], previewMethod: 'default' });
    expect(bodies[0]).toMatchObject({ number: 5, partial_execution_targets: ['2'] });
    expect(bodies[0].extra_data.preview_method).toBeUndefined();
  });

  it('lets an app.queuePrompt wrapper run before and after the app\'s queue', async () => {
    loadWorkflow([makeNode(1)]);
    const bodies = stubPrompt();
    const seen: string[] = [];
    const queuePrompt = app.queuePrompt;
    (app as any).queuePrompt = async (number: number, batchCount: number) => {
      seen.push(`before:${bodies.length}`);
      const r = await (queuePrompt as any)(number, batchCount);
      seen.push(`after:${bodies.length}`);
      return r;
    };
    expect(await useWorkflowStore.getState().queueWorkflow(2)).toBe(true);
    expect(seen).toEqual(['before:0', 'after:2']);
  });

  it('sends a widget value an app.queuePrompt wrapper wrote while it awaited', async () => {
    const node = { ...makeNode(1), type: 'Texty', widgets_values: ['original'] };
    loadWorkflow([node]);
    useWorkflowStore.setState({
      nodeTypes: {
        ...NODE_TYPES,
        Texty: {
          ...NODE_TYPES.Any,
          name: 'Texty',
          input: { required: { text: ['STRING', {}] }, optional: {} },
          input_order: { required: ['text'], optional: [] },
        } as unknown as NodeTypes[string],
      },
    });
    const bodies = stubPrompt();
    // The host's flush: what an extension wrote into its widget lands in the workflow.
    let hostValue = 'original';
    registerDomHostBridge({
      flush() {
        const { workflow } = useWorkflowStore.getState();
        if (!workflow) return;
        useWorkflowStore.setState({ workflow: { ...workflow, nodes: workflow.nodes.map((n) => ({ ...n, widgets_values: [hostValue] })) } });
      },
      message() {}, binary() {}, nodeFor: () => null, touched() {},
      queueThrough, passPromptThrough, applyVirtualNodes() {},
    });
    const queuePrompt = app.queuePrompt;
    (app as any).queuePrompt = async (number: number, batchCount: number) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      hostValue = 'optimized';
      return (queuePrompt as any)(number, batchCount);
    };
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].prompt['1'].inputs.text).toBe('optimized');
    expect(bodies[0].extra_data.extra_pnginfo.workflow.nodes[0].widgets_values).toEqual(['optimized']);
  });

  it('tells packs promptQueued once the batch is queued, with how many went in', async () => {
    loadWorkflow([makeNode(1)]);
    stubPrompt();
    const message = vi.fn();
    registerDomHostBridge({
      flush() {}, message, binary() {}, nodeFor: () => null, touched() {},
      queueThrough, passPromptThrough, applyVirtualNodes() {},
    });
    expect(await useWorkflowStore.getState().queueWorkflow(2)).toBe(true);
    expect(message.mock.calls.filter(([type]) => type === 'promptQueued')).toEqual([['promptQueued', { number: 0, batchCount: 2 }]]);
  });

  it('queues nothing when a wrapper declines', async () => {
    loadWorkflow([makeNode(1)]);
    const bodies = stubPrompt();
    (app as any).queuePrompt = async () => false;
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(false);
    expect(bodies).toHaveLength(0);
  });

  it('keeps the owning tab for overlapping wrapped runs', async () => {
    loadWorkflow([makeNode(1)]);
    useWorkflowStore.setState({ activeSessionId: 'a' });
    const firstTab = useWorkflowStore.getState() as never;
    const bodies = stubPrompt();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queuePrompt = app.queuePrompt;
    app.queuePrompt = async (...args: Parameters<typeof queuePrompt>) => {
      await gate;
      return queuePrompt(...args);
    };

    const first = useWorkflowStore.getState().queueWorkflow(1);
    loadWorkflow([makeNode(2)]);
    useWorkflowStore.setState({ activeSessionId: 'b', parkedSessions: { a: firstTab } });
    const second = useWorkflowStore.getState().queueWorkflow(1);
    release();

    expect(await Promise.all([first, second])).toEqual([true, true]);
    // The second Run waits for the first to leave the wrappers.
    expect(bodies.map(({ prompt }) => Object.keys(prompt))).toEqual([['1'], ['2']]);
  });

  describe('arguments of the Run inside the wrapper chain', () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    /** Settles held wrapper calls, newest first, until the Runs have finished. */
    async function settle(pending: Array<() => void>, ...runs: Array<Promise<unknown>>) {
      let finished = false;
      void Promise.allSettled(runs).then(() => { finished = true; });
      for (let i = 0; i < 400 && !finished; i += 1) { await tick(); pending.pop()?.(); }
    }
    /** Wrapper that holds every invocation until the test settles it. */
    function holdEveryInvocation() {
      const pending: Array<() => void> = [];
      const queuePrompt = app.queuePrompt;
      (app as any).queuePrompt = async (number: number, batchCount: number) => {
        await new Promise<void>((resolve) => pending.push(resolve));
        return (queuePrompt as any)(number, batchCount);
      };
      return pending;
    }
    function twoTabs() {
      loadWorkflow([makeNode(1)]);
      useWorkflowStore.setState({ activeSessionId: 'a' });
      return useWorkflowStore.getState() as never;
    }
    const switchToSecondTab = (firstTab: never) => {
      loadWorkflow([makeNode(2)]);
      useWorkflowStore.setState({ activeSessionId: 'b', parkedSessions: { a: firstTab } });
    };

    it('gives each overlapping Run from two tabs its own payload, whichever wrapper call resumes first', async () => {
      const firstTab = twoTabs();
      const bodies = stubPrompt();
      const pending = holdEveryInvocation();
      const first = useWorkflowStore.getState().queueWorkflow(1);
      switchToSecondTab(firstTab);
      const second = useWorkflowStore.getState().queueWorkflow(2);
      // Newest first: the later Run must not be able to overtake the earlier one's arguments.
      await settle(pending, first, second);
      expect(await Promise.all([first, second])).toEqual([true, true]);
      expect(bodies.map(({ prompt }) => Object.keys(prompt))).toEqual([['1'], ['2'], ['2']]);
    });

    it('does not route a waiting Run once its tab is no longer on screen', async () => {
      const firstTab = twoTabs();
      const bodies = stubPrompt();
      const pending = holdEveryInvocation();
      const first = useWorkflowStore.getState().queueWorkflow(1);
      switchToSecondTab(firstTab);
      const second = useWorkflowStore.getState().queueWorkflow(1);
      // The tab of the waiting Run goes off screen while it waits.
      useWorkflowStore.setState({ activeSessionId: 'c' });
      await settle(pending, first, second);
      await Promise.all([first, second]);
      expect(pending).toHaveLength(0);
      expect(bodies.length).toBeGreaterThanOrEqual(1);
    });

    it('gives every call of one wrapper invocation the Run\'s arguments, and a call after it left the chain none', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      const queuePrompt = app.queuePrompt;
      let callsThrough = 0;
      (app as any).queuePrompt = async (number: number, batchCount: number) => {
        callsThrough += 1;
        const r = await (queuePrompt as any)(number, batchCount);
        // A wrapper that queues once per row: the second call is still this Run's.
        await (queuePrompt as any)(0, 1);
        return r;
      };
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
      expect(callsThrough).toBe(1);
      expect(bodies).toHaveLength(2);
      // The Run has left the chain: a later call is an extension's own.
      expect(takeRunArgs()).toEqual({});
    });

    it('treats a bottom call with no Run in the chain as an extension\'s own queue', () => {
      expect(takeRunArgs()).toEqual({});
    });

    it('fails the Run without a POST when a wrapper throws synchronously', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      (app as any).queuePrompt = () => { throw new Error('wrapper broke'); };
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(false);
      expect(bodies).toHaveLength(0);
      expect(useWorkflowErrorsStore.getState().error).toBe('An extension failed while preparing the workflow.');
      // Nothing waits behind the failed Run.
      app.queuePrompt = originals.appQueue;
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    });

    it('puts an async wrapper rejection after a tab switch on the owner tab', async () => {
      const firstTab = twoTabs();
      stubPrompt();
      let fail!: () => void;
      const gate = new Promise<void>((resolve) => { fail = resolve; });
      (app as any).queuePrompt = async () => { await gate; throw new Error('late failure'); };
      const run = useWorkflowStore.getState().queueWorkflow(1, 'a');
      switchToSecondTab(firstTab);
      fail();
      expect(await run).toBe(false);
      const errors = useWorkflowErrorsStore.getState();
      expect(errors.error).toBeNull();
      expect(errors.sessionErrors.a).toBe('An extension failed while preparing the workflow.');
    });

    it('releases the chain when a wrapper never settles', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        loadWorkflow([makeNode(1)]);
        const bodies = stubPrompt();
        (app as any).queuePrompt = () => new Promise(() => {});
        const stuck = useWorkflowStore.getState().queueWorkflow(1);
        const behind = useWorkflowStore.getState().queueWorkflow(1);
        await vi.advanceTimersByTimeAsync(EXTENSION_WAIT_LIMIT_MS + 1);
        expect(await stuck).toBe(false);
        expect(useWorkflowErrorsStore.getState().error).toBe('An extension failed while preparing the workflow.');
        // The Run that waited its turn goes through the same wrapper and is released by its own limit.
        await vi.advanceTimersByTimeAsync(EXTENSION_WAIT_LIMIT_MS + 1);
        expect(await behind).toBe(false);
        expect(bodies).toHaveLength(0);
        vi.useRealTimers();
        app.queuePrompt = originals.appQueue;
        expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
      } finally { vi.useRealTimers(); }
    });
  });

  it('uses the active tab for an extension queue after an async decline', async () => {
    loadWorkflow([makeNode(1)]);
    useWorkflowStore.setState({ activeSessionId: 'a' });
    const firstTab = useWorkflowStore.getState() as never;
    const bodies = stubPrompt();
    let decline!: () => void;
    const gate = new Promise<void>((resolve) => { decline = resolve; });
    app.queuePrompt = async () => { await gate; return false; };
    const run = useWorkflowStore.getState().queueWorkflow(1, 'a');
    loadWorkflow([makeNode(2)]);
    useWorkflowStore.setState({ activeSessionId: 'b', parkedSessions: { a: firstTab } });
    decline();
    expect(await run).toBe(false);

    app.queuePrompt = originals.appQueue;
    expect(await app.queuePrompt()).toBe(true);
    expect(bodies.map(({ prompt }) => Object.keys(prompt))).toEqual([['2']]);
  });

  it('returns the inner queue failure through a wrapper', async () => {
    loadWorkflow([makeNode(1)]);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).includes('/api/prompt')
      ? new Response('{}', { status: 400 })
      : new Response('{"queue_running":[],"queue_pending":[]}')));
    const queuePrompt = app.queuePrompt;
    app.queuePrompt = (...args: Parameters<typeof queuePrompt>) => queuePrompt(...args);
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(false);
  });

  describe('placeholder while a wrapper holds the run', () => {
    const preparing = () => usePreparingRunsStore.getState().ids.length;
    const pastDelay = () => new Promise((resolve) => setTimeout(resolve, PREPARING_RUN_DELAY_MS + 50));
    function holdWrapper() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const queuePrompt = app.queuePrompt;
      (app as any).queuePrompt = async (number: number, batchCount: number) => {
        await gate;
        return (queuePrompt as any)(number, batchCount);
      };
      return release;
    }

    afterEach(() => usePreparingRunsStore.setState({ ids: [] }));

    it('shows one while the wrapper waits and removes it once the prompt is sent', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      const release = holdWrapper();
      const run = useWorkflowStore.getState().queueWorkflow(1);
      expect(preparing()).toBe(0);
      await pastDelay();
      expect(preparing()).toBe(1);
      release();
      expect(await run).toBe(true);
      expect(bodies).toHaveLength(1);
      expect(preparing()).toBe(0);
    });

    it('removes it when the wrapper declines', async () => {
      loadWorkflow([makeNode(1)]);
      stubPrompt();
      let decline!: () => void;
      const gate = new Promise<void>((resolve) => { decline = resolve; });
      (app as any).queuePrompt = async () => { await gate; return false; };
      const run = useWorkflowStore.getState().queueWorkflow(1);
      await pastDelay();
      expect(preparing()).toBe(1);
      decline();
      expect(await run).toBe(false);
      expect(preparing()).toBe(0);
    });

    it('reports a wrapper failure and removes the placeholder', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      let fail!: () => void;
      const gate = new Promise<void>((resolve) => { fail = resolve; });
      (app as any).queuePrompt = async () => { await gate; throw new Error('optimizer failed'); };
      const run = useWorkflowStore.getState().queueWorkflow(1).catch((error: Error) => error.message);
      await pastDelay();
      expect(preparing()).toBe(1);
      fail();
      expect(await run).toBe(false);
      expect(useWorkflowErrorsStore.getState().error).toBe('An extension failed while preparing the workflow.');
      expect(bodies).toHaveLength(0);
      expect(preparing()).toBe(0);
    });

    it('shows none for a wrapper that returns quickly or for no wrapper', async () => {
      loadWorkflow([makeNode(1)]);
      stubPrompt();
      const seen: number[] = [];
      const unsubscribe = usePreparingRunsStore.subscribe((s) => seen.push(s.ids.length));
      const queuePrompt = app.queuePrompt;
      (app as any).queuePrompt = async (number: number, batchCount: number) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return (queuePrompt as any)(number, batchCount);
      };
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
      (app as any).queuePrompt = queuePrompt;
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
      unsubscribe();
      expect(seen).toEqual([]);
    });

    it('gives one run one placeholder when a graphToPrompt wrapper is slow inside a slow app.queuePrompt wrapper', async () => {
      loadWorkflow([makeNode(1)]);
      stubPrompt();
      const queuePrompt = app.queuePrompt;
      (app as any).queuePrompt = async (number: number, batchCount: number) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return (queuePrompt as any)(number, batchCount);
      };
      const graphToPrompt = app.graphToPrompt;
      (app as any).graphToPrompt = async (...args: unknown[]) => {
        await pastDelay();
        return (graphToPrompt as any)(...args);
      };
      const peak: number[] = [];
      const unsubscribe = usePreparingRunsStore.subscribe((s) => peak.push(s.ids.length));
      const run = useWorkflowStore.getState().queueWorkflow(1);
      await pastDelay();
      await pastDelay();
      expect(await run).toBe(true);
      unsubscribe();
      expect(Math.max(...peak)).toBe(1);
    });

    it('gives overlapping runs a placeholder each, removed as each send resolves', async () => {
      loadWorkflow([makeNode(1)]);
      stubPrompt();
      const queuePrompt = app.queuePrompt;
      const gates: Array<() => void> = [];
      (app as any).queuePrompt = async (number: number, batchCount: number) => {
        await new Promise<void>((resolve) => gates.push(resolve));
        return (queuePrompt as any)(number, batchCount);
      };
      const first = useWorkflowStore.getState().queueWorkflow(1);
      const second = useWorkflowStore.getState().queueWorkflow(1);
      await pastDelay();
      const [a, b] = usePreparingRunsStore.getState().ids;
      expect(a).toBeLessThan(b);
      gates[0]();
      await first;
      expect(usePreparingRunsStore.getState().ids).toEqual([b]);
      // The second Run enters the wrappers once the first has left them.
      await vi.waitFor(() => expect(gates).toHaveLength(2));
      gates[1]();
      await second;
      expect(preparing()).toBe(0);
    });
  });
  describe('time limit and ownership of calls at the bottom of the chain', () => {
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    /** /api/prompt answers after `delayMs`; every request is recorded when it starts and when it ends. */
    function slowPrompt(delayMs: number) {
      const started: string[][] = [];
      const finished: string[][] = [];
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/prompt')) {
          const keys = Object.keys(JSON.parse(String(init?.body)).prompt);
          started.push(keys);
          await sleep(delayMs);
          finished.push(keys);
          return new Response(JSON.stringify({ prompt_id: `p${started.length}`, number: started.length }), { status: 200 });
        }
        if (String(input).includes('/api/queue')) return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }));
        return new Response('{}');
      }) as unknown as typeof fetch);
      return { started, finished };
    }
    const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    /**
     * Moves fake time on in steps. The Run yields to a real animation frame before
     * each prompt, so every step also lets a little real time pass.
     */
    async function advance(ms: number, until: () => boolean = () => false) {
      for (let done = 0; done < ms && !until(); done += 5_000) {
        await vi.advanceTimersByTimeAsync(Math.min(5_000, ms - done));
        await new Promise<void>((resolve) => realSetTimeout(resolve, 25));
      }
    }

    it('does not count the app\'s own queueing at the bottom against the wrapper', async () => {
      fakeTimers();
      try {
        loadWorkflow([makeNode(1)]);
        const posts = slowPrompt(50_000);
        const queuePrompt = app.queuePrompt;
        app.queuePrompt = (...args: Parameters<typeof queuePrompt>) => queuePrompt(...args);
        let result: boolean | undefined;
        void useWorkflowStore.getState().queueWorkflow(3).then((r) => { result = r; });
        await advance(400_000, () => result !== undefined);
        expect(result).toBe(true);
        expect(posts.finished).toHaveLength(3);
        expect(useWorkflowErrorsStore.getState().error).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it('counts a slow wrapper\'s wait and the queueing after it separately', async () => {
      fakeTimers();
      try {
        loadWorkflow([makeNode(1)]);
        const posts = slowPrompt(100_000);
        const queuePrompt = app.queuePrompt;
        app.queuePrompt = async (...args: Parameters<typeof queuePrompt>) => { await sleep(100_000); return queuePrompt(...args); };
        let result: boolean | undefined;
        void useWorkflowStore.getState().queueWorkflow(1).then((r) => { result = r; });
        await advance(400_000, () => result !== undefined);
        expect(result).toBe(true);
        expect(posts.finished).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });

    it('lets an extension\'s own call queue again after a wrapper that never settles has timed out', async () => {
      fakeTimers();
      try {
        loadWorkflow([makeNode(1)]);
        const posts = slowPrompt(10);
        const queuePrompt = app.queuePrompt;
        let calls = 0;
        // Hangs for good on its first call only.
        app.queuePrompt = async (...args: Parameters<typeof queuePrompt>) => {
          calls += 1;
          if (calls === 1) await new Promise<void>(() => {});
          return queuePrompt(...args);
        };
        let result: boolean | undefined;
        void useWorkflowStore.getState().queueWorkflow(1).then((r) => { result = r; });
        await advance(EXTENSION_WAIT_LIMIT_MS + 1_000);
        expect(result).toBe(false);
        // Inside the grace period the timed-out Run still owns late calls.
        expect(await app.queuePrompt(0, 1)).toBe(false);
        expect(posts.started).toHaveLength(0);
        await advance(31_000);
        let own: boolean | undefined;
        void app.queuePrompt(0, 1).then((r: boolean) => { own = r; });
        await advance(60_000, () => own !== undefined);
        expect(own).toBe(true);
        expect(posts.started).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });

    it('queues nothing when a wrapper that already timed out finally calls through', async () => {
      fakeTimers();
      try {
        loadWorkflow([makeNode(1)]);
        const posts = slowPrompt(10);
        const queuePrompt = app.queuePrompt;
        app.queuePrompt = async (...args: Parameters<typeof queuePrompt>) => { await sleep(EXTENSION_WAIT_LIMIT_MS + 10_000); return queuePrompt(...args); };
        let result: boolean | undefined;
        void useWorkflowStore.getState().queueWorkflow(1).then((r) => { result = r; });
        await advance(EXTENSION_WAIT_LIMIT_MS + 1_000);
        expect(result).toBe(false);
        expect(useWorkflowErrorsStore.getState().error).toBe('An extension failed while preparing the workflow.');
        await advance(20_000);
        expect(posts.started).toHaveLength(0);
        // Once the wrapper has settled, an extension's own call queues again.
        app.queuePrompt = originals.appQueue;
        let own: boolean | undefined;
        void app.queuePrompt().then((r: boolean) => { own = r; });
        await advance(60_000, () => own !== undefined);
        expect(own).toBe(true);
        expect(posts.started).toHaveLength(1);
      } finally { vi.useRealTimers(); }
    });

    it('keeps the next waiting Run out of the chain while the first is still queueing', async () => {
      loadWorkflow([makeNode(1)]);
      const posts = slowPrompt(40);
      const queuePrompt = app.queuePrompt;
      let calls = 0;
      // Returns before the app's queue is done, as a wrapper that does not await its call-through does.
      app.queuePrompt = (...args: Parameters<typeof queuePrompt>) => { calls += 1; void queuePrompt(...args); return Promise.resolve(); };
      const first = useWorkflowStore.getState().queueWorkflow(2);
      const second = useWorkflowStore.getState().queueWorkflow(1);
      expect(await Promise.all([first, second])).toEqual([true, true]);
      expect(calls).toBe(2);
      // The second Run's post starts only after both of the first's.
      expect(posts.started).toHaveLength(3);
      expect(posts.finished).toHaveLength(3);
    });

    it('sends every call of one wrapper invocation for the tab that asked, after a tab switch', async () => {
      const firstTab = twoTabsForBottom();
      const bodies = stubPrompt();
      const queuePrompt = app.queuePrompt;
      let proceed!: () => void;
      const gate = new Promise<void>((resolve) => { proceed = resolve; });
      app.queuePrompt = async (...args: Parameters<typeof queuePrompt>) => {
        await queuePrompt(...args);
        await gate;
        await queuePrompt(...args);
        return true;
      };
      const run = useWorkflowStore.getState().queueWorkflow(1, 'a');
      await vi.waitFor(() => expect(bodies).toHaveLength(1));
      loadWorkflow([makeNode(2)]);
      useWorkflowStore.setState({ activeSessionId: 'b', parkedSessions: { a: firstTab } });
      proceed();
      expect(await run).toBe(true);
      expect(bodies.map(({ prompt }) => Object.keys(prompt))).toEqual([['1'], ['1']]);
    });

    it('reports a wrapper that returns without calling through as nothing queued, without an error', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      (app as any).queuePrompt = async () => undefined;
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(false);
      (app as any).queuePrompt = async () => true;
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(false);
      expect(bodies).toHaveLength(0);
      expect(useWorkflowErrorsStore.getState().error).toBeNull();
      app.queuePrompt = originals.appQueue;
      expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    });

    it('reports a Run whose every member an api.queuePrompt wrapper declined as nothing queued', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      (api as any).queuePrompt = async () => undefined;
      expect(await useWorkflowStore.getState().queueWorkflow(2)).toBe(false);
      expect(bodies).toHaveLength(0);
    });

    it('still reports success when an api.queuePrompt wrapper declines only some members', async () => {
      loadWorkflow([makeNode(1)]);
      const bodies = stubPrompt();
      const queuePrompt = originals.apiQueue;
      let n = 0;
      (api as any).queuePrompt = async (number: number, data: any) => (n++ === 0 ? undefined : queuePrompt.call(api, number, data));
      expect(await useWorkflowStore.getState().queueWorkflow(2)).toBe(true);
      expect(bodies).toHaveLength(1);
    });

    function twoTabsForBottom() {
      loadWorkflow([makeNode(1)]);
      useWorkflowStore.setState({ activeSessionId: 'a' });
      return useWorkflowStore.getState() as never;
    }
  });
});
