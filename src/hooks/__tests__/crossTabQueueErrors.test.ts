import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';

const pointer = (id: number) => makeLocationPointer({ type: 'node', nodeId: id, subgraphId: null });
const node = (id: number): WorkflowNode => ({ id, itemKey: pointer(id), type: 'Any', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [] });
const NT = { Any: { input: { required: {}, optional: {} }, input_order: { required: [], optional: [] }, output: ['LATENT'], output_name: ['LATENT'], name: 'Any', display_name: 'Any', description: '', python_module: '', category: 't', output_node: true } } as unknown as NodeTypes;
const wf = () => ({ last_node_id: 9, last_link_id: 0, nodes: [node(1)], links: [], groups: [], config: {}, version: 1 }) as unknown as Workflow;
const maps = { itemKeyByPointer: { [pointer(1)]: pointer(1) }, pointerByHierarchicalKey: { [pointer(1)]: pointer(1) } };
const rejection = { error: { message: 'Prompt outputs failed validation' }, node_errors: { '1': { errors: [{ type: 'value_not_in_list', message: 'bad', details: 'x' }] } } };

const stubFetch = (promptResponse: () => unknown) => vi.stubGlobal('fetch', vi.fn(async (u: RequestInfo | URL) => {
  if (String(u).includes('/api/prompt')) return promptResponse();
  if (String(u).includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
  return { ok: true, json: async () => ({}) };
}) as unknown as typeof fetch);

beforeEach(() => {
  const active = wf();
  const parked = wf();
  useWorkflowStore.setState({
    workflow: active, originalWorkflow: active, nodeTypes: NT, hiddenItems: {}, collapsedItems: {},
    mobileLayout: createEmptyMobileLayout(), ...maps,
    scopeStack: [{ type: 'root' }], currentWorkflowKey: null,
    sessions: [{ id: 'a' }, { id: 'b' }] as never, activeSessionId: 'a',
    parkedSessions: { b: { workflow: parked, originalWorkflow: parked, hiddenItems: { [pointer(1)]: true }, ...maps, seedModes: {}, seedLastValues: {} } as never },
    promptToSession: {}, isLoadingBySession: {},
  });
  useWorkflowErrorsStore.setState({ error: null, errorKind: null, nodeErrors: {}, nodeErrorsByItemKey: {}, errorCycleIndex: 0, errorsDismissed: false, sessionErrors: {}, sessionNodeErrors: {} });
});
afterEach(() => vi.unstubAllGlobals());

describe('queue validation errors belong to the tab the run was queued from', () => {
  it('keeps a parked tab\'s rejection with that tab and leaves the active tab alone', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    const ok = await useWorkflowStore.getState().queueWorkflow(1, 'b');
    expect(ok).toBe(false);
    const errors = useWorkflowErrorsStore.getState();
    expect(errors.nodeErrors).toEqual({});
    expect(errors.nodeErrorsByItemKey).toEqual({});
    expect(errors.error).toBeNull();
    expect(errors.sessionNodeErrors.b?.byItemKey[pointer(1)]).toHaveLength(1);
    // The parked tab's hidden card is its own to reveal; the active tab has none.
    expect(useWorkflowStore.getState().parkedSessions.b.hiddenItems).toEqual({});
    expect(useWorkflowStore.getState().hiddenItems).toEqual({});

    useWorkflowStore.getState().switchToSession('b');
    const entered = useWorkflowErrorsStore.getState();
    expect(entered.nodeErrorsByItemKey[pointer(1)]).toHaveLength(1);
  });

  it('restores a parked tab\'s rejection on every visit, not only the first', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    useWorkflowStore.getState().switchToSession('b');
    useWorkflowStore.getState().switchToSession('a');
    expect(useWorkflowErrorsStore.getState().nodeErrorsByItemKey).toEqual({});
    useWorkflowStore.getState().switchToSession('b');
    const again = useWorkflowErrorsStore.getState();
    expect(again.nodeErrorsByItemKey[pointer(1)]).toHaveLength(1);
    expect(again.error).toBe('Prompt outputs failed validation');
  });

  it('restores a parked tab\'s errors when it becomes active by closing its neighbour', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    useWorkflowStore.getState().closeSession('a');
    expect(useWorkflowStore.getState().activeSessionId).toBe('b');
    const errors = useWorkflowErrorsStore.getState();
    expect(errors.nodeErrorsByItemKey[pointer(1)]).toHaveLength(1);
    expect(errors.error).toBe('Prompt outputs failed validation');
  });

  it('a clean retry for a still-parked tab also drops its old failure banner', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    expect(useWorkflowErrorsStore.getState().sessionErrors.b).toBe('Prompt outputs failed validation');
    stubFetch(() => ({ ok: true, status: 200, json: async () => ({ prompt_id: 'p2', node_errors: {} }) }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    const errors = useWorkflowErrorsStore.getState();
    expect(errors.sessionErrors.b).toBeUndefined();
    expect(errors.sessionNodeErrors.b).toBeUndefined();
    useWorkflowStore.getState().switchToSession('b');
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('a resolved tab left by opening a workflow in a new tab keeps no stale marker', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    useWorkflowStore.getState().switchToSession('b');
    useWorkflowErrorsStore.getState().setError(null);
    useWorkflowErrorsStore.getState().clearNodeErrors();
    useWorkflowStore.getState().loadWorkflow(wf(), 'other.json');
    expect(useWorkflowStore.getState().activeSessionId).not.toBe('b');
    const errors = useWorkflowErrorsStore.getState();
    expect(errors.sessionErrors.b).toBeUndefined();
    expect(errors.sessionNodeErrors.b).toBeUndefined();
  });

  it('a clean accept for a parked tab does not clear the active tab\'s badges', async () => {
    useWorkflowErrorsStore.getState().setNodeErrors({ '1': [{ type: 't', message: 'm', details: 'd' }] }, true, { [pointer(1)]: [{ type: 't', message: 'm', details: 'd' }] });
    stubFetch(() => ({ ok: true, status: 200, json: async () => ({ prompt_id: 'p1', node_errors: {} }) }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    expect(useWorkflowErrorsStore.getState().nodeErrorsByItemKey[pointer(1)]).toHaveLength(1);
  });

  it('keeps no parked record when the only error was filtered as bypassed', async () => {
    stubFetch(() => {
      const p = useWorkflowStore.getState().parkedSessions.b;
      const bypassed = { ...p.workflow, nodes: [{ ...p.workflow!.nodes[0], mode: 4 }] };
      useWorkflowStore.setState({ parkedSessions: { b: { ...p, workflow: bypassed } as never } });
      return { ok: true, status: 200, json: async () => ({ prompt_id: 'p1', node_errors: rejection.node_errors }) };
    });
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    expect(useWorkflowErrorsStore.getState().sessionNodeErrors.b).toBeUndefined();
  });

  it('drops the errors when the tab was closed before the response', async () => {
    stubFetch(() => {
      useWorkflowStore.setState({ parkedSessions: {} });
      return { ok: false, status: 400, json: async () => rejection };
    });
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    const errors = useWorkflowErrorsStore.getState();
    expect(errors.nodeErrors).toEqual({});
    expect(errors.sessionNodeErrors).toEqual({});
    expect(errors.error).toBeNull();
  });

  it('a dismissed banner stays gone, with no marker, after leaving and returning', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'a');
    expect(useWorkflowErrorsStore.getState().error).toBe('Prompt outputs failed validation');
    useWorkflowErrorsStore.getState().setErrorsDismissed(true);

    useWorkflowStore.getState().switchToSession('b');
    expect(useWorkflowErrorsStore.getState().sessionErrors.a).toBeUndefined();
    expect(useWorkflowErrorsStore.getState().sessionNodeErrors.a).toBeUndefined();

    useWorkflowStore.getState().switchToSession('a');
    const back = useWorkflowErrorsStore.getState();
    expect(back.error).toBeNull();
    expect(back.nodeErrorsByItemKey).toEqual({});
    expect(back.errorsDismissed).toBe(false);
  });

  it('an undismissed banner is still parked and restored on return', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'a');
    useWorkflowStore.getState().switchToSession('b');
    expect(useWorkflowErrorsStore.getState().sessionErrors.a).toBe('Prompt outputs failed validation');
    useWorkflowStore.getState().switchToSession('a');
    const back = useWorkflowErrorsStore.getState();
    expect(back.error).toBe('Prompt outputs failed validation');
    expect(back.errorsDismissed).toBe(false);
  });

  it('dismissing on one tab does not hide another tab\'s parked error on entry', async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => rejection }));
    await useWorkflowStore.getState().queueWorkflow(1, 'b');
    await useWorkflowStore.getState().queueWorkflow(1, 'a');
    useWorkflowErrorsStore.getState().setErrorsDismissed(true);
    useWorkflowStore.getState().switchToSession('b');
    const onB = useWorkflowErrorsStore.getState();
    expect(onB.error).toBe('Prompt outputs failed validation');
    expect(onB.errorsDismissed).toBe(false);
  });
});
