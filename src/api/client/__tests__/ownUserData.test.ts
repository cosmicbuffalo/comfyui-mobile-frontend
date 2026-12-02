import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadLineageRegistryFromServer,
  loadRecentWorkflowsFromServer,
  loadWorkflowFavoritesFromServer,
  saveWorkflowFavoritesToServer,
} from '../workflows';

function response(status: number, json?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (json === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return json;
    },
  } as unknown as Response;
}

// A new account has saved none of the app's own files. Reading them through
// stock /api/userdata answered 404 each, which the browser logs as a console
// error on every boot; the app's own read route says "not saved yet" with 204.
describe('reading the app’s own per-account files', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => response(204));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const urls = () => fetchMock.mock.calls.map(([url]) => String(url));

  it('reads through the route that answers 204, never stock /api/userdata', async () => {
    await loadWorkflowFavoritesFromServer();
    await loadLineageRegistryFromServer();
    await loadRecentWorkflowsFromServer();
    expect(urls()).toEqual([
      '/mobile/api/userdata/own?name=workflow_favorites.json',
      '/mobile/api/userdata/own?name=workflow_lineages.json',
      '/mobile/api/userdata/own?name=recent_workflows.json',
    ]);
  });

  it('reads a 204 as not saved yet', async () => {
    expect(await loadWorkflowFavoritesFromServer()).toBeNull();
    expect(await loadLineageRegistryFromServer()).toBeNull();
    expect(await loadRecentWorkflowsFromServer()).toEqual([]);
  });

  it('returns what was saved', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('workflow_favorites')) return response(200, ['a.json', '', 7]);
      if (url.includes('workflow_lineages')) return response(200, { version: 1 });
      return response(200, [{ filename: 'a.json' }]);
    });
    expect(await loadWorkflowFavoritesFromServer()).toEqual(['a.json']);
    expect(await loadLineageRegistryFromServer()).toEqual({ version: 1 });
    expect(await loadRecentWorkflowsFromServer()).toEqual([{ filename: 'a.json' }]);
  });

  it('keeps what it has when the read fails', async () => {
    fetchMock.mockImplementation(async () => response(500, {}));
    expect(await loadWorkflowFavoritesFromServer()).toBeUndefined();
    expect(await loadLineageRegistryFromServer()).toBeUndefined();
  });

  it('still saves through stock /api/userdata', async () => {
    fetchMock.mockImplementation(async () => response(200, {}));
    await saveWorkflowFavoritesToServer(['a.json']);
    expect(urls()).toEqual([
      `/api/userdata/${encodeURIComponent('mobile/workflow_favorites.json')}?overwrite=true`,
    ]);
  });
});
