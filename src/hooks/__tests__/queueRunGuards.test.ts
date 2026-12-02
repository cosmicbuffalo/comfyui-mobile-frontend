import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { stepSeedValue } from '@/utils/seedUtils';

const pointer = (id: number) => makeLocationPointer({ type: 'node', nodeId: id, subgraphId: null });
const node = (id: number, type = 'Any'): WorkflowNode => ({ id, itemKey: pointer(id), type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [] });
const def = (name: string) => ({ input: { required: {}, optional: {} }, input_order: { required: [], optional: [] }, output: ['LATENT'], output_name: ['LATENT'], name, display_name: name, description: '', python_module: '', category: 't', output_node: true });
const NT = { Any: def('Any'), VHS_VideoCombine: def('VHS_VideoCombine') } as unknown as NodeTypes;
const wf = (type = 'Any') => ({ last_node_id: 9, last_link_id: 0, nodes: [node(1, type)], links: [], groups: [], config: {}, version: 1 }) as unknown as Workflow;
const maps = { itemKeyByPointer: { [pointer(1)]: pointer(1) }, pointerByHierarchicalKey: { [pointer(1)]: pointer(1) } };

let settingsCalls = 0;
beforeEach(() => {
  settingsCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async (u: RequestInfo | URL) => {
    const url = String(u);
    if (url.includes('/api/prompt')) return { ok: true, status: 200, json: async () => ({ prompt_id: 'p1', node_errors: {} }) };
    if (url.includes('/api/settings')) { settingsCalls += 1; return { ok: true, json: async () => ({}) }; }
    if (url.includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    return { ok: true, json: async () => ({}) };
  }) as unknown as typeof fetch);
  const active = wf();
  const parked = wf();
  useWorkflowStore.setState({
    workflow: active, originalWorkflow: active, nodeTypes: NT, hiddenItems: {}, collapsedItems: {},
    mobileLayout: createEmptyMobileLayout(), ...maps,
    scopeStack: [{ type: 'root' }], currentWorkflowKey: null,
    sessions: [{ id: 'a' }, { id: 'b' }] as never, activeSessionId: 'a',
    parkedSessions: { b: { workflow: parked, originalWorkflow: parked, hiddenItems: {}, ...maps, seedModes: {}, seedLastValues: {} } as never },
    promptToSession: {}, isLoadingBySession: {}, lastPromptSignatureBySession: {},
    infiniteLoop: true, infiniteLoopSessionId: 'b',
  });
  useWorkflowErrorsStore.setState({ error: null, errorKind: null, nodeErrors: {}, nodeErrorsByItemKey: {}, errorCycleIndex: 0, errorsDismissed: false, sessionErrors: {}, sessionNodeErrors: {} });
});
afterEach(() => vi.unstubAllGlobals());

describe('identical-prompt infinite stop', () => {
  it('reports to the looping parked tab and leaves the on-screen tab\'s toggle alone', async () => {
    const store = useWorkflowStore.getState();
    await store.queueWorkflow(1, 'b', true);
    expect(useWorkflowErrorsStore.getState().sessionErrors.b).toBeUndefined();
    await useWorkflowStore.getState().queueWorkflow(1, 'b', true);
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
    expect(useWorkflowErrorsStore.getState().sessionErrors.b).toMatch(/Infinite generation stopped/);
    expect(useWorkflowStore.getState().infiniteLoop).toBe(true);
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBeNull();
  });

  it('turns the toggle off when the looping tab became the one on screen mid-run', async () => {
    useWorkflowStore.setState({ activeSessionId: 'b', infiniteLoopSessionId: 'b' });
    await useWorkflowStore.getState().queueWorkflow(1, 'b', true);
    await useWorkflowStore.getState().queueWorkflow(1, 'b', true);
    expect(useWorkflowErrorsStore.getState().error).toMatch(/Infinite generation stopped/);
    expect(useWorkflowStore.getState().infiniteLoop).toBe(false);
  });
});

describe('settings snapshot', () => {
  it('reads the ComfyUI settings once per Run even with VHS installed', async () => {
    const w = wf('VHS_VideoCombine');
    useWorkflowStore.setState({ workflow: w, originalWorkflow: w });
    await useWorkflowStore.getState().queueWorkflow(1);
    expect(settingsCalls).toBe(1);
  });
});

describe('seed stepping order', () => {
  it('clamps to the schema bound before snapping to the step grid', () => {
    expect(stepSeedValue({ min: 0, max: 12, step: 5 }, 10, 1)).toBe(10);
    expect(stepSeedValue({ min: 0, max: 12, step: 5 }, 0, -1)).toBe(0);
  });
});
