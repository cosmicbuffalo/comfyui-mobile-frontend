import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkflowHiddenStore } from '@/hooks/useWorkflowHidden';
import {
  loadWorkflowHiddenFromServer,
  saveWorkflowHiddenToServer,
} from '@/api/client';

vi.mock('@/api/client', () => ({
  loadWorkflowHiddenFromServer: vi.fn().mockResolvedValue(null),
  saveWorkflowHiddenToServer: vi.fn().mockResolvedValue(undefined as string[] | undefined),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadWorkflowHiddenFromServer).mockResolvedValue(null);
  vi.mocked(saveWorkflowHiddenToServer).mockImplementation(async (hidden) => hidden);
  useWorkflowHiddenStore.setState({
    hidden: [],
    serverBase: null,
    serverSynced: false,
    serverDirty: false,
  });
});

describe('useWorkflowHidden', () => {
  it('toggles a hidden mark on and off', () => {
    const { toggleHidden } = useWorkflowHiddenStore.getState();
    toggleHidden('sub/foo.json');
    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['sub/foo.json']);
    toggleHidden('sub/foo.json');
    expect(useWorkflowHiddenStore.getState().hidden).toEqual([]);
  });

  it('remaps a renamed file', () => {
    useWorkflowHiddenStore.setState({ hidden: ['a.json', 'b.json'] });
    useWorkflowHiddenStore.getState().renameHidden('a.json', 'renamed.json');
    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['renamed.json', 'b.json']);
  });

  it('remaps a renamed folder and all its hidden descendants', () => {
    useWorkflowHiddenStore.setState({
      hidden: ['sub', 'sub/foo.json', 'sub/deep/bar.json', 'other.json'],
    });
    useWorkflowHiddenStore.getState().renameHidden('sub', 'renamed');
    expect(useWorkflowHiddenStore.getState().hidden).toEqual([
      'renamed',
      'renamed/foo.json',
      'renamed/deep/bar.json',
      'other.json',
    ]);
  });

  it('removes a path and all descendants on delete', () => {
    useWorkflowHiddenStore.setState({
      hidden: ['sub', 'sub/foo.json', 'subway.json', 'other.json'],
    });
    useWorkflowHiddenStore.getState().removeHiddenUnder('sub');
    // "subway.json" must survive — it is not under "sub/".
    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['subway.json', 'other.json']);
  });

  it('loads the server hidden list as authoritative', async () => {
    useWorkflowHiddenStore.setState({ hidden: ['local.json'] });
    vi.mocked(loadWorkflowHiddenFromServer).mockResolvedValue(['server.json']);

    await useWorkflowHiddenStore.getState().syncFromServer();

    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['server.json']);
    expect(useWorkflowHiddenStore.getState().serverSynced).toBe(true);
  });

  it('migrates local hidden marks when the server file does not exist', async () => {
    useWorkflowHiddenStore.setState({ hidden: ['mobile-only.json'] });

    await useWorkflowHiddenStore.getState().syncFromServer();

    expect(saveWorkflowHiddenToServer).toHaveBeenCalledWith(['mobile-only.json'], null);
    expect(useWorkflowHiddenStore.getState().serverDirty).toBe(false);
  });

  it('pushes dirty local state before pulling from the server', async () => {
    useWorkflowHiddenStore.setState({
      hidden: ['offline-change.json'],
      serverDirty: true,
    });
    vi.mocked(loadWorkflowHiddenFromServer).mockResolvedValue(['server.json']);

    await useWorkflowHiddenStore.getState().syncFromServer();

    expect(loadWorkflowHiddenFromServer).not.toHaveBeenCalled();
    expect(saveWorkflowHiddenToServer).toHaveBeenCalledWith(['offline-change.json'], null);
  });

  it('does not overwrite local state when the server read fails', async () => {
    useWorkflowHiddenStore.setState({ hidden: ['local.json'] });
    vi.mocked(loadWorkflowHiddenFromServer).mockResolvedValue(undefined);

    await useWorkflowHiddenStore.getState().syncFromServer();

    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['local.json']);
    expect(saveWorkflowHiddenToServer).not.toHaveBeenCalled();
  });

  it('keeps visibility pending until an offline edit receives an authoritative response', async () => {
    useWorkflowHiddenStore.setState({ hidden: ['local.json'], serverDirty: true });
    vi.mocked(saveWorkflowHiddenToServer).mockResolvedValueOnce(undefined);
    await useWorkflowHiddenStore.getState().syncFromServer();
    expect(useWorkflowHiddenStore.getState().serverDirty).toBe(true);

    vi.mocked(saveWorkflowHiddenToServer).mockResolvedValueOnce(['local.json', 'server.json']);
    await useWorkflowHiddenStore.getState().syncFromServer();
    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['local.json', 'server.json']);
  });

  it('serializes rapid changes so the newest hidden list is saved last', async () => {
    let resolveFirstSave: (() => void) | undefined;
    vi.mocked(saveWorkflowHiddenToServer)
      .mockImplementationOnce((hidden) => new Promise<string[]>((resolve) => {
        resolveFirstSave = () => resolve(hidden);
      }));
    useWorkflowHiddenStore.setState({ serverSynced: true });

    useWorkflowHiddenStore.getState().toggleHidden('a.json');
    useWorkflowHiddenStore.getState().toggleHidden('b.json');
    const syncing = useWorkflowHiddenStore.getState().syncToServer();
    resolveFirstSave?.();
    await syncing;

    expect(saveWorkflowHiddenToServer).toHaveBeenNthCalledWith(1, ['a.json'], null);
    expect(saveWorkflowHiddenToServer).toHaveBeenNthCalledWith(2, ['a.json', 'b.json'], ['a.json']);
  });

  it('preserves a local change made while the initial server read is in flight', async () => {
    let resolveServerRead: ((hidden: string[]) => void) | undefined;
    vi.mocked(loadWorkflowHiddenFromServer).mockImplementationOnce(
      () => new Promise<string[]>((resolve) => {
        resolveServerRead = resolve;
      }),
    );

    const syncing = useWorkflowHiddenStore.getState().syncFromServer();
    useWorkflowHiddenStore.getState().toggleHidden('new-local.json');
    resolveServerRead?.(['stale-server.json']);
    await syncing;

    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['new-local.json']);
    expect(saveWorkflowHiddenToServer).toHaveBeenCalledWith(['new-local.json'], null);
  });

  it('sends edits against the last server copy and adopts the merged list', async () => {
    vi.mocked(loadWorkflowHiddenFromServer).mockResolvedValue(['a.json']);
    await useWorkflowHiddenStore.getState().syncFromServer();
    // Another admin hid b.json on the shared list meanwhile.
    vi.mocked(saveWorkflowHiddenToServer).mockResolvedValueOnce(['b.json', 'c.json']);

    // Unhide a.json, hide c.json (one edit, so a single save carries both).
    useWorkflowHiddenStore.setState({ hidden: ['c.json'], serverDirty: true });
    await useWorkflowHiddenStore.getState().syncToServer();

    expect(saveWorkflowHiddenToServer).toHaveBeenCalledWith(['c.json'], ['a.json']);
    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['b.json', 'c.json']);
    expect(useWorkflowHiddenStore.getState().serverBase).toEqual(['b.json', 'c.json']);
    expect(useWorkflowHiddenStore.getState().serverDirty).toBe(false);
  });

  it('keeps an edit made during a save on top of the merged list', async () => {
    let resolveSave: ((merged: string[]) => void) | undefined;
    vi.mocked(saveWorkflowHiddenToServer)
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => {
        resolveSave = resolve;
      }))
      .mockImplementation(async (hidden) => hidden);
    useWorkflowHiddenStore.setState({ serverSynced: true, serverBase: [] });

    useWorkflowHiddenStore.getState().toggleHidden('a.json');
    useWorkflowHiddenStore.getState().toggleHidden('d.json');
    // The first save carried only a.json; the server also holds other.json.
    const syncing = useWorkflowHiddenStore.getState().syncToServer();
    resolveSave?.(['other.json', 'a.json']);
    await syncing;

    expect(saveWorkflowHiddenToServer).toHaveBeenNthCalledWith(
      2, ['other.json', 'a.json', 'd.json'], ['other.json', 'a.json']);
    expect(useWorkflowHiddenStore.getState().hidden).toEqual(['other.json', 'a.json', 'd.json']);
  });
});
