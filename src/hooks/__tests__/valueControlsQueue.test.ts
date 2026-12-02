import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';

const type = (name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  name, display_name: name, description: '', python_module: '', category: 'test',
  input: { required: input, optional: {} }, input_order: { required: Object.keys(input), optional: [] },
  output: ['IMAGE'], output_name: ['IMAGE'], ...extra,
});
const NODE_TYPES = {
  Source: type('Source', {
    index: ['INT', { default: 0, min: 0, max: 10, control_after_generate: true }],
    model: [['a', 'b', 'c'], { control_after_generate: true }],
  }),
  Consumer: type('Consumer', { image: ['IMAGE', {}], steps: ['INT', { min: 1, max: 4 }] }, { output: [], output_name: [], output_node: true }),
} as unknown as NodeTypes;

const pointer = (nodeId: number) => makeLocationPointer({ type: 'node', nodeId, subgraphId: null });
const node = (id: number, nodeType: string, values: unknown[], inputs: WorkflowNode['inputs'] = [], outputs: WorkflowNode['outputs'] = []): WorkflowNode => ({
  id, itemKey: pointer(id), type: nodeType, pos: [0, id * 100], size: [200, 100], flags: {}, order: id, mode: 0,
  inputs, outputs, properties: {}, widgets_values: values,
});

function load() {
  const nodes = [
    node(1, 'Source', [5, 'increment', 'a', 'increment', ''], [], [{ name: 'IMAGE', type: 'IMAGE', links: [1] }]),
    node(2, 'Consumer', [1], [{ name: 'image', type: 'IMAGE', link: 1 }, { name: 'steps', type: 'INT', link: 2, widget: { name: 'steps' } }]),
    node(3, 'PrimitiveNode', [1, 'increment'], [], [{ name: 'INT', type: 'INT', links: [2] }]),
  ];
  const keys = Object.fromEntries([1, 2, 3].map((id) => [pointer(id), pointer(id)]));
  useWorkflowStore.setState({
    workflow: { last_node_id: 3, last_link_id: 2, nodes, links: [[1, 1, 0, 2, 0, 'IMAGE'], [2, 3, 0, 2, 1, 'INT']], groups: [], config: {}, version: 1 } as unknown as Workflow,
    nodeTypes: NODE_TYPES, itemKeyByPointer: keys, pointerByHierarchicalKey: keys,
  });
}

function stubFetch() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    if (String(input).includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    return { ok: true, json: async () => ({ prompt_id: 'p1', number: 1, node_errors: {} }) };
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return () => fetchMock.mock.calls
    .filter(([url]) => String(url).includes('/api/prompt'))
    .map(([, init]) => JSON.parse(String(init?.body)).prompt as Record<string, { inputs: Record<string, unknown> }>);
}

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

describe('control_after_generate after each queued run', () => {
  it('advances non-seed INT, COMBO and PrimitiveNode controls between the runs of one batch', async () => {
    load();
    const sent = stubFetch();
    await expect(useWorkflowStore.getState().queueWorkflow(3)).resolves.toBe(true);
    const prompts = sent();
    expect(prompts.map((p) => [p['1'].inputs.index, p['1'].inputs.model, p['2'].inputs.steps])).toEqual([
      [5, 'a', 1], [6, 'b', 2], [7, 'c', 3],
    ]);
    const nodes = useWorkflowStore.getState().workflow!.nodes;
    expect(nodes.find((n) => n.id === 1)!.widgets_values).toEqual([8, 'increment', 'c', 'increment', '']);
    // The primitive stops at the max of the input it feeds.
    expect(nodes.find((n) => n.id === 3)!.widgets_values).toEqual([4, 'increment']);
  });

  it('advances nothing when the run fails to queue', async () => {
    load();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('/api/queue')
      ? { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) }
      : { ok: false, json: async () => ({ error: 'rejected', node_errors: {} }) })) as unknown as typeof fetch);
    await expect(useWorkflowStore.getState().queueWorkflow(1)).resolves.toBe(false);
    expect(useWorkflowStore.getState().workflow!.nodes.map((n) => n.widgets_values)).toEqual([
      [5, 'increment', 'a', 'increment', ''], [1], [1, 'increment'],
    ]);
  });
});
