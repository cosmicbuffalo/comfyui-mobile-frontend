import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectProgressWebSocket, connectWebSocket, getHistory, getQueue, promptHasHistory, queuePrompt } from '@/api/client';
import { useQueueStore } from '@/hooks/useQueue';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { useLiveProgressStore } from '@/hooks/useLiveProgress';
import type { Workflow } from '@/api/types';
import { useWebSocket } from '../useWebSocket';
import { extractTextPreviewFromOutput, collectExecutedMediaOutputs } from '../useWebSocket/outputExtraction';
import { parseBinaryPreviewMessage } from '../useWebSocket/binaryPreview';
import {
  BACKEND_LOST_NOTICE_MIN_DOWNTIME_MS,
  getBackendReconnectMessage,
  runQueuePollTick,
} from '../useWebSocket/queuePolling';

const clientIdentity = vi.hoisted(() => ({ current: 'test-client', inUse: false, rotations: 0 }));

vi.mock('@/api/client', async () => ({
  get clientId() { return clientIdentity.current; },
  isClientIdInUse: vi.fn(async () => clientIdentity.inUse),
  rotateClientId: vi.fn(() => {
    clientIdentity.rotations += 1;
    clientIdentity.current = `rotated-${clientIdentity.rotations}`;
    return clientIdentity.current;
  }),
  reconnectDelayMs: (await vi.importActual<typeof import('@/api/client/clientIdentity')>('@/api/client/clientIdentity')).reconnectDelayMs,
  connectProgressWebSocket: vi.fn(),
  connectWebSocket: vi.fn(),
  getQueue: vi.fn(),
  getHistory: vi.fn(),
  // Resolving null is a server without the history-page route: window paging.
  getHistoryPage: vi.fn().mockResolvedValue(null),
  getHistoryCount: vi.fn().mockResolvedValue(null),
  getQueuePromptMetadata: vi.fn(async () => ({})),
  remapQueuePromptMetadata: vi.fn(async () => undefined),
  // Genuinely-lost jobs in these tests never ran, so they have no backend
  // history; the reconnect reconciliation keeps them flagged.
  promptHasHistory: vi.fn().mockResolvedValue(false),
  queuePrompt: vi.fn(),
}));

type ConnectArgs = Parameters<typeof connectWebSocket>;

interface WebSocketCallbacks {
  onOpen?: ConnectArgs[2];
  onClose?: ConnectArgs[3];
  onError?: ConnectArgs[4];
}

const mockConnectWebSocket = vi.mocked(connectWebSocket);
const mockConnectProgressWebSocket = vi.mocked(connectProgressWebSocket);
const mockGetQueue = vi.mocked(getQueue);
const mockGetHistory = vi.mocked(getHistory);
const callbacks: WebSocketCallbacks[] = [];
const sockets: WebSocket[] = [];
const progressCallbacks: Array<{
  onMessage: (message: unknown) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onError?: (error: Event) => void;
}> = [];

function mockProgressSocket() {
  mockConnectProgressWebSocket.mockReset();
  mockConnectProgressWebSocket.mockImplementation((onMessage, onOpen, onClose, onError) => {
    progressCallbacks.push({ onMessage, onOpen, onClose, onError });
    return {
      readyState: WebSocket.OPEN,
      close: vi.fn(),
    } as unknown as WebSocket;
  });
}

function setSocketReadyState(socket: WebSocket, readyState: number) {
  (socket as unknown as { readyState: number }).readyState = readyState;
}

function WebSocketHarness() {
  useWebSocket();
  return null;
}

describe('backend reconnect notices', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    callbacks.length = 0;
    sockets.length = 0;
    progressCallbacks.length = 0;
    mockProgressSocket();
    useLiveProgressStore.getState().reset();
    mockConnectWebSocket.mockReset();
    mockGetQueue.mockResolvedValue({ queue_running: [], queue_pending: [] });
    mockGetHistory.mockResolvedValue({});
    mockConnectWebSocket.mockImplementation(
      (_clientId, _onMessage, onOpen, onClose, onError) => {
        const socket = {
          readyState: WebSocket.OPEN,
          close: vi.fn(),
        } as unknown as WebSocket;
        callbacks.push({ onOpen, onClose, onError });
        sockets.push(socket);
        return socket;
      },
    );
    useQueueStore.setState({
      running: [],
      pending: [],
      completing: [],
      isLoading: false,
      lastExecutedId: null,
      localPromptOrder: {},
      nextLocalPromptOrder: 1,
      livePromptOutputs: {},
      queueItemExpanded: {},
      queueItemUserToggled: {},
      queueItemHideImages: {},
      showQueueMetadata: false,
      previewVisibility: {},
      previewVisibilityDefault: false,
      shadowQueueJobs: {},
      recoverableJobIds: [],
    });
    useWorkflowErrorsStore.setState({
      error: null,
      nodeErrors: {},
      errorCycleIndex: 0,
      errorsDismissed: false,
    });
    useGenerationSettingsStore.setState({
      infiniteModeEnabled: false,
    });
    useWorkflowStore.setState({
      nodeTypes: null,
      activeSessionId: null,
      promptToSession: {},
      isExecuting: true,
      executingNodeId: '12',
      executingNodeHierarchicalKey: 'root/node:12',
      executingNodePath: '12',
      executingPromptId: 'lost-prompt',
      progress: 42,
      executionStartTime: Date.now() - 10_000,
      isStopping: true,
      infiniteLoop: true,
      infiniteLoopSessionId: 'lost-session',
      parkedSessions: {},
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  function seedRecoverableJob(promptId: string) {
    useQueueStore.setState({
      shadowQueueJobs: {
        [promptId]: {
          originalPromptId: promptId,
          prompt: {},
          outputsToExecute: [],
          number: 1,
          status: 'pending',
          queuedAt: 0,
        },
      },
    });
  }

  async function disconnectThenReconnect(downtimeMs: number) {
    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      await callbacks[0].onOpen?.();
    });

    expect(useWorkflowErrorsStore.getState().error).toBeNull();

    await act(async () => {
      setSocketReadyState(sockets[0], WebSocket.CLOSED);
      callbacks[0].onClose?.();
    });

    // The disconnect alone must never raise the popup — we can't yet know
    // whether it lasts or costs us any jobs.
    expect(useWorkflowErrorsStore.getState().error).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(downtimeMs);
    });
    await act(async () => {
      await callbacks[1].onOpen?.();
    });
  }

  async function renderAndFailHandshake(index: number, inUse: boolean) {
    clientIdentity.inUse = inUse;
    await act(async () => {
      setSocketReadyState(sockets[index], WebSocket.CLOSED);
      callbacks[index].onClose?.();
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  describe('client id refused or server unreachable', () => {
    beforeEach(() => {
      clientIdentity.current = 'test-client';
      clientIdentity.inUse = false;
      clientIdentity.rotations = 0;
    });

    it('takes a new client id at once when another socket holds this one, instead of retrying it', async () => {
      await act(async () => {
        root.render(createElement(WebSocketHarness));
      });
      expect(mockConnectWebSocket.mock.calls[0][0]).toBe('test-client');

      await renderAndFailHandshake(0, true);

      expect(mockConnectWebSocket).toHaveBeenCalledTimes(2);
      expect(mockConnectWebSocket.mock.calls[1][0]).toBe('rotated-1');
    });

    it('keeps its client id and backs off while the handshake keeps failing for another reason', async () => {
      await act(async () => {
        root.render(createElement(WebSocketHarness));
      });

      await renderAndFailHandshake(0, false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
      expect(mockConnectWebSocket).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(mockConnectWebSocket).toHaveBeenCalledTimes(2);

      await renderAndFailHandshake(1, false);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(mockConnectWebSocket).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(mockConnectWebSocket).toHaveBeenCalledTimes(3);
      expect(mockConnectWebSocket.mock.calls.map((call) => call[0])).toEqual(['test-client', 'test-client', 'test-client']);
    });

    it('starts the backoff over once a connection opens', async () => {
      await act(async () => {
        root.render(createElement(WebSocketHarness));
      });
      await renderAndFailHandshake(0, false);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await act(async () => { await callbacks[1].onOpen?.(); });

      await renderAndFailHandshake(1, false);
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(mockConnectWebSocket).toHaveBeenCalledTimes(3);
    });
  });

  it('surfaces a backend interruption only after a long outage that lost jobs', async () => {
    seedRecoverableJob('lost-prompt');

    await disconnectThenReconnect(BACKEND_LOST_NOTICE_MIN_DOWNTIME_MS + 1000);

    expect(useWorkflowErrorsStore.getState().error).toBe(
      'Backend connection restored after 6s. ComfyUI may have restarted; running jobs may have been interrupted.',
    );
    // Stale execution state is still cleared regardless of whether we notify.
    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: false,
      executingNodeId: null,
      executingNodeHierarchicalKey: null,
      executingNodePath: null,
      executingPromptId: null,
      progress: 0,
      isStopping: false,
      infiniteLoop: false,
      infiniteLoopSessionId: null,
    });
  });

  it('stays silent for a brief disconnect even when jobs were lost', async () => {
    seedRecoverableJob('lost-prompt');

    await disconnectThenReconnect(2000);

    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('stays silent for a long outage when no jobs were lost', async () => {
    await disconnectThenReconnect(BACKEND_LOST_NOTICE_MIN_DOWNTIME_MS + 1000);

    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('restores execution state from the backend queue on initial page load', async () => {
    mockGetQueue.mockResolvedValue({
      queue_running: [[3, 'backend-running-prompt', { sampler: {} }, {}, ['9']]],
      queue_pending: [],
    });

    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      await callbacks[0].onOpen?.();
    });

    expect(useQueueStore.getState().running[0]).toMatchObject({
      number: 3,
      prompt_id: 'backend-running-prompt',
      prompt: { sampler: {} },
      outputs_to_execute: ['9'],
    });
    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: true,
      executingPromptId: 'backend-running-prompt',
      progress: 0,
    });
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('feeds the cached-aware mobile progress socket into one atomic snapshot', async () => {
    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      progressCallbacks[0].onOpen?.();
      progressCallbacks[0].onMessage({
        prompt_id: 'p1',
        value: 10,
        max: 20,
        nodes_total: 10,
        nodes_done: 4,
        node_name: 'KSampler',
      });
    });

    expect(useLiveProgressStore.getState()).toMatchObject({
      isConnected: true,
      snapshot: {
        promptId: 'p1',
        nodeName: 'KSampler',
        nodeProgressPercent: 50,
        overallProgressPercent: 45,
      },
    });
    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: true,
      executingPromptId: 'p1',
      progress: 50,
    });
  });

  it('replaces a stale prompt id when the server-wide progress stream advances', async () => {
    useWorkflowStore.setState({
      isExecuting: true,
      executingPromptId: 'old-prompt',
      progress: 90,
    });
    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      progressCallbacks[0].onMessage({
        prompt_id: 'next-prompt',
        value: 3,
        max: 10,
        nodes_total: 8,
        nodes_done: 2,
        node_name: 'KSampler',
      });
    });

    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: true,
      executingPromptId: 'next-prompt',
      progress: 30,
    });
    expect(useLiveProgressStore.getState().snapshot).toMatchObject({
      promptId: 'next-prompt',
      overallProgressPercent: 29,
    });
  });

  it('ignores the finished-run snapshot the server sends on connect', async () => {
    useWorkflowStore.setState({ isExecuting: false, executingPromptId: null, progress: 0 });
    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    // The backend registry still names the last prompt once it has finished,
    // and every new client is handed that snapshot the moment it connects. It
    // reports no running node, so a page refresh over an idle server must not
    // resurrect the run as a live one (which flashed the progress card).
    await act(async () => {
      progressCallbacks[0].onOpen?.();
      progressCallbacks[0].onMessage({
        prompt_id: 'finished-prompt',
        value: 0,
        max: 0,
        nodes_total: 6,
        nodes_done: 6,
        node_name: null,
      });
    });

    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: false,
      executingPromptId: null,
    });
  });

  it('resumes a restored infinite loop when its session has no live prompt', async () => {
    const queueWorkflow = vi.fn(async () => true);
    useGenerationSettingsStore.setState({ infiniteModeEnabled: true });
    useWorkflowStore.setState({
      activeSessionId: 'loop-session',
      sessions: [{ id: 'loop-session' }],
      infiniteLoop: true,
      infiniteLoopSessionId: 'loop-session',
      nodeTypes: null,
      queueWorkflow,
    });

    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      await callbacks[0].onOpen?.();
    });

    expect(queueWorkflow).not.toHaveBeenCalled();

    await act(async () => {
      useWorkflowStore.setState({ nodeTypes: {} });
    });

    expect(queueWorkflow).toHaveBeenCalledTimes(1);
    expect(queueWorkflow).toHaveBeenCalledWith(1, 'loop-session', true);
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe('loop-session');

    await act(async () => {
      useQueueStore.setState({ running: [], pending: [], completing: [] });
    });
    expect(queueWorkflow).toHaveBeenCalledTimes(1);
  });

  it('does not auto-start or clear the arm guard from a pre-existing session run', async () => {
    const queueWorkflow = vi.fn(async () => true);
    useGenerationSettingsStore.setState({ infiniteModeEnabled: true });
    // infiniteLoopAwaitingRun mirrors what setInfiniteLoop(true) sets when the
    // user toggles the button live (vs a reload-restored loop, where it's false).
    useWorkflowStore.setState({
      activeSessionId: 'loop-session',
      sessions: [{ id: 'loop-session' }],
      infiniteLoop: true,
      infiniteLoopSessionId: 'loop-session',
      infiniteLoopAwaitingRun: true,
      nodeTypes: {},
      queueWorkflow,
    });

    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      await callbacks[0].onOpen?.();
    });

    // Arming alone must not enqueue — the Run button starts generation.
    expect(queueWorkflow).not.toHaveBeenCalled();

    // A live prompt for the session does NOT clear the arm guard: it may be a
    // pre-existing manual run that was already queued when infinite mode was
    // armed. Only an actual loop Run (queueWorkflow) clears the guard, so the
    // loop stays merely armed and never auto-starts off pre-existing items.
    await act(async () => {
      useWorkflowStore.setState({ promptToSession: { 'run-1': 'loop-session' } });
      useQueueStore.setState({
        running: [{ number: 1, prompt_id: 'run-1', prompt: {}, extra: {}, outputs_to_execute: [] }],
        pending: [],
        completing: [],
      });
    });
    expect(useWorkflowStore.getState().infiniteLoopAwaitingRun).toBe(true);
    expect(queueWorkflow).not.toHaveBeenCalled();

    // Draining those pre-existing items must still not auto-start the loop while
    // it's only armed — the user starts it with Run.
    await act(async () => {
      useQueueStore.setState({ running: [], pending: [], completing: [] });
    });
    expect(queueWorkflow).not.toHaveBeenCalled();
  });

  it('does not auto-start an armed loop owned by a parked tab', async () => {
    const queueWorkflow = vi.fn(async () => true);
    useGenerationSettingsStore.setState({ infiniteModeEnabled: true });
    // The loop was armed (never run) in 'loop-session', then the user switched
    // to another tab: the guard must survive the switch and block auto-start.
    useWorkflowStore.setState({
      activeSessionId: 'other-session',
      sessions: [{ id: 'other-session' }, { id: 'loop-session' }],
      parkedSessions: {
        'loop-session': {} as never,
      },
      infiniteLoop: false,
      infiniteLoopSessionId: 'loop-session',
      infiniteLoopAwaitingRun: true,
      nodeTypes: {},
      queueWorkflow,
    });

    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      await callbacks[0].onOpen?.();
    });

    expect(queueWorkflow).not.toHaveBeenCalled();
    expect(useWorkflowStore.getState().infiniteLoopAwaitingRun).toBe(true);
  });

  it('does not duplicate a restored infinite loop prompt still on the backend', async () => {
    const queueWorkflow = vi.fn(async () => true);
    mockGetQueue.mockResolvedValue({
      queue_running: [[3, 'loop-prompt', { sampler: {} }, {}, ['9']]],
      queue_pending: [],
    });
    useGenerationSettingsStore.setState({ infiniteModeEnabled: true });
    useWorkflowStore.setState({
      activeSessionId: 'loop-session',
      sessions: [{ id: 'loop-session' }],
      infiniteLoop: true,
      infiniteLoopSessionId: 'loop-session',
      promptToSession: { 'loop-prompt': 'loop-session' },
      nodeTypes: {},
      queueWorkflow,
    });

    await act(async () => {
      root.render(createElement(WebSocketHarness));
    });
    await act(async () => {
      await callbacks[0].onOpen?.();
    });

    expect(queueWorkflow).not.toHaveBeenCalled();
    expect(useWorkflowStore.getState().infiniteLoopSessionId).toBe('loop-session');
  });

  it('formats longer reconnect durations', () => {
    expect(getBackendReconnectMessage(65_000)).toBe(
      'Backend connection restored after 1m 5s. ComfyUI may have restarted; running jobs may have been interrupted.',
    );
  });
});

describe('extractTextPreviewFromOutput', () => {
  it.each([0, 42, -7])('shows Display Int numeric text %s', value => {
    expect(extractTextPreviewFromOutput({ text: [value] })).toBe(String(value));
  });

  it('shows no text for a Preview 3D result, which reports its model path', () => {
    expect(extractTextPreviewFromOutput({ result: ['example-outputs/torus-knot.glb', { zoom: 1 }, null] })).toBeNull();
    expect(extractTextPreviewFromOutput({
      '3d': [{ filename: 'mesh.glb', subfolder: '', type: 'output' }], result: ['mesh.glb'],
    })).toBeNull();
  });

  it('extracts text from explicit text-like fields', () => {
    expect(
      extractTextPreviewFromOutput({
        result: [{ text: 'hello world' }],
      })
    ).toBe('hello world');
  });

  it('does not treat media filenames as text preview', () => {
    expect(
      extractTextPreviewFromOutput({
        images: [{ filename: 'preview.png', subfolder: 'temp', type: 'temp' }],
      })
    ).toBeNull();
  });

  it('prefers text when both media and text payloads exist', () => {
    expect(
      extractTextPreviewFromOutput({
        images: [{ filename: 'preview.png', subfolder: 'temp', type: 'temp' }],
        text: ['real preview text'],
      })
    ).toBe('real preview text');
  });
});

describe('collectExecutedMediaOutputs', () => {
  it('treats a null output as nothing to collect', () => {
    // An `executed` message can carry no output at all. Indexing it threw out
    // of the whole message handler, and the socket's catch reported that as
    // "[WS] Failed to parse message" — so the rest of the message's work was
    // skipped and the reason it was skipped was misdescribed.
    expect(collectExecutedMediaOutputs(null)).toEqual([]);
    expect(collectExecutedMediaOutputs(undefined)).toEqual([]);
  });

  it('collects video descriptors regardless of the standard bucket a node uses', () => {
    expect(collectExecutedMediaOutputs({
      // Native SaveVideo currently publishes PreviewVideo entries here.
      images: [{ filename: 'core.mp4', subfolder: 'video', type: 'output' }],
      // VideoHelperSuite publishes its video combine entries here.
      gifs: [{ filename: 'vhs.webm', subfolder: '', type: 'temp', format: 'video/webm' }],
      videos: [{ filename: 'custom.mov', subfolder: 'clips', type: 'output' }],
    })).toEqual([
      { filename: 'core.mp4', subfolder: 'video', type: 'output' },
      { filename: 'vhs.webm', subfolder: '', type: 'temp', format: 'video/webm' },
      { filename: 'custom.mov', subfolder: 'clips', type: 'output' },
    ]);
  });

  it('preserves mixed-media order, removes duplicates, and ignores malformed entries', () => {
    const repeated = { filename: 'same.mp4', subfolder: '', type: 'output' };
    expect(collectExecutedMediaOutputs({
      images: [
        { filename: 'still.png', subfolder: '', type: 'output' },
        repeated,
        { filename: 'missing-type.mp4', subfolder: '' },
      ],
      gifs: [repeated, null],
      videos: [{ filename: 'last.mkv', subfolder: 'batch', type: 'output' }],
    })).toEqual([
      { filename: 'still.png', subfolder: '', type: 'output' },
      repeated,
      { filename: 'last.mkv', subfolder: 'batch', type: 'output' },
    ]);
  });

  it('normalizes DenoVideoPreview and gives its overwritten filename a run identity', () => {
    expect(collectExecutedMediaOutputs({
      deno_video_preview: [{
        filename: 'deno_preview_7.mp4',
        subfolder: 'deno_video_preview',
        type: 'temp',
        frame_rate: 24,
      }],
    }, 'run-2')).toEqual([expect.objectContaining({
      filename: 'deno_preview_7.mp4',
      type: 'temp',
      frame_rate: 24,
      cacheToken: 'run-2',
    })]);
  });

  it('gives ordinary outputs a per-execution cache identity', () => {
    expect(collectExecutedMediaOutputs({
      images: [{ filename: 'reused.png', subfolder: '', type: 'output' }],
    }, 'prompt-new')).toEqual([{
      filename: 'reused.png',
      subfolder: '',
      type: 'output',
      cacheToken: 'prompt-new',
    }]);
  });
});

describe('parseBinaryPreviewMessage', () => {
  const blobBytes = (blob: Blob): Promise<Uint8Array> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(blob);
  });

  // The golden frame is generated by scripts/capture-vhs-latent-frame.py from
  // VHS's own packing code plus ComfyUI's encode_bytes, so it is the one input
  // in this file that does not restate our beliefs about the layout back at us.
  const goldenVhsFrame = (): {
    frame: ArrayBuffer;
    expected: { nodeId: string; index: number; jpeg: Uint8Array };
  } => {
    const fixture = JSON.parse(readFileSync(
      resolve(process.cwd(), 'src/hooks/__tests__/fixtures/vhs-latent-frame.json'),
      'utf-8',
    )) as {
      expected: { nodeId: string; index: number; jpegBase64: string };
      frameBase64: string;
    };
    const decode = (b64: string) => Uint8Array.from(Buffer.from(b64, 'base64'));
    const frame = decode(fixture.frameBase64);
    return {
      frame: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength),
      expected: {
        nodeId: fixture.expected.nodeId,
        index: fixture.expected.index,
        jpeg: decode(fixture.expected.jpegBase64),
      },
    };
  };

  const IMAGE_MAGIC: Array<[string, number[]]> = [
    ['JPEG', [0xff, 0xd8]],
    ['PNG', [0x89, 0x50, 0x4e, 0x47]],
    ['GIF', [0x47, 0x49, 0x46]],
    ['RIFF/WebP', [0x52, 0x49, 0x46, 0x46]],
    ['BMP', [0x42, 0x4d]],
  ];
  const startsWithImageMagic = (bytes: Uint8Array): boolean =>
    IMAGE_MAGIC.some(([, magic]) => magic.every((b, i) => bytes[i] === b));

  beforeEach(() => {
    // The parser warns once per session on an undecodable frame; keep it out of
    // the test output without asserting on it.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('keeps ordinary Comfy preview image bytes intact', async () => {
    const bytes = new Uint8Array(12);
    new DataView(bytes.buffer).setUint32(0, 1, false);
    new DataView(bytes.buffer).setUint32(4, 1, false);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 8);
    const parsed = parseBinaryPreviewMessage(bytes.buffer);
    if (parsed?.kind === "text") throw new Error("Expected an image envelope");
    expect(parsed?.kind).toBe('image');
    expect(await blobBytes(parsed!.blob)).toEqual(
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
  });

  it('strips VHS frame index and Pascal node-id headers from animated latent JPEGs', async () => {
    // Byte-for-byte what VHS puts on the wire. process_previews() writes
    // `(1).to_bytes(4) * 2` then the index then a 16p node id, and
    // PromptServer.encode_bytes prepends the event type — so THREE uint32s
    // precede the index and the JPEG starts at 32. Building the fixture with
    // one word too few is what let the real envelope fall through to the stock
    // branch and hand the <img> 24 bytes of protocol garbage.
    const bytes = new Uint8Array(36);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1, false); // event type (prepended by encode_bytes)
    view.setUint32(4, 1, false); // VHS word 1, read by Comfy as the image type
    view.setUint32(8, 1, false); // VHS word 2
    view.setUint32(12, 3, false); // frame index
    const id = new TextEncoder().encode('50:7');
    bytes[16] = id.length;
    bytes.set(id, 17);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 32);
    const parsed = parseBinaryPreviewMessage(bytes.buffer);
    if (parsed?.kind === "text") throw new Error("Expected an image envelope");
    expect(parsed).toMatchObject({ kind: 'vhs', nodeId: '50:7', index: 3 });
    expect(await blobBytes(parsed!.blob)).toEqual(
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
  });

  it('decodes a modern JSON-prefixed envelope and rejects a truncated one', () => {
    const json = new TextEncoder().encode('{"image_type":"PNG"}');
    const bytes = new Uint8Array(8 + json.length + 4);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 4, false);
    view.setUint32(4, json.length, false);
    bytes.set(json, 8);
    bytes.set([0x89, 0x50, 0x4e, 0x47], 8 + json.length);
    const parsed = parseBinaryPreviewMessage(bytes.buffer);
    if (parsed?.kind === "text") throw new Error("Expected an image envelope");
    expect(parsed?.kind).toBe('image');
    expect(parsed?.blob.type).toBe('image/png');

    // Fewer than 4 payload bytes cannot be an image; the parser must not
    // wrap them in a mislabeled Blob.
    const truncated = bytes.slice(0, 8 + json.length + 2);
    expect(parseBinaryPreviewMessage(truncated.buffer)).toBeNull();
  });

  it('keeps the metadata a modern envelope names, as stock hands it to b_preview_with_metadata', () => {
    const json = new TextEncoder().encode(JSON.stringify({
      image_type: 'image/png', node_id: '7', display_node_id: '8', parent_node_id: '9', real_node_id: '7', prompt_id: 'job-1',
    }));
    const bytes = new Uint8Array(8 + json.length + 4);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 4, false);
    view.setUint32(4, json.length, false);
    bytes.set(json, 8);
    bytes.set([0x89, 0x50, 0x4e, 0x47], 8 + json.length);
    expect(parseBinaryPreviewMessage(bytes.buffer)).toMatchObject({
      kind: 'image',
      metadata: { nodeId: '7', displayNodeId: '8', parentNodeId: '9', realNodeId: '7', jobId: 'job-1' },
    });
  });

  it('does not mistake ordinary JPEG payload bytes for a VHS envelope', () => {
    const bytes = new Uint8Array(40);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1, false);
    view.setUint32(4, 1, false);
    bytes.set([0xff, 0xd8], 8);
    bytes[16] = 4; // Plausible VHS id length in ordinary compressed data.
    bytes.set([0xff, 0xd8], 32); // Plausible nested JPEG marker by coincidence.
    expect(parseBinaryPreviewMessage(bytes.buffer)?.kind).toBe('image');
  });

  it('decodes the golden VHS envelope captured from upstream', async () => {
    const { frame, expected } = goldenVhsFrame();
    const parsed = parseBinaryPreviewMessage(frame);
    if (parsed?.kind === 'text') throw new Error('Expected an image envelope');
    expect(parsed).toMatchObject({
      kind: 'vhs',
      nodeId: expected.nodeId,
      index: expected.index,
    });
    expect(await blobBytes(parsed!.blob)).toEqual(expected.jpeg);
  });

  it('never hands back a Blob that is not a real image', async () => {
    const stock = (magic: number[]) => {
      const bytes = new Uint8Array(8 + magic.length);
      new DataView(bytes.buffer).setUint32(0, 1, false);
      new DataView(bytes.buffer).setUint32(4, 1, false);
      bytes.set(magic, 8);
      return bytes.buffer;
    };
    const withMetadata = (magic: number[]) => {
      const json = new TextEncoder().encode('{"image_type":"image/jpeg"}');
      const bytes = new Uint8Array(8 + json.length + magic.length);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, 4, false);
      view.setUint32(4, json.length, false);
      bytes.set(json, 8);
      bytes.set(magic, 8 + json.length);
      return bytes.buffer;
    };

    const frames = [
      goldenVhsFrame().frame,
      ...IMAGE_MAGIC.map(([, magic]) => stock([...magic, 0x00, 0x00, 0x00, 0x00])),
      ...IMAGE_MAGIC.map(([, magic]) => withMetadata([...magic, 0x00, 0x00, 0x00, 0x00])),
    ];

    for (const frame of frames) {
      const parsed = parseBinaryPreviewMessage(frame);
      if (parsed?.kind === 'text') throw new Error('Expected an image envelope');
      expect(parsed).not.toBeNull();
      // The whole failure mode of the 3.1.2 outage was a Blob whose first bytes
      // were protocol, not pixels. No decoded result may ever start that way.
      expect(startsWithImageMagic(await blobBytes(parsed!.blob))).toBe(true);
    }
  });

  it('rejects a VHS frame packed one word short instead of mislabeling it', () => {
    // Exactly the layout the parser used to assume: VHS's second leading word
    // missing, so the index sits at 8 and the JPEG at 28. Shipping this as
    // `kind: 'image'` is what let a broken envelope look like a working one —
    // an undecodable frame must be a null, and loud.
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1, false);
    view.setUint32(4, 1, false);
    view.setUint32(8, 3, false);
    const id = new TextEncoder().encode('50:7');
    bytes[12] = id.length;
    bytes.set(id, 13);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 28);
    expect(parseBinaryPreviewMessage(bytes.buffer)).toBeNull();
  });
});

describe('runQueuePollTick', () => {
  const makeItem = (promptId: string) =>
    ({ number: 1, prompt_id: promptId, prompt: {}, extra: {}, outputs_to_execute: [] }) as never;

  afterEach(() => {
    useQueueStore.setState({ running: [], pending: [], completing: [] });
  });

  it('does nothing when the queue is idle', async () => {
    useQueueStore.setState({ running: [], pending: [], completing: [] });
    const fetchQueue = vi.fn(async () => {});
    const fetchHistory = vi.fn(async () => {});

    await runQueuePollTick(fetchQueue, fetchHistory);

    expect(fetchQueue).not.toHaveBeenCalled();
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it('skips the heavy history fetch while a prompt is still running and nothing has completed', async () => {
    useQueueStore.setState({ running: [makeItem('run-1')], completing: [] });
    // Queue unchanged after refresh: the prompt is still executing.
    const fetchQueue = vi.fn(async () => {});
    const fetchHistory = vi.fn(async () => {});

    await runQueuePollTick(fetchQueue, fetchHistory);

    expect(fetchQueue).toHaveBeenCalledTimes(1);
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it('pulls history once a finished prompt is awaiting finalization', async () => {
    useQueueStore.setState({ running: [makeItem('run-1')], completing: [] });
    // fetchQueue moves the finished prompt out of `running` into `completing`.
    const fetchQueue = vi.fn(async () => {
      useQueueStore.setState({ running: [], completing: [makeItem('run-1')] });
    });
    const fetchHistory = vi.fn(async () => {});

    await runQueuePollTick(fetchQueue, fetchHistory);

    expect(fetchQueue).toHaveBeenCalledTimes(1);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
  });

  it('keeps pulling history while a completing card is stuck awaiting its history record', async () => {
    useQueueStore.setState({ running: [], completing: [makeItem('stuck-1')] });
    const fetchQueue = vi.fn(async () => {});
    const fetchHistory = vi.fn(async () => {});

    await runQueuePollTick(fetchQueue, fetchHistory);

    expect(fetchQueue).toHaveBeenCalledTimes(1);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
  });
});

// Drives real websocket frames through useWebSocket's message handler to verify
// that a run whose owning tab was closed mid-generation (an "orphaned" prompt)
// can never paint its outputs/error onto the now-active tab — while an unmapped
// (e.g. desktop-queued) prompt still routes to the active tab as before.
describe('orphaned closed-tab run routing', () => {
  let container: HTMLDivElement;
  let root: Root;
  let onMessage: ((msg: unknown) => void) | undefined;
  let onBinaryMessage: ((data: ArrayBuffer) => void) | undefined;

  const emptyWorkflow = {
    nodes: [],
    links: [],
    groups: [],
    config: {},
    version: 1,
    last_node_id: 0,
    last_link_id: 0,
  } as Workflow;
  const sampleOutput = {
    node: '5',
    output: { images: [{ filename: 'x.png', subfolder: '', type: 'output' }] },
  };

  beforeEach(() => {
    callbacks.length = 0;
    sockets.length = 0;
    progressCallbacks.length = 0;
    onMessage = undefined;
    onBinaryMessage = undefined;
    mockProgressSocket();
    useLiveProgressStore.getState().reset();
    mockConnectWebSocket.mockReset();
    mockGetQueue.mockResolvedValue({ queue_running: [], queue_pending: [] });
    mockGetHistory.mockResolvedValue({});
    mockConnectWebSocket.mockImplementation(
      (_clientId, handleMessage, onOpen, onClose, onError, handleBinaryMessage) => {
        onMessage = handleMessage as (msg: unknown) => void;
        onBinaryMessage = handleBinaryMessage;
        const socket = { readyState: WebSocket.OPEN, close: vi.fn() } as unknown as WebSocket;
        callbacks.push({ onOpen, onClose, onError });
        sockets.push(socket);
        return socket;
      },
    );
    useQueueStore.setState({
      running: [], pending: [], completing: [], isLoading: false,
      lastExecutedId: null, localPromptOrder: {}, nextLocalPromptOrder: 1,
      livePromptOutputs: {}, queueItemExpanded: {}, queueItemUserToggled: {},
      queueItemHideImages: {}, showQueueMetadata: false, previewVisibility: {},
      previewVisibilityDefault: false, shadowQueueJobs: {}, recoverableJobIds: [],
    });
    useWorkflowErrorsStore.setState({
      error: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false, sessionErrors: {},
    });
    useGenerationSettingsStore.setState({ infiniteModeEnabled: false });
    useWorkflowStore.setState({
      activeSessionId: 'active',
      sessions: [{ id: 'active' }],
      parkedSessions: {},
      // 'orphan-prompt' maps to a session that is neither active nor parked → its
      // tab was closed mid-run. 'desktop-prompt' has no mapping → routes to active.
      promptToSession: { 'orphan-prompt': 'closed-session' },
      workflow: emptyWorkflow,
      nodeOutputs: {},
      nodeKjPreviews: {},
      promptOutputs: {},
      isExecuting: false,
      executingNodeId: null,
      executingNodeHierarchicalKey: null,
      executingNodePath: null,
      executingPromptId: null,
      progress: 0,
      latentPreviews: {},
      latentPreviewByPrompt: {},
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mount() {
    await act(async () => { root.render(createElement(WebSocketHarness)); });
    await act(async () => { await callbacks[0].onOpen?.(); });
  }

  // Some handlers fire-and-forget a fetchQueue/fetchHistory; flush those inside
  // act so their trailing state updates don't escape it.
  async function fire(msg: unknown) {
    await act(async () => {
      onMessage?.(msg);
      await Promise.resolve();
    });
  }

  it.each(['active', 'bg'])('keeps SaveImageWebsocket binary frames after completion in %s', async owner => {
    let seq = 0;
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => `blob:binary-${++seq}`;
      static revokeObjectURL = revoke;
    });
    const workflow = { ...emptyWorkflow, nodes: [{
      id: 9, itemKey: 'root/node:9', type: 'SaveImageWebsocket', inputs: [], outputs: [],
      pos: [0, 0], size: [200, 200], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [],
    }] } as Workflow;
    useWorkflowStore.setState({
      workflow, expandedNodeIdMap: { '9': 'root/node:9' }, expandedNodePathMap: {},
      promptToSession: { 'binary-prompt': owner },
      parkedSessions: owner === 'bg' ? { bg: {
        workflow, expandedNodeIdMap: { '9': 'root/node:9' }, expandedNodePathMap: {}, pointerByHierarchicalKey: {},
        promptOutputs: {}, nodeOutputs: {}, latentPreviews: {}, latentPreviewTiles: {},
      } as never } : {},
    });
    await mount();
    await fire({ type: 'executing', data: { node: '9', prompt_id: 'binary-prompt' } });
    const bytes = new Uint8Array(12);
    new DataView(bytes.buffer).setUint32(0, 1, false);
    new DataView(bytes.buffer).setUint32(4, 1, false);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 8);
    useGenerationSettingsStore.setState({ lowResourceMode: false });
    await act(async () => { onBinaryMessage?.(bytes.buffer); });
    const session = () => owner === 'bg' ? useWorkflowStore.getState().parkedSessions.bg : useWorkflowStore.getState();
    const frame = session().latentPreviews['root/node:9'];
    expect(frame).toMatch(/^blob:binary-/);
    const queueFrame = useWorkflowStore.getState().latentPreviewByPrompt['binary-prompt'].url;
    expect(frame).not.toBe(queueFrame);
    await fire({ type: 'executing', data: { node: null, prompt_id: 'binary-prompt' } });
    await fire({ type: 'status', data: { status: { exec_info: { queue_remaining: 0 } } } });
    expect(session().latentPreviews['root/node:9']).toBe(frame);
    expect(revoke).not.toHaveBeenCalledWith(frame);
    useWorkflowStore.getState().clearQueueLatentPreviews();
    expect(revoke).toHaveBeenCalledWith(queueFrame);
    expect(revoke).not.toHaveBeenCalledWith(frame);
    await fire({ type: 'executing', data: { node: '9', prompt_id: 'binary-prompt' } });
    await act(async () => { onBinaryMessage?.(bytes.buffer); });
    expect(session().latentPreviews['root/node:9']).not.toBe(frame);
    expect(revoke).toHaveBeenCalledWith(frame);
  });

  // The progress socket is a second connection: on a fast (cached) run its
  // terminal frame can overtake the core socket's node start and image.
  it.each(['before', 'after'])('shows a SaveImageWebsocket frame when the progress socket reports the run finished %s the node starts', async (order) => {
    let seq = 0;
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => `blob:binary-${++seq}`;
      static revokeObjectURL = vi.fn();
    });
    const workflow = { ...emptyWorkflow, nodes: [{
      id: 9, itemKey: 'root/node:9', type: 'SaveImageWebsocket', inputs: [], outputs: [],
      pos: [0, 0], size: [200, 200], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [],
    }] } as Workflow;
    useWorkflowStore.setState({
      workflow, expandedNodeIdMap: { '9': 'root/node:9' }, expandedNodePathMap: {},
      promptToSession: { 'fast-prompt': 'active' }, parkedSessions: {},
    });
    useGenerationSettingsStore.setState({ lowResourceMode: false });
    await mount();
    const finished = async () => act(async () => {
      progressCallbacks[0]?.onMessage({ type: 'finished', prompt_id: 'fast-prompt' });
      await Promise.resolve();
    });
    const bytes = new Uint8Array(12);
    new DataView(bytes.buffer).setUint32(0, 1, false);
    new DataView(bytes.buffer).setUint32(4, 1, false);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 8);

    if (order === 'before') await finished();
    await fire({ type: 'executing', data: { node: '9', prompt_id: 'fast-prompt' } });
    if (order === 'after') await finished();
    await act(async () => { onBinaryMessage?.(bytes.buffer); });

    expect(useWorkflowStore.getState().latentPreviews['root/node:9']).toMatch(/^blob:binary-/);
    await fire({ type: 'executing', data: { node: null, prompt_id: 'fast-prompt' } });
    expect(useWorkflowStore.getState().latentPreviews['root/node:9']).toMatch(/^blob:binary-/);
  });

  it('shows a SaveImageWebsocket frame in low resource mode: it is the node\'s output, not a preview', async () => {
    let seq = 0;
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => `blob:binary-${++seq}`;
      static revokeObjectURL = vi.fn();
    });
    const workflow = { ...emptyWorkflow, nodes: [{
      id: 9, itemKey: 'root/node:9', type: 'SaveImageWebsocket', inputs: [], outputs: [],
      pos: [0, 0], size: [200, 200], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [],
    }, {
      id: 3, itemKey: 'root/node:3', type: 'KSampler', inputs: [], outputs: [],
      pos: [0, 0], size: [200, 200], flags: {}, order: 0, mode: 0, properties: {}, widgets_values: [],
    }] } as Workflow;
    useWorkflowStore.setState({
      workflow, expandedNodeIdMap: { '9': 'root/node:9', '3': 'root/node:3' }, expandedNodePathMap: {},
      promptToSession: { 'low-prompt': 'active' }, parkedSessions: {},
    });
    useGenerationSettingsStore.setState({ lowResourceMode: true });
    await mount();
    const bytes = new Uint8Array(12);
    new DataView(bytes.buffer).setUint32(0, 1, false);
    new DataView(bytes.buffer).setUint32(4, 1, false);
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 8);

    await fire({ type: 'executing', data: { node: '3', prompt_id: 'low-prompt' } });
    await act(async () => { onBinaryMessage?.(bytes.buffer); });
    expect(useWorkflowStore.getState().latentPreviews['root/node:3']).toBeUndefined();

    await fire({ type: 'executing', data: { node: '9', prompt_id: 'low-prompt' } });
    await act(async () => { onBinaryMessage?.(bytes.buffer); });
    expect(useWorkflowStore.getState().latentPreviews['root/node:9']).toMatch(/^blob:binary-/);
    useGenerationSettingsStore.setState({ lowResourceMode: false });
  });

  it.each([
    { end: 'finishes', msg: { type: 'executing', data: { node: null, prompt_id: 'bg-prompt' } } },
    { end: 'errors', msg: { type: 'execution_error', data: { prompt_id: 'bg-prompt', node_id: '9', exception_message: 'boom' } } },
  ])('drops a background tab\'s last latent frame when its run $end', async ({ msg }) => {
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL { static revokeObjectURL = revoke; });
    useWorkflowStore.setState({
      sessions: [{ id: 'active' }, { id: 'bg' }],
      promptToSession: { 'bg-prompt': 'bg' },
      parkedSessions: { bg: {
        workflow: emptyWorkflow, expandedNodeIdMap: {}, expandedNodePathMap: {}, pointerByHierarchicalKey: {},
        promptOutputs: {}, nodeOutputs: {}, isExecuting: true,
        latentPreviews: { 'root/node:9': 'blob:frame' }, latentPreviewTiles: { 'root/node:9': ['blob:tile', null] },
      } as never },
    });
    await mount();
    useWorkflowStore.setState({ latentPreviews: { 'root/node:3': 'blob:foreground' } });
    await fire({ type: 'executing', data: { node: '9', prompt_id: 'bg-prompt' } });
    await fire(msg);
    const parked = useWorkflowStore.getState().parkedSessions.bg;
    expect(parked.latentPreviews).toEqual({});
    expect(parked.latentPreviewTiles).toEqual({});
    expect(revoke).toHaveBeenCalledWith('blob:frame');
    expect(revoke).toHaveBeenCalledWith('blob:tile');
    // The tab in front keeps its own live preview.
    expect(useWorkflowStore.getState().latentPreviews).toEqual({ 'root/node:3': 'blob:foreground' });
  });

  it.each(['active', 'parked', 'closed'])('routes KJ step previews to the %s owning session without editing the workflow', async owner => {
    const workflow = { ...emptyWorkflow, nodes: [{
      id: 5, itemKey: 'root/node:5', type: 'ModelPreviewOverrideKJ', inputs: [], outputs: [],
      pos: [0, 0], size: [360, 480], flags: {}, order: 0, mode: 0,
      properties: { kjPovPanelH: 140 }, widgets_values: [512, 85, true, 1, 12, 'none'],
    }] } as Workflow;
    const before = JSON.stringify(workflow);
    const mapping = { '5': 'root/node:5' };
    useWorkflowStore.setState({
      workflow, expandedNodeIdMap: mapping, expandedNodePathMap: {},
      promptToSession: { kjPrompt: owner },
      parkedSessions: owner === 'parked' ? { parked: {
        workflow, expandedNodeIdMap: mapping, expandedNodePathMap: {}, pointerByHierarchicalKey: {},
      } as never } : {},
    });
    await mount();
    await fire({ type: 'executing', data: { node: '5', prompt_id: 'kjPrompt' } });
    const preview = () => {
      const target = owner === 'parked' ? useWorkflowStore.getState().parkedSessions.parked : useWorkflowStore.getState();
      return (target as unknown as { nodeKjPreviews?: Record<string, unknown> }).nodeKjPreviews?.['root/node:5'];
    };
    await fire({ type: 'kj_preview_override', data: { node_id: '5', step: 0, total: 4, sigmas: [1, 0.5, 0] } });
    await fire({ type: 'kj_preview_override', data: { node_id: '5', step: 1, total: 4, image: 'YQ==', mime: 'image/webp' } });
    if (owner === 'closed') {
      expect(preview()).toBeUndefined();
      return;
    }
    expect(preview()).toMatchObject({ total: 4, frames: [{ step: 1, src: 'data:image/webp;base64,YQ==', mime: 'image/webp' }] });
    await fire({ type: 'kj_preview_override', data: { node_id: '5', step: 3, total: 4, image: 'Yg==', mime: 'video/mp4' } });
    expect(preview()).toMatchObject({ frames: [
      { step: 1 }, { step: 3, src: 'data:video/mp4;base64,Yg==' },
    ] });
    // An initial sigma schedule starts a fresh sample, even without an image.
    await fire({ type: 'kj_preview_override', data: { node_id: '5', step: 0, total: 2, sigmas: [1, 0] } });
    expect(preview()).toMatchObject({ total: 2, frames: [] });
    await fire({ type: 'kj_preview_override', data: { node_id: '5', step: -1, total: 2, image: 'YQ==' } });
    expect(preview()).toMatchObject({ frames: [] });
    useGenerationSettingsStore.setState({ lowResourceMode: true });
    await fire({ type: 'kj_preview_override', data: { node_id: '5', step: 1, total: 2, image: 'YQ==' } });
    expect(preview()).toMatchObject({ frames: [] });
    useGenerationSettingsStore.setState({ lowResourceMode: false });
    expect(JSON.stringify(workflow)).toBe(before);
  });

  it.each(['active', 'parked', 'closed'])('routes binary text to its %s owning session even in low resource mode', async owner => {
    const write = vi.spyOn(useWorkflowStore.getState(), 'setNodeTextOutput').mockImplementation(() => {});
    const mapping = { '5': 'root/node:5' };
    useWorkflowStore.setState({
      promptToSession: { textPrompt: owner }, expandedNodeIdMap: mapping,
      parkedSessions: owner === 'parked' ? { parked: { workflow: emptyWorkflow, expandedNodeIdMap: mapping, expandedNodePathMap: {}, pointerByHierarchicalKey: {} } as never } : {},
    });
    useGenerationSettingsStore.setState({ lowResourceMode: true });
    try {
      await mount();
      await fire({ type: 'executing', data: { node: '5', prompt_id: 'textPrompt' } });
      const id = new TextEncoder().encode('5'), text = new TextEncoder().encode('width: 64');
      const buffer = new ArrayBuffer(8 + id.length + text.length), view = new DataView(buffer);
      view.setUint32(0, 3); view.setUint32(4, id.length); new Uint8Array(buffer, 8).set(id); new Uint8Array(buffer, 8 + id.length).set(text);
      await act(async () => onBinaryMessage?.(buffer));
      if (owner === 'closed') expect(write).not.toHaveBeenCalled();
      else expect(write).toHaveBeenCalledWith('root/node:5', 'width: 64', owner);
    } finally { write.mockRestore(); useGenerationSettingsStore.setState({ lowResourceMode: false }); }
  });

  it.each([
    { fields: { node_id: '7' }, expectedId: '7' },
    { fields: { node_id: 7 }, expectedId: '7' },
    { fields: { node_id: '57:3' }, expectedId: '57:3' },
    { fields: { node_id: '7', node: '9' }, expectedId: '7' },
    { fields: { node: '7' }, expectedId: '7' },
    { fields: { node_id: null, node: '7' }, expectedId: '7' },
  ])('associates a run error with its navigation target: $fields', async ({ fields, expectedId }) => {
    // BottomStatusOverlay derives isWorkflowLoadError from node errors that are
    // NOT fromRun, and suppresses the toast for those on every panel except the
    // workflow one. Without the flag a run that died while the user watched the
    // queue or outputs failed silently.
    const itemKey = expectedId === '57:3' ? 'root/subgraph:test/node:3' : 'root/node:7';
    useWorkflowStore.setState({ expandedNodeIdMap: { [expectedId]: itemKey } });
    await act(async () => {
      root.render(createElement(WebSocketHarness));
      await Promise.resolve();
    });

    await fire({
      type: 'execution_error',
      data: {
        prompt_id: 'active-prompt',
        ...fields,
        node_type: 'GIMMVFI_interpolate',
        exception_message: "'NoneType' object has no attribute 'permute'",
        exception_type: 'AttributeError',
      },
    });

    const errors = useWorkflowErrorsStore.getState();
    expect(Object.keys(errors.nodeErrors)).toEqual([expectedId]);
    expect(errors.nodeErrorsByItemKey[itemKey]).toEqual([{
      type: 'execution_error',
      message: "'NoneType' object has no attribute 'permute'",
      details: 'AttributeError',
      inputName: undefined,
    }]);
    expect(errors.nodeErrorsFromRun).toBe(true);
  });

  it('keeps live outputs and re-enqueues across an infinite-loop completion', async () => {
    const queueWorkflow = vi.fn();
    useGenerationSettingsStore.setState({ infiniteModeEnabled: true });
    useWorkflowStore.setState({
      promptToSession: { p1: 'active' },
      infiniteLoopSessionId: 'active',
      isStopping: false,
      isLoadingBySession: {},
      queueWorkflow: queueWorkflow as never,
    });
    await mount();

    // P1's SaveImage output arrives over the websocket.
    await fire({
      type: 'executed',
      data: {
        node: '5',
        prompt_id: 'p1',
        output: { images: [{ filename: 'gen-1.png', subfolder: '', type: 'output' }] },
      },
    });
    expect(useQueueStore.getState().livePromptOutputs.p1).toMatchObject([
      { filename: 'gen-1.png', type: 'output' },
    ]);

    // Execution completes → the infinite loop re-enqueues, and the finished
    // generation's live outputs must survive for the follow-queue viewer jump.
    await fire({ type: 'executing', data: { node: null, prompt_id: 'p1' } });
    expect(queueWorkflow).toHaveBeenCalledWith(1, 'active', true);
    expect(useQueueStore.getState().livePromptOutputs.p1).toMatchObject([
      { filename: 'gen-1.png', type: 'output' },
    ]);

    // Next iteration (p2, queued by the loop) completes the same way.
    useWorkflowStore.setState({
      promptToSession: { p1: 'active', p2: 'active' },
    });
    await fire({
      type: 'executed',
      data: {
        node: '5',
        prompt_id: 'p2',
        output: { images: [{ filename: 'gen-2.png', subfolder: '', type: 'output' }] },
      },
    });
    await fire({ type: 'executing', data: { node: null, prompt_id: 'p2' } });
    expect(useQueueStore.getState().livePromptOutputs.p2).toMatchObject([
      { filename: 'gen-2.png', type: 'output' },
    ]);
    expect(queueWorkflow).toHaveBeenCalledTimes(2);
  });

  it('drops an orphaned prompt\'s outputs instead of painting them on the active tab', async () => {
    await mount();
    await fire({ type: 'executed', data: { ...sampleOutput, prompt_id: 'orphan-prompt' } });
    expect(useWorkflowStore.getState().promptOutputs['orphan-prompt']).toBeUndefined();
  });

  it('still routes an unmapped (desktop) prompt\'s outputs to the active tab', async () => {
    await mount();
    await fire({ type: 'executed', data: { ...sampleOutput, prompt_id: 'desktop-prompt' } });
    expect(useWorkflowStore.getState().promptOutputs['desktop-prompt']).toBeDefined();
  });

  it('records a model output on the tab that queued it, without marking it edited', async () => {
    const viewer = (): Workflow => ({
      ...emptyWorkflow,
      nodes: [{ id: 9, itemKey: 'root/node:9', type: 'Preview3DAdvanced', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [] }],
    });
    useWorkflowStore.setState((state) => ({
      workflow: viewer(),
      originalWorkflow: viewer(),
      activeSessionId: 'active',
      parkedSessions: { parked: { ...state, workflow: viewer(), originalWorkflow: viewer(), expandedNodeIdMap: {}, expandedNodePathMap: {} } as never },
      promptToSession: { mine: 'active', theirs: 'parked', varied: 'active' },
    }));
    await mount();
    const output = { '3d': [{ filename: 'm.glb', subfolder: '', type: 'temp' }] };
    const file = (held: { workflow: Workflow | null }) => held.workflow!.nodes[0].properties['Last Time Model File'];

    await fire({ type: 'executed', data: { node: '9', prompt_id: 'desktop', output } });
    expect(file(useWorkflowStore.getState())).toBeUndefined();

    useQueueStore.getState().recordQueuedPrompt('varied', { prompt: {}, client_id: 'test' }, { variation: true });
    await fire({ type: 'executed', data: { node: '9', prompt_id: 'varied', output } });
    expect(file(useWorkflowStore.getState())).toBeUndefined();
    expect(useWorkflowStore.getState().originalWorkflow).toEqual(viewer());

    await fire({ type: 'executed', data: { node: '9', prompt_id: 'theirs', output } });
    expect(file(useWorkflowStore.getState().parkedSessions.parked)).toBe('m.glb');
    expect(file(useWorkflowStore.getState())).toBeUndefined();

    await fire({ type: 'executed', data: { node: '9', prompt_id: 'mine', output } });
    const { workflow, originalWorkflow } = useWorkflowStore.getState();
    expect(file({ workflow })).toBe('m.glb');
    expect(originalWorkflow).toEqual(workflow);
  });

  it('routes Video Oasis side-channel results by the node widget io_id', async () => {
    const oasisNode: Workflow['nodes'][number] = {
      id: 9,
      itemKey: 'root/node:9',
      type: 'VideoOasisPreview',
      pos: [0, 0], size: [300, 300], flags: {}, order: 0, mode: 0,
      inputs: [], outputs: [], properties: {},
      widgets_values: { video_oasis_ui: JSON.stringify({ io_id: 'oasis-9' }) },
    };
    useWorkflowStore.setState({
      workflow: { ...emptyWorkflow, nodes: [oasisNode] },
      nodeOutputs: {},
    });
    await mount();
    await fire({
      type: 'video-oasis/result',
      data: {
        io_id: 'oasis-9',
        results: [{ filename: 'oasis.mp4', subfolder: 'video', type: 'temp' }],
      },
    });
    expect(useWorkflowStore.getState().nodeOutputs['9']).toEqual([
      expect.objectContaining({ filename: 'oasis.mp4', type: 'temp' }),
    ]);
    await fire({
      type: 'video-oasis/result',
      data: {
        io_id: 'oasis-9',
        results: [{ filename: 'oasis-2.mp4', subfolder: 'video', type: 'temp' }],
      },
    });
    // The volatile output is only the newest arrival (so NodeCard never falls
    // into a generic multi-video grid); the serialized widget owns the full
    // scene bar and therefore survives Save/reload.
    expect(useWorkflowStore.getState().nodeOutputs['9']).toEqual([
      expect.objectContaining({ filename: 'oasis-2.mp4', type: 'temp' }),
    ]);
    const raw = (useWorkflowStore.getState().workflow!.nodes[0]
      .widgets_values as Record<string, string>).video_oasis_ui;
    const saved = JSON.parse(raw);
    expect(saved.preview.history.map((entry: { filename: string }) => entry.filename))
      .toEqual(['oasis.mp4', 'oasis-2.mp4']);
    expect(saved.preview.activeIdx).toBe(1);
  });

  it('buffers out-of-order VHS latent frames and animates the node path prefixes', async () => {
    vi.useFakeTimers();
    let blobId = 0;
    class TestURL extends URL {
      static createObjectURL() { blobId += 1; return `blob:vhs-${blobId}`; }
      static revokeObjectURL() {}
    }
    vi.stubGlobal('URL', TestURL);
    useWorkflowStore.setState({
      promptToSession: { 'p-vhs': 'active' },
      expandedNodeIdMap: {
        '50': 'root/node:50',
        '50:7': 'root/subgraph:sg-video/node:7',
      },
      expandedNodePathMap: { '50': '50', '50:7': '50:7' },
      latentPreviews: {},
      latentPreviewByPrompt: {},
    });
    await mount();
    await fire({ type: 'executing', data: { node: '50:7', prompt_id: 'p-vhs' } });
    await fire({ type: 'VHS_latentpreview', data: { id: '50:7', length: 2, rate: 10 } });

    const frame = (index: number) => {
      const bytes = new Uint8Array(36);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, 1, false);
      view.setUint32(4, 1, false);
      view.setUint32(8, 1, false); // VHS's second leading word
      view.setUint32(12, index, false);
      const id = new TextEncoder().encode('50:7');
      bytes[16] = id.length;
      bytes.set(id, 17);
      bytes.set([0xff, 0xd8, 0xff, 0xd9], 32);
      return bytes.buffer;
    };

    await act(async () => {
      onBinaryMessage?.(frame(1));
      vi.advanceTimersByTime(110);
    });
    expect(useWorkflowStore.getState().latentPreviews).toEqual({});

    await act(async () => {
      onBinaryMessage?.(frame(0));
      vi.advanceTimersByTime(210);
    });
    const previews = useWorkflowStore.getState().latentPreviews;
    expect(previews['root/node:50']).toMatch(/^blob:vhs-/);
    expect(previews['root/subgraph:sg-video/node:7']).toMatch(/^blob:vhs-/);
    expect(useWorkflowStore.getState().latentPreviewByPrompt['p-vhs']?.url).toMatch(/^blob:vhs-/);
  });

  // A flat run of N preview frames is either N results or N frames of one
  // animation. Only mobile_latent_shape, sent by our own ComfyUI extension from
  // the actual tensor, distinguishes them — these cover both readings of the
  // identical frame stream, plus the no-hint fallback.
  describe('latent shape hints', () => {
    const setupSequence = async (
      shape: { batch: number; frames: number } | null,
      length: number,
    ) => {
      vi.useFakeTimers();
      let blobId = 0;
      class TestURL extends URL {
        static createObjectURL() { blobId += 1; return `blob:tile-${blobId}`; }
        static revokeObjectURL() {}
      }
      vi.stubGlobal('URL', TestURL);
      useWorkflowStore.setState({
        promptToSession: { 'p-shape': 'active' },
        expandedNodeIdMap: { '9': 'root/node:9' },
        expandedNodePathMap: { '9': '9' },
        latentPreviews: {},
        latentPreviewTiles: {},
        latentPreviewByPrompt: {},
      });
      await mount();
      await fire({ type: 'executing', data: { node: '9', prompt_id: 'p-shape' } });
      if (shape) {
        await fire({
          type: 'mobile_latent_shape',
          data: { prompt_id: 'p-shape', node_id: '9', ...shape },
        });
      }
      await fire({ type: 'VHS_latentpreview', data: { id: '9', length, rate: 10 } });
    };

    const frame = (index: number) => {
      const bytes = new Uint8Array(36);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, 1, false);
      view.setUint32(4, 1, false);
      view.setUint32(8, 1, false);
      view.setUint32(12, index, false);
      const id = new TextEncoder().encode('9');
      bytes[16] = id.length;
      bytes.set(id, 17);
      bytes.set([0xff, 0xd8, 0xff, 0xd9], 32);
      return bytes.buffer;
    };

    it('tiles a batch of images instead of cycling them through one slot', async () => {
      await setupSequence({ batch: 3, frames: 1 }, 3);

      // VHS dribbles a batch out a frame at a time, which is what made a single
      // slot flicker. Each frame must land in its own tile as it arrives.
      await act(async () => { onBinaryMessage?.(frame(0)); });
      let tiles = useWorkflowStore.getState().latentPreviewTiles['root/node:9'];
      expect(tiles).toHaveLength(3);
      expect(tiles[0]).toMatch(/^blob:tile-/);
      // Slots are held so the batch doesn't reshuffle as it fills.
      expect(tiles[1]).toBeNull();
      expect(tiles[2]).toBeNull();

      await act(async () => {
        onBinaryMessage?.(frame(2));
        onBinaryMessage?.(frame(1));
      });
      tiles = useWorkflowStore.getState().latentPreviewTiles['root/node:9'];
      expect(tiles.every((tile) => typeof tile === 'string')).toBe(true);
      expect(new Set(tiles).size).toBe(3);

      const queueEntry = useWorkflowStore.getState().latentPreviewByPrompt['p-shape'];
      expect(queueEntry?.tiles).toHaveLength(3);
      expect(queueEntry?.url).toBe(queueEntry?.tiles?.[0]);

      // No interval: nothing to animate, so nothing should keep repainting.
      const before = useWorkflowStore.getState().latentPreviewTiles['root/node:9'];
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(useWorkflowStore.getState().latentPreviewTiles['root/node:9']).toBe(before);
    });

    it('animates a single video and never tiles its frames', async () => {
      await setupSequence({ batch: 1, frames: 4 }, 4);
      await act(async () => {
        for (let index = 0; index < 4; index += 1) onBinaryMessage?.(frame(index));
        vi.advanceTimersByTime(110);
      });

      expect(useWorkflowStore.getState().latentPreviewTiles['root/node:9']).toBeUndefined();
      const first = useWorkflowStore.getState().latentPreviews['root/node:9'];
      expect(first).toMatch(/^blob:tile-/);
      await act(async () => { vi.advanceTimersByTime(210); });
      // Still one slot, but a different frame in it.
      expect(useWorkflowStore.getState().latentPreviews['root/node:9']).not.toBe(first);
      expect(useWorkflowStore.getState().latentPreviewTiles['root/node:9']).toBeUndefined();
    });

    it('tiles a batch of videos, animating within each tile', async () => {
      // Two videos of three frames: VHS flattens batch-major, so frames 0-2 are
      // the first video and 3-5 the second.
      await setupSequence({ batch: 2, frames: 3 }, 6);
      await act(async () => {
        for (let index = 0; index < 6; index += 1) onBinaryMessage?.(frame(index));
        vi.advanceTimersByTime(110);
      });
      const tiles = useWorkflowStore.getState().latentPreviewTiles['root/node:9'];
      expect(tiles).toHaveLength(2);
      expect(tiles.every((tile) => typeof tile === 'string')).toBe(true);

      // Animating: the same two tiles keep updating rather than standing still.
      await act(async () => { vi.advanceTimersByTime(110); });
      const next = useWorkflowStore.getState().latentPreviewTiles['root/node:9'];
      expect(next).toHaveLength(2);
      expect(next[0]).not.toBe(tiles[0]);
    });

    it('falls back to one animated slot when no shape hint arrives', async () => {
      await setupSequence(null, 3);
      await act(async () => {
        for (let index = 0; index < 3; index += 1) onBinaryMessage?.(frame(index));
        vi.advanceTimersByTime(110);
      });
      expect(useWorkflowStore.getState().latentPreviewTiles['root/node:9']).toBeUndefined();
      expect(useWorkflowStore.getState().latentPreviews['root/node:9']).toMatch(/^blob:tile-/);
    });

    it('ignores a hint whose frame count disagrees with the stream', async () => {
      // 3 x 2 = 6, but only 4 frames were announced. Trusting the hint would
      // index past the end of the buffer; the fallback is the old behaviour.
      await setupSequence({ batch: 3, frames: 2 }, 4);
      await act(async () => {
        for (let index = 0; index < 4; index += 1) onBinaryMessage?.(frame(index));
        vi.advanceTimersByTime(110);
      });
      expect(useWorkflowStore.getState().latentPreviewTiles['root/node:9']).toBeUndefined();
      expect(useWorkflowStore.getState().latentPreviews['root/node:9']).toMatch(/^blob:tile-/);
    });
  });

  it('keeps VHS timers exclusive across an execution transition and a new sequence', async () => {
    vi.useFakeTimers();
    const createdKinds: string[] = [];
    let blobId = 0;
    class TestURL extends URL {
      static createObjectURL(blob: Blob) {
        const kind = blob.size === 4 ? 'old' : 'new';
        createdKinds.push(kind);
        blobId += 1;
        return `blob:${kind}-${blobId}`;
      }
      static revokeObjectURL() {}
    }
    vi.stubGlobal('URL', TestURL);
    useWorkflowStore.setState({
      promptToSession: { 'p-vhs': 'active' },
      expandedNodeIdMap: {
        '7': 'root/node:7',
        '8': 'root/node:8',
      },
      expandedNodePathMap: { '7': '7', '8': '8' },
      latentPreviews: {},
      latentPreviewByPrompt: {},
    });
    await mount();

    const frame = (nodeId: string, extraByte = false, index = 0) => {
      const bytes = new Uint8Array(extraByte ? 37 : 36);
      const view = new DataView(bytes.buffer);
      view.setUint32(0, 1, false);
      view.setUint32(4, 1, false);
      view.setUint32(8, 1, false); // VHS's second leading word
      view.setUint32(12, index, false);
      const id = new TextEncoder().encode(nodeId);
      bytes[16] = id.length;
      bytes.set(id, 17);
      bytes.set([0xff, 0xd8, 0xff, 0xd9], 32);
      if (extraByte) bytes[36] = 0;
      return bytes.buffer;
    };

    // Multi-frame sequences: a one-frame sequence is an image batch of one and
    // runs no interval at all (it paints as frames land), so timer exclusivity
    // can only be exercised by something that actually animates.
    const deliver = (nodeId: string, extraByte = false) => {
      onBinaryMessage?.(frame(nodeId, extraByte, 0));
      onBinaryMessage?.(frame(nodeId, extraByte, 1));
    };

    await fire({ type: 'executing', data: { node: '7', prompt_id: 'p-vhs' } });
    await fire({ type: 'VHS_latentpreview', data: { id: '7', length: 2, rate: 10 } });
    await act(async () => {
      deliver('7');
      vi.advanceTimersByTime(110);
    });
    const oldNodePreview = useWorkflowStore.getState().latentPreviews['root/node:7'];
    expect(oldNodePreview).toMatch(/^blob:old-/);

    await fire({ type: 'executing', data: { node: '8', prompt_id: 'p-vhs' } });
    createdKinds.length = 0;
    await act(async () => { vi.advanceTimersByTime(210); });
    expect(createdKinds).toEqual([]);
    expect(useWorkflowStore.getState().latentPreviews['root/node:7']).toBe(oldNodePreview);

    await fire({ type: 'VHS_latentpreview', data: { id: '8', length: 2, rate: 10 } });
    await act(async () => {
      deliver('8', true);
      createdKinds.length = 0;
      vi.advanceTimersByTime(510);
    });

    expect(createdKinds.length).toBeGreaterThan(0);
    expect(new Set(createdKinds)).toEqual(new Set(['new']));
    expect(useWorkflowStore.getState().latentPreviews['root/node:7']).toBe(oldNodePreview);
    const newNodePreview = useWorkflowStore.getState().latentPreviews['root/node:8'];
    expect(newNodePreview).toMatch(/^blob:new-/);
    expect(useWorkflowStore.getState().latentPreviewByPrompt['p-vhs']?.url).toMatch(/^blob:new-/);

    // A fresh JSON sequence is independently exclusive, even if a matching
    // `executing` event is not observed between the two sequence announcements.
    await fire({ type: 'VHS_latentpreview', data: { id: '7', length: 2, rate: 10 } });
    await act(async () => {
      deliver('7');
      createdKinds.length = 0;
      vi.advanceTimersByTime(510);
    });
    expect(createdKinds.length).toBeGreaterThan(0);
    expect(new Set(createdKinds)).toEqual(new Set(['old']));
    expect(useWorkflowStore.getState().latentPreviews['root/node:8']).toBe(newNodePreview);
    expect(useWorkflowStore.getState().latentPreviewByPrompt['p-vhs']?.url).toMatch(/^blob:old-/);
  });

  it('keeps parked-session VHS latent frames off the active workflow card', async () => {
    vi.useFakeTimers();
    let blobId = 0;
    class TestURL extends URL {
      static createObjectURL() { blobId += 1; return `blob:parked-${blobId}`; }
      static revokeObjectURL() {}
    }
    vi.stubGlobal('URL', TestURL);
    useWorkflowStore.setState({
      promptToSession: { 'p-parked': 'parked' },
      parkedSessions: {
        parked: {
          workflow: emptyWorkflow,
          expandedNodeIdMap: { '7': 'root/node:7' },
          expandedNodePathMap: { '7': '7' },
        } as never,
      },
    });
    await mount();
    await fire({ type: 'executing', data: { node: '7', prompt_id: 'p-parked' } });
    await fire({ type: 'VHS_latentpreview', data: { id: '7', length: 1, rate: 10 } });
    const bytes = new Uint8Array(36);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, 1, false);
    view.setUint32(4, 1, false);
    view.setUint32(8, 1, false); // VHS's second leading word
    bytes[16] = 1;
    bytes[17] = new TextEncoder().encode('7')[0];
    bytes.set([0xff, 0xd8, 0xff, 0xd9], 32);
    await act(async () => {
      onBinaryMessage?.(bytes.buffer);
      vi.advanceTimersByTime(110);
    });

    expect(useWorkflowStore.getState().latentPreviews).toEqual({});
    expect(useWorkflowStore.getState().latentPreviewByPrompt['p-parked']?.url)
      .toMatch(/^blob:parked-/);
  });

  it('resolves a reconnect frame without a prompt id from the queue before marking any tab executing', async () => {
    useWorkflowStore.setState({
      sessions: [{ id: 'active' }, { id: 'bg' }],
      activeSessionId: 'active',
      promptToSession: { 'bg-prompt': 'bg' },
      parkedSessions: { bg: {
        workflow: emptyWorkflow, expandedNodeIdMap: {}, expandedNodePathMap: {}, pointerByHierarchicalKey: {},
        promptOutputs: {}, nodeOutputs: {},
      } as never },
    });
    await mount();
    // Ownership unknown: nothing is marked.
    useQueueStore.setState({ running: [], pending: [], completing: [] });
    await fire({ type: 'executing', data: { node: '5' } as never });
    expect(useWorkflowStore.getState().isExecuting).toBe(false);
    expect(useWorkflowStore.getState().parkedSessions.bg.isExecuting).toBeFalsy();
    // The queue names the owner: the background tab, not the one on screen.
    useQueueStore.setState({ running: [{ number: 1, prompt_id: 'bg-prompt', prompt: {}, extra: {}, outputs_to_execute: [] } as never], pending: [], completing: [] });
    await fire({ type: 'executing', data: { node: '5' } as never });
    expect(useWorkflowStore.getState().isExecuting).toBe(false);
    expect(useWorkflowStore.getState().executingPromptId).toBeNull();
    expect(useWorkflowStore.getState().parkedSessions.bg.executingPromptId).toBe('bg-prompt');
  });

  it('holds the first reconnect node frame until the refreshed queue names its owner', async () => {
    // Tab A's run ended while the socket was down and a queued run from tab B
    // started. The cached queue still lists A's prompt as running.
    useWorkflowStore.setState({
      sessions: [{ id: 'a' }, { id: 'b' }],
      activeSessionId: 'a',
      promptToSession: { 'a-prompt': 'a', 'b-prompt': 'b' },
      parkedSessions: { b: {
        workflow: emptyWorkflow, expandedNodeIdMap: {}, expandedNodePathMap: {}, pointerByHierarchicalKey: {},
        promptOutputs: {}, nodeOutputs: {},
      } as never },
    });
    await mount();
    useWorkflowStore.setState({ isExecuting: true, executingPromptId: 'a-prompt' });
    useQueueStore.setState({ running: [{ number: 1, prompt_id: 'a-prompt', prompt: {}, extra: {}, outputs_to_execute: [] } as never], pending: [], completing: [] });
    let resolveQueue: (value: { queue_running: unknown[][]; queue_pending: unknown[] }) => void = () => {};
    mockGetQueue.mockReturnValueOnce(new Promise((resolve) => { resolveQueue = resolve as typeof resolveQueue; }) as never);

    let opened: Promise<void> | undefined;
    await act(async () => { opened = Promise.resolve(callbacks[0].onOpen?.()); await Promise.resolve(); });
    await fire({ type: 'executing', data: { node: '5' } as never });
    // Nothing is assigned from the stale cache while the refresh is pending.
    expect(useWorkflowStore.getState().executingPromptId).toBe('a-prompt');
    expect(useWorkflowStore.getState().parkedSessions.b.executingNodePath).toBeFalsy();

    await act(async () => {
      resolveQueue({ queue_running: [[2, 'b-prompt', {}, {}, ['5']]], queue_pending: [] });
      await opened;
    });
    const state = useWorkflowStore.getState();
    expect(state.isExecuting).toBe(false);
    expect(state.executingPromptId).toBeNull();
    expect(state.parkedSessions.b.executingPromptId).toBe('b-prompt');
    expect(state.parkedSessions.b.executingNodePath).toBe('5');
  });

  describe('reconnect reconciliation', () => {
    const runningItem = (number: number, promptId: string) =>
      [number, promptId, {}, {}, ['5']] as unknown[];
    const parkedTab = {
      workflow: emptyWorkflow, expandedNodeIdMap: {}, expandedNodePathMap: {}, pointerByHierarchicalKey: {},
      promptOutputs: {}, nodeOutputs: {},
    } as never;
    const openSocket = async (index = callbacks.length - 1) => {
      let opened: Promise<void> | undefined;
      await act(async () => { opened = Promise.resolve(callbacks[index].onOpen?.()); await Promise.resolve(); });
      return { settled: opened as Promise<void> };
    };

    it('keeps the tab\'s own next run when it started while disconnected', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }],
        activeSessionId: 'a',
        promptToSession: { a1: 'a', a2: 'a' },
      });
      await mount();
      useWorkflowStore.setState({ isExecuting: true, executingPromptId: 'a1' });
      mockGetQueue.mockResolvedValueOnce({ queue_running: [runningItem(2, 'a2')], queue_pending: [] } as never);
      await act(async () => { await callbacks[0].onOpen?.(); });
      const state = useWorkflowStore.getState();
      expect(state.isExecuting).toBe(true);
      expect(state.executingPromptId).toBe('a2');
    });

    it('still clears a tab whose run ended while another tab\'s run is live', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }, { id: 'b' }],
        activeSessionId: 'a',
        promptToSession: { a1: 'a', b1: 'b' },
        parkedSessions: { b: parkedTab },
      });
      await mount();
      useWorkflowStore.setState({ isExecuting: true, executingPromptId: 'a1' });
      mockGetQueue.mockResolvedValueOnce({ queue_running: [runningItem(2, 'b1')], queue_pending: [] } as never);
      await act(async () => { await callbacks[0].onOpen?.(); });
      const state = useWorkflowStore.getState();
      expect(state.isExecuting).toBe(false);
      expect(state.executingPromptId).toBeNull();
      expect(state.parkedSessions.b.executingPromptId).toBe('b1');
    });

    it('does not apply the held node frame to the stale cache when the queue read fails', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }, { id: 'b' }],
        activeSessionId: 'a',
        promptToSession: { 'a-prompt': 'a', 'b-prompt': 'b' },
        parkedSessions: { b: parkedTab },
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      await mount();
      useWorkflowStore.setState({ isExecuting: true, executingPromptId: 'a-prompt', executingNodePath: null });
      useQueueStore.setState({ running: [{ number: 1, prompt_id: 'a-prompt', prompt: {}, extra: {}, outputs_to_execute: [] } as never], pending: [], completing: [] });
      mockGetQueue.mockRejectedValueOnce(new Error('offline'));
      const opened = (await openSocket(0)).settled;
      await fire({ type: 'executing', data: { node: '5' } as never });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(useWorkflowStore.getState().executingNodePath).toBeNull();

      // The poll interval also reads the queue, so the answer must persist.
      mockGetQueue.mockResolvedValue({ queue_running: [runningItem(2, 'b-prompt')], queue_pending: [] } as never);
      await vi.advanceTimersByTimeAsync(2100);
      await opened;
      const state = useWorkflowStore.getState();
      expect(state.executingPromptId).toBeNull();
      expect(state.parkedSessions.b.executingPromptId).toBe('b-prompt');
      expect(state.parkedSessions.b.executingNodePath).toBe('5');
    });

    it('resolves the held node frame before the history read finishes', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }, { id: 'b' }],
        activeSessionId: 'a',
        promptToSession: { 'a-prompt': 'a', 'b-prompt': 'b' },
        parkedSessions: { b: parkedTab },
      });
      await mount();
      let releaseHistory: (value: Record<string, never>) => void = () => {};
      mockGetHistory.mockReturnValueOnce(new Promise((resolve) => { releaseHistory = resolve as never; }) as never);
      mockGetQueue.mockResolvedValueOnce({ queue_running: [runningItem(1, 'a-prompt')], queue_pending: [] } as never);
      const opened = (await openSocket(0)).settled;
      await fire({ type: 'executing', data: { node: '5' } as never });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      // History still pending; the node is already on its owner.
      expect(useWorkflowStore.getState().executingPromptId).toBe('a-prompt');
      expect(useWorkflowStore.getState().executingNodePath).toBe('5');
      // The next tab's run begins and is identified before history lands.
      await fire({ type: 'progress', data: { value: 7, max: 10, node: '9', prompt_id: 'b-prompt' } as never });
      await act(async () => { releaseHistory({}); await opened; });
      const parked = useWorkflowStore.getState().parkedSessions.b;
      expect(parked.executingPromptId).toBe('b-prompt');
      expect(parked.progress).toBe(70);
    });

    it('preserves a newer identified run when an older queue snapshot lands', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }, { id: 'b' }], activeSessionId: 'a',
        promptToSession: { 'a-prompt': 'a', 'b-prompt': 'b' },
        parkedSessions: { b: parkedTab },
      });
      await act(async () => { root.render(createElement(WebSocketHarness)); });
      let releaseQueue!: (value: unknown) => void;
      mockGetQueue.mockReturnValueOnce(new Promise((resolve) => { releaseQueue = resolve; }) as never);
      const { settled } = await openSocket(0);
      await fire({ type: 'executing', data: { node: '5' } });
      await fire({ type: 'executing', data: { node: null, prompt_id: 'a-prompt' } });
      await fire({ type: 'progress', data: { value: 7, max: 10, node: '9', prompt_id: 'b-prompt' } });
      expect(useWorkflowStore.getState().parkedSessions.b.progress).toBe(70);
      await act(async () => {
        releaseQueue({ queue_running: [runningItem(1, 'a-prompt')], queue_pending: [runningItem(2, 'b-prompt')] });
        await settled;
      });
      expect(useWorkflowStore.getState()).toMatchObject({
        executingPromptId: null,
        parkedSessions: { b: { executingPromptId: 'b-prompt', progress: 70 } },
      });
    });

    it('clears a tab left executing by a backend restart even when another prompt identified itself during the queue read', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }, { id: 'b' }], activeSessionId: 'a',
        promptToSession: { 'a-prompt': 'a', 'other-prompt': 'b' },
        parkedSessions: { b: parkedTab },
      });
      await act(async () => { root.render(createElement(WebSocketHarness)); });
      useWorkflowStore.setState({ isExecuting: true, executingPromptId: 'a-prompt' });
      let releaseQueue!: (value: unknown) => void;
      mockGetQueue.mockReturnValueOnce(new Promise((resolve) => { releaseQueue = resolve; }) as never);
      const { settled } = await openSocket(0);
      await fire({ type: 'progress', data: { value: 1, max: 10, node: '9', prompt_id: 'other-prompt' } });
      await act(async () => {
        releaseQueue({ queue_running: [], queue_pending: [] });
        await settled;
      });
      expect(useWorkflowStore.getState()).toMatchObject({
        isExecuting: false,
        executingPromptId: null,
        parkedSessions: { b: { executingPromptId: 'other-prompt' } },
      });
    });

    it('does not submit the same lost job from both reconnect continuations', async () => {
      vi.useFakeTimers();
      const autoRestore = useGenerationSettingsStore.getState().autoRestoreLostQueueJobs;
      const historyProbe = vi.mocked(promptHasHistory);
      const queuePost = vi.mocked(queuePrompt);
      let releaseFirstProbe!: (present: boolean) => void;
      const firstProbe = new Promise<boolean>((resolve) => { releaseFirstProbe = resolve; });
      let finishPosts!: (result: { prompt_id: string }) => void;
      const posts = new Promise<{ prompt_id: string }>((resolve) => { finishPosts = resolve; });
      let first!: Promise<void>;
      let second!: Promise<void>;
      try {
        await act(async () => { root.render(createElement(WebSocketHarness)); });
        useGenerationSettingsStore.setState({ autoRestoreLostQueueJobs: true });
        useQueueStore.getState().recordQueuedPrompt('lost', { prompt: {}, client_id: 'test-client' });
        historyProbe.mockClear();
        historyProbe.mockReturnValueOnce(firstProbe);
        queuePost.mockReturnValue(posts as never);
        first = (await openSocket(0)).settled;
        expect(historyProbe).toHaveBeenCalledTimes(1);
        await act(async () => {
          setSocketReadyState(sockets[0], WebSocket.CLOSED);
          callbacks[0].onClose?.();
          await vi.advanceTimersByTimeAsync(5000);
        });
        expect(callbacks).toHaveLength(2);
        second = (await openSocket(1)).settled;
        expect(queuePost).toHaveBeenCalledTimes(1);
        await act(async () => { releaseFirstProbe(false); });
        expect(queuePost).toHaveBeenCalledTimes(1);
      } finally {
        finishPosts({ prompt_id: 'restored' });
        await act(async () => { await Promise.all([first, second]); });
        useGenerationSettingsStore.setState({ autoRestoreLostQueueJobs: autoRestore });
        queuePost.mockReset();
      }
    });

    it('drops the held node frame once an identified frame arrives', async () => {
      useWorkflowStore.setState({
        sessions: [{ id: 'a' }, { id: 'b' }],
        activeSessionId: 'a',
        promptToSession: { 'a-prompt': 'a', 'b-prompt': 'b' },
        parkedSessions: { b: parkedTab },
      });
      await mount();
      let resolveQueue: (value: unknown) => void = () => {};
      mockGetQueue.mockReturnValueOnce(new Promise((resolve) => { resolveQueue = resolve; }) as never);
      const opened = (await openSocket(0)).settled;
      await fire({ type: 'executing', data: { node: '5' } as never });
      await fire({ type: 'executing', data: { node: '9', prompt_id: 'b-prompt' } });
      await act(async () => {
        resolveQueue({ queue_running: [runningItem(2, 'b-prompt')], queue_pending: [] });
        await opened;
      });
      expect(useWorkflowStore.getState().parkedSessions.b.executingNodePath).toBe('9');
    });

    it('ignores a superseded socket\'s sync when a newer socket has opened', async () => {
      await mount();
      let releaseQueue: (value: unknown) => void = () => {};
      mockGetQueue.mockReturnValueOnce(new Promise((resolve) => { releaseQueue = resolve; }) as never);
      mockGetHistory.mockClear();
      const firstOpen = (await openSocket(0)).settled;
      // The first socket drops and a second one opens before the read lands.
      await act(async () => { callbacks[0].onClose?.(); });
      callbacks.push({ ...callbacks[0] });
      const secondOpen = (await openSocket(callbacks.length - 1)).settled;
      await act(async () => {
        releaseQueue({ queue_running: [], queue_pending: [] });
        await Promise.all([firstOpen, secondOpen]);
      });
      // Only the current connection finishes its sync.
      expect(mockGetHistory).toHaveBeenCalledTimes(1);
    });
  });

  it('does not raise the global error banner for an orphaned prompt', async () => {
    await mount();
    await fire({
      type: 'execution_error',
      data: { prompt_id: 'orphan-prompt', exception_message: 'boom', node_id: '5' },
    });
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('raises the global error banner for an unmapped (desktop) prompt', async () => {
    await mount();
    await fire({
      type: 'execution_error',
      data: { prompt_id: 'desktop-prompt', exception_message: 'boom', node_id: '5' },
    });
    expect(useWorkflowErrorsStore.getState().error).not.toBeNull();
  });
});

describe('progress-socket terminal frames vs. core-socket completion', () => {
  // The core socket and the progress socket are separate connections with no
  // ordering guarantee between them. A run that has already ended on the core
  // socket could be re-asserted as "executing" by a trailing progress snapshot,
  // and the progress socket's own `finished` frame did not clear it — leaving
  // the workflow panel showing "Running" at 100% over an empty queue.
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    callbacks.length = 0;
    sockets.length = 0;
    progressCallbacks.length = 0;
    mockProgressSocket();
    useLiveProgressStore.getState().reset();
    mockConnectWebSocket.mockReset();
    mockGetQueue.mockResolvedValue({ queue_running: [], queue_pending: [] });
    mockGetHistory.mockResolvedValue({});
    mockConnectWebSocket.mockImplementation(
      (_clientId, _handleMessage, onOpen, onClose, onError) => {
        const socket = { readyState: WebSocket.OPEN, close: vi.fn() } as unknown as WebSocket;
        callbacks.push({ onOpen, onClose, onError });
        sockets.push(socket);
        return socket;
      },
    );
    useQueueStore.setState({
      running: [], pending: [], completing: [], isLoading: false,
      lastExecutedId: null, localPromptOrder: {}, nextLocalPromptOrder: 1,
      livePromptOutputs: {}, queueItemExpanded: {}, queueItemUserToggled: {},
      queueItemHideImages: {}, showQueueMetadata: false, previewVisibility: {},
      previewVisibilityDefault: false, shadowQueueJobs: {}, recoverableJobIds: [],
    });
    useWorkflowErrorsStore.setState({
      error: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false,
    });
    useGenerationSettingsStore.setState({ infiniteModeEnabled: false });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  const runningSnapshot = (promptId: string) => ({
    prompt_id: promptId,
    nodes_done: 3,
    nodes_total: 4,
    node_name: 'KSampler',
    value: 8,
    max: 10,
  });

  const queueItem = (promptId: string) => ({
    number: 1,
    prompt_id: promptId,
    prompt: {},
    extra: {},
    outputs_to_execute: [],
  });

  async function mount() {
    await act(async () => { root.render(createElement(WebSocketHarness)); });
    await act(async () => { await callbacks[0].onOpen?.(); });
  }

  async function fireProgress(msg: unknown) {
    await act(async () => {
      progressCallbacks[0]?.onMessage(msg);
      await Promise.resolve();
    });
  }

  function setExecutionState(promptId: string | null) {
    useWorkflowStore.setState({
      activeSessionId: null,
      promptToSession: {},
      parkedSessions: {},
      isExecuting: promptId !== null,
      executingNodeId: null,
      executingNodeHierarchicalKey: null,
      executingNodePath: null,
      executingPromptId: promptId,
      progress: promptId === null ? 0 : 80,
    });
  }

  it('clears execution when a trailing snapshot lands after the core socket finished', async () => {
    await mount();
    // Post `executing(null)`: the core socket has already ended the run.
    setExecutionState(null);

    // The progress socket has no idea, and re-asserts the run.
    await fireProgress(runningSnapshot('p1'));
    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: true,
      executingPromptId: 'p1',
    });
    await act(async () => {
      useQueueStore.setState({
        running: [queueItem('p1')],
      });
      useWorkflowStore.setState({
        latentPreviews: { 'root/node:1': 'blob:stale-preview' },
      });
    });

    // Its own terminal frame must now undo that.
    await fireProgress({ type: 'finished', prompt_id: 'p1' });
    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: false,
      executingPromptId: null,
    });
    // The 100% snapshot is still recorded for display; it just no longer has a
    // retained prompt id selecting it as a live run.
    expect(useLiveProgressStore.getState().snapshot).toMatchObject({
      promptId: 'p1',
      finished: true,
      overallProgressPercent: 100,
      nodeName: null,
    });
    // The overlay's queue fallback must be gone too. Keeping this entry was a
    // second way to continue selecting the finished 100% snapshot after the
    // workflow execution fields had been cleared.
    expect(useQueueStore.getState().running).toEqual([]);
    expect(useQueueStore.getState().completing).toMatchObject([
      { prompt_id: 'p1' },
    ]);
    expect(useWorkflowStore.getState().latentPreviews).toEqual({});
    const overlayRunKey = useWorkflowStore.getState().executingPromptId
      || useQueueStore.getState().running[0]?.prompt_id
      || null;
    expect(overlayRunKey).toBeNull();
  });

  it('ignores a snapshot that arrives after that prompt already finished', async () => {
    await mount();
    setExecutionState('p1');
    await fireProgress(runningSnapshot('p1'));
    await fireProgress({ type: 'finished', prompt_id: 'p1' });
    expect(useWorkflowStore.getState().isExecuting).toBe(false);

    // The reverse ordering: the straggler comes last.
    await fireProgress(runningSnapshot('p1'));

    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: false,
      executingPromptId: null,
    });
    // The display must not fall back to a running snapshot either.
    expect(useLiveProgressStore.getState().snapshot).toMatchObject({
      finished: true,
      overallProgressPercent: 100,
    });
  });

  it('leaves a live run alone when an earlier prompt reports finished', async () => {
    await mount();
    setExecutionState('p2');
    await act(async () => {
      useQueueStore.setState({
        running: [queueItem('p2')],
      });
    });

    await fireProgress({ type: 'finished', prompt_id: 'p1' });

    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: true,
      executingPromptId: 'p2',
    });
    expect(useQueueStore.getState().running).toMatchObject([
      { prompt_id: 'p2' },
    ]);
  });

  it('sweeps a stuck execution state once the queue has been idle for two ticks', async () => {
    await mount();
    // Whatever sequence got us here, nothing is queued and nothing is running.
    setExecutionState('p1');

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    // One tick is not enough: a just-submitted prompt is briefly absent from
    // every queue bucket, and clearing then would blank a legitimate run.
    expect(useWorkflowStore.getState().isExecuting).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: false,
      executingPromptId: null,
    });
  });

  it('treats completing-only cards as idle for execution reconciliation', async () => {
    await mount();
    setExecutionState('p1');
    await act(async () => {
      useQueueStore.setState({
        completing: [queueItem('p1')],
      });
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });

    expect(useWorkflowStore.getState()).toMatchObject({
      isExecuting: false,
      executingPromptId: null,
    });
  });

  it('does not sweep while the queue still has work', async () => {
    await mount();
    setExecutionState('p1');
    await act(async () => {
      useQueueStore.setState({
        pending: [queueItem('p1')],
      });
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });

    expect(useWorkflowStore.getState().isExecuting).toBe(true);
  });
});
