import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerDomHostBridge } from '@/domHost/bridge';
import { presentNodeAt } from '@/domHost/layout';
import { LGraphNode } from '@/domHost/runtime/litegraph';
import { useDomHostStore, type DomHostEntry } from '@/domHost/store';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import type { Workflow } from '@/api/types';
import DesktopPanelSection from '../DesktopPanelSection';
import DesktopPanelFullView from '../DesktopPanelFullView';
import { DesktopPanelSlot } from '../DesktopPanelSlot';

// The lazy entry points only choose whether to render these.
function Slot() {
  const e = useDomHostStore((s) => s.entries[KEY]);
  return e ? <DesktopPanelSection entry={e} disabled={false} /> : null;
}
function FullViewHost() {
  const key = useDomHostStore((s) => s.fullViewKey);
  return key ? <DesktopPanelFullView itemKey={key} /> : null;
}

const KEY = 'root/node:5';
const INNER_KEY = 'root/subgraph:sg-1/node:5';
let host: HTMLDivElement;
let root: Root;
let node: LGraphNode;
let panel: HTMLDivElement;
const touched = vi.fn();

function entry(): DomHostEntry {
  return { itemKey: KEY, nodeId: 5, pack: 'PanelPack', status: 'ready', hiddenWidgetNames: [], unsupported: ['app.somethingMissing'], version: 1 };
}

function buildNode({ wide }: { wide: boolean }) {
  node = new LGraphNode('Panel');
  node.size = [wide ? 500 : 300, 300];
  panel = document.createElement('div');
  panel.className = 'the-panel';
  panel.append(Object.assign(document.createElement('input'), { className: 'panel-input' }));
  node.addDOMWidget('panel', 'panel', panel, { getMinHeight: () => 80 });
  node.addWidget('button', 'Refresh', null, () => {}, {});
  if (wide) node.computeSize = () => [500, 300];
}

async function render(ui: React.ReactNode) {
  await act(async () => { root.render(ui); });
  // lazyPanel chunks resolve on the next turns.
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
  registerDomHostBridge({ flush() {}, message() {}, binary() {}, nodeFor: (k) => (k === KEY || k === INNER_KEY ? node : null), touched, queueThrough: () => null, passPromptThrough: async () => null, applyVirtualNodes() {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  registerDomHostBridge(null);
  useDomHostStore.setState({ entries: {}, fullViewKey: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  touched.mockReset();
});

describe('desktop panels', () => {
  it('shows a panel that fits inline, with its own element and plain widgets', async () => {
    buildNode({ wide: false });
    useDomHostStore.setState({ entries: { [KEY]: entry() } });
    await render(<Slot />);
    expect(host.querySelector('.desktop-panel-inline .the-panel')).toBe(panel);
    expect(host.textContent).toContain('Refresh');
    panel.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true }));
    expect(touched).toHaveBeenCalledWith(KEY);
  });

  it('keeps the panel mounted, and the user typing in it, when its node writes back', async () => {
    buildNode({ wide: false });
    useDomHostStore.setState({ entries: { [KEY]: entry() } });
    await render(<DesktopPanelSlot itemKey={KEY} disabled={false} />);
    const input = host.querySelector<HTMLInputElement>('.panel-input')!;
    expect(input).toBeTruthy();
    const section = host.querySelector('.desktop-panel');
    input.focus();
    // A write-back publishes the entry again with a new version.
    await act(async () => { useDomHostStore.setState({ entries: { [KEY]: { ...entry(), version: 2 } } }); });
    expect(host.querySelector('.desktop-panel')).toBe(section);
    expect(document.activeElement).toBe(input);
  });

  it('previews a wide panel and opens it full screen, then gives it back on close', async () => {
    buildNode({ wide: true });
    useDomHostStore.setState({ entries: { [KEY]: entry() } });
    await render(<><Slot /><FullViewHost /></>);
    const preview = host.querySelector<HTMLButtonElement>('.desktop-panel-preview');
    expect(preview).not.toBeNull();
    expect(preview!.contains(panel)).toBe(true);

    await act(async () => { preview!.click(); });
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const view = document.querySelector('.desktop-panel-full-view');
    expect(view).not.toBeNull();
    expect(view!.contains(panel)).toBe(true);
    expect(host.textContent).toContain('This panel is open in full view.');

    // The X in the header returns to the workflow.
    const close = view!.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    await act(async () => { close!.click(); });
    expect(document.querySelector('.desktop-panel-full-view')).toBeNull();
    expect(host.querySelector('.desktop-panel-preview')!.contains(panel)).toBe(true);
  });

  it('draws the full view at the node’s own size, not the width its card presented', async () => {
    buildNode({ wide: false });
    node.size = [600, 300];
    // Wide enough that the fitted scale is 1, so the fit sets no new state.
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(2000);
    // The card laid the panel out at its own width first.
    presentNodeAt(node, 380);
    expect(node.size[0]).toBe(380);
    useDomHostStore.setState({ entries: { [KEY]: entry() }, fullViewKey: KEY });
    await render(<FullViewHost />);
    expect(node.size[0]).toBe(600);
    const content = document.querySelector<HTMLElement>('.desktop-panel-viewport > div')!;
    expect(content.style.width).toBe('600px');
  });

  it('lists the stock features the panel used that are missing', async () => {
    buildNode({ wide: true });
    useDomHostStore.setState({ entries: { [KEY]: entry() }, fullViewKey: KEY });
    await render(<FullViewHost />);
    const info = document.querySelector<HTMLButtonElement>('button[aria-label="Panel details"]');
    await act(async () => { info!.click(); });
    expect(document.body.textContent).toContain('app.somethingMissing');
  });

  it('shows a saved combo value that is not in its option list', async () => {
    buildNode({ wide: false });
    node.addWidget('combo', 'model', 'missing.safetensors', () => {}, { values: ['a.safetensors'] });
    useDomHostStore.setState({ entries: { [KEY]: entry() } });
    await render(<Slot />);
    const select = host.querySelector('select')!;
    expect(select.value).toBe('missing.safetensors');
    expect([...select.options].map((o) => o.value)).toEqual(['missing.safetensors', 'a.safetensors']);
  });

  it('draws the app\'s own chevron on a card-style dropdown', async () => {
    buildNode({ wide: false });
    node.addWidget('combo', 'model', 'a.safetensors', () => {}, { values: ['a.safetensors'] });
    useDomHostStore.setState({ entries: { [KEY]: entry() } });
    await render(<Slot />);
    const combo = host.querySelector('.panel-combo')!;
    expect(combo.querySelector('select')).not.toBeNull();
    expect(combo.querySelector('.panel-combo-chevron svg')).not.toBeNull();
  });

  it('reports a panel that failed to build instead of drawing it', async () => {
    buildNode({ wide: false });
    useDomHostStore.setState({ entries: { [KEY]: { ...entry(), status: 'error', error: 'boom' } } });
    await render(<Slot />);
    expect(host.querySelector('.desktop-panel-error')?.textContent).toContain('boom');
    expect(host.contains(panel)).toBe(false);
  });

  it('keeps the panel mounted, and its input focused, when a write-back republishes it', async () => {
    buildNode({ wide: false });
    useDomHostStore.setState({ entries: { [KEY]: entry() } });
    await render(<DesktopPanelSlot itemKey={KEY} disabled={false} />);
    const input = panel.querySelector('input')!;
    input.focus();
    expect(document.activeElement).toBe(input);
    // A debounced write-back publishes the entry again with a new version.
    await act(async () => { useDomHostStore.setState({ entries: { [KEY]: { ...entry(), version: 2 } } }); });
    for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(host.querySelector('.desktop-panel-inline .the-panel')).toBe(panel);
    expect(document.activeElement).toBe(input);
  });

  it("draws a subgraph node's full view by that node's own bypass state", async () => {
    buildNode({ wide: true });
    const plain = (id: number, mode: number, type = 'Panel') => ({ id, type, pos: [0, 0], size: [300, 300], flags: {}, order: 0, mode, inputs: [], outputs: [], properties: {}, widgets_values: [] });
    const workflow = {
      nodes: [plain(5, 4), plain(9, 0, 'sg-1')], links: [], groups: [], config: {}, version: 0.4,
      definitions: { subgraphs: [{ id: 'sg-1', name: 'Sub', nodes: [plain(5, 0)], links: [], inputs: [], outputs: [] }] },
    } as unknown as Workflow;
    useWorkflowStore.setState({ workflow });
    try {
      useDomHostStore.setState({ entries: { [INNER_KEY]: { ...entry(), itemKey: INNER_KEY } }, fullViewKey: INNER_KEY });
      await render(<FullViewHost />);
      const refresh = [...document.querySelectorAll<HTMLButtonElement>('.desktop-panel-full-view button')].find((b) => b.textContent === 'Refresh');
      expect(refresh?.disabled).toBe(false);
    } finally {
      useWorkflowStore.setState({ workflow: null });
    }
  });
});
