import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutputsPanel } from '@/components/OutputsPanel';
import { useHistoryStore } from '@/hooks/useHistory';
import { useOutputsStore } from '@/hooks/useOutputs';
import { deleteFile, getUserImages, type FileItem } from '@/api/client';

vi.mock('@/api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/client')>(),
  getUserImages: vi.fn(),
  deleteFile: vi.fn(),
  loadFileState: vi.fn(async () => ({ favorite: [], reject: [], hidden: [] })),
}));

const file = (name: string): FileItem => ({ id: `output/${name}`, name, type: 'image' });
const folder: FileItem = { id: 'output/keepsakes', name: 'keepsakes', type: 'folder' };

describe('deleting an Outputs selection', () => {
  let container: HTMLDivElement;
  let root: Root;
  let listing: FileItem[];
  const removeOutputImages = vi.fn(async () => undefined);
  const originalRemove = useHistoryStore.getState().removeOutputImages;

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('alert', vi.fn());
    vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, writable: true, value: vi.fn() });
    listing = [folder, file('a.png'), file('b.png'), file('c.png')];
    vi.mocked(getUserImages).mockImplementation(async () => listing);
    vi.mocked(deleteFile).mockReset();
    removeOutputImages.mockClear();
    useHistoryStore.setState({ removeOutputImages });
    useOutputsStore.setState({
      source: 'output', currentFolder: null, files: [], isLoading: false,
      promptSearchActive: false, promptSearchResults: [],
      filter: { search: '', favoritesMode: 'off', rejectsMode: 'off', type: 'all' },
      sort: { mode: 'name' }, selectionMode: false, selectedIds: [],
      tabs: [{ id: 'delete-test', source: 'output', folder: null }], activeTabId: 'delete-test',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<OutputsPanel visible />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useHistoryStore.setState({ removeOutputImages: originalRemove });
    useOutputsStore.setState({ selectionMode: false, selectedIds: [], selectionActionOpen: false });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const button = (label: string) =>
    [...document.querySelectorAll('button')].filter((el) => el.textContent?.trim() === label).at(-1)!;
  const openConfirmation = async (ids: string[]) => {
    await act(async () => useOutputsStore.setState({ selectionMode: true, selectedIds: ids, selectionActionOpen: true }));
    await act(async () => button('Delete').click());
  };

  it('keeps only the files that could not be deleted selected', async () => {
    vi.mocked(deleteFile).mockImplementation(async (path) => {
      if (path === 'b.png') throw new Error('locked');
      listing = listing.filter((item) => item.name !== path);
    });
    await openConfirmation(['output/a.png', 'output/b.png', 'output/c.png']);
    await act(async () => button('Delete').click());

    expect(removeOutputImages).toHaveBeenCalledWith(['output/a.png', 'output/c.png']);
    expect(useOutputsStore.getState().selectedIds).toEqual(['output/b.png']);
    expect(useOutputsStore.getState().files.map((item) => item.name)).toEqual(['keepsakes', 'b.png']);
    expect(window.alert).toHaveBeenCalledWith('Failed to delete 1 of the selected files.');
  });

  it('clears the selection when everything was deleted', async () => {
    vi.mocked(deleteFile).mockResolvedValue(undefined);
    await openConfirmation(['output/a.png']);
    await act(async () => button('Delete').click());
    expect(useOutputsStore.getState().selectedIds).toEqual([]);
    expect(window.alert).not.toHaveBeenCalled();
  });

  it('still warns about a selected folder that a search has hidden', async () => {
    await act(async () => useOutputsStore.setState({
      filter: { search: 'a.png', favoritesMode: 'off', rejectsMode: 'off', type: 'all' },
    }));
    expect(useOutputsStore.getState().getDisplayedFiles().map((item) => item.name)).not.toContain('keepsakes');
    await openConfirmation(['output/keepsakes', 'output/a.png']);
    expect(document.body.textContent).toContain('including all contents of the selected folder');
    await act(async () => button('Delete').click());
    expect(vi.mocked(deleteFile).mock.calls).toEqual([['keepsakes', 'output', false], ['a.png', 'output', true]]);
  });

  it('lets no folder be deleted that the confirmation did not know of', async () => {
    vi.mocked(deleteFile).mockImplementation(async (path, _source, fileOnly) => {
      if (path === 'tucked-away' && fileOnly) throw new Error('This is a folder');
    });
    await openConfirmation(['output/tucked-away', 'output/a.png']);
    await act(async () => button('Delete').click());
    expect(vi.mocked(deleteFile).mock.calls).toEqual([['tucked-away', 'output', true], ['a.png', 'output', true]]);
    expect(useOutputsStore.getState().selectedIds).toEqual(['output/tucked-away']);
  });
});
