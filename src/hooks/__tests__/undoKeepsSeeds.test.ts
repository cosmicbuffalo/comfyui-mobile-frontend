import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { runSeedBump } from '@/utils/seedBump';
import { useSeedStore } from '../useSeed';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';
import {
  reloadUndoHistoriesForTest,
  resetUndoHistoryForTest,
  useWorkflowUndoStore,
} from '../useWorkflowUndo';

// Seed bumps (control_after_generate, a run's executed-seed write-back) are not
// undo steps, so a restore keeps the seeds on screen rather than the ones the
// snapshot was taken with. A seed set by hand is an edit and undoes like one.

function samplerType(name: string, seedInput: string): NodeTypes[string] {
  // control_after_generate is implicit after an INT seed: not declared here.
  return {
    input: {
      required: {
        [seedInput]: ['INT', { default: 0, min: 0, max: Number.MAX_SAFE_INTEGER }],
        steps: ['INT', { default: 20, min: 1, max: 10000 }],
      },
      optional: {},
    },
    input_order: { required: [seedInput, 'steps'], optional: [] },
    output: ['LATENT'],
    output_name: ['LATENT'],
    name,
    display_name: name,
    description: '',
    python_module: '',
    category: 'test',
  } as unknown as NodeTypes[string];
}

// A seed plus a non-seed INT with its own control_after_generate.
const STEPPER = {
  ...samplerType('Stepper', 'seed'),
  input: { required: { seed: ['INT', { default: 0, min: 0, max: Number.MAX_SAFE_INTEGER }], steps: ['INT', { default: 20, min: 1, max: 10000, control_after_generate: true }] }, optional: {} },
} as unknown as NodeTypes[string];


const NODE_TYPES: NodeTypes = {
  Sampler: samplerType('Sampler', 'seed'),
  Stepper: STEPPER,
  NoiseSampler: samplerType('NoiseSampler', 'noise_seed'),
};

const pointer = (nodeId: number, subgraphId: string | null = null) =>
  makeLocationPointer({ type: 'node', nodeId, subgraphId });

function sampler(id: number, seed: number, control: string, steps: number, type = 'Sampler'): WorkflowNode {
  return {
    id,
    itemKey: pointer(id),
    type,
    pos: [id * 10, 0], size: [200, 100], flags: {}, order: id, mode: 0,
    inputs: [],
    outputs: [{ name: 'LATENT', type: 'LATENT', links: [] }],
    properties: {},
    widgets_values: [seed, control, steps],
  } as unknown as WorkflowNode;
}

function workflowOf(nodes: WorkflowNode[], subgraphs: unknown[] = []): Workflow {
  return {
    last_node_id: 500, last_link_id: 600,
    nodes, links: [], groups: [], config: {}, version: 0.4,
    definitions: { subgraphs },
  } as unknown as Workflow;
}

let loadCounter = 70000;
const SESSION = 'tab-A';

function load(workflow: Workflow, sessionId = SESSION) {
  // A load over an existing workflow is what resets the tab's history and its
  // coalescing window; from an empty store the capture sees no prior state.
  if (!useWorkflowStore.getState().workflow) useWorkflowStore.setState({ workflow: workflowOf([]) });
  loadCounter += 1;
  const ids = [
    ...workflow.nodes.map((n) => pointer(n.id)),
    ...(workflow.definitions?.subgraphs ?? []).flatMap((sg) => (sg.nodes ?? []).map((n) => pointer(n.id, sg.id))),
  ];
  useWorkflowStore.setState({
    workflow,
    nodeTypes: NODE_TYPES,
    activeSessionId: sessionId,
    parkedSessions: {},
    workflowLoadedAt: loadCounter,
    mobileLayout: createEmptyMobileLayout(),
    itemKeyByPointer: Object.fromEntries(ids.map((id) => [id, id])),
    pointerByHierarchicalKey: Object.fromEntries(ids.map((id) => [id, id])),
    scopeStack: [{ type: 'root' }],
    jumpToWorkflowItem: vi.fn() as never,
  });
}

/** An edit the user makes: any change that is not a seed bump. */
function edit(change: (workflow: Workflow) => Workflow) {
  useWorkflowStore.setState({ workflow: change(structuredClone(useWorkflowStore.getState().workflow!)) });
}

/** A seed write the app makes on its own, as the queue and executed handlers do. */
function bump(change: (workflow: Workflow) => Workflow) {
  runSeedBump(() => edit(change));
}

function rootNode(id: number): WorkflowNode {
  return useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === id)!;
}

function interiorNode(subgraphId: string, id: number): WorkflowNode {
  return useWorkflowStore.getState().workflow!.definitions!.subgraphs!
    .find((sg) => sg.id === subgraphId)!.nodes!.find((n) => n.id === id)!;
}

function setValue(node: WorkflowNode, index: number, value: unknown) {
  (node.widgets_values as unknown[])[index] = value;
}

async function queueOnce() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/api/queue')) {
      return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    }
    return { ok: true, json: async () => ({ prompt_id: 'p-test', number: 1 }) };
  }) as unknown as typeof fetch);
  await useWorkflowStore.getState().queueWorkflow(1);
}

// Past the window in which edits to one node coalesce into a single step.
let clock = 1_000_000;
function later() {
  clock += 5000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
}

const undo = () => useWorkflowUndoStore.getState().undo();
const redo = () => useWorkflowUndoStore.getState().redo();
const undoLen = (session = SESSION) => useWorkflowUndoStore.getState().histories[session]?.undo.length ?? 0;

beforeEach(async () => {
  useWorkflowStore.setState({
    workflow: null,
    originalWorkflow: null,
    diffBaseWorkflow: null,
    lastEnqueuedWorkflow: null,
    hiddenItems: {},
    collapsedItems: {},
    connectionHighlightModes: {},
    currentWorkflowKey: null,
    savedWorkflowStates: {},
    nodeOutputs: {},
    nodeTextOutputs: {},
    promptOutputs: {},
    sessions: [],
    infiniteLoopSessionId: null,
    promptToSession: {},
    isLoadingBySession: {},
    closeForNewWorkflowRequest: null,
  });
  useWorkflowErrorsStore.setState({ error: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false });
  useSeedStore.setState({ seedModes: {}, seedLastValues: {} });
  await resetUndoHistoryForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('undo and redo keep the current seeds', () => {
  it('keeps a seed a run advanced when undoing an earlier edit', async () => {
    load(workflowOf([sampler(1, 100, 'increment', 20)]));
    edit((wf) => { setValue(wf.nodes[0], 2, 30); return wf; });
    expect(undoLen()).toBe(1);

    await queueOnce();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 30]);
    expect(undoLen()).toBe(1);

    undo();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 20]);
    redo();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 30]);
  });

  it('records a seed typed by hand as its own step, and undoes it', () => {
    load(workflowOf([sampler(1, 100, 'fixed', 20)]));
    useWorkflowStore.getState().updateNodeWidget(pointer(1), 0, 555);
    expect(undoLen()).toBe(1);

    undo();
    expect(rootNode(1).widgets_values).toEqual([100, 'fixed', 20]);
    redo();
    expect(rootNode(1).widgets_values).toEqual([555, 'fixed', 20]);
  });

  it('undoes a typed seed even after a run advanced it, and keeps it across other steps', () => {
    load(workflowOf([sampler(1, 100, 'increment', 20)]));
    later();
    useWorkflowStore.getState().updateNodeWidget(pointer(1), 0, 555);
    bump((wf) => { setValue(wf.nodes[0], 0, 556); return wf; });
    later();
    edit((wf) => { setValue(wf.nodes[0], 2, 30); return wf; });
    expect(undoLen()).toBe(2);

    undo(); // the steps edit: the seed on screen stays
    expect(rootNode(1).widgets_values).toEqual([556, 'increment', 20]);
    undo(); // the typed seed: back to what it was before
    expect(rootNode(1).widgets_values).toEqual([100, 'increment', 20]);
  });

  it('undoes a typed seed that coalesced into the edit before it', () => {
    load(workflowOf([sampler(1, 100, 'increment', 20)]));
    later();
    edit((wf) => { setValue(wf.nodes[0], 2, 30); return wf; });
    useWorkflowStore.getState().updateNodeWidget(pointer(1), 0, 555);
    expect(undoLen()).toBe(1);
    bump((wf) => { setValue(wf.nodes[0], 0, 556); return wf; });

    undo();
    expect(rootNode(1).widgets_values).toEqual([100, 'increment', 20]);
  });

  it('gives a node only the snapshot has the snapshot seed, and drops one only the current state has', () => {
    load(workflowOf([sampler(1, 100, 'increment', 20), sampler(2, 200, 'increment', 20)]));
    edit((wf) => ({ ...wf, nodes: [wf.nodes[0]] })); // delete node 2
    edit((wf) => ({ ...wf, nodes: [...wf.nodes, sampler(3, 300, 'increment', 20)] })); // add node 3
    bump((wf) => { setValue(wf.nodes[0], 0, 101); setValue(wf.nodes[1], 0, 301); return wf; });

    undo(); // the add
    expect(useWorkflowStore.getState().workflow!.nodes.map((n) => n.id)).toEqual([1]);
    expect((rootNode(1).widgets_values as unknown[])[0]).toBe(101);
    undo(); // the delete
    expect((rootNode(1).widgets_values as unknown[])[0]).toBe(101);
    expect((rootNode(2).widgets_values as unknown[])[0]).toBe(200);
  });

  it('keeps a subgraph interior seed', () => {
    const definition = {
      id: 'sg-inner',
      name: 'Inner',
      nodes: [{ ...sampler(10, 1000, 'randomize', 20), itemKey: pointer(10, 'sg-inner') }],
      links: [], inputs: [], outputs: [],
      inputNode: { id: -10, bounding: [0, 0, 10, 10] },
      outputNode: { id: -20, bounding: [0, 0, 10, 10] },
    };
    const placeholder = {
      ...sampler(5, 0, '', 0), type: 'sg-inner', widgets_values: [], outputs: [],
    } as WorkflowNode;
    load(workflowOf([placeholder], [definition]));
    edit((wf) => { setValue(wf.definitions!.subgraphs![0].nodes![0], 2, 33); return wf; });
    bump((wf) => { setValue(wf.definitions!.subgraphs![0].nodes![0], 0, 4242); return wf; });

    undo();
    expect(interiorNode('sg-inner', 10).widgets_values).toEqual([4242, 'randomize', 20]);
  });

  describe('promoted seeds on a placeholder', () => {
    function promotedWorkflow(): Workflow {
      const inner = (id: number, type: string, seedInput: string, linkId: number, control: string) => ({
        ...sampler(id, 0, control, 20, type),
        itemKey: pointer(id, 'sg-two'),
        inputs: [{ name: seedInput, type: 'INT', widget: { name: seedInput }, link: linkId }],
      });
      const definition = {
        id: 'sg-two',
        name: 'Two samplers',
        nodes: [inner(10, 'Sampler', 'seed', 501, 'increment'), inner(11, 'NoiseSampler', 'noise_seed', 502, 'decrement')],
        links: [
          { id: 501, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'INT' },
          { id: 502, origin_id: -10, origin_slot: 1, target_id: 11, target_slot: 0, type: 'INT' },
        ],
        inputs: [
          { name: 'seed', type: 'INT', linkIds: [501] },
          { name: 'noise_seed', type: 'INT', linkIds: [502] },
        ],
        outputs: [],
        inputNode: { id: -10, bounding: [0, 0, 10, 10] },
        outputNode: { id: -20, bounding: [0, 0, 10, 10] },
      };
      const placeholder = {
        ...sampler(100, 0, '', 0), type: 'sg-two', outputs: [],
        inputs: [
          { name: 'seed', type: 'INT', widget: { name: 'seed' }, link: null },
          { name: 'noise_seed', type: 'INT', widget: { name: 'noise_seed' }, link: null },
        ],
        widgets_values: [1111, 2222],
      } as unknown as WorkflowNode;
      return workflowOf([placeholder], [definition]);
    }

    /** The boundary-slot reorder: slots, their links and the placeholder's values swap. */
    function swapSlots(wf: Workflow): Workflow {
      const def = wf.definitions!.subgraphs![0];
      def.inputs = [def.inputs![1], def.inputs![0]];
      for (const link of def.links as unknown as Array<{ origin_slot: number }>) link.origin_slot = 1 - link.origin_slot;
      const host = wf.nodes[0];
      host.inputs = [host.inputs[1], host.inputs[0]];
      host.widgets_values = [(host.widgets_values as unknown[])[1], (host.widgets_values as unknown[])[0]];
      return wf;
    }

    it('keeps each promoted seed a run advanced', async () => {
      load(promotedWorkflow());
      edit((wf) => { wf.nodes[0].title = 'Renamed'; return wf; });
      await queueOnce();
      expect(rootNode(100).widgets_values).toEqual([1112, 2221]);
      expect(undoLen()).toBe(1);

      undo();
      expect(rootNode(100).title).toBeUndefined();
      expect(rootNode(100).widgets_values).toEqual([1112, 2221]);
    });

    it('matches seeds by name when the restore re-slots them', async () => {
      load(promotedWorkflow());
      edit(swapSlots);
      expect(rootNode(100).widgets_values).toEqual([2222, 1111]);
      await queueOnce();
      expect(rootNode(100).widgets_values).toEqual([2221, 1112]);

      undo(); // back to [seed, noise_seed]: each keeps its own advanced value
      expect(rootNode(100).widgets_values).toEqual([1112, 2221]);
      redo();
      expect(rootNode(100).widgets_values).toEqual([2221, 1112]);
    });
  });

  it('keeps the current seeds through a history read back after a reload', async () => {
    load(workflowOf([sampler(1, 100, 'increment', 20)]));
    later();
    useWorkflowStore.getState().updateNodeWidget(pointer(1), 0, 555);
    later();
    edit((wf) => { setValue(wf.nodes[0], 2, 30); return wf; });
    bump((wf) => { setValue(wf.nodes[0], 0, 556); return wf; });

    await reloadUndoHistoriesForTest();
    expect(undoLen()).toBe(2);

    undo();
    expect(rootNode(1).widgets_values).toEqual([556, 'increment', 20]);
    undo();
    expect(rootNode(1).widgets_values).toEqual([100, 'increment', 20]);
  });

  it('keeps a seed that advanced while its tab was parked', async () => {
    load(workflowOf([sampler(1, 100, 'increment', 20)]));
    edit((wf) => { setValue(wf.nodes[0], 2, 30); return wf; });
    const tabA = useWorkflowStore.getState();
    // Park tab A behind tab B, advance A's seed there, then bring A back.
    useWorkflowStore.setState({
      parkedSessions: { [SESSION]: { workflow: tabA.workflow, workflowLoadedAt: tabA.workflowLoadedAt } } as never,
      activeSessionId: 'tab-B',
      workflow: workflowOf([sampler(9, 900, 'fixed', 20)]),
      workflowLoadedAt: loadCounter + 1,
    });
    const parked = useWorkflowStore.getState().parkedSessions[SESSION] as unknown as { workflow: Workflow };
    const advanced = structuredClone(parked.workflow);
    setValue(advanced.nodes[0], 0, 101);
    useWorkflowStore.setState({
      parkedSessions: { [SESSION]: { workflow: advanced, workflowLoadedAt: tabA.workflowLoadedAt } } as never,
      activeSessionId: SESSION,
      workflow: advanced,
      workflowLoadedAt: tabA.workflowLoadedAt,
    });
    useWorkflowStore.setState({ parkedSessions: {} });
    expect(undoLen()).toBe(1);

    undo();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 20]);
  });

  it('records a run\'s non-seed control advance as its own step, with the seed kept out of it', async () => {
    later();
    const stepper = { ...sampler(1, 100, 'increment', 20, 'Stepper'), widgets_values: [100, 'increment', 20, 'increment'] } as WorkflowNode;
    load(workflowOf([stepper]));
    // The user's edit and the Run land inside one coalescing window, on one node.
    edit((wf) => { setValue(wf.nodes[0], 2, 30); return wf; });
    await queueOnce();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 31, 'increment']);
    expect(undoLen()).toBe(2);
    const runStep = useWorkflowUndoStore.getState().histories[SESSION]!.undo[1];
    expect(runStep.manualSeeds ?? []).toEqual([]);

    undo();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 30, 'increment']);
    undo();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 20, 'increment']);
    redo();
    redo();
    expect(rootNode(1).widgets_values).toEqual([101, 'increment', 31, 'increment']);

    // An edit right after the run is a new step too.
    edit((wf) => { setValue(wf.nodes[0], 2, 40); return wf; });
    expect(undoLen()).toBe(3);
  });

  it('keeps the seed a primitive writes into after a run out of the manual seeds', async () => {
    later();
    const target = { ...sampler(2, 7, 'fixed', 20), inputs: [{ name: 'seed', type: 'INT', link: 1, widget: { name: 'seed' } }] } as WorkflowNode;
    const primitive = {
      id: 1, itemKey: pointer(1), type: 'PrimitiveNode', pos: [0, 0], size: [200, 100], flags: {}, order: 1, mode: 0,
      inputs: [], outputs: [{ name: 'INT', type: 'INT', links: [1], widget: { name: 'seed' } }], properties: {}, widgets_values: [7, 'increment'],
    } as unknown as WorkflowNode;
    load({ ...workflowOf([primitive, target]), links: [[1, 1, 0, 2, 0, 'INT']] } as unknown as Workflow);
    await queueOnce();
    expect(rootNode(1).widgets_values).toEqual([8, 'increment']);
    expect((rootNode(2).widgets_values as unknown[])[0]).toBe(8);
    const steps = useWorkflowUndoStore.getState().histories[SESSION]?.undo ?? [];
    expect(steps.flatMap((step) => step.manualSeeds ?? [])).toEqual([]);
  });
});
