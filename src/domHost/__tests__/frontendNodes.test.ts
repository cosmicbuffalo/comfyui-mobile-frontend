import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
beforeEach(() => { vi.resetModules(); fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => vi.unstubAllGlobals());

const answer = (body: unknown) => Promise.resolve({ ok: true, json: async () => body });
const serve = () => fetchMock.mockImplementation((url: string) => answer(url === '/api/extensions'
  ? ['/extensions/core/note.js', '/extensions/OpenPack/a.js']
  : { types: { 'Open Node': 'OpenPack', 'Gated Node': 'GatedPack' } }));
const names = (list: { type: string }[]) => list.map(({ type }) => type);

it('lists core nodes and those of packs whose scripts are served here', async () => {
  serve();
  const { listFrontendNodeTypes } = await import('../frontendNodes');
  expect(names(await listFrontendNodeTypes())).toEqual(['Note', 'MarkdownNote', 'PrimitiveNode', 'Reroute', 'Open Node']);
});

it('asks again after a failed read', async () => {
  fetchMock.mockRejectedValue(new Error('offline'));
  const { listFrontendNodeTypes } = await import('../frontendNodes');
  expect(names(await listFrontendNodeTypes())).toEqual(['Note', 'MarkdownNote', 'PrimitiveNode', 'Reroute']);
  serve();
  expect(names(await listFrontendNodeTypes())).toContain('Open Node');
});
