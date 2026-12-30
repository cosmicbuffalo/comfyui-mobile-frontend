import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore, isWorkflowModified, MAX_WORKFLOW_SESSIONS, reconcileRehydratedSessions } from '../useWorkflow';
import { useWorkflowUndoStore } from '../useWorkflowUndo';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { expandWorkflowSubgraphs } from '@/utils/expandWorkflowSubgraphs';
import { registerWebcam } from '@/utils/webcamCapture';
import { usePinnedWidgetStore } from '../usePinnedWidget';
import { useWorkflowLineageStore } from '../useWorkflowLineage';
import { useSeedStore } from '../useSeed';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';
import { useQueueStore } from '../useQueue';
import { useLinkJumpStore } from '../useLinkJump';
import { useConnectionOverflowStore } from '../useConnectionOverflow';

const anyNodeTypes: NodeTypes = {
  Any: {
    input: { required: {} },
    output: [],
    output_name: [],
    name: 'Any',
    display_name: 'Any',
    description: '',
    python_module: '',
    category: 'test',
  },
};

const oasisNodeTypes: NodeTypes = {
  ...anyNodeTypes,
  VideoOasisPreview: {
    input: { required: {}, optional: { video_oasis_ui: ['STRING', { default: '{}' }] } },
    output: [],
    output_name: [],
    name: 'VideoOasisPreview',
    display_name: 'Video Oasis Preview',
    description: '',
    python_module: 'ComfyUI-Image-Oasis.video_oasis.preview_node',
    category: 'video',
  },
};

function rootKey(nodeId: number): string {
  return makeLocationPointer({ type: 'node', nodeId, subgraphId: null });
}

function makeNode(id: number, overrides?: Partial<WorkflowNode>): WorkflowNode {
  return {
    id,
    itemKey: rootKey(id),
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
    ...overrides,
  };
}

function makeWorkflow(nodes: WorkflowNode[]): Workflow {
  return {
    last_node_id: Math.max(0, ...nodes.map((n) => n.id)),
    last_link_id: 0,
    nodes,
    links: [],
    groups: [],
    config: {},
    version: 1,
  };
}

const queueNodeTypes: NodeTypes = {
  ...anyNodeTypes,
  Any: { ...anyNodeTypes.Any, input: { required: { amount: ['INT', { default: 5 }] } } },
  VHS_VideoCombine: { ...anyNodeTypes.Any, name: 'VHS_VideoCombine' },
  WebcamCapture: { ...anyNodeTypes.Any, name: 'WebcamCapture', input: { required: { image: ['STRING', {}] } } },
};

function recordPrompts(settings: () => Response | Promise<Response> = () => new Response('{}')) {
  const prompts: Record<string, { inputs: Record<string, unknown> }>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/settings') return settings();
    if (url === '/api/prompt') {
      prompts.push(JSON.parse(String(init?.body)).prompt);
      return new Response(JSON.stringify({ prompt_id: `p${prompts.length}`, number: prompts.length }));
    }
    if (url === '/api/queue') return new Response('{"queue_running":[],"queue_pending":[]}');
    return new Response('{}');
  }));
  return prompts;
}

function legacyPromotion(value: number): Workflow {
  const subgraphType = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const workflow = makeWorkflow([makeNode(100, {
    type: subgraphType, properties: { proxyWidgets: [['5', 'amount']] }, widgets_values: [value],
  })]);
  workflow.definitions = { subgraphs: [{
    id: subgraphType, name: 'Example', inputs: [], outputs: [], groups: [], links: [],
    nodes: [makeNode(5, { widgets_values: [8] })],
  }] };
  return workflow;
}

beforeEach(() => {
  useWorkflowStore.setState({
    workflow: null,
    originalWorkflow: null,
    nodeTypes: null,
    hiddenItems: {},
    collapsedItems: {},
    connectionHighlightModes: {},
    mobileLayout: createEmptyMobileLayout(),
    itemKeyByPointer: {},
    pointerByHierarchicalKey: {},
    scopeStack: [{ type: 'root' }],
    workflowPanelScrollTops: {},
    currentFilename: null,
    currentWorkflowKey: null,
    savedWorkflowStates: {},
    nodeOutputs: {},
    nodeTextOutputs: {},
    promptOutputs: {},
    runCount: 1,
    infiniteLoop: false,
    infiniteLoopAwaitingRun: false,
    sessions: [],
    activeSessionId: null,
    parkedSessions: {},
    infiniteLoopSessionId: null,
    promptToSession: {},
    isLoadingBySession: {},
    lastPromptSignatureBySession: {},
    closeForNewWorkflowRequest: null,
    consumedHiddenInput: false,
  });
  useSeedStore.setState({ seedModes: {}, seedLastValues: {} });
  useWorkflowErrorsStore.setState({
    error: null,
    nodeErrors: {},
    errorCycleIndex: 0,
    errorsDismissed: false,
    sessionErrors: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('preparing a session to queue', () => {
  const store = useWorkflowStore.getState;

  it('queues the clicked tab when node definitions arrive after a tab switch', async () => {
    store().loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const first = store().activeSessionId!;
    store().loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const second = store().activeSessionId!;
    store().switchToSession(first);
    const prompts = recordPrompts();

    const run = store().queueWorkflow(1);
    store().switchToSession(second);
    store().setNodeTypes(anyNodeTypes);

    expect(await run).toBe(true);
    expect(prompts.map(Object.keys)).toEqual([['1']]);
  });

  it('keeps a widget edit made while reading queue settings', async () => {
    store().setNodeTypes(queueNodeTypes);
    store().loadWorkflow(makeWorkflow([makeNode(1, { widgets_values: [5] })]), 'example.json');
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    const settings = vi.fn(() => pending);
    const prompts = recordPrompts(settings);

    const run = store().queueWorkflow(1);
    await vi.waitFor(() => expect(settings).toHaveBeenCalled());
    store().updateNodeWidget(store().workflow!.nodes[0].itemKey!, 0, 77, 'amount');
    release(new Response('{}'));

    expect(await run).toBe(true);
    expect(store().workflow!.nodes[0].widgets_values).toEqual([77]);
    expect(prompts[0]['1'].inputs.amount).toBe(77);
  });

  it('keeps a live edit and the captured frame when a webcam holds the run', async () => {
    store().setNodeTypes(queueNodeTypes);
    store().loadWorkflow(makeWorkflow([
      makeNode(1, { widgets_values: [5] }),
      makeNode(2, { type: 'WebcamCapture', widgets_values: ['previous.png'] }),
    ]), 'example.json');
    let release!: (path: string) => void;
    const pending = new Promise<string>((resolve) => { release = resolve; });
    const capture = vi.fn(() => pending);
    const unregister = registerWebcam(store().workflow!.nodes[1].itemKey!, capture, store().activeSessionId);
    const prompts = recordPrompts();

    try {
      const run = store().queueWorkflow(1);
      await vi.waitFor(() => expect(capture).toHaveBeenCalled());
      store().updateNodeWidget(store().workflow!.nodes[0].itemKey!, 0, 77, 'amount');
      release('new-frame.png');

      expect(await run).toBe(true);
      expect(store().workflow!.nodes.map((node) => node.widgets_values)).toEqual([[77], ['new-frame.png']]);
      expect(prompts[0]['2'].inputs.image).toBe('new-frame.png');
    } finally {
      unregister();
    }
  });

  it('migrates and queues legacy promoted values in active and parked tabs when definitions arrive', async () => {
    store().loadWorkflow(legacyPromotion(31), 'a.json');
    const parked = store().activeSessionId!;
    store().loadWorkflow(legacyPromotion(42), 'b.json');
    const active = store().activeSessionId!;
    const prompts = recordPrompts();
    // Two loads in one millisecond share a load time, so the second reads as an edit of the first.
    useWorkflowUndoStore.setState({ histories: {} });

    store().setNodeTypes(queueNodeTypes);
    expect(await store().queueWorkflow(1, parked)).toBe(true);
    expect(await store().queueWorkflow(1, active)).toBe(true);
    expect(prompts.map((prompt) => prompt['100:5'].inputs.amount)).toEqual([31, 42]);
    for (const tab of [store(), store().parkedSessions[parked]]) {
      expect(tab.workflow!.nodes[0].properties?.proxyWidgets).toBeUndefined();
      expect(isWorkflowModified(tab.workflow, tab.originalWorkflow)).toBe(false);
    }
    expect(useWorkflowUndoStore.getState().histories[active]?.undo ?? []).toHaveLength(0);
    expect(useWorkflowUndoStore.getState().histories[parked]?.undo ?? []).toHaveLength(0);
  });

  it('uses node definitions for legacy promoted values when building a prompt directly', () => {
    const workflow = legacyPromotion(31);
    expect((buildPromptFromWorkflow(workflow, queueNodeTypes)['100:5'] as { inputs: Record<string, unknown> }).inputs.amount).toBe(31);
    expect(expandWorkflowSubgraphs(workflow, queueNodeTypes).workflow.nodes[0].widgets_values).toEqual([31]);
  });
});

describe('multi-workflow sessions', () => {
  const rows = (count: number) => {
    const node = makeNode(2, { widgets_values: [1, 'a'] });
    Object.assign(node, { widgets_values_named: { rows: count, 'rows.0.text': 'a' } });
    return makeWorkflow([node]);
  };
  const rowTypes: NodeTypes = {
    Any: { ...anyNodeTypes.Any, input: { required: {
      rows: ['COMFY_DYNAMICGROUP_V3', { min: 1, max: 4, template: { required: { text: ['STRING', { default: 'b' }] } } }],
    } } },
  };

  it('restores a named count above the edit maximum with defaults for missing rows', () => {
    const store = useWorkflowStore.getState;
    store().setNodeTypes(rowTypes);
    store().loadWorkflow(rows(10), 'rows.json');
    expect(store().workflow!.nodes[0].widgets_values).toEqual([10, 'a', ...Array(9).fill('b')]);
  });

  it.each([rows(257), { ...makeWorkflow([]), links: [null] }])('leaves the previous tab intact on a failed load %#', file => {
    const store = useWorkflowStore.getState;
    store().setNodeTypes(rowTypes);
    store().loadWorkflow(makeWorkflow([makeNode(1)]), 'first.json');
    useWorkflowErrorsStore.getState().setNodeErrors({ '1': [{ type: 'test', message: 'missing', details: '' }] }, true);
    useWorkflowErrorsStore.getState().setError('run failed');
    useSeedStore.getState().setSeedModes({ 1: 'increment' });
    usePinnedWidgetStore.getState().setPinnedWidget({
      nodeId: 1, widgetIndex: 0, widgetName: 'rows', widgetType: 'INT',
    }, store().currentWorkflowKey);
    const previous = store();
    const errors = useWorkflowErrorsStore.getState();
    const pins = usePinnedWidgetStore.getState();
    const seeds = useSeedStore.getState();

    expect(store().loadWorkflow(file as Workflow, 'bad.json', { fresh: true })).toBe(false);
    expect(store()).toBe(previous);
    expect(usePinnedWidgetStore.getState()).toBe(pins);
    expect(useSeedStore.getState()).toBe(seeds);
    expect(useWorkflowErrorsStore.getState()).toEqual({
      ...errors, error: expect.stringContaining('bad.json'), errorKind: 'workflow-load',
    });
  });

  it('keeps undo history when a replacement fails after publishing the workflow', () => {
    const store = useWorkflowStore.getState;
    store().setNodeTypes(queueNodeTypes);
    store().loadWorkflow(makeWorkflow([makeNode(1, { widgets_values: [5] })]), 'first.json');
    useWorkflowStore.setState({ workflowLoadedAt: 1 });
    store().updateNodeWidget(store().workflow!.nodes[0].itemKey!, 0, 7, 'amount');
    const previous = store();
    const pins = usePinnedWidgetStore.getState();
    const seeds = useSeedStore.getState();
    const histories = useWorkflowUndoStore.getState().histories;
    expect(histories[previous.activeSessionId!].undo).toHaveLength(1);
    const resolve = vi.spyOn(useWorkflowLineageStore.getState(), 'resolveLineage')
      .mockImplementationOnce(() => { throw new Error('failed'); });
    try {
      store().loadWorkflow(makeWorkflow([makeNode(2)]), 'bad.json', { replaceActive: true });
    } finally {
      resolve.mockRestore();
    }
    expect(store()).toBe(previous);
    expect(usePinnedWidgetStore.getState()).toBe(pins);
    expect(useSeedStore.getState()).toBe(seeds);
    expect(useWorkflowUndoStore.getState().histories).toBe(histories);
  });

  it('restores loaded-tab scope and scroll state but resets every fresh load', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    const subgraphScope = [
      { type: 'root' as const },
      {
        type: 'subgraph' as const,
        id: 'shared-type',
        placeholderNodeId: 10,
      },
    ];
    useWorkflowStore.setState({
      scopeStack: subgraphScope,
      workflowPanelScrollTops: {
        root: 120,
        'subgraph:shared-type': 480,
      },
    });

    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    let state = useWorkflowStore.getState();
    expect(state.scopeStack).toEqual([{ type: 'root' }]);
    expect(state.workflowPanelScrollTops).toEqual({});
    expect(state.parkedSessions[firstId].scopeStack).toEqual(subgraphScope);
    expect(state.parkedSessions[firstId].workflowPanelScrollTops).toEqual({
      root: 120,
      'subgraph:shared-type': 480,
    });

    state.switchToSession(firstId);
    state = useWorkflowStore.getState();
    expect(state.scopeStack).toEqual(subgraphScope);
    expect(state.workflowPanelScrollTops).toEqual({
      root: 120,
      'subgraph:shared-type': 480,
    });

    const persisted = useWorkflowStore.persist.getOptions().partialize!(
      state,
    ) as {
      scopeStack: typeof subgraphScope;
      workflowPanelScrollTops: Record<string, number>;
    };
    expect(persisted.scopeStack).toEqual(subgraphScope);
    expect(persisted.workflowPanelScrollTops).toEqual({
      root: 120,
      'subgraph:shared-type': 480,
    });

    state.loadWorkflow(makeWorkflow([makeNode(3)]), 'replacement.json', {
      replaceActive: true,
    });
    state = useWorkflowStore.getState();
    expect(state.activeSessionId).toBe(firstId);
    expect(state.scopeStack).toEqual([{ type: 'root' }]);
    expect(state.workflowPanelScrollTops).toEqual({});
  });

  it('opening a second workflow creates a second tab and parks the first', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId;
    expect(firstId).not.toBeNull();
    expect(useWorkflowStore.getState().sessions).toHaveLength(1);

    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const state = useWorkflowStore.getState();
    expect(state.sessions).toHaveLength(2);
    expect(state.activeSessionId).not.toBe(firstId);
    // First session is parked; active is the second workflow.
    expect(state.parkedSessions[firstId!]).toBeTruthy();
    expect(state.workflow?.nodes.some((n) => n.id === 2)).toBe(true);
    expect(state.currentFilename).toBe('b.json');
  });

  it('goes to the tab that already holds a saved workflow instead of opening a copy', () => {
    const store = useWorkflowStore.getState();
    const user = (filename: string) => ({ fresh: true, source: { type: 'user' as const, filename } });
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json', user('a.json'));
    const aId = useWorkflowStore.getState().activeSessionId!;
    // An unsaved edit in that tab survives going back to it.
    useWorkflowStore.setState({ workflow: makeWorkflow([makeNode(1), makeNode(9)]) });
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json', user('b.json'));
    const bId = useWorkflowStore.getState().activeSessionId!;

    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json', user('a.json'));
    let state = useWorkflowStore.getState();
    expect(state.sessions).toHaveLength(2);
    expect(state.activeSessionId).toBe(aId);
    expect(state.workflow?.nodes.map((n) => n.id)).toEqual([1, 9]);

    // The tab in front: nothing to open.
    const loadedAt = state.workflowLoadedAt;
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json', user('a.json'));
    state = useWorkflowStore.getState();
    expect(state.sessions).toHaveLength(2);
    expect(state.activeSessionId).toBe(aId);
    expect(state.workflowLoadedAt).toBe(loadedAt);

    // Reload from disk still replaces the tab in place.
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json', { ...user('a.json'), replaceActive: true });
    state = useWorkflowStore.getState();
    expect(state.workflow?.nodes.map((n) => n.id)).toEqual([1]);
    expect(state.parkedSessions[bId]).toBeTruthy();
  });

  it('remints an Oasis io_id when the same saved workflow opens in a second tab', () => {
    const oasisNode = (id: number) => makeNode(id, {
      type: 'VideoOasisPreview',
      widgets_values: {
        video_oasis_ui: JSON.stringify({ io_id: 'shared-id' }),
      },
    });
    useWorkflowStore.setState({ nodeTypes: oasisNodeTypes });
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([oasisNode(1)]), 'oasis-a.json');
    const firstSession = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([oasisNode(2)]), 'oasis-b.json');

    const state = useWorkflowStore.getState();
    const parkedRaw = (state.parkedSessions[firstSession].workflow!.nodes[0]
      .widgets_values as Record<string, string>).video_oasis_ui;
    const activeRaw = (state.workflow!.nodes[0]
      .widgets_values as Record<string, string>).video_oasis_ui;
    expect(JSON.parse(parkedRaw).io_id).toBe('shared-id');
    expect(JSON.parse(activeRaw).io_id).not.toBe('shared-id');
  });

  it('switching tabs restores the parked workflow and run count losslessly', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.getState().setRunCount(5);

    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;
    expect(secondId).not.toBe(firstId);

    useWorkflowStore.getState().switchToSession(firstId);
    const back = useWorkflowStore.getState();
    expect(back.activeSessionId).toBe(firstId);
    expect(back.currentFilename).toBe('a.json');
    expect(back.workflow?.nodes.some((n) => n.id === 1)).toBe(true);
    expect(back.runCount).toBe(5);
    // The session we switched away from is now parked.
    expect(back.parkedSessions[secondId]).toBeTruthy();
    expect(back.parkedSessions[firstId]).toBeUndefined();
  });

  it('gives a tab parked before a per-node output map existed an empty map on switching to it', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const parked = { ...useWorkflowStore.getState().parkedSessions[firstId] } as Record<string, unknown>;
    delete parked.nodeBoundingBoxOutputs;
    delete parked.nodeTextOutputs;
    useWorkflowStore.setState({ parkedSessions: { [firstId]: parked as never } });
    useWorkflowStore.getState().switchToSession(firstId);
    expect(useWorkflowStore.getState().nodeBoundingBoxOutputs).toEqual({});
    expect(useWorkflowStore.getState().nodeTextOutputs).toEqual({});
  });

  it('keeps a background tab error off the foreground, then surfaces it on entering the tab', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;
    expect(secondId).not.toBe(firstId);

    // A run error for the parked first tab is stashed per-session — it must not
    // hijack the active tab's banner.
    useWorkflowErrorsStore.getState().setSessionError(firstId, 'boom on a.json');
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
    expect(useWorkflowErrorsStore.getState().sessionErrors[firstId]).toBe('boom on a.json');

    // Entering that tab promotes the error to the banner; the tab keeps its own
    // copy so leaving and returning finds it again.
    useWorkflowStore.getState().switchToSession(firstId);
    expect(useWorkflowErrorsStore.getState().error).toBe('boom on a.json');
  });

  it('clears a tab error marker when the tab is closed', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');

    useWorkflowErrorsStore.getState().setSessionError(firstId, 'boom on a.json');
    useWorkflowStore.getState().closeSession(firstId);
    expect(useWorkflowErrorsStore.getState().sessionErrors[firstId]).toBeUndefined();
  });

  it('keeps follow queue mode global when opening and switching workflow tabs', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.getState().setFollowQueue(true);

    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;

    expect(useWorkflowStore.getState().followQueue).toBe(true);
    useWorkflowStore.getState().switchToSession(firstId);
    expect(useWorkflowStore.getState().followQueue).toBe(true);
    useWorkflowStore.getState().switchToSession(secondId);
    expect(useWorkflowStore.getState().followQueue).toBe(true);
  });

  it('enforces a single infinite-loop owner across tabs', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.getState().setInfiniteLoop(true);
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe(firstId);

    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;
    // Switching/opening does not move infinite mode off the first session.
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe(firstId);
    // The active session's flat flag reflects that it is NOT the looping one.
    expect(useWorkflowStore.getState().infiniteLoop).toBe(false);

    // Enabling on the now-active session moves ownership.
    useWorkflowStore.getState().setInfiniteLoop(true);
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe(secondId);
  });

  it('keeps an armed-but-never-run loop awaiting Run across tab opens, switches, and reloads', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    // Arm infinite mode without pressing Run.
    useWorkflowStore.getState().setInfiniteLoop(true);
    expect(useWorkflowStore.getState().infiniteLoopAwaitingRun).toBe(true);

    // Opening another workflow in a new tab must not clear the owner's guard —
    // the websocket idle-resume driver would otherwise auto-start a generation
    // the user never began.
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe(firstId);
    expect(useWorkflowStore.getState().infiniteLoopAwaitingRun).toBe(true);

    // Neither must switching tabs.
    useWorkflowStore.getState().switchToSession(firstId);
    expect(useWorkflowStore.getState().infiniteLoopAwaitingRun).toBe(true);

    // The guard survives a reload: it is persisted alongside the loop owner.
    const persisted = useWorkflowStore.persist.getOptions().partialize!(
      useWorkflowStore.getState(),
    ) as { infiniteLoopSessionId: string | null; infiniteLoopAwaitingRun: boolean };
    expect(persisted.infiniteLoopSessionId).toBe(firstId);
    expect(persisted.infiniteLoopAwaitingRun).toBe(true);

    // Disarming clears it.
    useWorkflowStore.getState().setInfiniteLoop(false);
    expect(useWorkflowStore.getState().infiniteLoopAwaitingRun).toBe(false);
  });

  it('prompts to choose a tab to close when exceeding the session cap', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    // Fill up to the cap.
    for (let i = 1; i < MAX_WORKFLOW_SESSIONS; i++) {
      store.loadWorkflow(makeWorkflow([makeNode(i + 1)]), `w${i}.json`);
    }
    expect(useWorkflowStore.getState().sessions).toHaveLength(MAX_WORKFLOW_SESSIONS);

    // One past the cap is deferred behind a choose-to-close request.
    store.loadWorkflow(makeWorkflow([makeNode(99)]), 'overflow.json');
    expect(useWorkflowStore.getState().sessions).toHaveLength(MAX_WORKFLOW_SESSIONS);
    expect(useWorkflowStore.getState().closeForNewWorkflowRequest).toBeTruthy();

    // Resolving it closes the chosen tab and opens the pending workflow.
    useWorkflowStore.getState().resolveCloseForNewWorkflow(firstId);
    const state = useWorkflowStore.getState();
    expect(state.closeForNewWorkflowRequest).toBeNull();
    expect(state.sessions).toHaveLength(MAX_WORKFLOW_SESSIONS);
    expect(state.currentFilename).toBe('overflow.json');
    expect(state.sessions.some((s) => s.id === firstId)).toBe(false);
  });

  it('closing the active tab activates a neighbour; closing the last empties', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;

    useWorkflowStore.getState().closeSession(secondId);
    const afterClose = useWorkflowStore.getState();
    expect(afterClose.sessions).toHaveLength(1);
    expect(afterClose.activeSessionId).toBe(firstId);
    expect(afterClose.currentFilename).toBe('a.json');

    useWorkflowStore.getState().closeSession(firstId);
    const empty = useWorkflowStore.getState();
    expect(empty.sessions).toHaveLength(0);
    expect(empty.activeSessionId).toBeNull();
    expect(empty.workflow).toBeNull();
  });

  it('reload in place (replaceActive) does not open a new tab', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(1, { widgets_values: [42] })]), 'a.json', {
      replaceActive: true,
    });
    const state = useWorkflowStore.getState();
    expect(state.sessions).toHaveLength(1);
    expect(state.activeSessionId).toBe(firstId);
  });

  it('clears parked prompt outputs but retains prompt routing for a completed background prompt', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');

    useWorkflowStore.setState((state) => ({
      promptToSession: { ...state.promptToSession, promptA: firstId },
    }));
    useWorkflowStore
      .getState()
      .addPromptOutputs('promptA', [{ filename: 'a.png', subfolder: '', type: 'output' }], firstId);

    expect(useWorkflowStore.getState().parkedSessions[firstId].promptOutputs.promptA).toHaveLength(1);

    useWorkflowStore.getState().clearPromptOutputs('promptA', firstId);

    const state = useWorkflowStore.getState();
    expect(state.parkedSessions[firstId].promptOutputs.promptA).toBeUndefined();
    // Routing is intentionally retained (bounded by the cap / pruned on close)
    // so a late straggler message still routes to its owning session.
    expect(state.promptToSession.promptA).toBe(firstId);

    // Closing the owning session prunes its routing entries.
    useWorkflowStore.getState().closeSession(firstId);
    expect(useWorkflowStore.getState().promptToSession.promptA).toBeUndefined();
  });

  it('keeps a still-live prompt off the next workflow when the last tab is closed', () => {
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const id = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.setState({ promptToSession: { livePrompt: id, donePrompt: id } });
    useQueueStore.setState({ running: [{ prompt_id: 'livePrompt' } as never], pending: [] });
    useWorkflowStore.getState().closeSession(id);
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(1)]), 'b.json');

    const state = useWorkflowStore.getState();
    expect(state.promptToSession).toEqual({ livePrompt: id });
    expect(state.activeSessionId).not.toBe(id);
    useQueueStore.setState({ running: [], pending: [] });
  });

  it('keeps a tombstone routing entry for a still-live prompt when its tab is closed', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;

    // firstId (now parked) owns two prompts: one still running on the backend
    // and one already finished.
    useWorkflowStore.setState((state) => ({
      promptToSession: {
        ...state.promptToSession,
        livePrompt: firstId,
        donePrompt: firstId,
      },
    }));
    useQueueStore.setState({
      running: [{ prompt_id: 'livePrompt' } as never],
      pending: [],
    });

    // Close the tab while its prompt is still executing on the backend.
    useWorkflowStore.getState().closeSession(firstId);

    const state = useWorkflowStore.getState();
    expect(state.sessions.some((s) => s.id === firstId)).toBe(false);
    expect(state.activeSessionId).toBe(secondId);
    // The live prompt keeps a tombstone mapping to the (now gone) session so a
    // late executed/error frame is flagged orphaned and DROPPED — never routed
    // onto the now-active tab. The finished prompt's mapping is pruned.
    expect(state.promptToSession.livePrompt).toBe(firstId);
    expect(state.promptToSession.donePrompt).toBeUndefined();

    // Don't leak queue state into sibling tests.
    useQueueStore.setState({ running: [], pending: [] });
  });

  it('stops infinite mode when an infinite re-enqueue would resubmit an identical prompt', async () => {
    const promptCalls: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/prompt')) promptCalls.push(input);
      if (url.includes('/api/queue')) {
        return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
      }
      return { ok: true, json: async () => ({ prompt_id: `p-${promptCalls.length}`, number: 1 }) };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    useWorkflowStore.setState({ nodeTypes: anyNodeTypes });
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(1)]), 'fixed.json');
    const sid = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.getState().setInfiniteLoop(true);

    // First enqueue (the manual run that starts the loop) submits and records
    // the prompt signature.
    await useWorkflowStore.getState().queueWorkflow(1, sid);
    expect(promptCalls).toHaveLength(1);
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe(sid);

    // The infinite re-enqueue would build an identical prompt (no seed to vary)
    // → it must NOT submit again, and must exit infinite mode with an error.
    await useWorkflowStore.getState().queueWorkflow(1, sid, true);
    expect(promptCalls).toHaveLength(1);
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBeNull();
    expect(useWorkflowStore.getState().infiniteLoop).toBe(false);
    expect(useWorkflowErrorsStore.getState().error).toMatch(/identical prompt/i);
  });

  it('switching tabs mid-enqueue does not overwrite the newly active tab', async () => {
    // Regression: queueWorkflow captures isActive/sid once, then writes the
    // seed-bumped workflow AFTER awaiting /api/prompt. If the user switches tabs
    // during that round-trip, a stale isActive must NOT route the write into the
    // tab that just became active.
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const sessionA = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    const sessionB = useWorkflowStore.getState().activeSessionId!;
    // Make A active again (B parked), then enqueue twice for A.
    useWorkflowStore.getState().switchToSession(sessionA);
    expect(useWorkflowStore.getState().activeSessionId).toBe(sessionA);

    let promptCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/queue')) {
        return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
      }
      if (url.includes('/api/prompt') && init?.method === 'POST') {
        promptCalls++;
        // User taps tab B during the first /api/prompt round-trip.
        if (promptCalls === 1) {
          useWorkflowStore.getState().switchToSession(sessionB);
        }
        return { ok: true, json: async () => ({ prompt_id: `p${promptCalls}`, number: promptCalls }) };
      }
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

    useWorkflowStore.setState({ nodeTypes: anyNodeTypes });
    await useWorkflowStore.getState().queueWorkflow(2, sessionA);

    const state = useWorkflowStore.getState();
    // B became active mid-flight; its flat workflow must still be B's graph,
    // never A's (which the second iteration's write would have leaked in).
    expect(state.activeSessionId).toBe(sessionB);
    expect(state.workflow?.nodes.map((n) => n.id)).toEqual([2]);
    // A's edits land in its own parked snapshot.
    expect(state.parkedSessions[sessionA]?.workflow?.nodes.map((n) => n.id)).toEqual([1]);
  });
});

describe('reconcileRehydratedSessions', () => {
  type RehydratedState = Parameters<typeof reconcileRehydratedSessions>[0];

  function makeState(partial: Partial<RehydratedState>): RehydratedState {
    return {
      sessions: [],
      parkedSessions: {},
      activeSessionId: null,
      workflow: null,
      infiniteLoopSessionId: null,
      ...partial,
    } as unknown as RehydratedState;
  }

  it('drops a ghost tab that has no parked snapshot and is not active', () => {
    const state = makeState({
      sessions: [{ id: 'a' }, { id: 'ghost' }],
      activeSessionId: 'a',
      workflow: makeWorkflow([makeNode(1)]),
      parkedSessions: {},
    });
    reconcileRehydratedSessions(state);
    expect(state.sessions.map((s) => s.id)).toEqual(['a']);
    expect(state.activeSessionId).toBe('a');
  });

  it('re-adds a tab for the active workflow when its id is missing from sessions', () => {
    const snap = { workflow: makeWorkflow([makeNode(2)]) } as never;
    const state = makeState({
      sessions: [{ id: 'b' }],
      activeSessionId: 'a',
      workflow: makeWorkflow([makeNode(1)]),
      parkedSessions: { b: snap },
    });
    reconcileRehydratedSessions(state);
    expect(state.sessions.map((s) => s.id).sort()).toEqual(['a', 'b']);
    expect(state.activeSessionId).toBe('a');
    expect(state.parkedSessions.b).toBeDefined();
  });

  it('promotes a parked tab when activeSessionId dangles and no workflow anchors it', () => {
    const snapWorkflow = makeWorkflow([makeNode(7)]);
    const snap = { workflow: snapWorkflow } as never;
    const state = makeState({
      sessions: [{ id: 'b' }],
      activeSessionId: 'missing',
      workflow: null,
      parkedSessions: { b: snap },
    });
    reconcileRehydratedSessions(state);
    expect(state.activeSessionId).toBe('b');
    expect(state.sessions.map((s) => s.id)).toEqual(['b']);
    // The promoted tab is no longer parked, and its workflow became the active one.
    expect(state.parkedSessions.b).toBeUndefined();
    expect(state.workflow?.nodes.map((n) => n.id)).toEqual([7]);
  });

  it('salvages a parked snapshot for the active id when its flat fields are empty', () => {
    // Corrupt input: the active id has a parked snapshot AND empty flat fields
    // (the active session's content normally lives only in the flat fields).
    const snap = { workflow: makeWorkflow([makeNode(9)]) } as never;
    const state = makeState({
      sessions: [{ id: 'a' }],
      activeSessionId: 'a',
      workflow: null,
      parkedSessions: { a: snap },
    });
    reconcileRehydratedSessions(state);
    expect(state.activeSessionId).toBe('a');
    expect(state.sessions.map((s) => s.id)).toEqual(['a']);
    // The snapshot was promoted into the flat fields rather than dropped, so the
    // active tab is not left blank, and it's no longer parked.
    expect(state.workflow?.nodes.map((n) => n.id)).toEqual([9]);
    expect(state.parkedSessions.a).toBeUndefined();
  });

  it('gives a promoted snapshot without a per-node output map an empty map', () => {
    const snap = { workflow: makeWorkflow([makeNode(9)]) } as never;
    const state = makeState({ sessions: [{ id: 'a' }], activeSessionId: 'a', workflow: null, parkedSessions: { a: snap } });
    reconcileRehydratedSessions(state);
    expect(state.nodeBoundingBoxOutputs).toEqual({});
    expect(state.nodeOutputs).toEqual({});
  });

  it('clears to an empty state when nothing is recoverable', () => {
    const state = makeState({
      sessions: [{ id: 'x' }],
      activeSessionId: 'missing',
      workflow: null,
      parkedSessions: {},
    });
    reconcileRehydratedSessions(state);
    expect(state.sessions).toEqual([]);
    expect(state.activeSessionId).toBeNull();
    expect(state.workflow).toBeNull();
  });

  it('clears loop ownership when the looping tab no longer exists', () => {
    const state = makeState({
      sessions: [{ id: 'a' }],
      activeSessionId: 'a',
      workflow: makeWorkflow([makeNode(1)]),
      parkedSessions: {},
      infiniteLoopSessionId: 'gone',
    });
    reconcileRehydratedSessions(state);
    expect(state.infiniteLoopSessionId).toBeNull();
  });

  it('leaves a healthy multi-tab state untouched', () => {
    const snap = { workflow: makeWorkflow([makeNode(2)]) } as never;
    const state = makeState({
      sessions: [{ id: 'a' }, { id: 'b' }],
      activeSessionId: 'a',
      workflow: makeWorkflow([makeNode(1)]),
      parkedSessions: { b: snap },
      infiniteLoopSessionId: 'a',
    });
    reconcileRehydratedSessions(state);
    expect(state.sessions.map((s) => s.id)).toEqual(['a', 'b']);
    expect(state.activeSessionId).toBe('a');
    expect(state.parkedSessions.b).toBeDefined();
    expect(state.infiniteLoopSessionId).toBe('a');
  });
});

describe('empty, duplicated and renamed tabs (R2·3)', () => {
  it('opens an empty tab that the next load fills in place', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;

    expect(useWorkflowStore.getState().openEmptySession()).toBe(true);
    let state = useWorkflowStore.getState();
    expect(state.sessions).toHaveLength(2);
    expect(state.activeSessionId).not.toBe(firstId);
    expect(state.workflow).toBeNull();
    expect(state.currentFilename).toBeNull();
    expect(state.parkedSessions[firstId]?.currentFilename).toBe('a.json');

    // Asking again on the empty tab doesn't stack another one.
    expect(useWorkflowStore.getState().openEmptySession()).toBe(true);
    expect(useWorkflowStore.getState().sessions).toHaveLength(2);

    const emptyId = useWorkflowStore.getState().activeSessionId;
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');
    state = useWorkflowStore.getState();
    expect(state.sessions).toHaveLength(2);
    expect(state.activeSessionId).toBe(emptyId);
    expect(state.currentFilename).toBe('b.json');
  });

  it('refuses an empty tab once every slot is taken', () => {
    for (let i = 0; i < MAX_WORKFLOW_SESSIONS; i += 1) {
      useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(i + 1)]), `w${i}.json`);
    }
    expect(useWorkflowStore.getState().sessions).toHaveLength(MAX_WORKFLOW_SESSIONS);
    expect(useWorkflowStore.getState().openEmptySession()).toBe(false);
    expect(useWorkflowStore.getState().sessions).toHaveLength(MAX_WORKFLOW_SESSIONS);
  });

  it("opens a new tab without the previous tab's hidden-input mark", () => {
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    useWorkflowStore.getState().markConsumedHiddenInput();

    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(2)]), 'b.json');

    let state = useWorkflowStore.getState();
    expect(state.activeSessionId).not.toBe(firstId);
    expect(state.consumedHiddenInput).toBe(false);
    // The mark stays with the tab that took the hidden file in.
    expect(state.parkedSessions[firstId]?.consumedHiddenInput).toBe(true);
    state.switchToSession(firstId);
    state = useWorkflowStore.getState();
    expect(state.consumedHiddenInput).toBe(true);
  });

  it('keeps the hidden-input mark when the same tab is reloaded in place', () => {
    const workflow = makeWorkflow([makeNode(1)]);
    useWorkflowStore.getState().loadWorkflow(workflow, 'a.json');
    useWorkflowStore.getState().markConsumedHiddenInput();

    useWorkflowStore.getState().loadWorkflow(structuredClone(workflow), 'a.json', { replaceActive: true });

    expect(useWorkflowStore.getState().sessions).toHaveLength(1);
    expect(useWorkflowStore.getState().consumedHiddenInput).toBe(true);
  });

});

describe('link jump trail across tabs', () => {
  function seedJumpTrail() {
    useLinkJumpStore.getState().recordJump({
      scopeKey: 'root',
      origin: { nodeId: 1, direction: 'output', slotIndex: 0, itemKey: rootKey(1), nodeLabel: 'A', slotLabel: null },
      landed: { nodeId: 2, direction: 'input', slotIndex: 0, itemKey: rootKey(2), nodeLabel: 'B', slotLabel: null },
    });
    useConnectionOverflowStore.getState().reveal(rootKey(2), 'input', 3);
  }
  function expectTrailCleared() {
    expect(useLinkJumpStore.getState().lastJump).toBeNull();
    expect(useConnectionOverflowStore.getState().revealedByItemKey).toEqual({});
  }

  it('keeps the jump and revealed rows when a load fails after resolving aliases', async () => {
    const store = useWorkflowStore.getState;
    store().setNodeTypes({
      LoadImage: { ...anyNodeTypes.Any, name: 'LoadImage', input: { required: { image: [['a.png']] } } },
    });
    store().loadWorkflow(makeWorkflow([makeNode(1), makeNode(2)]), 'a.json');
    seedJumpTrail();
    const jump = useLinkJumpStore.getState();
    const overflow = useConnectionOverflowStore.getState();
    const resolve = vi.fn(async () => Response.json({ resolved: { '.mi-deadbeef.png': 'a.png' } }));
    vi.stubGlobal('fetch', resolve);
    const file = makeWorkflow([makeNode(3, { type: 'LoadImage', widgets_values: ['.mi-deadbeef.png'] })]);
    Object.assign(file, { links: [null] });
    expect(await store().loadWorkflow(file, 'bad.json')).toBe(false);
    expect(resolve).toHaveBeenCalledOnce();
    expect(useLinkJumpStore.getState()).toBe(jump);
    expect(useConnectionOverflowStore.getState()).toBe(overflow);
  });

  it('drops the Back pill and revealed rows on switching tabs', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(1), makeNode(2)]), 'b.json');
    seedJumpTrail();
    useWorkflowStore.getState().switchToSession(firstId);
    expectTrailCleared();
  });

  it('drops them on opening an empty tab', () => {
    useWorkflowStore.getState().loadWorkflow(makeWorkflow([makeNode(1), makeNode(2)]), 'a.json');
    seedJumpTrail();
    expect(useWorkflowStore.getState().openEmptySession()).toBe(true);
    expectTrailCleared();
  });

  it('drops them on closing the active tab, but not on closing a parked one', () => {
    const store = useWorkflowStore.getState();
    store.loadWorkflow(makeWorkflow([makeNode(1)]), 'a.json');
    const firstId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(1), makeNode(2)]), 'b.json');
    const secondId = useWorkflowStore.getState().activeSessionId!;
    store.loadWorkflow(makeWorkflow([makeNode(1), makeNode(2)]), 'c.json');
    seedJumpTrail();
    useWorkflowStore.getState().closeSession(firstId);
    expect(useLinkJumpStore.getState().lastJump).not.toBeNull();
    useWorkflowStore.getState().switchToSession(secondId);
    seedJumpTrail();
    useWorkflowStore.getState().closeSession(secondId);
    expectTrailCleared();
  });
});
