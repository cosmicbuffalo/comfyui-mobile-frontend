import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { applyAllPrimitivesToGraph } from '@/utils/primitiveWriteThrough';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';

// Stock's PrimitiveNode.applyToGraph writes the primitive's value into every
// widget it feeds: on each edit of the value widget, when another target is
// connected, after its control advances, and before every queue.

const nodeTypes = {
  Consumer: {
    input: { required: { text: ['STRING', {}], steps: ['INT', { default: 20 }] } },
    input_order: { required: ['text', 'steps'] },
    output: [], output_name: [], name: 'Consumer', display_name: 'Consumer',
    description: '', python_module: '', category: 'test', output_node: true,
  },
} as unknown as NodeTypes;

const rootKey = (nodeId: number) => makeLocationPointer({ type: 'node', nodeId, subgraphId: null });

function node(id: number, type: string, overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id, itemKey: rootKey(id), type, pos: [0, 0], size: [200, 100], flags: {}, order: id, mode: 0,
    inputs: [], outputs: [], properties: {}, widgets_values: [], ...overrides,
  } as WorkflowNode;
}

const consumer = (id: number, link: number | null, text = 'own') => node(id, 'Consumer', {
  inputs: [{ name: 'text', type: 'STRING', widget: { name: 'text' }, link }],
  widgets_values: [text, 20],
});

describe('wired PrimitiveNode numbers', () => {
  function numbers(links: number[]) {
    const workflow = fixture({ links, primitiveValues: [68, 'fixed'] });
    workflow.nodes[0].outputs = [{ name: links.length ? 'INT' : 'connect to widget input', type: links.length ? 'INT' : '*', links }];
    workflow.nodes[1] = node(1, 'Wide', {
      inputs: [{ name: 'amount', type: 'INT', widget: { name: 'amount' }, link: links.includes(70) ? 70 : null }],
      widgets_values: [68],
    });
    workflow.nodes[2] = node(2, 'Narrow', {
      inputs: [{ name: 'amount', type: 'INT', widget: { name: 'amount' }, link: links.includes(71) ? 71 : null }],
      widgets_values: [32],
    });
    workflow.links = workflow.links.map(link => [link[0], link[1], link[2], link[3], link[4], 'INT']);
    const types: NodeTypes = {
      Wide: { ...nodeTypes.Consumer, input_order: { required: ['amount'] }, input: { required: { amount: ['INT', { min: 0, max: 100, step: 2 }] } } },
      Narrow: { ...nodeTypes.Consumer, input_order: { required: ['amount'] }, input: { required: { amount: ['INT', { min: 20, max: 50, step: 3 }] } } },
    };
    load(workflow);
    useWorkflowStore.setState({ nodeTypes: types });
    return { workflow, types };
  }

  it('merges a second target, widens after removal and takes the new widget value on reconnect', () => {
    const { types } = numbers([70]);
    const { connectNodes, disconnectInput, updateNodeWidget } = useWorkflowStore.getState();
    connectNodes(rootKey(9), 0, rootKey(2), 0, 'INT');
    expect(valuesOf(9)).toEqual([50, 'fixed']);
    expect([valuesOf(1), valuesOf(2)]).toEqual([[50], [50]]);
    disconnectInput(rootKey(2), 0);
    const widened = useWorkflowStore.getState().workflow!;
    expect(getWidgetDefinitions(types, widened.nodes[0], widened)[0].options).toMatchObject({ min: 0, max: 100, step: 2 });
    disconnectInput(rootKey(1), 0);
    expect(useWorkflowStore.getState().workflow!.nodes[0].outputs[0].type).toBe('*');
    updateNodeWidget(rootKey(2), 0, 32, 'amount');
    connectNodes(rootKey(9), 0, rootKey(2), 0, 'INT');
    expect(valuesOf(9)).toEqual([32, 'fixed']);
  });

  it('adopts a promoted input’s config and takes that instance’s value on first connection', () => {
    const { workflow, types } = numbers([]);
    const interior = workflow.nodes[2];
    workflow.nodes[2] = node(2, 'subgraph', {
      inputs: [{ name: 'amount', type: 'INT', widget: { name: 'amount' }, link: null }],
      widgets_values: [41],
    });
    workflow.definitions = { subgraphs: [{
      id: 'subgraph', nodes: [interior],
      inputs: [{ name: 'amount', type: 'INT', linkIds: [1] }],
      links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: interior.id, target_slot: 0, type: 'INT' }],
    }] };
    interior.inputs[0].link = 1;
    useWorkflowStore.getState().connectNodes(rootKey(9), 0, rootKey(2), 0, 'INT');
    const wired = useWorkflowStore.getState().workflow!;
    expect(valuesOf(9)).toEqual([41, 'fixed']);
    expect(getWidgetDefinitions(types, wired.nodes[0], wired)[0].options).toMatchObject({ min: 20, max: 50, step: 3 });
  });

  it('rejects an additional numeric socket with no widget config', () => {
    const { workflow } = numbers([70]);
    workflow.nodes[2].inputs[0].widget = undefined;
    useWorkflowStore.getState().connectNodes(rootKey(9), 0, rootKey(2), 0, 'INT');
    expect(useWorkflowStore.getState().workflow).toBe(workflow);
  });

  it('builds a missing saved widget from its wired target when schemas arrive', () => {
    const { workflow, types } = numbers([70]);
    workflow.nodes[0].widgets_values = undefined;
    useWorkflowStore.getState().setNodeTypes(types);
    expect(valuesOf(9)).toEqual([68, 'fixed']);
  });

  it('uses the merged step and clamped value in the prompt for both targets', async () => {
    const { workflow, types } = numbers([70, 71]);
    workflow.nodes[0].widgets_values = [43, 'fixed'];
    const expected = {
      1: expect.objectContaining({ class_type: 'Wide', inputs: { amount: 44 } }),
      2: expect.objectContaining({ class_type: 'Narrow', inputs: { amount: 44 } }),
    };
    expect(buildPromptFromWorkflow(workflow, types)).toEqual(expected);
    const fetcher = vi.fn(async (...[input]: [RequestInfo | URL, RequestInit?]) => {
      if (String(input).includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
      return { ok: true, json: async () => ({ prompt_id: 'p', number: 1, node_errors: {} }) };
    });
    vi.stubGlobal('fetch', fetcher);
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    const queued = fetcher.mock.calls.find(([url, options]) => String(url).includes('/api/prompt') && options?.method === 'POST');
    expect(JSON.parse(String(queued?.[1]?.body)).prompt).toEqual(expected);
  });
});

function fixture({ primitiveValues = ['primitive value'] as unknown[], links = [70, 71], properties = {} } = {}): Workflow {
  return {
    last_node_id: 9, last_link_id: 71, groups: [], config: {}, version: 0.4,
    nodes: [
      node(9, 'PrimitiveNode', {
        widgets_values: primitiveValues,
        outputs: [{ name: 'STRING', type: 'STRING', links }],
        properties: { 'Run widget replace on values': false, ...properties },
      }),
      consumer(1, links.includes(70) ? 70 : null, 'own a'),
      consumer(2, links.includes(71) ? 71 : null, 'own b'),
    ],
    links: [
      ...(links.includes(70) ? [[70, 9, 0, 1, 0, 'STRING']] : []),
      ...(links.includes(71) ? [[71, 9, 0, 2, 0, 'STRING']] : []),
    ],
  } as unknown as Workflow;
}

function load(workflow: Workflow) {
  const keys = Object.fromEntries(workflow.nodes.map((n) => [rootKey(n.id), rootKey(n.id)]));
  useWorkflowStore.setState({
    workflow, originalWorkflow: null, nodeTypes, hiddenItems: {}, collapsedItems: {},
    mobileLayout: createEmptyMobileLayout(), itemKeyByPointer: keys, pointerByHierarchicalKey: keys,
    scopeStack: [{ type: 'root' }], currentWorkflowKey: null, sessions: [], activeSessionId: null,
    parkedSessions: {}, promptToSession: {}, isLoadingBySession: {},
  });
}

const valuesOf = (id: number) =>
  useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === id)!.widgets_values as unknown[];

beforeEach(() => {
  useWorkflowErrorsStore.setState({ error: null, errorKind: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false });
});
afterEach(() => vi.unstubAllGlobals());

describe('PrimitiveNode writes its value into the widgets it feeds', () => {
  it('on an edit of its value widget, into every target', () => {
    load(fixture());
    useWorkflowStore.getState().updateNodeWidget(rootKey(9), 0, 'edited', 'value');
    expect(valuesOf(1)).toEqual(['edited', 20]);
    expect(valuesOf(2)).toEqual(['edited', 20]);
  });

  it('not on an edit of its control widget', () => {
    load(fixture({ primitiveValues: ['primitive value', 'fixed'] }));
    useWorkflowStore.getState().updateNodeWidget(rootKey(9), 1, 'increment', 'control_after_generate');
    expect(valuesOf(1)).toEqual(['own a', 20]);
  });

  it('a non-virtual Primitive* node writes nothing', () => {
    const wf = fixture();
    wf.nodes[0] = { ...wf.nodes[0], type: 'PrimitiveString' };
    load(wf);
    useWorkflowStore.getState().updateNodeWidget(rootKey(9), 0, 'edited', 'value');
    expect(valuesOf(1)).toEqual(['own a', 20]);
  });

  it('after its replacement pass when the node asks for one', () => {
    const wf = fixture({ properties: { 'Run widget replace on values': true } });
    wf.nodes[2] = { ...wf.nodes[2], properties: { 'Node name for S&R': 'Reader' } };
    load(wf);
    useWorkflowStore.getState().updateNodeWidget(rootKey(9), 0, 'steps %Reader.steps%', 'value');
    expect(valuesOf(9)[0]).toBe('steps %Reader.steps%');
    expect(valuesOf(1)).toEqual(['steps 20', 20]);
  });

  it('into the target it gains when it already feeds one', () => {
    load(fixture({ links: [70] }));
    useWorkflowStore.getState().connectNodes(rootKey(9), 0, rootKey(2), 0, 'STRING');
    expect(valuesOf(2)).toEqual(['primitive value', 20]);
  });

  it('into a subgraph placeholder widget it feeds', () => {
    const wf = fixture({ links: [70] });
    wf.nodes[1] = node(1, 'sg-host', {
      inputs: [
        { name: 'image', type: 'IMAGE', link: null },
        { name: 'prompt', type: 'STRING', widget: { name: 'prompt' }, link: 70 },
      ],
      widgets_values: ['own promoted'],
    });
    (wf.links as unknown[])[0] = [70, 9, 0, 1, 1, 'STRING'];
    wf.definitions = { subgraphs: [{ id: 'sg-host', nodes: [], links: [] }] } as unknown as Workflow['definitions'];
    load(wf);
    useWorkflowStore.getState().updateNodeWidget(rootKey(9), 0, 'from primitive', 'value');
    expect(valuesOf(1)).toEqual(['from primitive']);
  });

  it('when its control advances after a run', async () => {
    const wf = fixture({ primitiveValues: [5, 'increment'], links: [70] });
    wf.nodes[0] = { ...wf.nodes[0], outputs: [{ name: 'INT', type: 'INT', links: [70] }] };
    wf.nodes[1] = node(1, 'Consumer', {
      inputs: [{ name: 'steps', type: 'INT', widget: { name: 'steps' }, link: 70 }],
      widgets_values: ['own a', 20],
    });
    (wf.links as unknown[])[0] = [70, 9, 0, 1, 0, 'INT'];
    load(wf);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
      return { ok: true, json: async () => ({ prompt_id: 'p', number: 1, node_errors: {} }) };
    }));
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    expect(valuesOf(9)[0]).toBe(6);
    expect(valuesOf(1)).toEqual(['own a', 6]);
  });

  it('before every queue', async () => {
    load(fixture());
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
      return { ok: true, json: async () => ({ prompt_id: 'p', number: 1, node_errors: {} }) };
    }));
    expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(true);
    expect(valuesOf(1)).toEqual(['primitive value', 20]);
    expect(valuesOf(2)).toEqual(['primitive value', 20]);
  });

  it('the queue-time pass leaves a workflow that already agrees untouched', () => {
    const wf = fixture({ primitiveValues: ['own a'], links: [70] });
    expect(applyAllPrimitivesToGraph(wf, nodeTypes)).toBe(wf);
  });

  it('a primitive feeding nothing writes nothing', () => {
    const wf = fixture({ links: [] });
    expect(applyAllPrimitivesToGraph(wf, nodeTypes)).toBe(wf);
  });
});
