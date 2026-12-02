import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutputsPanel } from '@/components/OutputsPanel';
import { useOutputsStore } from '@/hooks/useOutputs';
import { getUserImages } from '@/api/client';

vi.mock('@/api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/client')>(),
  getUserImages: vi.fn(async () => []),
  loadFileState: vi.fn(async () => ({ favorite: [], reject: [], hidden: [] })),
}));

const tabList = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: `tab-${i}`, source: 'output' as const, folder: `F${i}`,
}));

describe('Outputs tab rows', () => {
  let container: HTMLDivElement;
  let root: Root;
  let scrolledIntoView: Element[];

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, addEventListener() {}, removeEventListener() {},
    }));
    vi.mocked(getUserImages).mockResolvedValue([]);
    scrolledIntoView = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: function (this: Element) { scrolledIntoView.push(this); },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, writable: true, value: vi.fn() });
    const tabs = tabList(8);
    useOutputsStore.setState({
      source: 'output', currentFolder: 'F0', files: [], isLoading: false,
      promptSearchActive: false, promptSearchResults: [],
      filter: { search: '', favoritesMode: 'off', rejectsMode: 'off', type: 'all' },
      sort: { mode: 'name' }, selectionMode: false,
      tabs, activeTabId: 'tab-0',
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<OutputsPanel visible />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('keeps every tab row inside one bounded scrolling list', () => {
    const header = container.querySelector('#outputs-panel-header')!;
    const list = header.querySelector('.outputs-tabs-scroll') as HTMLElement;
    expect(list).not.toBeNull();
    expect(list.children).toHaveLength(8);
    expect(list.className).toMatch(/overflow-y-auto/);
    expect(list.className).toMatch(/max-h-/);
  });

  it('scrolls the active tab row into view when the active tab changes', async () => {
    scrolledIntoView.length = 0;
    await act(async () => {
      useOutputsStore.setState({ activeTabId: 'tab-7', currentFolder: 'F7' });
    });
    const list = container.querySelector('.outputs-tabs-scroll')!;
    expect(scrolledIntoView).toContain(list.children[7]);
  });
});
