import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteRejectedOutputs } from '../deleteRejectedOutputs';
import { deleteFile, loadFileState, setFileState } from '@/api/client';
import { flushFileStateMutations, hasPendingFileStateMutation, useOutputsStore } from '@/hooks/useOutputs';
import { useHistoryStore } from '@/hooks/useHistory';

vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return {
    ...actual,
    deleteFile: vi.fn(async () => undefined),
    getUserImages: vi.fn(async () => []),
    loadFileState: vi.fn(async () => ({ favorite: [], reject: [], hidden: [] })),
    setFileState: vi.fn(async () => undefined),
  };
});

const mockDeleteFile = vi.mocked(deleteFile);

describe('deleteRejectedOutputs', () => {
  beforeEach(() => {
    mockDeleteFile.mockReset();
    mockDeleteFile.mockResolvedValue(undefined);
    useOutputsStore.setState({
      rejected: [], files: [], selectedIds: [], hiddenIds: [], favorites: [],
    });
    useHistoryStore.setState({ history: [] });
    vi.spyOn(useHistoryStore.getState(), 'removeOutputImages').mockResolvedValue(undefined);
  });

  // The grid used to catch up only because the outputs menu refetched the whole
  // folder afterwards: a round trip and a blank screen to reach a listing the
  // batch could already describe. It names every id it removed, so it prunes.
  it('takes the deleted files out of the listing without a refetch', async () => {
    const file = (id: string, name: string) => ({ id, name, type: 'image' as const });
    useOutputsStore.setState({
      rejected: ['output/run/bad.png'],
      files: [file('output/run/bad.png', 'bad.png'), file('output/run/good.png', 'good.png')],
      selectedIds: ['output/run/bad.png', 'output/run/good.png'],
      hiddenIds: ['output/run/bad.png'],
    });

    await deleteRejectedOutputs();

    expect(useOutputsStore.getState().files.map((f) => f.id)).toEqual(['output/run/good.png']);
    // A file that is gone keeps no marks and no place in a bulk action.
    expect(useOutputsStore.getState().selectedIds).toEqual(['output/run/good.png']);
    expect(useOutputsStore.getState().hiddenIds).toEqual([]);
    expect(useOutputsStore.getState().rejected).toEqual([]);
  });

  it('leaves a file whose delete failed in the listing, still marked', async () => {
    mockDeleteFile.mockRejectedValue(new Error('in use'));
    const stuck = { id: 'output/run/stuck.png', name: 'stuck.png', type: 'image' as const };
    useOutputsStore.setState({ rejected: [stuck.id], files: [stuck] });

    const result = await deleteRejectedOutputs();

    expect(result.failed).toBe(1);
    expect(useOutputsStore.getState().files.map((f) => f.id)).toEqual([stuck.id]);
    expect(useOutputsStore.getState().rejected).toEqual([stuck.id]);
  });

  it('does nothing when nothing is rejected', async () => {
    const result = await deleteRejectedOutputs();
    expect(result).toEqual({ attempted: 0, deleted: 0, failed: 0 });
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });

  it('deletes each rejected file from the source its id names', async () => {
    useOutputsStore.setState({
      rejected: ['output/run/first.png', 'input/staged.png', 'temp/scratch.png'],
    });

    const result = await deleteRejectedOutputs();

    expect(result).toEqual({ attempted: 3, deleted: 3, failed: 0 });
    expect(mockDeleteFile.mock.calls).toEqual([
      ['run/first.png', 'output'],
      ['staged.png', 'input'],
      ['scratch.png', 'temp'],
    ]);
    expect(useOutputsStore.getState().rejected).toEqual([]);
  });

  it('reconciles history with the ids it actually deleted', async () => {
    const removeSpy = vi
      .spyOn(useHistoryStore.getState(), 'removeOutputImages')
      .mockResolvedValue(undefined);
    useOutputsStore.setState({ rejected: ['output/a.png', 'output/b.png'] });

    await deleteRejectedOutputs();

    expect(removeSpy).toHaveBeenCalledWith(['output/a.png', 'output/b.png']);
  });

  it('keeps the mark on a file whose delete failed, and clears the rest', async () => {
    // A wholesale clear here would lose the user's mark on a file that is still
    // sitting on disk, with nothing left in the UI pointing at it.
    mockDeleteFile.mockImplementation(async (path: string) => {
      if (path === 'locked.png') throw new Error('EACCES');
      return undefined;
    });
    useOutputsStore.setState({ rejected: ['output/gone.png', 'output/locked.png'] });

    const result = await deleteRejectedOutputs();

    expect(result).toEqual({ attempted: 2, deleted: 1, failed: 1 });
    expect(useOutputsStore.getState().rejected).toEqual(['output/locked.png']);
  });

  it('leaves marks added while the batch was in flight alone', async () => {
    // The panels stay interactive behind the progress dialog, so a file rejected
    // mid-delete must not be silently unmarked by the reconciliation.
    mockDeleteFile.mockImplementation(async () => {
      useOutputsStore.setState((state) => ({
        rejected: state.rejected.includes('output/late.png')
          ? state.rejected
          : [...state.rejected, 'output/late.png'],
      }));
    });
    useOutputsStore.setState({ rejected: ['output/early.png'] });

    await deleteRejectedOutputs();

    expect(useOutputsStore.getState().rejected).toEqual(['output/late.png']);
  });

  it('treats an id with no source prefix as an output', async () => {
    useOutputsStore.setState({ rejected: ['loose.png'] });

    await deleteRejectedOutputs();

    expect(mockDeleteFile).toHaveBeenCalledWith('loose.png', 'output');
  });

  it('leaves out a file whose reject write has not resolved', async () => {
    vi.useFakeTimers();
    let finishWrite: () => void = () => {};
    try {
      vi.mocked(setFileState).mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
      useOutputsStore.setState({ rejected: ['output/settled.png'] });
      useOutputsStore.getState().toggleRejected('output/unresolved.png');
      const run = deleteRejectedOutputs();
      await vi.advanceTimersByTimeAsync(4100);
      const result = await run;
      expect(result.attempted).toBe(1);
      expect(mockDeleteFile).toHaveBeenCalledTimes(1);
      expect(mockDeleteFile).toHaveBeenCalledWith('settled.png', 'output');
    } finally {
      finishWrite();
      vi.useRealTimers();
    }
  });

  it('waits for pending writes before reading the marks', async () => {
    let finish: () => void = () => {};
    vi.mocked(setFileState).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    useOutputsStore.setState({ rejected: ['output/cleared.png'] });
    useOutputsStore.getState().toggleRejected('output/cleared.png');
    const run = deleteRejectedOutputs();
    finish();
    await run;
    await flushFileStateMutations();
    expect(mockDeleteFile).not.toHaveBeenCalled();
  });
  it('does not delete a file whose successful un-reject outran a stale state-index read', async () => {
    vi.useFakeTimers();
    try {
      const id = 'output/kept.png';
      let finishWrite!: () => void;
      let finishRead!: (state: { favorite: string[]; reject: string[]; hidden: string[] }) => void;
      useOutputsStore.setState({ rejected: [id] });
      vi.mocked(setFileState).mockReturnValueOnce(new Promise<void>((resolve) => { finishWrite = resolve; }));
      vi.mocked(loadFileState).mockReturnValueOnce(new Promise((resolve) => { finishRead = resolve; }));
      useOutputsStore.getState().toggleRejected(id);
      const hydration = useOutputsStore.getState().hydrateFileState('output');
      await vi.advanceTimersByTimeAsync(4100);
      finishWrite();
      await flushFileStateMutations('output');
      finishRead({ favorite: [], reject: ['kept.png'], hidden: [] });
      await vi.advanceTimersByTimeAsync(0);
      vi.mocked(loadFileState).mockResolvedValue({ favorite: [], reject: [], hidden: [] });
      await hydration;
      await deleteRejectedOutputs();
      expect(mockDeleteFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.mocked(loadFileState).mockResolvedValue({ favorite: [], reject: [], hidden: [] });
    }
  });

  it('does not add targets that became rejected after confirmation', async () => {
    let finishWrite!: () => void;
    useOutputsStore.setState({ rejected: ['output/confirmed.png'] });
    vi.mocked(setFileState).mockReturnValueOnce(new Promise<void>((resolve) => { finishWrite = resolve; }));
    useOutputsStore.getState().toggleFavorite('output/unrelated.png');
    const run = deleteRejectedOutputs();
    useOutputsStore.setState((s) => ({ rejected: [...s.rejected, 'input/later.png'] }));
    finishWrite();
    await run;
    expect(mockDeleteFile.mock.calls).toEqual([['confirmed.png', 'output']]);
    expect(useOutputsStore.getState().rejected).toEqual(['input/later.png']);
  });

  it('holds back a rejected candidate until its reject write is released, then deletes it', async () => {
    let finishWrite!: () => void;
    vi.mocked(setFileState).mockReturnValueOnce(new Promise<void>((resolve) => { finishWrite = resolve; }));
    useOutputsStore.getState().toggleRejected('output/pending.png');
    expect(useOutputsStore.getState().rejected).toContain('output/pending.png');
    const run = deleteRejectedOutputs();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockDeleteFile).not.toHaveBeenCalled();
    finishWrite();
    await run;
    expect(mockDeleteFile.mock.calls).toEqual([['pending.png', 'output']]);
  });

  it('does not delete a file whose un-reject failed after the confirmation was captured', async () => {
    let finishWrite!: () => void;
    useOutputsStore.setState({ rejected: ['output/changed.png', 'output/steady.png'] });
    vi.mocked(setFileState).mockReturnValueOnce(new Promise<void>((resolve) => { finishWrite = resolve; }));
    useOutputsStore.getState().toggleFavorite('output/unrelated.png');
    const run = deleteRejectedOutputs();
    // The user un-rejects behind the dialog, the write fails, and a hydration
    // reading the server's still-rejected state puts the mark back.
    vi.mocked(setFileState).mockRejectedValueOnce(new Error('offline'));
    useOutputsStore.getState().toggleRejected('output/changed.png');
    await vi.waitFor(() => expect(hasPendingFileStateMutation('output/changed.png')).toBe(false));
    useOutputsStore.setState((s) => ({ rejected: [...s.rejected, 'output/changed.png'] }));
    finishWrite();
    await run;
    expect(mockDeleteFile.mock.calls).toEqual([['steady.png', 'output']]);
  });

  it('does not delete a file whose favoriting failed after the confirmation was captured', async () => {
    let finishWrite!: () => void;
    useOutputsStore.setState({ rejected: ['output/changed.png', 'output/steady.png'] });
    vi.mocked(setFileState).mockReturnValueOnce(new Promise<void>((resolve) => { finishWrite = resolve; }));
    useOutputsStore.getState().toggleFavorite('output/unrelated.png');
    const run = deleteRejectedOutputs();
    // Favoriting clears the reject mark; the write fails, and a hydration
    // reading the server's still-rejected state puts the mark back.
    vi.mocked(setFileState).mockRejectedValueOnce(new Error('offline'));
    useOutputsStore.getState().toggleFavorite('output/changed.png');
    await vi.waitFor(() => expect(hasPendingFileStateMutation('output/changed.png')).toBe(false));
    useOutputsStore.setState((s) => ({ rejected: [...new Set([...s.rejected, 'output/changed.png'])] }));
    finishWrite();
    await run;
    expect(mockDeleteFile.mock.calls).toEqual([['steady.png', 'output']]);
  });
});
