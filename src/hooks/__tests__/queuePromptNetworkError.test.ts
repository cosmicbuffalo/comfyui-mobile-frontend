import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';
import { NODE_TYPES_WAIT_MS } from '../useWorkflow/execution';

/**
 * When the /api/prompt POST dies at the network layer (weak cellular link,
 * VPN path migration), the browser rejects the fetch with a TypeError whose
 * message is browser-specific and unhelpful — Safari's is literally
 * "Load failed". The enqueue catch must replace that with an actionable
 * connection message, while still passing through real server-side errors
 * (an HTTP error response's message) untouched.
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

/** Queue once with /api/prompt rejecting with `promptError`; return the result. */
async function queueWithPromptResponse(body: unknown, status = 400): Promise<boolean> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/prompt')) {
      return { ok: false, status, json: async () => body };
    }
    if (url.includes('/api/queue')) {
      return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return useWorkflowStore.getState().queueWorkflow(1);
}

async function queueWithFailingPrompt(promptError: Error): Promise<boolean> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/prompt')) throw promptError;
    if (url.includes('/api/queue')) {
      return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
  return useWorkflowStore.getState().queueWorkflow(1);
}

beforeEach(() => {
  useWorkflowStore.setState({
    workflow: null,
    originalWorkflow: null,
    nodeTypes: null,
    hiddenItems: {},
    collapsedItems: {},
    mobileLayout: createEmptyMobileLayout(),
    itemKeyByPointer: {},
    pointerByHierarchicalKey: {},
    scopeStack: [{ type: 'root' }],
    currentWorkflowKey: null,
    sessions: [],
    activeSessionId: null,
    parkedSessions: {},
    promptToSession: {},
    isLoadingBySession: {},
  });
  useWorkflowErrorsStore.setState({
    error: null, errorKind: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('queue prompt network failures', () => {
  it('replaces the browser network-error message with an actionable one', async () => {
    loadWorkflow([makeNode(1)]);
    // Safari's exact message for a fetch killed by a dropped connection.
    const ok = await queueWithFailingPrompt(new TypeError('Load failed'));
    expect(ok).toBe(false);
    expect(useWorkflowErrorsStore.getState().error).toBe(
      'Could not reach the server — check your connection and try again.',
    );
  });

  it("recognizes Chrome's and Firefox's network-error messages too", async () => {
    for (const message of [
      'Failed to fetch',
      'NetworkError when attempting to fetch resource.',
    ]) {
      loadWorkflow([makeNode(1)]);
      await queueWithFailingPrompt(new TypeError(message));
      expect(useWorkflowErrorsStore.getState().error).toBe(
        'Could not reach the server — check your connection and try again.',
      );
    }
  });

  it('passes a non-network error message through untouched', async () => {
    loadWorkflow([makeNode(1)]);
    const ok = await queueWithFailingPrompt(new Error('CUDA out of memory'));
    expect(ok).toBe(false);
    expect(useWorkflowErrorsStore.getState().error).toBe('CUDA out of memory');
  });

  it('does not mislabel an unrelated TypeError as a connection problem', async () => {
    loadWorkflow([makeNode(1)]);
    await queueWithFailingPrompt(new TypeError("undefined is not a function"));
    expect(useWorkflowErrorsStore.getState().error).toBe('undefined is not a function');
  });
});

describe('a prompt refused for naming a model the account may not use', () => {
  // The auth node answers through validate_prompt's own shape, so this is an
  // ordinary 400 with no node_errors — the model can be named from anywhere in
  // the prompt, so there is no node to attach the error to.
  const refusal = (models: unknown) => ({
    error: {
      type: 'model_not_visible',
      message: 'A model in this workflow is not available to your account.',
      extra_info: { models },
    },
  });

  it('names which models were refused', async () => {
    // Without this the user is told a model is unavailable with no way to
    // tell which one, in a workflow that may load several.
    loadWorkflow([makeNode(1)]);
    const ok = await queueWithPromptResponse(
      refusal(['checkpoints/private.safetensors', 'loras/secret.safetensors']),
    );
    expect(ok).toBe(false);
    expect(useWorkflowErrorsStore.getState().error).toBe(
      'A model in this workflow is not available to your account.'
      + ' (checkpoints/private.safetensors, loras/secret.safetensors)',
    );
  });

  it('still reports the refusal when no models are listed', async () => {
    loadWorkflow([makeNode(1)]);
    await queueWithPromptResponse(refusal(undefined));
    expect(useWorkflowErrorsStore.getState().error).toBe(
      'A model in this workflow is not available to your account.',
    );
  });

  it('leaves an ordinary validation error alone', async () => {
    loadWorkflow([makeNode(1)]);
    await queueWithPromptResponse({ error: { message: 'Prompt has no outputs' } });
    expect(useWorkflowErrorsStore.getState().error).toBe('Prompt has no outputs');
  });
});

describe('a model refusal marks the node that held the name', () => {
  // The auth node reports these in ComfyUI's own node_errors shape, and marks
  // the node whose WIDGET held the model name rather than the loader it was
  // wired into — the loader's input is a link with nothing editable on it.
  // Nothing here is mobile-specific: the parser is the same one ComfyUI's own
  // validation feeds, which is why this needed no new handling.
  it('lights up the offending node card', async () => {
    loadWorkflow([makeNode(1)]);
    await queueWithPromptResponse({
      error: {
        type: 'model_not_visible',
        message: 'A model in this workflow is not available to your account.',
        extra_info: { models: ['checkpoints/private.safetensors'] },
      },
      node_errors: {
        '1': {
          class_type: 'PrimitiveString',
          dependent_outputs: ['9'],
          errors: [{
            type: 'model_not_visible',
            message: 'A model in this workflow is not available to your account.',
            details: 'checkpoints/private.safetensors',
            extra_info: { input_name: 'value' },
          }],
        },
      },
    });

    const nodeErrors = useWorkflowErrorsStore.getState().nodeErrors;
    expect(Object.keys(nodeErrors)).toContain('1');
    expect(nodeErrors['1'][0]).toMatchObject({
      type: 'model_not_visible',
      details: 'checkpoints/private.safetensors',
      inputName: 'value',
    });
  });
});

describe('a Run tapped before node types have loaded', () => {
  function stubQueue() {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/prompt')) return { ok: true, status: 200, json: async () => ({ prompt_id: 'p1', number: 1, node_errors: {} }) };
      if (url.includes('/api/queue')) return { ok: true, json: async () => ({ queue_running: [], queue_pending: [] }) };
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    return fetchMock;
  }
  const prompts = (fetchMock: ReturnType<typeof stubQueue>) =>
    fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/prompt')).length;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for them and then queues', async () => {
    vi.useFakeTimers();
    loadWorkflow([makeNode(1)]);
    useWorkflowStore.setState({ nodeTypes: null });
    const fetchMock = stubQueue();

    const run = useWorkflowStore.getState().queueWorkflow(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(prompts(fetchMock)).toBe(0);
    expect(useWorkflowErrorsStore.getState().error).toBeNull();

    useWorkflowStore.setState({ nodeTypes: NODE_TYPES });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await run).toBe(true);
    expect(prompts(fetchMock)).toBe(1);
  });

  it('gives up with the loading message when they never arrive', async () => {
    vi.useFakeTimers();
    loadWorkflow([makeNode(1)]);
    useWorkflowStore.setState({ nodeTypes: null });
    const fetchMock = stubQueue();

    const run = useWorkflowStore.getState().queueWorkflow(1);
    await vi.advanceTimersByTimeAsync(NODE_TYPES_WAIT_MS + 1000);
    expect(await run).toBe(false);
    expect(prompts(fetchMock)).toBe(0);
    expect(useWorkflowErrorsStore.getState().error).toMatch(/still loading/);
  });
});
