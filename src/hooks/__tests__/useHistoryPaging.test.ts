import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { History, HistoryItem } from '@/api/types';
import type { HistoryPage } from '@/api/client';
import { getHistory, getHistoryItem, getHistoryPage } from '@/api/client';
import { resetHistoryModuleState, useHistoryStore } from '@/hooks/useHistory';

vi.mock('@/api/client', () => ({
  getHistory: vi.fn(),
  getHistoryPage: vi.fn(),
  getHistoryItem: vi.fn(),
  getHistoryCount: vi.fn().mockResolvedValue(null),
  deleteHistoryItem: vi.fn(),
  clearHistory: vi.fn(),
  deleteHistoryItems: vi.fn(),
  setFileState: vi.fn().mockResolvedValue(undefined),
}));

const mockGetHistory = vi.mocked(getHistory);
const mockGetHistoryPage = vi.mocked(getHistoryPage);

// Run n completed at time n: later runs are newer.
function item(id: string): HistoryItem {
  const ts = Number(id.replace(/\D/g, '')) * 1000;
  return {
    prompt: [1, id, {}, {}, []],
    outputs: { '9': { images: [{ filename: `${id}.png`, subfolder: '', type: 'output' }] } },
    status: {
      status_str: 'success',
      completed: true,
      messages: [['execution_start', { timestamp: ts }], ['execution_success', { timestamp: ts + 1 }]],
    },
  };
}

// Server-side history, oldest first, paged like the history-page route.
let server: string[] = [];
const serve = (ids: string[]): History => Object.fromEntries(ids.map((id) => [id, item(id)]));

function page(before: string[], maxItems: number): HistoryPage {
  let end = server.length;
  if (before.length > 0) {
    end = server.findIndex((id) => before.includes(id));
    if (end < 0) return { history: {}, hasMore: true, cursorFound: false };
  }
  const start = Math.max(0, end - maxItems);
  return { history: serve(server.slice(start, end)), hasMore: start > 0, cursorFound: true };
}

const runs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `r${from + i}`);
const ids = () => useHistoryStore.getState().history.map((entry) => entry.prompt_id);
const byId = (id: string) => useHistoryStore.getState().history.find((entry) => entry.prompt_id === id);

beforeEach(() => {
  resetHistoryModuleState();
  mockGetHistory.mockReset();
  mockGetHistoryPage.mockReset();
  mockGetHistoryPage.mockImplementation(async (before, maxItems) => page(before, maxItems));
  vi.mocked(getHistoryItem).mockReset();
  vi.mocked(getHistoryItem).mockImplementation(async (id: string) => (server.includes(id) ? serve([id]) : {}));
  server = runs(1, 50);
  useHistoryStore.setState({
    history: [],
    isLoading: false,
    historyLimit: 10,
    hasMoreHistory: true,
    pinnedRunId: null,
  });
});

describe('history paging by cursor', () => {
  it('fetches only the next older page and appends it', async () => {
    await useHistoryStore.getState().fetchHistory();
    expect(ids()).toEqual(runs(41, 50).reverse());
    const kept = byId('r45');

    await useHistoryStore.getState().loadMoreHistory();

    expect(mockGetHistory).not.toHaveBeenCalled();
    expect(mockGetHistoryPage).toHaveBeenLastCalledWith(['r45', 'r44', 'r43', 'r42', 'r41'], 10);
    expect(ids()).toEqual(runs(31, 50).reverse());
    expect(byId('r45')).toBe(kept);
    expect(useHistoryStore.getState().historyLimit).toBe(20);
    expect(useHistoryStore.getState().hasMoreHistory).toBe(true);
  });

  it('refreshes only the newest page and leaves older pages as they are', async () => {
    await useHistoryStore.getState().fetchHistory();
    await useHistoryStore.getState().loadMoreHistory();
    await useHistoryStore.getState().loadMoreHistory();
    const older = byId('r25');

    server = [...server, 'r51', 'r52'];
    await useHistoryStore.getState().fetchHistory();

    expect(mockGetHistoryPage).toHaveBeenLastCalledWith([], 10);
    // r41 and r42 fell out of the newest page but are not lost.
    expect(ids()).toEqual(runs(21, 52).reverse());
    expect(byId('r25')).toBe(older);
  });

  it('discards older pages when the server changes the visibility revision', async () => {
    let visibilityRevision = 'initial';
    mockGetHistoryPage.mockImplementation(async (before, maxItems) => ({
      ...page(before, maxItems), visibilityRevision,
    }));
    await useHistoryStore.getState().fetchHistory();
    await useHistoryStore.getState().loadMoreHistory();
    expect(byId('r35')).toBeDefined();

    visibilityRevision = 'revoked';
    server = server.filter((id) => id !== 'r35');
    await useHistoryStore.getState().fetchHistory();
    expect(ids()).toEqual(runs(41, 50).reverse());
    await useHistoryStore.getState().loadMoreHistory();
    expect(byId('r35')).toBeUndefined();
  });

  it('drops a run deleted inside the newest page', async () => {
    await useHistoryStore.getState().fetchHistory();
    await useHistoryStore.getState().loadMoreHistory();
    server = server.filter((id) => id !== 'r47');
    await useHistoryStore.getState().fetchHistory();
    expect(ids()).toEqual(runs(31, 50).reverse().filter((id) => id !== 'r47'));
  });

  it('neither skips nor repeats runs when the oldest loaded runs were deleted', async () => {
    await useHistoryStore.getState().fetchHistory();
    server = server.filter((id) => id !== 'r41' && id !== 'r39');
    await useHistoryStore.getState().loadMoreHistory();
    // r41 still anchors locally; the server anchors on r42, its earliest survivor.
    expect(ids()).toEqual([...runs(41, 50).reverse(), ...runs(31, 40).reverse().filter((id) => id !== 'r39'), 'r30']);
  });

  it('re-anchors when every cursor run was deleted', async () => {
    await useHistoryStore.getState().fetchHistory();
    server = server.filter((id) => !runs(41, 45).includes(id));
    await useHistoryStore.getState().loadMoreHistory();
    expect(ids()).toEqual([...runs(46, 50).reverse(), ...runs(31, 40).reverse()]);
  });

  it('starts over from the newest page when more runs arrived than it holds', async () => {
    await useHistoryStore.getState().fetchHistory();
    await useHistoryStore.getState().loadMoreHistory();
    server = [...server, ...runs(51, 70)];
    await useHistoryStore.getState().fetchHistory();
    // A gap between r60 and r50 would hide r51..r60; the list restarts instead.
    expect(ids()).toEqual(runs(61, 70).reverse());
    expect(useHistoryStore.getState().historyLimit).toBe(10);
    expect(useHistoryStore.getState().hasMoreHistory).toBe(true);
    await useHistoryStore.getState().loadMoreHistory();
    expect(ids()).toEqual(runs(51, 70).reverse());
  });

  it('keeps paging when the newest page is short but the server has more', async () => {
    // A filtered view (another account's runs hidden) can return fewer runs
    // than asked for while older runs of this viewer remain.
    mockGetHistory.mockResolvedValue(serve(['r48', 'r50']));
    mockGetHistoryPage.mockImplementationOnce(async () => ({
      history: serve(['r48', 'r50']), hasMore: true, cursorFound: true,
    }));
    await useHistoryStore.getState().fetchHistory();
    expect(ids()).toEqual(['r50', 'r48']);
    expect(useHistoryStore.getState().hasMoreHistory).toBe(true);
  });

  it('stops once the server has no older runs', async () => {
    server = runs(1, 15);
    await useHistoryStore.getState().fetchHistory();
    await useHistoryStore.getState().loadMoreHistory();
    expect(ids()).toEqual(runs(1, 15).reverse());
    expect(useHistoryStore.getState().hasMoreHistory).toBe(false);
    mockGetHistoryPage.mockClear();
    await useHistoryStore.getState().loadMoreHistory();
    expect(mockGetHistoryPage).not.toHaveBeenCalled();
  });

  it('makes a refresh wait for an older page in flight', async () => {
    await useHistoryStore.getState().fetchHistory();
    let release!: () => void;
    mockGetHistoryPage.mockImplementationOnce((before, maxItems) => new Promise((resolve) => {
      release = () => resolve(page(before, maxItems));
    }));
    const more = useHistoryStore.getState().loadMoreHistory();
    const refresh = useHistoryStore.getState().fetchHistory();
    await Promise.resolve();
    expect(mockGetHistoryPage).toHaveBeenCalledTimes(2);
    release();
    await more;
    await refresh;
    expect(mockGetHistoryPage).toHaveBeenCalledTimes(3);
    expect(ids()).toEqual(runs(31, 50).reverse());
  });

  it('keeps the pinned run out of the cursor and releases it when a page reaches it', async () => {
    await useHistoryStore.getState().fetchHistory();
    expect(await useHistoryStore.getState().showHistoryRun('r35')).toBe(true);
    expect(ids()).toEqual([...runs(41, 50).reverse(), 'r35']);

    await useHistoryStore.getState().fetchHistory();
    expect(ids()).toEqual([...runs(41, 50).reverse(), 'r35']);

    await useHistoryStore.getState().loadMoreHistory();
    expect(mockGetHistoryPage).toHaveBeenLastCalledWith(['r45', 'r44', 'r43', 'r42', 'r41'], 10);
    expect(ids()).toEqual(runs(31, 50).reverse());
    expect(useHistoryStore.getState().pinnedRunId).toBeNull();
  });

  it('falls back to growing the /history window on a server without the route', async () => {
    mockGetHistoryPage.mockResolvedValue(null);
    mockGetHistory.mockImplementation(async (maxItems) => serve(server.slice(-(maxItems ?? server.length))));
    await useHistoryStore.getState().fetchHistory();
    expect(mockGetHistory).toHaveBeenLastCalledWith(10);
    await useHistoryStore.getState().loadMoreHistory();
    expect(mockGetHistory).toHaveBeenLastCalledWith(20);
    expect(ids()).toEqual(runs(31, 50).reverse());
    await useHistoryStore.getState().fetchHistory();
    expect(mockGetHistory).toHaveBeenLastCalledWith(20);
  });
});
