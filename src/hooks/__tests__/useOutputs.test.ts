import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  flushFileStateMutations,
  useOutputsStore,
} from '../useOutputs';
import { useShowHiddenStore } from '../useShowHidden';
import {
  getUserImages,
  loadFileState,
  searchUserImagesByPrompt,
  setFileState,
  type FileItem,
} from '@/api/client';

// switchToTab triggers a refetch; stub the network so the store logic runs in
// isolation without hitting fetch.
vi.mock('@/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/client')>();
  return {
    ...actual,
    getUserImages: vi.fn(async () => []),
    loadFileState: vi.fn(async () => ({ favorite: [], reject: [], hidden: [] })),
    searchUserImagesByPrompt: vi.fn(async () => []),
    setFileState: vi.fn(async () => undefined),
  };
});

const mockLoadFileState = vi.mocked(loadFileState);
const mockGetUserImages = vi.mocked(getUserImages);
const mockSearchUserImagesByPrompt = vi.mocked(searchUserImagesByPrompt);
const mockSetFileState = vi.mocked(setFileState);

function makeFile(overrides: Partial<FileItem> & { id: string }): FileItem {
  return {
    name: overrides.id.split('/').pop() ?? overrides.id,
    type: 'image',
    ...overrides
  };
}

// Reset store between tests
beforeEach(async () => {
  await flushFileStateMutations();
  mockLoadFileState.mockClear();
  mockLoadFileState.mockResolvedValue({ favorite: [], reject: [], hidden: [] });
  mockSearchUserImagesByPrompt.mockClear();
  mockSearchUserImagesByPrompt.mockResolvedValue([]);
  mockSetFileState.mockClear();
  mockSetFileState.mockResolvedValue(undefined);
  mockGetUserImages.mockClear();
  mockGetUserImages.mockResolvedValue([]);
  useShowHiddenStore.setState({ showHidden: false });
  useOutputsStore.setState({
    source: 'output',
    currentFolder: null,
    files: [],
    filter: { search: '', favoritesMode: 'off', rejectsMode: 'off', type: 'all' },
    sort: { mode: 'created' },
    favorites: [],
    rejected: [],
    migratedFavoriteSources: [],
    promptSearchActive: false,
    promptSearchResults: [],
    promptSearchQuery: '',
    promptSearchLoading: false,
    selectionMode: false,
    selectedIds: [],
    selectionActionOpen: false,
    isLoading: false,
    error: null,
    actionError: null,
    tabViews: {},
    promptSearchPendingQuery: null,
  });
});

describe('outputs navigation loading lock', () => {
  it('ignores a second folder click until the first destination finishes loading', async () => {
    let resolveListing!: (files: FileItem[]) => void;
    mockGetUserImages.mockReturnValueOnce(new Promise((resolve) => {
      resolveListing = resolve;
    }));

    useOutputsStore.getState().setCurrentFolder('album');
    expect(useOutputsStore.getState()).toMatchObject({
      currentFolder: 'album',
      isLoading: true,
    });

    // This is the second click of a double-click. It must not append the stale
    // source-folder card name to the destination path as `album/album`.
    useOutputsStore.getState().setCurrentFolder('album');
    expect(useOutputsStore.getState().currentFolder).toBe('album');
    await vi.waitFor(() => {
      expect(mockGetUserImages).toHaveBeenCalledTimes(1);
    });

    resolveListing([]);
    await vi.waitFor(() => {
      expect(useOutputsStore.getState().isLoading).toBe(false);
    });
  });

  it('blocks every path-changing action while a folder request is active', () => {
    useOutputsStore.setState({ currentFolder: 'album', isLoading: true });

    useOutputsStore.getState().navigateToPath(null);
    useOutputsStore.getState().navigateUp();
    useOutputsStore.getState().setSource('input');
    useOutputsStore.getState().switchToTab('otab-initial', 'other');

    expect(useOutputsStore.getState()).toMatchObject({
      source: 'output',
      currentFolder: 'album',
      isLoading: true,
    });
  });
});

describe('getDisplayedFiles', () => {
  const files: FileItem[] = [
    makeFile({ id: 'a.png', name: 'alpha.png', date: 1, size: 300 }),
    makeFile({ id: 'b.mp4', name: 'beta.mp4', type: 'video', date: 3, size: 100 }),
    makeFile({ id: 'c.jpg', name: 'charlie.jpg', date: 2, size: 200 }),
    makeFile({ id: '.hidden.png', name: '.hidden.png', date: 4, size: 50 })
  ];

  it('filters hidden files by default', () => {
    useOutputsStore.setState({ files });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.every(f => !f.name.startsWith('.'))).toBe(true);
    expect(result).toHaveLength(3);
  });

  it('includes hidden files when showHidden is true', () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({ files });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(4);
  });

  it('filters by search term', () => {
    useOutputsStore.setState({
      files,
      filter: { search: 'alpha', favoritesMode: 'off', rejectsMode: 'off', type: 'all' }
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('alpha.png');
  });

  it('search is case-insensitive', () => {
    useOutputsStore.setState({
      files,
      filter: { search: 'BETA', favoritesMode: 'off', rejectsMode: 'off', type: 'all' }
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('beta.mp4');
  });

  it('filters by favorites', () => {
    useOutputsStore.setState({
      files,
      favorites: ['a.png'],
      filter: { search: '', favoritesMode: 'only', rejectsMode: 'off', type: 'all' }
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('a.png');
  });

  // Favorites live at every depth, but the grid lists one folder at a time — so
  // the filter has to leave the folders that lead to them standing.
  describe('favorites filter with nested favorites', () => {
    const listing: FileItem[] = [
      makeFile({ id: 'output/album', name: 'album', type: 'folder', count: 12 }),
      makeFile({ id: 'output/empty', name: 'empty', type: 'folder', count: 4 }),
      makeFile({ id: 'output/loose.png', name: 'loose.png' }),
      makeFile({ id: 'output/plain.png', name: 'plain.png' }),
    ];

    it('keeps folders holding a favorite at any depth, labelled with the count', () => {
      useOutputsStore.setState({
        files: listing,
        favorites: [
          'output/loose.png',
          'output/album/day-one/first.png',
          'output/album/day-two/second.png',
        ],
        filter: { search: '', favoritesMode: 'only', rejectsMode: 'off', type: 'all' },
      });
      const result = useOutputsStore.getState().getDisplayedFiles();
      expect(result.map((f) => f.id).sort()).toEqual(['output/album', 'output/loose.png']);
      expect(result.find((f) => f.id === 'output/album')?.favoriteCount).toBe(2);
    });

    it('keeps a favorited folder with nothing favorited inside it', () => {
      useOutputsStore.setState({
        files: listing,
        favorites: ['output/empty'],
        filter: { search: '', favoritesMode: 'only', rejectsMode: 'off', type: 'all' },
      });
      const result = useOutputsStore.getState().getDisplayedFiles();
      expect(result.map((f) => f.id)).toEqual(['output/empty']);
      // Favorited in its own right, so it keeps its normal item subtitle.
      expect(result[0].favoriteCount).toBeUndefined();
    });

    it('ignores favorites the current view cannot reach', () => {
      // The only favorite sits behind a dot-folder, so with hidden items off the
      // parent would open onto an empty grid.
      useOutputsStore.setState({
        files: listing,
        favorites: ['output/album/.hidden/fixture.png'],
        filter: { search: '', favoritesMode: 'only', rejectsMode: 'off', type: 'all' },
      });
      expect(useOutputsStore.getState().getDisplayedFiles()).toHaveLength(0);

      useShowHiddenStore.setState({ showHidden: true });
      const shown = useOutputsStore.getState().getDisplayedFiles();
      expect(shown.map((f) => f.id)).toEqual(['output/album']);
      expect(shown[0].favoriteCount).toBe(1);
    });

    it('scopes the walk to the folder being viewed', () => {
      useOutputsStore.setState({
        files: [makeFile({ id: 'output/album/day-one', name: 'day-one', type: 'folder', count: 3 })],
        currentFolder: 'album',
        favorites: ['output/album/day-one/first.png', 'output/other/elsewhere.png'],
        filter: { search: '', favoritesMode: 'only', rejectsMode: 'off', type: 'all' },
      });
      const result = useOutputsStore.getState().getDisplayedFiles();
      expect(result.map((f) => f.id)).toEqual(['output/album/day-one']);
      expect(result[0].favoriteCount).toBe(1);
    });
  });

  it('filters to rejects and keeps folders containing nested rejects', () => {
    useOutputsStore.setState({
      files: [
        makeFile({ id: 'output/album', name: 'album', type: 'folder', count: 8 }),
        makeFile({ id: 'output/loose.png', name: 'loose.png' }),
        makeFile({ id: 'output/plain.png', name: 'plain.png' }),
      ],
      rejected: [
        'output/album/day-one/bad.png',
        'output/album/day-two/worse.png',
        'output/loose.png',
      ],
      filter: { search: '', favoritesMode: 'off', rejectsMode: 'only', type: 'all' },
    });

    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map((file) => file.id).sort()).toEqual(['output/album', 'output/loose.png']);
    expect(result.find((file) => file.id === 'output/album')?.rejectCount).toBe(2);
  });

  describe('status filter cycling', () => {
    const modes = () => {
      const { favoritesMode, rejectsMode } = useOutputsStore.getState().filter;
      return [favoritesMode, rejectsMode];
    };
    const click = (key: 'favoritesMode' | 'rejectsMode') =>
      useOutputsStore.getState().cycleStatusFilter(key);

    it('cycles one button off → only → exclude → off', () => {
      expect(modes()).toEqual(['off', 'off']);
      click('rejectsMode');
      expect(modes()).toEqual(['off', 'only']);
      click('rejectsMode');
      expect(modes()).toEqual(['off', 'exclude']);
      click('rejectsMode');
      expect(modes()).toEqual(['off', 'off']);
    });

    it('switches between the two narrowed subsets rather than stacking them', () => {
      click('favoritesMode');
      expect(modes()).toEqual(['only', 'off']);
      click('rejectsMode');
      // only + only is always an empty listing, so the previous one turns off.
      expect(modes()).toEqual(['off', 'only']);
      click('favoritesMode');
      expect(modes()).toEqual(['only', 'off']);
    });

    it('joins the other filter at exclude so both can be hidden at once', () => {
      click('favoritesMode');
      click('favoritesMode');
      expect(modes()).toEqual(['exclude', 'off']);
      // Skips `only`, which would be redundant against an excluding partner.
      click('rejectsMode');
      expect(modes()).toEqual(['exclude', 'exclude']);
    });

    it('drops one side of exclude-both without disturbing the other', () => {
      click('favoritesMode');
      click('favoritesMode');
      click('rejectsMode');
      expect(modes()).toEqual(['exclude', 'exclude']);

      click('favoritesMode');
      expect(modes()).toEqual(['off', 'exclude']);
      // And back again, since the partner is still excluding.
      click('favoritesMode');
      expect(modes()).toEqual(['exclude', 'exclude']);
    });
  });

  it('excludes the status subset while leaving folders navigable', () => {
    useOutputsStore.setState({
      files: [
        makeFile({ id: 'output/keep.png', name: 'keep.png' }),
        makeFile({ id: 'output/nope.png', name: 'nope.png' }),
        makeFile({ id: 'output/album', name: 'album', type: 'folder', count: 4 }),
      ],
      rejected: ['output/nope.png', 'output/album/inner.png'],
      filter: { search: '', favoritesMode: 'off', rejectsMode: 'exclude', type: 'all' },
    });

    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map((file) => file.id).sort()).toEqual(['output/album', 'output/keep.png']);
    // Excluding never annotates folders with a subset count.
    expect(result.find((file) => file.id === 'output/album')?.rejectCount).toBeUndefined();
  });

  it('excludes favorites and rejects together', () => {
    useOutputsStore.setState({
      files: [
        makeFile({ id: 'output/plain.png', name: 'plain.png' }),
        makeFile({ id: 'output/loved.png', name: 'loved.png' }),
        makeFile({ id: 'output/nope.png', name: 'nope.png' }),
      ],
      favorites: ['output/loved.png'],
      rejected: ['output/nope.png'],
      filter: { search: '', favoritesMode: 'exclude', rejectsMode: 'exclude', type: 'all' },
    });

    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map((file) => file.id)).toEqual(['output/plain.png']);
  });

  it('drops a folder that is itself favorited when excluding favorites', () => {
    useOutputsStore.setState({
      files: [
        makeFile({ id: 'output/loved-folder', name: 'loved-folder', type: 'folder', count: 3 }),
        makeFile({ id: 'output/plain-folder', name: 'plain-folder', type: 'folder', count: 3 }),
      ],
      // A folder can be favorited but never rejected, so only the favorites
      // side of exclude has a folder to drop.
      favorites: ['output/loved-folder'],
      rejected: [],
      filter: { search: '', favoritesMode: 'exclude', rejectsMode: 'off', type: 'all' },
    });

    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map((file) => file.id)).toEqual(['output/plain-folder']);
  });

  it('filters by type', () => {
    useOutputsStore.setState({
      files,
      filter: { search: '', favoritesMode: 'off', rejectsMode: 'off', type: 'video' }
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('video');
  });

  it('folders pass through type filter', () => {
    const withFolder = [...files, makeFile({ id: 'folder1', name: 'folder1', type: 'folder' })];
    useOutputsStore.setState({
      files: withFolder,
      filter: { search: '', favoritesMode: 'off', rejectsMode: 'off', type: 'video' }
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    const types = result.map(f => f.type);
    expect(types).toContain('video');
    expect(types).toContain('folder');
  });

  it('sorts by name ascending', () => {
    useOutputsStore.setState({ files, sort: { mode: 'name' } });
    const names = useOutputsStore.getState().getDisplayedFiles().map(f => f.name);
    expect(names).toEqual(['alpha.png', 'beta.mp4', 'charlie.jpg']);
  });

  it('sorts by name descending', () => {
    useOutputsStore.setState({ files, sort: { mode: 'name-reverse' } });
    const names = useOutputsStore.getState().getDisplayedFiles().map(f => f.name);
    expect(names).toEqual(['charlie.jpg', 'beta.mp4', 'alpha.png']);
  });

  it('sorts by size ascending', () => {
    useOutputsStore.setState({ files, sort: { mode: 'size' } });
    const sizes = useOutputsStore.getState().getDisplayedFiles().map(f => f.size);
    expect(sizes).toEqual([100, 200, 300]);
  });

  it('sorts by size descending', () => {
    useOutputsStore.setState({ files, sort: { mode: 'size-reverse' } });
    const sizes = useOutputsStore.getState().getDisplayedFiles().map(f => f.size);
    expect(sizes).toEqual([300, 200, 100]);
  });

  it('sorts by modified date descending (newest first)', () => {
    useOutputsStore.setState({ files, sort: { mode: 'modified' } });
    const dates = useOutputsStore.getState().getDisplayedFiles().map(f => f.date);
    expect(dates).toEqual([3, 2, 1]);
  });

  it('sorts by modified date ascending (oldest first)', () => {
    useOutputsStore.setState({ files, sort: { mode: 'modified-reverse' } });
    const dates = useOutputsStore.getState().getDisplayedFiles().map(f => f.date);
    expect(dates).toEqual([1, 2, 3]);
  });

  it('sorts independently by created and modified dates', () => {
    const dated = [
      makeFile({ id: 'a.png', createdDate: 10, modifiedDate: 300 }),
      makeFile({ id: 'b.png', createdDate: 30, modifiedDate: 100 }),
      makeFile({ id: 'c.png', createdDate: 20, modifiedDate: 200 }),
    ];
    useOutputsStore.setState({ files: dated, sort: { mode: 'created' } });
    expect(useOutputsStore.getState().getDisplayedFiles().map((file) => file.id))
      .toEqual(['b.png', 'c.png', 'a.png']);

    useOutputsStore.setState({ sort: { mode: 'modified' } });
    expect(useOutputsStore.getState().getDisplayedFiles().map((file) => file.id))
      .toEqual(['a.png', 'c.png', 'b.png']);
  });
});

describe('markItemHiddenLocally', () => {
  it('removes a newly hidden file from a visible-only output listing', () => {
    useShowHiddenStore.setState({ showHidden: false });
    useOutputsStore.setState({
      files: [makeFile({ id: 'output/private.png' })],
    });

    useOutputsStore.getState().markItemHiddenLocally('output/private.png');

    expect(useOutputsStore.getState().files).toEqual([]);
  });

  it('keeps and marks a newly hidden file when hidden files are shown', () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({
      files: [makeFile({ id: 'output/private.png' })],
    });

    useOutputsStore.getState().markItemHiddenLocally('output/private.png');

    expect(useOutputsStore.getState().files[0]).toMatchObject({
      id: 'output/private.png',
      hidden: true,
      hiddenSelf: true,
    });
  });
});

describe('hiding from the outputs panel', () => {
  const listing = () => [
    makeFile({ id: 'output/keep.png', size: 1 }),
    makeFile({ id: 'output/private.png', size: 2 }),
    makeFile({ id: 'output/other.png', size: 3 }),
  ];

  it('never puts the grid behind a loading state, and applies the hide at once', async () => {
    useOutputsStore.setState({ files: listing() });
    const loadingSeen: boolean[] = [];
    const unsubscribe = useOutputsStore.subscribe((s) => loadingSeen.push(s.isLoading));
    // The server's view after the write: the hidden file is gone.
    mockGetUserImages.mockResolvedValue(listing().filter((f) => f.id !== 'output/private.png'));

    const pending = useOutputsStore.getState().setItemsHidden(['output/private.png'], true);
    // Before the write or the refetch lands.
    expect(useOutputsStore.getState().files.map((f) => f.id)).toEqual(['output/keep.png', 'output/other.png']);
    await pending;
    await vi.waitFor(() => expect(mockGetUserImages).toHaveBeenCalled());
    await flushFileStateMutations();
    unsubscribe();

    expect(loadingSeen).not.toContain(true);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'private.png', 'hidden', true);
  });

  it('keeps the untouched files as the same objects through the refetch', async () => {
    useOutputsStore.setState({ files: listing() });
    const before = useOutputsStore.getState().files;
    mockGetUserImages.mockResolvedValue(listing().filter((f) => f.id !== 'output/private.png'));

    await useOutputsStore.getState().setItemsHidden(['output/private.png'], true);
    await vi.waitFor(() => expect(mockGetUserImages).toHaveBeenCalled());
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));

    const after = useOutputsStore.getState().files;
    // Cards are memoized on these objects; fresh copies re-render every card.
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[2]);
  });

  it('marks instead of removing when hidden items are shown, and unhides the same way', async () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({ files: listing() });
    mockGetUserImages.mockImplementation(async () => useOutputsStore.getState().files);

    await useOutputsStore.getState().setItemsHidden(['output/private.png'], true);
    expect(useOutputsStore.getState().files[1]).toMatchObject({ hidden: true, hiddenSelf: true });

    await useOutputsStore.getState().setItemsHidden(['output/private.png'], false);
    expect(useOutputsStore.getState().files[1]).toMatchObject({ hidden: false, hiddenSelf: false });
  });
});

describe('unchanged Outputs refresh', () => {
  it('preserves the listing, state arrays and sorted view when the server returns the same data', async () => {
    mockLoadFileState.mockResolvedValue({ favorite: ['a.png'], reject: [], hidden: [] });
    mockGetUserImages.mockImplementation(async () => [makeFile({ id: 'output/a.png', favorite: true })]);
    useOutputsStore.setState({ migratedFavoriteSources: ['output'] });
    await useOutputsStore.getState().fetchFiles();
    const before = useOutputsStore.getState();
    const displayed = before.getDisplayedFiles();
    await before.fetchFiles({ quiet: true });
    const after = useOutputsStore.getState();
    expect(after.files).toBe(before.files);
    expect(after.favorites).toBe(before.favorites);
    expect(after.rejected).toBe(before.rejected);
    expect(after.hiddenIds).toBe(before.hiddenIds);
    expect(after.getDisplayedFiles()).toBe(displayed);
  });
});

describe('favorite/reject mutual exclusivity', () => {
  const ID = 'output/a.png';

  it('immediately updates modified dates for the changed file and its folders', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(999);
    useOutputsStore.setState({
      files: [
        makeFile({ id: 'output/album', type: 'folder', modifiedDate: 10 }),
        makeFile({ id: 'output/album/a.png', modifiedDate: 20 }),
        makeFile({ id: 'output/other', type: 'folder', modifiedDate: 30 }),
      ],
    });

    useOutputsStore.getState().toggleRejected('output/album/a.png');

    const byId = new Map(useOutputsStore.getState().files.map((item) => [item.id, item]));
    expect(byId.get('output/album')).toMatchObject({ date: 999, modifiedDate: 999 });
    expect(byId.get('output/album/a.png')).toMatchObject({ date: 999, modifiedDate: 999 });
    expect(byId.get('output/other')?.modifiedDate).toBe(30);
    nowSpy.mockRestore();
  });

  it('favoriteItem is idempotent and never duplicates', () => {
    const { favoriteItem } = useOutputsStore.getState();
    favoriteItem(ID);
    favoriteItem(ID);
    expect(useOutputsStore.getState().favorites).toEqual([ID]);
  });

  it('favoriteItem clears a prior rejected mark and persists the favorite server-side', () => {
    useOutputsStore.setState({ rejected: [ID] });
    useOutputsStore.getState().favoriteItem(ID);
    const s = useOutputsStore.getState();
    expect(s.favorites).toContain(ID);
    expect(s.rejected).not.toContain(ID);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'a.png', 'favorite', true);
  });

  it('toggleRejected clears a prior favorite and toggles off on repeat, persisting both transitions', async () => {
    useOutputsStore.setState({ favorites: [ID] });
    useOutputsStore.getState().toggleRejected(ID);
    let s = useOutputsStore.getState();
    expect(s.rejected).toContain(ID);
    expect(s.favorites).not.toContain(ID);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'a.png', 'reject', true);

    useOutputsStore.getState().toggleRejected(ID);
    s = useOutputsStore.getState();
    expect(s.rejected).not.toContain(ID);
    await vi.waitFor(() => {
      expect(mockSetFileState).toHaveBeenCalledWith('output', 'a.png', 'reject', false);
    });
  });

  it('serializes rapid mutations for one file so the final click reaches the server last', async () => {
    let resolveFirst!: () => void;
    mockSetFileState.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveFirst = resolve;
    }));

    useOutputsStore.getState().toggleRejected(ID);
    useOutputsStore.getState().toggleRejected(ID);

    expect(mockSetFileState).toHaveBeenCalledTimes(1);
    expect(mockSetFileState).toHaveBeenNthCalledWith(1, 'output', 'a.png', 'reject', true);

    resolveFirst();
    await vi.waitFor(() => expect(mockSetFileState).toHaveBeenCalledTimes(2));
    expect(mockSetFileState).toHaveBeenNthCalledWith(2, 'output', 'a.png', 'reject', false);
  });

  it('uses the same per-file queue across favorite and reject mutations', async () => {
    let resolveFavorite!: () => void;
    mockSetFileState.mockImplementationOnce(() => new Promise<void>((resolve) => {
      resolveFavorite = resolve;
    }));

    useOutputsStore.getState().favoriteItem(ID);
    useOutputsStore.getState().toggleRejected(ID);

    expect(mockSetFileState).toHaveBeenCalledTimes(1);
    expect(mockSetFileState).toHaveBeenNthCalledWith(1, 'output', 'a.png', 'favorite', true);

    resolveFavorite();
    await vi.waitFor(() => expect(mockSetFileState).toHaveBeenCalledTimes(2));
    expect(mockSetFileState).toHaveBeenNthCalledWith(2, 'output', 'a.png', 'reject', true);
  });

  it('unfavoriteItem removes only from favorites and persists the removal server-side', () => {
    useOutputsStore.setState({ favorites: [ID] });
    useOutputsStore.getState().unfavoriteItem(ID);
    expect(useOutputsStore.getState().favorites).not.toContain(ID);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'a.png', 'favorite', false);
  });

  it('toggleFavorite clears rejected when favoriting and persists the favorite server-side', () => {
    useOutputsStore.setState({ rejected: [ID] });
    useOutputsStore.getState().toggleFavorite(ID);
    const s = useOutputsStore.getState();
    expect(s.favorites).toContain(ID);
    expect(s.rejected).not.toContain(ID);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'a.png', 'favorite', true);
  });

  it('clearRejected empties the rejected set and persists a reject=false for every cleared id', () => {
    useOutputsStore.setState({ rejected: ['output/a.png', 'output/b.png'] });
    useOutputsStore.getState().clearRejected();
    expect(useOutputsStore.getState().rejected).toEqual([]);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'a.png', 'reject', false);
    expect(mockSetFileState).toHaveBeenCalledWith('output', 'b.png', 'reject', false);
  });
});

describe('fetchFiles server-state hydration', () => {
  it('does not let a quiet response from the previous folder replace the current listing', async () => {
    let resolveAlbum!: (files: FileItem[]) => void;
    let resolveOther!: (files: FileItem[]) => void;
    mockGetUserImages.mockImplementation((
      _source,
      _count,
      _offset,
      _sort,
      _includeSubfolders,
      folder,
    ) => new Promise((resolve) => {
      if (folder === 'album') resolveAlbum = resolve;
      else resolveOther = resolve;
    }));
    useOutputsStore.setState({
      source: 'output',
      currentFolder: 'album',
      migratedFavoriteSources: ['output'],
    });

    const staleRequest = useOutputsStore.getState().fetchFiles({ quiet: true });
    await vi.waitFor(() => expect(mockGetUserImages).toHaveBeenCalledTimes(1));

    useOutputsStore.setState({ currentFolder: 'other' });
    const currentRequest = useOutputsStore.getState().fetchFiles();
    await vi.waitFor(() => expect(mockGetUserImages).toHaveBeenCalledTimes(2));

    const currentFile = makeFile({ id: 'output/other/current.png' });
    resolveOther([currentFile]);
    await currentRequest;
    expect(useOutputsStore.getState().files).toEqual([currentFile]);

    resolveAlbum([makeFile({ id: 'output/album/stale.png' })]);
    await staleRequest;
    expect(useOutputsStore.getState()).toMatchObject({
      currentFolder: 'other',
      files: [currentFile],
      isLoading: false,
    });
  });

  it('hydrates server state without requiring a directory listing', async () => {
    mockLoadFileState.mockResolvedValueOnce({
      favorite: ['favorite.png'],
      reject: ['rejected.png'],
      hidden: [],
    });
    useOutputsStore.setState({ migratedFavoriteSources: ['output'] });

    await expect(useOutputsStore.getState().hydrateFileState('output')).resolves.toBe(true);

    expect(useOutputsStore.getState().favorites).toContain('output/favorite.png');
    expect(useOutputsStore.getState().rejected).toContain('output/rejected.png');
  });

  it('does not roll back a file-state mutation made during hydration', async () => {
    let resolveFirstLoad!: (state: {
      favorite: string[];
      reject: string[];
      hidden: string[];
    }) => void;
    mockLoadFileState
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveFirstLoad = resolve;
      }))
      .mockResolvedValueOnce({ favorite: [], reject: ['during-load.png'], hidden: [] });
    useOutputsStore.setState({ migratedFavoriteSources: ['output'] });

    const hydration = useOutputsStore.getState().hydrateFileState('output');
    await vi.waitFor(() => expect(mockLoadFileState).toHaveBeenCalledTimes(1));
    useOutputsStore.getState().toggleRejected('output/during-load.png');
    resolveFirstLoad({ favorite: [], reject: [], hidden: [] });

    await expect(hydration).resolves.toBe(true);
    expect(mockLoadFileState).toHaveBeenCalledTimes(2);
    expect(useOutputsStore.getState().rejected).toContain('output/during-load.png');
  });

  it('hydrates rejected from loadFileState reject array', async () => {
    mockLoadFileState.mockResolvedValueOnce({
      favorite: [],
      reject: ['a.png'],
      hidden: [],
    });
    useOutputsStore.setState({ source: 'output', currentFolder: null });

    await useOutputsStore.getState().fetchFiles();

    expect(useOutputsStore.getState().rejected).toContain('output/a.png');
  });

  it('hydrates favorite from loadFileState favorite array', async () => {
    mockLoadFileState.mockResolvedValueOnce({
      favorite: ['a.png'],
      reject: [],
      hidden: [],
    });
    useOutputsStore.setState({ source: 'output', currentFolder: null });

    await useOutputsStore.getState().fetchFiles();

    expect(useOutputsStore.getState().favorites).toContain('output/a.png');
  });

  it('preserves the latest favorite and reject state when hydration fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockLoadFileState.mockRejectedValueOnce(new Error('temporarily offline'));
    useOutputsStore.setState({
      source: 'output',
      currentFolder: null,
      migratedFavoriteSources: ['output'],
      favorites: ['output/favorite.png', 'input/keep-favorite.png'],
      rejected: ['output/rejected.png', 'input/keep-rejected.png'],
    });

    await useOutputsStore.getState().fetchFiles();

    expect(useOutputsStore.getState().favorites).toEqual([
      'input/keep-favorite.png',
      'output/favorite.png',
    ]);
    expect(useOutputsStore.getState().rejected).toEqual([
      'input/keep-rejected.png',
      'output/rejected.png',
    ]);
    warnSpy.mockRestore();
  });
});

describe('a listing requested before the user changed a file mark', () => {
  const id = 'output/a.png';

  async function startListingThenChange(
    listed: Partial<FileItem>,
    change: () => void | Promise<void>,
  ) {
    let resolveListing!: (files: FileItem[]) => void;
    mockGetUserImages.mockReturnValueOnce(new Promise((resolve) => { resolveListing = resolve; }));
    const request = useOutputsStore.getState().fetchFiles({ quiet: true });
    await vi.waitFor(() => expect(mockGetUserImages).toHaveBeenCalled());
    await change();
    resolveListing([makeFile({ id, ...listed })]);
    await request;
  }

  it('does not mark a file rejected again after its reject mark was cleared', async () => {
    mockLoadFileState.mockResolvedValue({ favorite: [], reject: ['a.png'], hidden: [] });
    useOutputsStore.setState({ rejected: [id], files: [makeFile({ id, rejected: true })] });

    await startListingThenChange({ rejected: true }, () => useOutputsStore.getState().toggleRejected(id));

    expect(useOutputsStore.getState().rejected).not.toContain(id);
    expect(useOutputsStore.getState().files.find((f) => f.id === id)?.rejected).toBeFalsy();
  });

  it('does not unfavorite a file favorited after the listing was requested', async () => {
    await startListingThenChange({}, () => useOutputsStore.getState().favoriteItem(id));

    expect(useOutputsStore.getState().favorites).toContain(id);
    expect(useOutputsStore.getState().files.find((f) => f.id === id)?.favorite).toBe(true);
  });

  it('keeps a file hidden after the listing was requested', async () => {
    useOutputsStore.setState({ files: [makeFile({ id })] });
    // The write is still in flight when the stale listing arrives, so the quiet
    // refetch that follows a hide has not started yet.
    let releaseWrite!: () => void;
    mockSetFileState.mockReturnValueOnce(new Promise((resolve) => { releaseWrite = () => resolve(undefined); }));

    await startListingThenChange({}, () => { void useOutputsStore.getState().setItemsHidden([id], true); });
    releaseWrite();
    await flushFileStateMutations();

    expect(useOutputsStore.getState().files.find((f) => f.id === id)).toBeUndefined();
  });
  it('does not bring back a file deleted locally after the listing was requested', async () => {
    useOutputsStore.setState({ rejected: [id], files: [makeFile({ id, rejected: true })] });

    await startListingThenChange({ rejected: true }, () => useOutputsStore.getState().removeFilesLocally([id]));

    expect(useOutputsStore.getState().files.find((f) => f.id === id)).toBeUndefined();
    expect(useOutputsStore.getState().rejected).not.toContain(id);
  });
});

describe('a prompt search requested before the user changed a file mark', () => {
  const id = 'output/a.png';

  async function startSearchThenChange(found: Partial<FileItem>, change: () => void | Promise<void>) {
    let resolveSearch!: (files: FileItem[]) => void;
    mockSearchUserImagesByPrompt.mockReturnValueOnce(new Promise((resolve) => { resolveSearch = resolve; }));
    const request = useOutputsStore.getState().runPromptSearch('cat');
    await vi.waitFor(() => expect(mockSearchUserImagesByPrompt).toHaveBeenCalled());
    await change();
    resolveSearch([makeFile({ id, ...found })]);
    await request;
  }

  it('does not mark a file rejected again after its reject mark was cleared', async () => {
    useOutputsStore.setState({ rejected: [id], files: [makeFile({ id, rejected: true })] });

    await startSearchThenChange({ rejected: true }, () => useOutputsStore.getState().toggleRejected(id));

    expect(useOutputsStore.getState().rejected).not.toContain(id);
    expect(useOutputsStore.getState().promptSearchResults.find((f) => f.id === id)?.rejected).toBeFalsy();
  });

  it('does not bring back a file deleted locally after the search was requested', async () => {
    useOutputsStore.setState({ rejected: [id], files: [makeFile({ id, rejected: true })] });

    await startSearchThenChange({ rejected: true }, () => useOutputsStore.getState().removeFilesLocally([id]));

    expect(useOutputsStore.getState().promptSearchResults).toEqual([]);
    expect(useOutputsStore.getState().rejected).not.toContain(id);
  });
});

describe('getDisplayedFiles with promptSearchActive', () => {
  function mkMatch(relPath: string, date = 1000): FileItem {
    const name = relPath.split('/').pop()!;
    return { id: `output/${relPath}`, name, type: 'image', date };
  }

  it('at root: projects hidden-folder matches as a synthetic top-level folder when showHidden=true', () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: null,
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [
        mkMatch('.hidden/inner-folder/file-a.png'),
        mkMatch('.hidden/inner-folder/file-b.png'),
        mkMatch('.hidden/inner-folder/file-c.png'),
      ],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('folder');
    expect(result[0].name).toBe('.hidden');
    expect(result[0].id).toBe('output/.hidden');
    expect(result[0].matchCount).toBe(3);
  });

  it('at root: hides hidden-folder synthetic when showHidden=false', () => {
    useShowHiddenStore.setState({ showHidden: false });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: null,
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [mkMatch('.hidden/inner-folder/file-a.png')],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result).toHaveLength(0);
  });

  it('hides prompt matches inside hidden descendant folders when showHidden=false', () => {
    useShowHiddenStore.setState({ showHidden: false });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: 'visible-folder',
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [
        mkMatch('visible-folder/.hidden/file-a.png'),
        mkMatch('visible-folder/public-child/file-b.png'),
      ],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map(f => f.name)).toEqual(['public-child']);
  });

  it('one level deep: synthetic for child folder shows when navigated into hidden parent', () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: '.hidden',
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [
        mkMatch('.hidden/inner-folder/file-a.png'),
        mkMatch('.hidden/inner-folder/file-b.png'),
        mkMatch('.hidden/other-folder/file-c.png'),
      ],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map(f => f.name).sort()).toEqual(['inner-folder', 'other-folder']);
    expect(result.every(f => f.type === 'folder')).toBe(true);
  });

  it('leaf folder: returns direct matching files only', () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: '.hidden/inner-folder',
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [
        mkMatch('.hidden/inner-folder/file-a.png'),
        mkMatch('.hidden/inner-folder/file-b.png'),
        mkMatch('.hidden/other-folder/file-c.png'), // sibling — should be excluded
      ],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map(f => f.name).sort()).toEqual(['file-a.png', 'file-b.png']);
  });

  it('does NOT include the regular files array when promptSearchActive', () => {
    useShowHiddenStore.setState({ showHidden: false });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: null,
      files: [
        { id: 'output/regular1.png', name: 'regular1.png', type: 'image', date: 1 },
        { id: 'output/regular2.png', name: 'regular2.png', type: 'image', date: 2 },
      ],
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [mkMatch('some-folder/match.png')],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map(f => f.name)).not.toContain('regular1.png');
    expect(result.map(f => f.name)).not.toContain('regular2.png');
    expect(result.map(f => f.name)).toEqual(['some-folder']);
  });

  it('ignores folder entries returned by a prompt-search API response', () => {
    useShowHiddenStore.setState({ showHidden: true });
    useOutputsStore.setState({
      source: 'output',
      currentFolder: null,
      files: [],
      promptSearchActive: true,
      promptSearchQuery: 'needle',
      promptSearchResults: [
        { id: 'output/video', name: 'video', type: 'folder', date: 1 },
        { id: 'output/upscales', name: 'upscales', type: 'folder', date: 1 },
        mkMatch('.hidden/batch/sample scene/file-a.png'),
      ],
    });
    const result = useOutputsStore.getState().getDisplayedFiles();
    expect(result.map(f => f.name)).toEqual(['.hidden']);
  });
});

describe('runPromptSearch state reconciliation', () => {
  it('removes stale flags for returned unflagged files while preserving unrelated ids', async () => {
    mockSearchUserImagesByPrompt.mockResolvedValueOnce([
      makeFile({ id: 'output/stale-favorite.png' }),
      makeFile({ id: 'output/stale-reject.png' }),
      makeFile({ id: 'output/server-favorite.png', favorite: true }),
      makeFile({ id: 'output/server-reject.png', rejected: true }),
    ]);
    useOutputsStore.setState({
      favorites: ['output/stale-favorite.png', 'output/not-returned.png', 'input/other.png'],
      rejected: ['output/stale-reject.png', 'output/reject-not-returned.png'],
    });

    await useOutputsStore.getState().runPromptSearch('needle');

    expect(useOutputsStore.getState().favorites).toEqual(expect.arrayContaining([
      'output/server-favorite.png',
      'output/not-returned.png',
      'input/other.png',
    ]));
    expect(useOutputsStore.getState().favorites).not.toContain('output/stale-favorite.png');
    expect(useOutputsStore.getState().rejected).toContain('output/server-reject.png');
    expect(useOutputsStore.getState().rejected).toContain('output/reject-not-returned.png');
    expect(useOutputsStore.getState().rejected).not.toContain('output/stale-reject.png');
  });
});

describe('un-reject racing a search', () => {
  const id = 'output/slow-mark.png';

  // The write is held past the flush deadline, so the search proceeds with an
  // answer the server produced before it saw the un-reject.
  async function searchDuringSlowUnreject(settleBeforeAnswer: boolean) {
    vi.useFakeTimers();
    try {
      let finishWrite: () => void = () => {};
      useOutputsStore.setState({ rejected: [id] });
      mockSetFileState.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
      useOutputsStore.getState().toggleRejected(id);
      let answer: (files: FileItem[]) => void = () => {};
      mockSearchUserImagesByPrompt.mockImplementationOnce(
        () => new Promise<FileItem[]>((resolve) => { answer = resolve; }),
      );
      const search = useOutputsStore.getState().runPromptSearch('needle');
      await vi.advanceTimersByTimeAsync(4100);
      if (settleBeforeAnswer) {
        finishWrite();
        await vi.advanceTimersByTimeAsync(0);
      }
      answer([makeFile({ id, rejected: true })]);
      await search;
      if (!settleBeforeAnswer) {
        finishWrite();
        await vi.advanceTimersByTimeAsync(0);
      }
    } finally {
      vi.useRealTimers();
    }
  }

  it('keeps a server hidden flag when only a favorite mark is pending', async () => {
    vi.useFakeTimers();
    let finishWrite: () => void = () => {};
    try {
      mockSetFileState.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
      useShowHiddenStore.setState({ showHidden: true });
      useOutputsStore.getState().toggleFavorite(id);
      mockSearchUserImagesByPrompt.mockResolvedValueOnce([makeFile({ id, hidden: true, hiddenSelf: true })]);
      const search = useOutputsStore.getState().runPromptSearch('needle');
      await vi.advanceTimersByTimeAsync(4100);
      await search;
      expect(useOutputsStore.getState().promptSearchResults[0]).toMatchObject({ hidden: true, hiddenSelf: true });
    } finally {
      finishWrite();
      vi.useRealTimers();
    }
  });

  it('clears a server hidden flag when a hidden write for that file is pending', async () => {
    vi.useFakeTimers();
    let hiding: Promise<unknown> = Promise.resolve();
    let finishWrite: () => void = () => {};
    try {
      mockSetFileState.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
      useShowHiddenStore.setState({ showHidden: true });
      useOutputsStore.setState({ hiddenIds: [id] });
      hiding = useOutputsStore.getState().setItemsHidden([id], false);
      mockSearchUserImagesByPrompt.mockResolvedValueOnce([makeFile({ id, hidden: true, hiddenSelf: true })]);
      const search = useOutputsStore.getState().runPromptSearch('needle');
      await vi.advanceTimersByTimeAsync(4100);
      await search;
      expect(useOutputsStore.getState().promptSearchResults[0]).toMatchObject({ hidden: false, hiddenSelf: false });
    } finally {
      finishWrite();
      vi.useRealTimers();
      await hiding;
    }
  });

  it('keeps the cleared mark when the answer arrives while the write is pending', async () => {
    await searchDuringSlowUnreject(false);
    expect(useOutputsStore.getState().rejected).not.toContain(id);
    expect(useOutputsStore.getState().promptSearchResults[0].rejected).toBe(false);
  });

  it('keeps the cleared mark when the write settles before the old answer lands', async () => {
    await searchDuringSlowUnreject(true);
    expect(useOutputsStore.getState().rejected).not.toContain(id);
  });

  it('still takes a server-side reject for a file with no write in flight', async () => {
    mockSearchUserImagesByPrompt.mockResolvedValueOnce([makeFile({ id: 'output/other.png', rejected: true })]);
    await useOutputsStore.getState().runPromptSearch('needle');
    expect(useOutputsStore.getState().rejected).toContain('output/other.png');
  });

  it('lets a search started after the write settled adopt the server answer', async () => {
    useOutputsStore.getState().toggleRejected(id);
    await flushFileStateMutations();
    // Cleared elsewhere since: the server now says the file is not rejected.
    mockSearchUserImagesByPrompt.mockResolvedValueOnce([makeFile({ id })]);
    await useOutputsStore.getState().runPromptSearch('needle');
    expect(useOutputsStore.getState().rejected).not.toContain(id);
  });
});

describe('toggleFavorite', () => {
  it('adds a favorite', () => {
    useOutputsStore.getState().toggleFavorite('file1');
    expect(useOutputsStore.getState().favorites).toContain('file1');
  });

  it('removes a favorite on second toggle', () => {
    useOutputsStore.getState().toggleFavorite('file1');
    useOutputsStore.getState().toggleFavorite('file1');
    expect(useOutputsStore.getState().favorites).not.toContain('file1');
  });
});

describe('persistence', () => {
  it('does not persist search text across page refreshes', () => {
    localStorage.removeItem('outputs-storage');
    useOutputsStore.getState().setFilter({
      search: 'sample scene',
      favoritesMode: 'only',
      type: 'video',
    });

    const raw = localStorage.getItem('outputs-storage');
    expect(raw).not.toBeNull();
    const persisted = JSON.parse(raw!);
    expect(persisted.state.filter).toEqual({
      search: '',
      favoritesMode: 'only',
      rejectsMode: 'off',
      type: 'video',
    });
  });

  it('does not persist rejected across page refreshes (server-backed only)', () => {
    localStorage.removeItem('outputs-storage');
    useOutputsStore.getState().toggleRejected('output/a.png');

    const raw = localStorage.getItem('outputs-storage');
    expect(raw).not.toBeNull();
    const persisted = JSON.parse(raw!);
    expect(persisted.state.rejected).toBeUndefined();
  });

  it('discards rejected ids when rehydrating the legacy version-2 store', async () => {
    useOutputsStore.setState({ viewMode: 'grid', rejected: [] });
    localStorage.setItem('outputs-storage', JSON.stringify({
      version: 2,
      state: {
        viewMode: 'list',
        rejected: ['output/stale-client-only.png'],
      },
    }));

    await useOutputsStore.persist.rehydrate();

    expect(useOutputsStore.getState().viewMode).toBe('list');
    expect(useOutputsStore.getState().rejected).toEqual([]);
  });

  it('migrates the former modified-date default to created date', async () => {
    localStorage.setItem('outputs-storage', JSON.stringify({
      version: 5,
      state: { sort: { mode: 'modified' } },
    }));

    await useOutputsStore.persist.rehydrate();

    expect(useOutputsStore.getState().sort).toEqual({ mode: 'created' });
  });

  it('drops the legacy Outputs-only show-hidden preference', async () => {
    localStorage.setItem('outputs-storage', JSON.stringify({
      version: 6,
      state: { showHidden: true },
    }));

    await useOutputsStore.persist.rehydrate();

    expect('showHidden' in useOutputsStore.getState()).toBe(false);
  });

  it('carries the oldest {field, order} sort through the same default change', async () => {
    // v0 stores predate `mode` entirely. They convert to the historical value
    // first and reach the new default through the v6 rule, so the descending
    // default moves and an explicit ascending choice does not.
    localStorage.setItem('outputs-storage', JSON.stringify({
      version: 0,
      state: { sort: { field: 'modified', order: 'desc' } },
    }));
    await useOutputsStore.persist.rehydrate();
    expect(useOutputsStore.getState().sort).toEqual({ mode: 'created' });

    localStorage.setItem('outputs-storage', JSON.stringify({
      version: 0,
      state: { sort: { field: 'modified', order: 'asc' } },
    }));
    await useOutputsStore.persist.rehydrate();
    expect(useOutputsStore.getState().sort).toEqual({ mode: 'modified-reverse' });
  });
});

describe('selection', () => {
  it('toggleSelection adds and removes ids', () => {
    useOutputsStore.getState().toggleSelection('a');
    expect(useOutputsStore.getState().selectedIds).toEqual(['a']);

    useOutputsStore.getState().toggleSelection('b');
    expect(useOutputsStore.getState().selectedIds).toEqual(['a', 'b']);

    useOutputsStore.getState().toggleSelection('a');
    expect(useOutputsStore.getState().selectedIds).toEqual(['b']);
  });

  it('selectIds adds ids in add mode', () => {
    useOutputsStore.setState({ selectedIds: ['a'] });
    useOutputsStore.getState().selectIds(['b', 'c']);
    expect(useOutputsStore.getState().selectedIds).toEqual(['a', 'b', 'c']);
  });

  it('selectIds replaces ids in replace mode', () => {
    useOutputsStore.setState({ selectedIds: ['a'] });
    useOutputsStore.getState().selectIds(['b', 'c'], 'replace');
    expect(useOutputsStore.getState().selectedIds).toEqual(['b', 'c']);
  });

  it('clearSelection empties selection and closes action menu', () => {
    useOutputsStore.setState({ selectedIds: ['a', 'b'], selectionActionOpen: true });
    useOutputsStore.getState().clearSelection();
    expect(useOutputsStore.getState().selectedIds).toEqual([]);
    expect(useOutputsStore.getState().selectionActionOpen).toBe(false);
  });

  it('exitSelectionMode clears the selection and leaves selection mode off', () => {
    useOutputsStore.setState({
      selectionMode: true,
      selectedIds: ['a', 'b'],
      selectionActionOpen: true,
    });
    useOutputsStore.getState().exitSelectionMode();
    expect(useOutputsStore.getState()).toMatchObject({
      selectionMode: false,
      selectedIds: [],
      selectionActionOpen: false,
    });
  });
});

describe('toggleSelectionMode', () => {
  it('resets selection state when toggling', () => {
    useOutputsStore.setState({
      selectionMode: false,
      selectedIds: ['a'],
      selectionActionOpen: true
    });
    useOutputsStore.getState().toggleSelectionMode();
    expect(useOutputsStore.getState().selectionMode).toBe(true);
    expect(useOutputsStore.getState().selectedIds).toEqual([]);
    expect(useOutputsStore.getState().selectionActionOpen).toBe(false);
  });
});

describe('multi-tab selection', () => {
  it('drops a deleted file from the selection a parked tab will restore', () => {
    useOutputsStore.setState({
      source: 'output',
      currentFolder: 'folderA',
      tabs: [
        { id: 'tab1', source: 'output', folder: 'folderA' },
        { id: 'tab2', source: 'output', folder: 'folderB' },
      ],
      activeTabId: 'tab2',
      tabViews: {
        tab1: {
          search: '', searchOpen: false, searchDraft: '', promptSearchActive: false, promptSearchResults: [],
          promptSearchQuery: '', promptSearchError: null, pendingQuery: null,
          selectionMode: true, selectedIds: ['output/folderA/a.png', 'output/folderA/b.png'],
        },
      },
    });

    useOutputsStore.getState().removeFilesLocally(['output/folderA/b.png']);

    expect(useOutputsStore.getState().tabViews.tab1.selectedIds).toEqual(['output/folderA/a.png']);
  });

  it('does not reuse a persisted tab id after reload', () => {
    useOutputsStore.setState({
      source: 'output',
      currentFolder: null,
      tabs: [
        { id: 'otab-0', source: 'output', folder: null },
        { id: 'otab-1', source: 'input', folder: null },
      ],
      activeTabId: 'otab-0',
    });

    useOutputsStore.getState().addTab();

    const ids = useOutputsStore.getState().tabs.map((tab) => tab.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('restores independent selections across tabs in different folders', async () => {
    useOutputsStore.setState({
      source: 'output',
      currentFolder: 'folderA',
      tabs: [
        { id: 'tab1', source: 'output', folder: 'folderA' },
        { id: 'tab2', source: 'output', folder: 'folderB' },
      ],
      activeTabId: 'tab1',
      selectionMode: true,
      selectedIds: ['output/folderA/x.png'],
    });

    useOutputsStore.getState().switchToTab('tab2');
    expect(useOutputsStore.getState().activeTabId).toBe('tab2');
    expect(useOutputsStore.getState().currentFolder).toBe('folderB');
    expect(useOutputsStore.getState().selectionMode).toBe(false);
    expect(useOutputsStore.getState().selectedIds).toEqual([]);

    useOutputsStore.getState().enterSelectionModeWith(['output/folderB/y.png']);
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));

    useOutputsStore.getState().switchToTab('tab1');
    expect(useOutputsStore.getState().selectedIds).toEqual(['output/folderA/x.png']);
    useOutputsStore.getState().toggleSelection('output/folderA/x.png');
    expect(useOutputsStore.getState().selectedIds).toEqual([]);
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));
    useOutputsStore.getState().switchToTab('tab2');
    expect(useOutputsStore.getState().selectedIds).toEqual(['output/folderB/y.png']);
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));
  });

  it('restores each source tab’s own selection when switching back', async () => {
    useOutputsStore.setState({
      source: 'output',
      currentFolder: 'folderA',
      tabs: [
        { id: 'tab1', source: 'output', folder: 'folderA' },
        { id: 'tab2', source: 'input', folder: 'imports' },
      ],
      activeTabId: 'tab1',
      selectionMode: true,
      selectedIds: ['output/folderA/x.png'],
    });

    useOutputsStore.getState().switchToTab('tab2');
    expect(useOutputsStore.getState().source).toBe('input');
    expect(useOutputsStore.getState().selectionMode).toBe(false);
    expect(useOutputsStore.getState().selectedIds).toEqual([]);
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));
    useOutputsStore.getState().enterSelectionModeWith(['input/imports/a.png']);
    useOutputsStore.getState().switchToTab('tab1');
    expect(useOutputsStore.getState().selectedIds).toEqual(['output/folderA/x.png']);
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));
    useOutputsStore.getState().switchToTab('tab2');
    expect(useOutputsStore.getState().selectedIds).toEqual(['input/imports/a.png']);
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));
  });
});

describe('outputs tabs', () => {
  const threeTabs = () => useOutputsStore.setState({
    source: 'output',
    currentFolder: 'b',
    tabs: [
      { id: 'tab1', source: 'output', folder: 'a' },
      { id: 'tab2', source: 'output', folder: 'b' },
      { id: 'tab3', source: 'input', folder: null },
    ],
    activeTabId: 'tab2',
  });

  it.each([null, 'album/nested'])('switches duplicate tabs at %s without requests or replacing the current view', (folder) => {
    const files = [makeFile({ id: 'output/album/nested/frame.png' })];
    const results = [makeFile({ id: 'output/album/nested/match.png' })];
    useOutputsStore.setState({
      source: 'output', currentFolder: null, files,
      tabs: [{ id: 'tab1', source: 'output', folder: null }, { id: 'tab2', source: 'output', folder: null }],
      activeTabId: 'tab1',
    });
    // The outgoing tab's stored location can lag behind the live location.
    useOutputsStore.setState({
      currentFolder: folder,
      tabs: [{ id: 'tab1', source: 'output', folder: 'stale' }, { id: 'tab2', source: 'output', folder }],
      selectionMode: true, selectedIds: [files[0].id],
      searchOpen: true, searchDraft: 'match', promptSearchActive: true, promptSearchResults: results,
    });
    const displayed = useOutputsStore.getState().getDisplayedFiles();
    useOutputsStore.getState().addTab();
    useOutputsStore.getState().switchToTab('tab1');
    const state = useOutputsStore.getState();
    expect(state.activeTabId).toBe('tab1');
    expect(state.tabs[0].folder).toBe(folder);
    expect(state.files).toBe(files);
    expect(state.getDisplayedFiles()).toBe(displayed);
    expect(state.isLoading).toBe(false);
    expect(state).toMatchObject({ selectionMode: true, selectedIds: [files[0].id], searchOpen: true, searchDraft: 'match', promptSearchActive: true });
    expect(state.promptSearchResults).toBe(results);
    expect(mockGetUserImages).not.toHaveBeenCalled();
    expect(mockLoadFileState).not.toHaveBeenCalled();
  });

  it('keeps different searches and selections at the same location without reloading', async () => {
    const cat = [makeFile({ id: 'output/cat.png' })];
    const dog = [makeFile({ id: 'output/dog.png' })];
    const files = [...cat, ...dog];
    useOutputsStore.setState({
      source: 'output', currentFolder: null, files,
      tabs: [{ id: 'tab1', source: 'output', folder: null }], activeTabId: 'tab1',
    });
    mockSearchUserImagesByPrompt.mockResolvedValueOnce(cat).mockResolvedValueOnce(dog);
    await useOutputsStore.getState().runPromptSearch('cat');
    useOutputsStore.getState().setSearchOpen(true);
    useOutputsStore.getState().enterSelectionModeWith(['output/cat.png']);
    useOutputsStore.getState().addTab();
    const duplicateId = useOutputsStore.getState().activeTabId;
    await useOutputsStore.getState().runPromptSearch('dog');
    useOutputsStore.getState().enterSelectionModeWith(['output/dog.png']);
    useOutputsStore.getState().switchToTab('tab1');
    expect(useOutputsStore.getState()).toMatchObject({
      filter: { search: 'cat' }, searchDraft: 'cat', searchOpen: true,
      promptSearchResults: cat, selectionMode: true, selectedIds: ['output/cat.png'],
    });
    useOutputsStore.getState().exitSelectionMode();
    useOutputsStore.getState().switchToTab(duplicateId);
    expect(useOutputsStore.getState()).toMatchObject({
      filter: { search: 'dog' }, searchDraft: 'dog', promptSearchResults: dog,
      selectionMode: true, selectedIds: ['output/dog.png'],
    });
    expect(useOutputsStore.getState().files).toBe(files);
    expect(mockGetUserImages).not.toHaveBeenCalled();
    expect(mockLoadFileState).not.toHaveBeenCalled();
    expect(mockSearchUserImagesByPrompt).toHaveBeenCalledTimes(2);
    const persisted = JSON.parse(localStorage.getItem('outputs-storage')!);
    expect(persisted.state.tabViews).toBeUndefined();
    useOutputsStore.getState().closeTab('tab1');
    expect(useOutputsStore.getState().tabViews.tab1).toBeUndefined();
  });

  it('closing an active duplicate tab does not refetch its neighbour', () => {
    useOutputsStore.setState({
      source: 'output', currentFolder: 'same', activeTabId: 'tab2',
      tabs: [{ id: 'tab1', source: 'output', folder: 'same' }, { id: 'tab2', source: 'output', folder: 'same' }],
    });
    useOutputsStore.getState().closeTab('tab2');
    expect(useOutputsStore.getState()).toMatchObject({ activeTabId: 'tab1', isLoading: false });
    expect(mockGetUserImages).not.toHaveBeenCalled();
    expect(mockLoadFileState).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'output' as const, folder: 'different' },
    { source: 'input' as const, folder: 'same' },
  ])('still fetches when switching to $source/$folder', async ({ source, folder }) => {
    useOutputsStore.setState({
      source: 'output', currentFolder: 'same', activeTabId: 'tab1',
      tabs: [{ id: 'tab1', source: 'output', folder: 'same' }, { id: 'tab2', source, folder }],
    });
    useOutputsStore.getState().switchToTab('tab2');
    await vi.waitFor(() => expect(mockGetUserImages).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(useOutputsStore.getState().isLoading).toBe(false));
    expect(mockGetUserImages).toHaveBeenCalledWith(source, undefined, undefined, undefined, false, folder, false);
  });

  it('opens as many tabs as asked, with no limit', () => {
    threeTabs();
    for (let count = 0; count < 6; count += 1) {
      useOutputsStore.setState({ isLoading: false });
      useOutputsStore.getState().addTab();
    }
    const state = useOutputsStore.getState();
    expect(state.tabs).toHaveLength(9);
    expect(new Set(state.tabs.map((tab) => tab.id)).size).toBe(9);
    expect(state.activeTabId).toBe(state.tabs[8].id);
  });

  it('closes the current tab onto the one opened before it', () => {
    threeTabs();
    useOutputsStore.getState().closeTab('tab2');
    const state = useOutputsStore.getState();
    expect(state.tabs.map((tab) => tab.id)).toEqual(['tab1', 'tab3']);
    expect(state.activeTabId).toBe('tab1');
    expect(state.currentFolder).toBe('a');
  });

  it('closes the first tab, when current, onto the next one', () => {
    threeTabs();
    useOutputsStore.setState({ activeTabId: 'tab1', currentFolder: 'a' });
    useOutputsStore.getState().closeTab('tab1');
    const state = useOutputsStore.getState();
    expect(state.tabs.map((tab) => tab.id)).toEqual(['tab2', 'tab3']);
    expect(state.activeTabId).toBe('tab2');
  });

  it('closes another tab without moving', () => {
    threeTabs();
    useOutputsStore.getState().closeTab('tab3');
    expect(useOutputsStore.getState().tabs.map((tab) => tab.id)).toEqual(['tab1', 'tab2']);
    expect(useOutputsStore.getState().activeTabId).toBe('tab2');
  });

  it('never closes the last tab', () => {
    useOutputsStore.setState({ tabs: [{ id: 'only', source: 'output', folder: null }], activeTabId: 'only' });
    useOutputsStore.getState().closeTab('only');
    expect(useOutputsStore.getState().tabs).toHaveLength(1);
  });
});

describe('turning hidden files back off leaves the folder it was showing', () => {
  it('climbs out of a dot-hidden folder', async () => {
    useOutputsStore.setState({ currentFolder: 'album/.private/raw' });

    useOutputsStore.getState().syncShowHidden(false);

    expect(useOutputsStore.getState().currentFolder).toBe('album');
  });

  it('climbs out of a folder the user marked hidden, which has an ordinary name', async () => {
    // The other half of "hidden", and the one the auto-hide timer kept sitting
    // inside: a marked folder is named like any other, so a walk that only
    // looks for a leading dot walked straight past it and left the panel
    // showing the contents the timer had just turned off.
    useOutputsStore.setState({
      currentFolder: 'album/personal/raw',
      hiddenFolderPaths: ['album/personal'],
    });

    useOutputsStore.getState().syncShowHidden(false);

    expect(useOutputsStore.getState().currentFolder).toBe('album');
  });

  it('stays put when nothing on the path was hidden', async () => {
    useOutputsStore.setState({ currentFolder: 'album/raw', hiddenFolderPaths: [] });

    useOutputsStore.getState().syncShowHidden(false);

    expect(useOutputsStore.getState().currentFolder).toBe('album/raw');
  });

  it('takes the parked tabs and per-source folders with it', async () => {
    // Correcting only what is on screen leaves the panel one tab-tap from
    // walking straight back into the folder it just left.
    useOutputsStore.setState({
      source: 'output',
      currentFolder: 'album/personal/raw',
      hiddenFolderPaths: ['album/personal'],
      tabs: [
        { id: 'a', source: 'output', folder: 'album/personal/raw' },
        { id: 'b', source: 'output', folder: 'album/personal' },
        { id: 'c', source: 'input', folder: 'refs/.stash' },
      ],
      activeTabId: 'a',
      folderBySource: { output: 'album/personal', input: 'refs/.stash', temp: null },
    });

    useOutputsStore.getState().syncShowHidden(false);

    const state = useOutputsStore.getState();
    expect(state.currentFolder).toBe('album');
    expect(state.tabs.map((tab) => tab.folder)).toEqual(['album', 'album', 'refs']);
    // A mark is relative to its own source, so `album/personal` says nothing
    // about the inputs — but a dot-folder is hidden by name in every source.
    expect(state.folderBySource).toEqual({ output: 'album', input: 'refs', temp: null });
  });

  it('does not climb when hidden files are being switched ON', async () => {
    useOutputsStore.setState({
      currentFolder: 'album/personal',
      hiddenFolderPaths: ['album/personal'],
    });

    useOutputsStore.getState().syncShowHidden(true);

    expect(useOutputsStore.getState().currentFolder).toBe('album/personal');
  });
});

describe('flushFileStateMutations', () => {
  it('gives up on a write that never settles instead of wedging the listing', async () => {
    // setFileState is a plain fetch with no timeout; on a dropped mobile link the
    // promise hangs forever. fetchFiles awaits this drain before it renders, so an
    // unbounded wait leaves the Outputs panel on a permanent spinner.
    vi.useFakeTimers();
    try {
      mockSetFileState.mockImplementation(() => new Promise<void>(() => {}));
      useOutputsStore.getState().toggleRejected('output/stuck.png');

      let settled = false;
      const flushed = flushFileStateMutations('output').then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(3000);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(2000);
      await flushed;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
      mockSetFileState.mockResolvedValue(undefined);
    }
  });
});
