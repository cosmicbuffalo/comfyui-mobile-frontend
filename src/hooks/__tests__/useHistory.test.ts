import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { History, HistoryItem } from '@/api/types';
import { useHistoryStore } from '@/hooks/useHistory';
import { useMissingMediaStore } from '@/hooks/useMissingMedia';
import { useQueueStore } from '@/hooks/useQueue';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { FileStateError, getHistory, getHistoryItem, setFileState, clearHistory, deleteHistoryItems, deleteHistoryItem } from '@/api/client';
import { HIDDEN_WORKFLOW_EXTRA_DATA_KEY } from '@/utils/workflowHidden';

vi.mock('@/api/client', async (importOriginal) => ({
  FileStateError: (await importOriginal<typeof import('@/api/client')>()).FileStateError,
  getHistory: vi.fn(),
  // Resolving null is a server without the history-page route: window paging.
  getHistoryPage: vi.fn().mockResolvedValue(null),
  getHistoryItem: vi.fn(),
  getHistoryCount: vi.fn().mockResolvedValue(null),
  deleteHistoryItem: vi.fn(),
  clearHistory: vi.fn(),
  deleteHistoryItems: vi.fn(),
  setFileState: vi.fn().mockResolvedValue(undefined),
}));

const mockGetHistory = vi.mocked(getHistory);
const mockSetFileState = vi.mocked(setFileState);

function makeHistoryItem(
  promptId: string,
  status: HistoryItem['status'],
): HistoryItem {
  return {
    prompt: [1, promptId, {}, {}, []],
    outputs: {
      '9': {
        videos: [
          {
            filename: `${promptId}.mp4`,
            subfolder: '',
            type: 'output',
          },
        ],
      },
    },
    status,
  };
}

beforeEach(() => {
  mockGetHistory.mockReset();
  mockSetFileState.mockClear();
  vi.mocked(deleteHistoryItems).mockClear();
  useHistoryStore.setState({
    history: [],
    isLoading: false,
    historyLimit: 10,
    hasMoreHistory: true,
    pinnedRunId: null,
  });
  // Deleted-output marks are session state, and ingest filters against them;
  // a leftover from one test would hide another's outputs.
  useMissingMediaStore.setState({ missingKeys: [] });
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
  });
  useWorkflowErrorsStore.setState({
    error: null,
    nodeErrors: {},
    errorCycleIndex: 0,
    errorsDismissed: false,
  });
});

describe('clearing history', () => {
  const run = (promptId: string) => ({ prompt_id: promptId, timestamp: 1, outputs: { images: [] }, prompt: {} });
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(clearHistory).mockReset();
    vi.mocked(deleteHistoryItems).mockReset();
    useHistoryStore.setState({ history: [run('one'), run('two')], historyTotal: 5 });
  });
  afterEach(() => {
    vi.mocked(clearHistory).mockReset();
    vi.mocked(deleteHistoryItems).mockReset();
    vi.restoreAllMocks();
    useQueueStore.setState({ actionError: null });
  });

  it('keeps the runs and says so when the server refuses', async () => {
    vi.mocked(clearHistory).mockRejectedValue(new Error('down'));
    vi.mocked(deleteHistoryItems).mockRejectedValue(new Error('down'));
    await useHistoryStore.getState().clearHistory();
    expect(useHistoryStore.getState().history.map((item) => item.prompt_id)).toEqual(['one', 'two']);
    expect(useHistoryStore.getState().historyTotal).toBe(5);
    expect(useQueueStore.getState().actionError).toBe('Failed to clear history');
  });

  it('reads what is left when only the loaded runs could be deleted', async () => {
    vi.mocked(clearHistory).mockRejectedValue(new Error('down'));
    vi.mocked(deleteHistoryItems).mockResolvedValue(undefined);
    mockGetHistory.mockResolvedValue({ older: makeHistoryItem('older', { status_str: 'success', completed: true, messages: [] }) });
    await useHistoryStore.getState().clearHistory();
    await vi.waitFor(() => expect(useHistoryStore.getState().history.map((item) => item.prompt_id)).toEqual(['older']));
  });

  it('empties the list once the server has', async () => {
    vi.mocked(clearHistory).mockResolvedValue(undefined);
    await useHistoryStore.getState().clearHistory();
    expect(useHistoryStore.getState().history).toEqual([]);
    expect(deleteHistoryItems).not.toHaveBeenCalled();
  });
});

describe('useHistoryStore', () => {
  it('retains standardized 3D files and camera metadata after a history refresh', async () => {
    const item = makeHistoryItem('model-run', { status_str: 'success', completed: true, messages: [] });
    const camera = { position: { x: 1, y: 2, z: 3 }, target: { x: 0, y: 0, z: 0 }, zoom: 1, cameraType: 'perspective' };
    item.outputs = { '9': { '3d': [{ filename: 'mesh.glb', subfolder: 'models', type: 'output' }], camera_info: [camera] } };
    mockGetHistory.mockResolvedValue({ 'model-run': item });
    await useHistoryStore.getState().fetchHistory();
    expect(useHistoryStore.getState().history[0].outputs.images[0]).toMatchObject({ filename: 'mesh.glb', model3d: { camera } });
  });
  it('reopens completed history whose stored fold was only an automatic default', () => {
    useQueueStore.setState({
      queueItemExpanded: { completed: false },
      queueItemUserToggled: {},
    });

    useHistoryStore.getState().addHistoryEntry({
      prompt_id: 'completed',
      timestamp: Date.now(),
      outputs: { images: [] },
      prompt: {},
    });

    expect(useQueueStore.getState().queueItemExpanded.completed).toBe(true);
  });

  it('preserves an explicitly folded completed history item', () => {
    useQueueStore.setState({
      queueItemExpanded: { completed: false },
      queueItemUserToggled: { completed: true },
    });

    useHistoryStore.getState().addHistoryEntry({
      prompt_id: 'completed',
      timestamp: Date.now(),
      outputs: { images: [] },
      prompt: {},
    });

    expect(useQueueStore.getState().queueItemExpanded.completed).toBe(false);
  });

  it('does not surface Image Compare side outputs as queue images', async () => {
    const promptId = '92391d2a-cb46-4e3a-bb08-487a3e892b3d';
    const item = makeHistoryItem(promptId, {
      status_str: 'success', completed: true, messages: [],
    });
    // The comparer's a_images/b_images are temp copies handled by the
    // dedicated comparer store; the real files arrive under `images` from
    // the workflow's save nodes.
    item.outputs = {
      comparer: {
        a_images: [{ filename: 'before.png', subfolder: 'compare', type: 'temp' }],
        b_images: [{ filename: 'after.png', subfolder: 'compare', type: 'temp' }],
      },
      saver: {
        images: [{ filename: 'result.png', subfolder: '', type: 'output' }],
      },
    };
    mockGetHistory.mockResolvedValue({ [promptId]: item } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0].outputs.images).toEqual([
      {
        filename: 'result.png',
        subfolder: '',
        type: 'output',
        cacheToken: promptId,
      },
    ]);
  });

  it('ignores file descriptors published under nonstandard output keys', async () => {
    const item = makeHistoryItem('mixed-files', {
      status_str: 'success', completed: true, messages: [],
    });
    item.outputs = {
      extension: {
        files: [
          { filename: 'voice.flac', subfolder: 'audio', type: 'output' },
          { filename: 'notes.txt', subfolder: '', type: 'output' },
          { filename: 'scene.glb', subfolder: 'models', type: 'output' },
          { filename: 'preview.webp', subfolder: 'images', type: 'output' },
        ],
        videos: [{ filename: 'clip.mp4', subfolder: '', type: 'output' }],
      },
    };
    mockGetHistory.mockResolvedValue({ 'mixed-files': item } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0].outputs.images).toEqual([
      {
        filename: 'clip.mp4',
        subfolder: '',
        type: 'output',
        cacheToken: 'mixed-files',
      },
    ]);
  });

  it('partitions reused output paths by the prompt that generated them', async () => {
    const older = makeHistoryItem('older-prompt', {
      status_str: 'success', completed: true, messages: [],
    });
    const newer = makeHistoryItem('newer-prompt', {
      status_str: 'success', completed: true, messages: [],
    });
    const reused = [{ filename: 'reused.png', subfolder: '', type: 'output' }];
    older.outputs = { saver: { images: reused } };
    newer.outputs = { saver: { images: reused } };
    mockGetHistory.mockResolvedValue({
      'newer-prompt': newer,
      'older-prompt': older,
    } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    const cacheTokens = Object.fromEntries(
      useHistoryStore.getState().history.map((entry) => [
        entry.prompt_id,
        entry.outputs.images[0]?.cacheToken,
      ]),
    );
    expect(cacheTokens).toEqual({
      'newer-prompt': 'newer-prompt',
      'older-prompt': 'older-prompt',
    });
  });

  it('reports a failed fetch so the queue panel can retry it', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockGetHistory.mockRejectedValueOnce(new TypeError('Load failed'));

    await expect(useHistoryStore.getState().fetchHistory(10)).resolves.toBe(false);
    expect(useHistoryStore.getState().history).toEqual([]);
    expect(useHistoryStore.getState().isLoading).toBe(false);
    errorSpy.mockRestore();
  });

  it('serializes different history window sizes instead of racing them', async () => {
    let resolveFirst!: (history: History) => void;
    mockGetHistory
      .mockImplementationOnce(() => new Promise<History>((resolve) => {
        resolveFirst = resolve;
      }))
      .mockResolvedValueOnce({});

    const first = useHistoryStore.getState().fetchHistory(10);
    const larger = useHistoryStore.getState().fetchHistory(20);
    expect(mockGetHistory).toHaveBeenCalledTimes(1);
    expect(mockGetHistory).toHaveBeenNthCalledWith(1, 10);

    resolveFirst({});
    await expect(first).resolves.toBe(true);
    await expect(larger).resolves.toBe(true);
    expect(mockGetHistory).toHaveBeenCalledTimes(2);
    expect(mockGetHistory).toHaveBeenNthCalledWith(2, 20);
  });

  it('grows the history window by a caller-requested page size', async () => {
    useHistoryStore.setState({
      historyLimit: 40,
      hasMoreHistory: true,
      isLoading: false,
    });
    mockGetHistory.mockResolvedValue({});

    await useHistoryStore.getState().loadMoreHistory(5);

    expect(mockGetHistory).toHaveBeenCalledWith(45);
  });

  it('warns when an observed prompt lands in history as incomplete without an execution error', async () => {
    const promptId = 'observed-incomplete-prompt';
    useQueueStore.setState({
      running: [
        {
          number: 1,
          prompt_id: promptId,
          prompt: {},
          extra: {},
          outputs_to_execute: [],
        },
      ],
    });
    mockGetHistory.mockResolvedValue({
      [promptId]: makeHistoryItem(promptId, {
        status_str: 'interrupted',
        completed: false,
        messages: [
          ['execution_start', { timestamp: 1000 }],
          ['execution_end', { timestamp: 2500 }],
        ],
      }),
    } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    const [entry] = useHistoryStore.getState().history;
    expect(entry).toMatchObject({
      prompt_id: promptId,
      success: false,
      errorMessage: 'Execution did not complete (interrupted). Some outputs may be missing.',
      durationSeconds: 1.5,
    });
    expect(entry.outputs.images).toEqual([
      {
        filename: `${promptId}.mp4`,
        subfolder: '',
        type: 'output',
        cacheToken: promptId,
      },
    ]);
    expect(useWorkflowErrorsStore.getState().error).toBe(
      'Execution did not complete (interrupted). Some outputs may be missing.',
    );
  });

  it('skips the heavy rebuild when a repeat poll returns an unchanged payload', async () => {
    const item = makeHistoryItem('p1', { status_str: 'success', completed: true, messages: [] });
    mockGetHistory.mockResolvedValue({ p1: item } satisfies History);
    const markSpy = vi.spyOn(useQueueStore.getState(), 'markPromptCompleted');

    await useHistoryStore.getState().fetchHistory();
    expect(useHistoryStore.getState().history).toHaveLength(1);
    const callsAfterFirst = markSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // Identical payload on the next ~2s poll → no per-entry reprocessing.
    await useHistoryStore.getState().fetchHistory();
    expect(markSpy.mock.calls.length).toBe(callsAfterFirst);

    // A genuinely changed payload (another run finished) is processed again.
    mockGetHistory.mockResolvedValue({
      p1: item,
      p2: makeHistoryItem('p2', { status_str: 'success', completed: true, messages: [] }),
    } satisfies History);
    await useHistoryStore.getState().fetchHistory();
    expect(useHistoryStore.getState().history).toHaveLength(2);
    expect(markSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    markSpy.mockRestore();
  });

  it('retains the backend prompt payload for exact re-enqueue', async () => {
    const promptId = 'stopped-prompt';
    const prompt = { '1': { class_type: 'Sampler', inputs: { seed: 42 } } };
    const extraData = { custom: 'preserved' };
    const item = makeHistoryItem(promptId, {
      status_str: 'interrupted',
      completed: false,
      messages: [],
    });
    item.prompt = [7, promptId, prompt, extraData, ['9']];
    mockGetHistory.mockResolvedValue({ [promptId]: item });

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0]).toMatchObject({
      queueRequest: {
        prompt,
        extra_data: extraData,
      },
      outputsToExecute: ['9'],
    });
  });

  it('keeps the history array identity when a refetch returns identical content', async () => {
    // Freeze time: the entry timestamp falls back to Date.now() at parse time, so
    // without this two fetches of the same item would differ purely by timestamp.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const item = makeHistoryItem('stable-1', { status_str: 'success', completed: true, messages: [] });
      mockGetHistory.mockResolvedValue({ 'stable-1': item });

      await useHistoryStore.getState().fetchHistory();
      const first = useHistoryStore.getState().history;
      expect(first).toHaveLength(1);

      // Same backend payload → unchanged content → the array identity is preserved,
      // so memoized queue cards don't re-render on every ~2s poll during a run.
      await useHistoryStore.getState().fetchHistory();
      expect(useHistoryStore.getState().history).toBe(first);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('replaces the history array when content actually changes', async () => {
    const item1 = makeHistoryItem('p1', { status_str: 'success', completed: true, messages: [] });
    mockGetHistory.mockResolvedValue({ p1: item1 });
    await useHistoryStore.getState().fetchHistory();
    const first = useHistoryStore.getState().history;

    const item2 = makeHistoryItem('p2', { status_str: 'success', completed: true, messages: [] });
    mockGetHistory.mockResolvedValue({ p1: item1, p2: item2 });
    await useHistoryStore.getState().fetchHistory();
    const second = useHistoryStore.getState().history;

    expect(second).not.toBe(first);
    expect(second).toHaveLength(2);
  });

  it('marks outputs from hidden workflows as hidden', async () => {
    const promptId = 'hidden-workflow-prompt';
    const item = makeHistoryItem(promptId, {
      status_str: 'success',
      completed: true,
      messages: [],
    });
    item.prompt[3] = { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } as unknown as Record<string, string>;
    item.outputs['9'].videos![0].subfolder = 'private';
    mockGetHistory.mockResolvedValue({ [promptId]: item });

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0].hidden).toBe(true);
    expect(mockSetFileState).toHaveBeenCalledWith(
      'output',
      `private/${promptId}.mp4`,
      'hidden',
      true,
    );
  });

  it('stops asking to hide an output that was deleted after an old run', async () => {
    vi.useFakeTimers();
    try {
      const promptId = 'hidden-workflow-output-deleted';
      const item = makeHistoryItem(promptId, {
        status_str: 'success',
        completed: true,
        messages: [
          ['execution_start', { prompt_id: promptId, timestamp: Date.now() - 3_600_000 }],
          ['execution_success', { prompt_id: promptId, timestamp: Date.now() - 3_500_000 }],
        ],
      });
      item.prompt[3] = { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } as unknown as Record<string, string>;
      mockGetHistory.mockResolvedValue({ [promptId]: item });
      mockSetFileState.mockRejectedValue(new FileStateError('File not found', 404));

      await useHistoryStore.getState().fetchHistory();
      await vi.advanceTimersByTimeAsync(60_000);
      await useHistoryStore.getState().fetchHistory();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(mockSetFileState).toHaveBeenCalledTimes(1);
    } finally {
      mockSetFileState.mockReset().mockResolvedValue(undefined);
      vi.useRealTimers();
    }
  });

  it('keeps retrying while a run that just ended has not written its file yet', async () => {
    vi.useFakeTimers();
    try {
      const promptId = 'hidden-workflow-file-not-written';
      const item = makeHistoryItem(promptId, {
        status_str: 'success',
        completed: true,
        messages: [
          ['execution_start', { prompt_id: promptId, timestamp: Date.now() - 5_000 }],
          ['execution_success', { prompt_id: promptId, timestamp: Date.now() - 1_000 }],
        ],
      });
      item.prompt[3] = { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } as unknown as Record<string, string>;
      mockGetHistory.mockResolvedValue({ [promptId]: item });
      mockSetFileState
        .mockRejectedValueOnce(new FileStateError('File not found', 404))
        .mockRejectedValueOnce(new FileStateError('File not found', 404))
        .mockResolvedValue(undefined);

      await useHistoryStore.getState().fetchHistory();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mockSetFileState).toHaveBeenCalledTimes(3);
    } finally {
      mockSetFileState.mockReset().mockResolvedValue(undefined);
      vi.useRealTimers();
    }
  });

  it('retries a hidden-output write when history arrives before the file is ready', async () => {
    vi.useFakeTimers();
    try {
      const promptId = 'hidden-workflow-file-race';
      const item = makeHistoryItem(promptId, {
        status_str: 'success',
        completed: true,
        messages: [],
      });
      item.prompt[3] = { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } as unknown as Record<string, string>;
      mockGetHistory.mockResolvedValue({ [promptId]: item });
      mockSetFileState
        .mockRejectedValueOnce(new Error('File is not ready; retry'))
        .mockResolvedValueOnce(undefined);

      await useHistoryStore.getState().fetchHistory();
      await Promise.resolve();
      expect(mockSetFileState).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(mockSetFileState).toHaveBeenCalledTimes(2);
      expect(mockSetFileState).toHaveBeenLastCalledWith(
        'output',
        `${promptId}.mp4`,
        'hidden',
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues retrying hidden-output writes after the fast retry window', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const promptId = 'hidden-workflow-long-file-race';
      const item = makeHistoryItem(promptId, {
        status_str: 'success',
        completed: true,
        messages: [],
      });
      item.prompt[3] = { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } as unknown as Record<string, string>;
      mockGetHistory.mockResolvedValue({ [promptId]: item });
      for (let attempt = 0; attempt < 8; attempt += 1) {
        mockSetFileState.mockRejectedValueOnce(new Error('File is still flushing'));
      }
      mockSetFileState.mockResolvedValueOnce(undefined);

      await useHistoryStore.getState().fetchHistory();
      await Promise.resolve();
      for (const delay of [100, 250, 500, 1000, 2000, 4000, 8000, 8000]) {
        await vi.advanceTimersByTimeAsync(delay);
      }

      expect(mockSetFileState).toHaveBeenCalledTimes(9);
      expect(mockSetFileState).toHaveBeenLastCalledWith(
        'output',
        `${promptId}.mp4`,
        'hidden',
        true,
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('retries will continue'),
        expect.any(Error),
      );
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops retrying a hidden-output write once it has given up', async () => {
    // Giving up used to drop only the pending marker, so the caller's dedupe
    // guard went false again and the next history rebuild restarted the chain
    // at attempt 0 — the all-session polling the attempt cap exists to stop.
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const promptId = 'hidden-workflow-permanently-failing';
      const item = makeHistoryItem(promptId, {
        status_str: 'success',
        completed: true,
        messages: [],
      });
      item.prompt[3] = { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } as unknown as Record<string, string>;
      mockGetHistory.mockResolvedValue({ [promptId]: item });
      mockSetFileState.mockRejectedValue(new Error('File is not ready or changed while being read'));

      await useHistoryStore.getState().fetchHistory();
      await Promise.resolve();
      for (let tick = 0; tick < 80; tick += 1) {
        await vi.advanceTimersByTimeAsync(8000);
      }
      const afterGivingUp = mockSetFileState.mock.calls.length;

      // A later history rebuild must not start the whole chain over.
      useHistoryStore.setState({ history: [] });
      await useHistoryStore.getState().fetchHistory(100);
      await Promise.resolve();
      for (let tick = 0; tick < 10; tick += 1) {
        await vi.advanceTimersByTimeAsync(8000);
      }

      expect(afterGivingUp).toBe(75); // the cap, reached and stopped
      expect(mockSetFileState.mock.calls.length).toBe(afterGivingUp);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not toast old incomplete history entries found on initial load', async () => {
    const promptId = 'old-incomplete-prompt';
    mockGetHistory.mockResolvedValue({
      [promptId]: makeHistoryItem(promptId, {
        status_str: 'interrupted',
        completed: false,
        messages: [
          ['execution_start', { timestamp: 1000 }],
          ['execution_end', { timestamp: 2500 }],
        ],
      }),
    } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0]).toMatchObject({
      prompt_id: promptId,
      success: false,
      errorMessage: 'Execution did not complete (interrupted). Some outputs may be missing.',
    });
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('labels explicit interruptions without raising a prompt error toast', async () => {
    const promptId = 'interrupted-prompt';
    useQueueStore.setState({
      running: [
        {
          number: 1,
          prompt_id: promptId,
          prompt: {},
          extra: {},
          outputs_to_execute: [],
        },
      ],
    });
    mockGetHistory.mockResolvedValue({
      [promptId]: makeHistoryItem(promptId, {
        status_str: 'error',
        completed: false,
        messages: [
          ['execution_start', { timestamp: 1000 }],
          ['execution_interrupted', {
            prompt_id: promptId,
            node_id: '9',
            timestamp: 2500,
          }],
        ],
      }),
    } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0]).toMatchObject({
      prompt_id: promptId,
      success: false,
      interrupted: true,
      errorMessage: 'Execution did not complete (interrupted). Some outputs may be missing.',
    });
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  it('keeps explicit execution error messages when ComfyUI provides them', async () => {
    const promptId = 'execution-error-prompt';
    useQueueStore.setState({
      pending: [
        {
          number: 2,
          prompt_id: promptId,
          prompt: {},
          extra: {},
          outputs_to_execute: [],
        },
      ],
    });
    mockGetHistory.mockResolvedValue({
      [promptId]: makeHistoryItem(promptId, {
        status_str: 'error',
        completed: false,
        messages: [
          ['execution_start', { timestamp: 1000 }],
          ['execution_error', { exception_message: 'Video combine failed' }],
        ],
      }),
    } satisfies History);

    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0]).toMatchObject({
      prompt_id: promptId,
      success: false,
      errorMessage: 'Video combine failed',
    });
    expect(useWorkflowErrorsStore.getState().error).toBe('Video combine failed');
  });

  it('does not resurface an old failed item across a two-phase / repeated fetch', async () => {
    // Regression: the two-phase initial load (small page then full backfill)
    // re-runs fetchHistory, so the second fetch sees the first page as prior
    // history. An old failed item NOT in the queue must stay silent on every
    // fetch, otherwise its error is misattributed to the current workflow.
    const promptId = 'old-errored-prompt';
    mockGetHistory.mockResolvedValue({
      [promptId]: makeHistoryItem(promptId, {
        status_str: 'error',
        completed: false,
        messages: [
          ['execution_start', { timestamp: 1000 }],
          ['execution_error', { exception_message: 'clip input is invalid: None' }],
        ],
      }),
    } satisfies History);

    // Phase 1 (small page) then phase 2 (backfill) — both see no queue entry.
    await useHistoryStore.getState().fetchHistory(5);
    await useHistoryStore.getState().fetchHistory();

    expect(useHistoryStore.getState().history[0]).toMatchObject({
      prompt_id: promptId,
      success: false,
      errorMessage: 'clip input is invalid: None',
    });
    expect(useWorkflowErrorsStore.getState().error).toBeNull();
  });

  describe('removeOutputImages', () => {
    const entry = (promptId: string, filenames: string[]) => ({
      prompt_id: promptId,
      timestamp: 1,
      outputs: {
        images: filenames.map((filename) => ({ filename, subfolder: '', type: 'output' })),
      },
      prompt: {},
    });

    // Build an entry with per-image types so we can mix saved outputs ('output')
    // and PreviewImage frames ('temp') in one queue item.
    const typedEntry = (
      promptId: string,
      imgs: Array<{ filename: string; type: string }>,
    ) => ({
      prompt_id: promptId,
      timestamp: 1,
      outputs: {
        images: imgs.map(({ filename, type }) => ({ filename, subfolder: '', type })),
      },
      prompt: {},
    });

    it('drops a single image from a batch entry without removing the card', async () => {
      useHistoryStore.setState({
        history: [entry('p1', ['a.png', 'b.png'])],
        historyTotal: 1,
      });

      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      const history = useHistoryStore.getState().history;
      expect(history).toHaveLength(1);
      expect(history[0].outputs.images.map((i) => i.filename)).toEqual(['b.png']);
      // The entry survives, so nothing is deleted server-side.
      expect(vi.mocked(deleteHistoryItems)).not.toHaveBeenCalled();
      expect(useHistoryStore.getState().historyTotal).toBe(1);
    });

    // The prune above is local, and a partially emptied entry is never deleted
    // server-side — so the next poll used to hand the card its deleted outputs
    // straight back, as thumbnails that 404.
    it('does not let the next history fetch resurrect a deleted image', async () => {
      useHistoryStore.setState({
        history: [entry('p1', ['a.png', 'b.png'])],
        historyTotal: 1,
      });

      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      // The server still lists both: only the file was deleted, not the run.
      const item = makeHistoryItem('p1', {
        status_str: 'success', completed: true, messages: [],
      });
      item.outputs = {
        saver: {
          images: [
            { filename: 'a.png', subfolder: '', type: 'output' },
            { filename: 'b.png', subfolder: '', type: 'output' },
          ],
        },
      };
      mockGetHistory.mockResolvedValue({ p1: item } satisfies History);

      await useHistoryStore.getState().fetchHistory();

      const refetched = useHistoryStore.getState().history
        .find((h) => h.prompt_id === 'p1');
      expect(refetched?.outputs.images.map((i) => i.filename)).toEqual(['b.png']);
    });

    it('deletes the entry (and server-side history) once its last image is gone', async () => {
      useHistoryStore.setState({
        history: [entry('p1', ['a.png']), entry('p2', ['c.png'])],
        historyTotal: 2,
      });

      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      const history = useHistoryStore.getState().history;
      expect(history.map((h) => h.prompt_id)).toEqual(['p2']);
      expect(vi.mocked(deleteHistoryItems)).toHaveBeenCalledWith(['p1']);
      expect(useHistoryStore.getState().historyTotal).toBe(1);
    });

    // The prune above is local, and a partially emptied entry is never deleted
    // server-side, so the next fetch used to hand the card its deleted outputs
    // straight back, as thumbnails that 404.
    const serverItem = (promptId: string, filenames: string[]) => {
      const item = makeHistoryItem(promptId, { status_str: 'success', completed: true, messages: [] });
      item.outputs = { saver: { images: filenames.map((filename) => ({ filename, subfolder: '', type: 'output' })) } };
      return item;
    };
    const imagesOf = (promptId: string) => useHistoryStore.getState().history
      .find((h) => h.prompt_id === promptId)?.outputs.images.map((i) => i.filename);

    it('does not let the next history fetch resurrect a deleted output', async () => {
      useHistoryStore.setState({ history: [entry('p1', ['a.png', 'b.png'])], historyTotal: 1 });
      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      // The server still lists both: only the file was deleted, not the run.
      mockGetHistory.mockResolvedValue({ p1: serverItem('p1', ['a.png', 'b.png']) } satisfies History);
      await useHistoryStore.getState().fetchHistory();

      expect(imagesOf('p1')).toEqual(['b.png']);
    });

    it('still shows a later run that reuses the deleted filename', async () => {
      // ComfyUI's counter hands a deleted file's number straight back, so the
      // next run writes a NEW a.png. A mark keyed by path alone hid it for the
      // rest of the session; keyed by run, it belongs to p1 only.
      useHistoryStore.setState({ history: [entry('p1', ['a.png', 'b.png'])], historyTotal: 1 });
      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      mockGetHistory.mockResolvedValue({
        p1: serverItem('p1', ['a.png', 'b.png']),
        p2: serverItem('p2', ['a.png']),
      } satisfies History);
      await useHistoryStore.getState().fetchHistory();

      expect(imagesOf('p1')).toEqual(['b.png']);
      expect(imagesOf('p2')).toEqual(['a.png']);
    });

    it('is a no-op when no entry references the deleted file', async () => {
      useHistoryStore.setState({
        history: [entry('p1', ['a.png'])],
        historyTotal: 1,
      });

      await useHistoryStore.getState().removeOutputImages(['output/missing.png']);

      expect(useHistoryStore.getState().history).toHaveLength(1);
      expect(vi.mocked(deleteHistoryItems)).not.toHaveBeenCalled();
    });

    // A run that saved one real output plus PreviewImage frames. Rejecting +
    // deleting the single saved output must drop the whole queue item, not leave
    // it lingering showing just previews (the delete-rejected bug).
    it('removes the queue item when its last saved output is deleted, even if previews remain', async () => {
      useHistoryStore.setState({
        history: [
          typedEntry('p1', [
            { filename: 'a.png', type: 'output' },
            { filename: 'prev1.png', type: 'temp' },
            { filename: 'prev2.png', type: 'temp' },
          ]),
          entry('p2', ['c.png']),
        ],
        historyTotal: 2,
      });

      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      expect(useHistoryStore.getState().history.map((h) => h.prompt_id)).toEqual(['p2']);
      expect(vi.mocked(deleteHistoryItems)).toHaveBeenCalledWith(['p1']);
      expect(useHistoryStore.getState().historyTotal).toBe(1);
    });

    it('keeps the queue item while another saved output survives', async () => {
      useHistoryStore.setState({
        history: [
          typedEntry('p1', [
            { filename: 'a.png', type: 'output' },
            { filename: 'b.png', type: 'output' },
            { filename: 'prev.png', type: 'temp' },
          ]),
        ],
        historyTotal: 1,
      });

      await useHistoryStore.getState().removeOutputImages(['output/a.png']);

      const history = useHistoryStore.getState().history;
      expect(history).toHaveLength(1);
      expect(history[0].outputs.images.map((i) => i.filename)).toEqual(['b.png', 'prev.png']);
      expect(vi.mocked(deleteHistoryItems)).not.toHaveBeenCalled();
    });

    it('deletes a temp-only queue item once every referenced file is deleted', async () => {
      useHistoryStore.setState({
        history: [typedEntry('p1', [{ filename: 'prev.png', type: 'temp' }])],
        historyTotal: 1,
      });

      await useHistoryStore.getState().removeOutputImages(['temp/prev.png']);

      expect(useHistoryStore.getState().history).toEqual([]);
      expect(vi.mocked(deleteHistoryItems)).toHaveBeenCalledWith(['p1']);
      expect(useHistoryStore.getState().historyTotal).toBe(0);
    });

    it('deletes a queue item after its rejected image and video are both deleted', async () => {
      useHistoryStore.setState({
        history: [typedEntry('video-prompt', [
          { filename: 'poster.png', type: 'output' },
          { filename: 'render.mp4', type: 'output' },
        ])],
        historyTotal: 1,
      });

      await useHistoryStore.getState().removeOutputImages([
        'output/poster.png',
        'output/render.mp4',
      ]);

      expect(useHistoryStore.getState().history).toEqual([]);
      expect(vi.mocked(deleteHistoryItems)).toHaveBeenCalledWith(['video-prompt']);
      expect(useHistoryStore.getState().historyTotal).toBe(0);
    });
  });
});

describe('useHistoryStore.showHistoryRun', () => {
  const done = { status_str: 'success', completed: true, messages: [] } as HistoryItem['status'];
  const at = (id: string, ts: number): HistoryItem => ({
    ...makeHistoryItem(id, { ...done!, messages: [['execution_start', { timestamp: ts }]] }),
  });
  const ids = () => useHistoryStore.getState().history.map((entry) => entry.prompt_id);
  const window2: History = { newA: at('newA', 200), newB: at('newB', 190) };

  beforeEach(() => {
    vi.mocked(getHistoryItem).mockReset();
    vi.mocked(getHistoryItem).mockImplementation(async (id: string) => ({ [id]: at(id, 10) }));
  });

  it('lists one older run without widening the window, and keeps it through refetches', async () => {
    mockGetHistory.mockResolvedValue(window2);
    await useHistoryStore.getState().fetchHistory(10);
    expect(await useHistoryStore.getState().showHistoryRun('oldX')).toBe(true);
    expect(ids()).toEqual(['newA', 'newB', 'oldX']);
    expect(useHistoryStore.getState().historyLimit).toBe(10);

    mockGetHistory.mockResolvedValue({ ...window2, newC: at('newC', 300) });
    await useHistoryStore.getState().fetchHistory();
    expect(mockGetHistory).toHaveBeenLastCalledWith(10);
    expect(ids()).toEqual(['newC', 'newA', 'newB', 'oldX']);
  });

  it('replaces the previously pinned run', async () => {
    mockGetHistory.mockResolvedValue(window2);
    await useHistoryStore.getState().fetchHistory(10);
    await useHistoryStore.getState().showHistoryRun('oldX');
    await useHistoryStore.getState().showHistoryRun('oldY');
    expect(ids()).toEqual(['newA', 'newB', 'oldY']);
  });

  it('releases the pin once the window itself holds the run', async () => {
    mockGetHistory.mockResolvedValue(window2);
    await useHistoryStore.getState().fetchHistory(10);
    await useHistoryStore.getState().showHistoryRun('oldX');
    mockGetHistory.mockResolvedValue({ ...window2, oldX: at('oldX', 10) });
    await useHistoryStore.getState().fetchHistory(20);
    expect(ids()).toEqual(['newA', 'newB', 'oldX']);
    expect(useHistoryStore.getState().pinnedRunId).toBeNull();
  });

  it('does not bring a deleted pinned run back on the next refetch', async () => {
    vi.mocked(deleteHistoryItem).mockResolvedValue(undefined as never);
    mockGetHistory.mockResolvedValue(window2);
    await useHistoryStore.getState().fetchHistory(10);
    await useHistoryStore.getState().showHistoryRun('oldX');
    await useHistoryStore.getState().deleteItem('oldX');
    mockGetHistory.mockResolvedValue({ ...window2, newC: at('newC', 300) });
    await useHistoryStore.getState().fetchHistory();
    expect(ids()).toEqual(['newC', 'newA', 'newB']);
  });

  it('answers false for a run outside the viewer history', async () => {
    vi.mocked(getHistoryItem).mockResolvedValue({});
    expect(await useHistoryStore.getState().showHistoryRun('gone')).toBe(false);
    expect(useHistoryStore.getState().pinnedRunId).toBeNull();
  });
});
