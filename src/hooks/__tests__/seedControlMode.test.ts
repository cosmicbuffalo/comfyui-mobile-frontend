import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';

const type = (name: string, input: Record<string, unknown>) => ({
  name, display_name: name, description: '', python_module: '', category: 'test',
  input: { required: input, optional: {} }, input_order: { required: Object.keys(input), optional: [] },
  output: [], output_name: [], output_node: true,
});
const NODE_TYPES = {
  Sampler: type('Sampler', { seed: ['INT', { default: 0, min: 0, max: 100, step: 5, control_after_generate: true }] }),
  Wide: type('Wide', { seed: ['INT', { default: 0, min: 0, max: 100, control_after_generate: true }] }),
} as unknown as NodeTypes;

const pointer = (nodeId: number) => makeLocationPointer({ type: 'node', nodeId, subgraphId: null });
const node = (id: number, nodeType: string, values: unknown[]): WorkflowNode => ({
  id, itemKey: pointer(id), type: nodeType, pos: [0, id * 100], size: [200, 100], flags: {}, order: id, mode: 0,
  inputs: [], outputs: [], properties: {}, widgets_values: values,
});

function load(nodeType: string, values: unknown[]) {
  const keys = { [pointer(1)]: pointer(1) };
  useWorkflowStore.setState({
    workflow: { last_node_id: 1, last_link_id: 0, nodes: [node(1, nodeType, values)], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow,
    originalWorkflow: null, nodeTypes: NODE_TYPES, itemKeyByPointer: keys, pointerByHierarchicalKey: keys,
  });
}

function stubFetch(controlMode?: string, settingsFail = false) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = String(input);
    if (url.includes('/api/settings')) {
      if (settingsFail) throw new Error('offline');
      return { ok: true, json: async () => (controlMode ? { 'Comfy.WidgetControlMode': controlMode } : {}) };
    }
    if (url.includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    return { ok: true, json: async () => ({ prompt_id: 'p1', number: 1, node_errors: {} }) };
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return () => fetchMock.mock.calls
    .filter(([url]) => String(url).includes('/api/prompt'))
    .map(([, init]) => JSON.parse(String(init?.body)).prompt['1'].inputs.seed as number);
}
const widgetSeed = () => (useWorkflowStore.getState().workflow!.nodes[0].widgets_values as unknown[])[0];

beforeEach(() => {
  useWorkflowStore.setState({
    workflow: null, originalWorkflow: null, nodeTypes: null, hiddenItems: {}, collapsedItems: {},
    mobileLayout: createEmptyMobileLayout(), itemKeyByPointer: {}, pointerByHierarchicalKey: {},
    scopeStack: [{ type: 'root' }], currentWorkflowKey: null, sessions: [], activeSessionId: null,
    parkedSessions: {}, promptToSession: {}, isLoadingBySession: {},
  });
  useWorkflowErrorsStore.setState({ error: null, errorKind: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Comfy.WidgetControlMode', () => {
  it('advances after the queue by default', async () => {
    load('Wide', [5, 'increment']);
    const sent = stubFetch();
    await useWorkflowStore.getState().queueWorkflow(2);
    expect(sent()).toEqual([5, 6]);
    expect(widgetSeed()).toBe(7);
  });

  it('in before mode the first run keeps the seed, later runs advance it before sending, and nothing advances after', async () => {
    load('Wide', [5, 'increment']);
    useWorkflowStore.setState({ originalWorkflow: structuredClone(useWorkflowStore.getState().workflow!) });
    const sent = stubFetch('before');
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(sent()).toEqual([5]);
    expect(widgetSeed()).toBe(5);
    await useWorkflowStore.getState().queueWorkflow(2);
    expect(sent()).toEqual([5, 6, 7]);
    expect(widgetSeed()).toBe(7);
  });

  it('counts a newly loaded workflow as a first run again', async () => {
    const stored = () => ({ ...useWorkflowStore.getState().workflow! } as Workflow);
    load('Wide', [5, 'increment']);
    useWorkflowStore.setState({ originalWorkflow: stored() });
    const sent = stubFetch('before');
    await useWorkflowStore.getState().queueWorkflow(2);
    expect(sent()).toEqual([5, 6]);
    load('Wide', [20, 'increment']);
    useWorkflowStore.setState({ originalWorkflow: stored() });
    await useWorkflowStore.getState().queueWorkflow(2);
    expect(sent().slice(2)).toEqual([20, 21]);
  });

  it('keeps the executed state across a save', async () => {
    load('Wide', [5, 'increment']);
    useWorkflowStore.setState({ originalWorkflow: structuredClone(useWorkflowStore.getState().workflow!) });
    const sent = stubFetch('before');
    await useWorkflowStore.getState().queueWorkflow(1);
    useWorkflowStore.getState().setSavedWorkflow(structuredClone(useWorkflowStore.getState().workflow!), 'saved.json');
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(sent()).toEqual([5, 6]);
  });

  it('keeps the executed state across a definitions refresh', async () => {
    load('Wide', [5, 'increment']);
    useWorkflowStore.setState({ originalWorkflow: structuredClone(useWorkflowStore.getState().workflow!) });
    const sent = stubFetch('before');
    await useWorkflowStore.getState().queueWorkflow(1);
    useWorkflowStore.getState().setNodeTypes({ ...NODE_TYPES });
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(sent()).toEqual([5, 6]);
  });

  it('counts a run made in after mode as executed once the setting is before', async () => {
    load('Wide', [5, 'increment']);
    useWorkflowStore.setState({ originalWorkflow: structuredClone(useWorkflowStore.getState().workflow!) });
    let sent = stubFetch();
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(widgetSeed()).toBe(6);
    sent = stubFetch('before');
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(sent()).toEqual([7]);
  });

  it('treats a setting it cannot read as after', async () => {
    load('Wide', [5, 'increment']);
    stubFetch('before', true);
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(widgetSeed()).toBe(6);
  });
});

describe('seed step', () => {
  it('increments and decrements by the declared step, as stock does', async () => {
    load('Sampler', [5, 'increment']);
    const sent = stubFetch();
    await useWorkflowStore.getState().queueWorkflow(2);
    expect(sent()).toEqual([5, 10]);
    expect(widgetSeed()).toBe(15);
  });

  it('decrements by the declared step', async () => {
    load('Sampler', [50, 'decrement']);
    const sent = stubFetch();
    await useWorkflowStore.getState().queueWorkflow(2);
    expect(sent()).toEqual([50, 45]);
    expect(widgetSeed()).toBe(40);
  });
});
