import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow } from '@/api/types';
import { ConnectionButton } from '../Connections/ConnectionButton';
import { LANDED_CARD_WAIT_MS, LinkBackPill } from '@/components/WorkflowPanel/LinkBackPill';
import { bookmarkClearance } from '@/utils/bookmarkClearance';
import { useLinkJumpStore } from '@/hooks/useLinkJump';

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  scrollToNode: vi.fn(),
  expand: vi.fn(),
}));

vi.mock('@/hooks/useWorkflow', () => ({
  useWorkflowStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(mocks.state),
    { getState: () => mocks.state },
  ),
}));

vi.mock('@/hooks/useConnectionSectionFolds', () => ({
  useConnectionSectionFoldsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ expand: mocks.expand, collapsedItemKeys: [], toggleCollapsed: vi.fn() }),
}));

vi.mock('@/components/modals/ConnectionModal', () => ({
  ConnectionModal: () => <div data-testid="connection-picker" />,
}));

/**
 * Load Checkpoint #1 → KSampler #2 (MODEL, one link), and its CLIP fanning out
 * to two text encoders #3 and #4.
 */
function makeWorkflow(): Workflow {
  return {
    last_node_id: 4,
    last_link_id: 3,
    nodes: [
      {
        id: 1, type: 'CheckpointLoaderSimple', title: 'Load Checkpoint', itemKey: 'node:1',
        pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0,
        inputs: [],
        outputs: [
          { name: 'MODEL', type: 'MODEL', links: [1] },
          { name: 'CLIP', type: 'CLIP', links: [2, 3] },
        ],
      },
      {
        id: 2, type: 'KSampler', itemKey: 'node:2', pos: [0, 0], size: [1, 1], flags: {}, order: 1, mode: 0,
        inputs: [{ name: 'model', type: 'MODEL', link: 1 }], outputs: [],
      },
      {
        id: 3, type: 'CLIPTextEncode', title: 'Positive', itemKey: 'node:3', pos: [0, 0], size: [1, 1], flags: {}, order: 2, mode: 0,
        inputs: [{ name: 'clip', type: 'CLIP', link: 2 }], outputs: [],
      },
      {
        id: 4, type: 'CLIPTextEncode', title: 'Negative', itemKey: 'node:4', pos: [0, 0], size: [1, 1], flags: {}, order: 3, mode: 0,
        inputs: [{ name: 'clip', type: 'CLIP', link: 3 }], outputs: [],
      },
    ],
    links: [
      [1, 1, 0, 2, 0, 'MODEL'],
      [2, 1, 1, 3, 0, 'CLIP'],
      [3, 1, 1, 4, 0, 'CLIP'],
    ],
    groups: [],
    config: {},
    extra: {},
    version: 0.4,
  } as unknown as Workflow;
}

describe('link navigation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.state = {
      workflow: makeWorkflow(),
      nodeTypes: null,
      hiddenItems: {},
      scopeStack: [{ type: 'root' }],
      scrollToNode: mocks.scrollToNode,
      jumpToWorkflowItem: vi.fn(),
      moveBoundarySlot: vi.fn(),
      removeBoundarySlot: vi.fn(),
      renameSetGetNode: vi.fn(),
    };
    mocks.scrollToNode.mockClear();
    mocks.expand.mockClear();
    useLinkJumpStore.setState({ lastJump: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const workflow = () => mocks.state.workflow as Workflow;
  const renderButton = (nodeId: number, direction: 'input' | 'output', slotIndex: number) => {
    const node = workflow().nodes.find((n) => n.id === nodeId)!;
    const slot = direction === 'input' ? node.inputs![slotIndex] : node.outputs![slotIndex];
    return act(async () => {
      root.render(
        <ConnectionButton nodeId={nodeId} direction={direction} slotIndex={slotIndex} slot={slot} />,
      );
    });
  };
  const bubble = () => container.querySelector<HTMLButtonElement>('button[id^="connection-button-"]')!;
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.link-destination-row')];

  it("shows a renamed slot's new name on its own button, on an ordinary node too", async () => {
    // The far end already named the slot by its label; the slot's own button
    // fell back to the schema name unless the node was a subgraph.
    workflow().nodes.find((n) => n.id === 2)!.inputs![0].label = 'Renamed in';
    workflow().nodes.find((n) => n.id === 1)!.outputs![0].label = 'Renamed out';

    const slotLabel = () => container.querySelector('.connection-slot-label')!.textContent;

    await renderButton(2, 'input', 0);
    expect(slotLabel()).toBe('Renamed in');

    await renderButton(1, 'output', 0);
    expect(slotLabel()).toBe('Renamed out');
  });

  it('opens a popover for a single link instead of jumping', async () => {
    await renderButton(1, 'output', 0);
    await act(async () => bubble().click());

    expect(mocks.scrollToNode).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('KSampler');
    expect(rows()[0].textContent).toContain('model');
    expect(document.body.textContent).toContain('Hold the bubble to rewire');
  });

  it('jumps when a row is tapped and remembers where it came from', async () => {
    await renderButton(1, 'output', 1);
    await act(async () => bubble().click());
    expect(rows().map((row) => row.dataset.linkDestination)).toEqual(['3', '4']);

    await act(async () => rows()[1].click());

    expect(mocks.scrollToNode).toHaveBeenCalledWith('node:4', undefined, 'connection-button-4-input-0');
    expect(rows()).toHaveLength(0);
    const jump = useLinkJumpStore.getState().lastJump!;
    expect(jump.origin).toMatchObject({ nodeId: 1, direction: 'output', slotIndex: 1, itemKey: 'node:1' });
    expect(jump.landed).toMatchObject({ nodeId: 4, direction: 'input', slotIndex: 0, itemKey: 'node:4' });
  });

  it('lists the origin first, highlighted, on the bubble the jump landed on', async () => {
    // Pretend the CLIP of #1 was reached from a node the input's popover lists.
    useLinkJumpStore.getState().recordJump({
      scopeKey: 'root',
      origin: { nodeId: 1, direction: 'output', slotIndex: 1, itemKey: 'node:1', nodeLabel: 'Load Checkpoint', slotLabel: 'CLIP' },
      landed: { nodeId: 3, direction: 'input', slotIndex: 0, itemKey: 'node:3', nodeLabel: 'Positive', slotLabel: 'clip' },
    });
    await renderButton(3, 'input', 0);
    await act(async () => bubble().click());

    expect(rows()[0].dataset.linkOrigin).toBe('true');
    expect(rows()[0].textContent).toContain('Back to where you came from');
  });

  it('does not highlight an origin on a bubble the jump did not land on', async () => {
    useLinkJumpStore.getState().recordJump({
      scopeKey: 'root',
      origin: { nodeId: 1, direction: 'output', slotIndex: 1, itemKey: 'node:1', nodeLabel: 'Load Checkpoint', slotLabel: 'CLIP' },
      landed: { nodeId: 3, direction: 'input', slotIndex: 0, itemKey: 'node:3', nodeLabel: 'Positive', slotLabel: 'clip' },
    });
    await renderButton(4, 'input', 0);
    await act(async () => bubble().click());

    expect(rows()[0].dataset.linkOrigin).toBeUndefined();
  });

  it('does not re-render a bubble a jump neither lands on nor leaves', async () => {
    const node = workflow().nodes.find((n) => n.id === 4)!;
    let renders = 0;
    await act(async () => {
      root.render(
        <Profiler id="bubble" onRender={() => { renders += 1; }}>
          <ConnectionButton nodeId={4} direction="input" slotIndex={0} slot={node.inputs![0]} />
        </Profiler>,
      );
    });
    const before = renders;
    await act(async () => useLinkJumpStore.getState().recordJump({
      scopeKey: 'root',
      origin: { nodeId: 1, direction: 'output', slotIndex: 1, itemKey: 'node:1', nodeLabel: 'Load Checkpoint', slotLabel: 'CLIP' },
      landed: { nodeId: 3, direction: 'input', slotIndex: 0, itemKey: 'node:3', nodeLabel: 'Positive', slotLabel: 'clip' },
    }));
    await act(async () => useLinkJumpStore.getState().clearJump());
    expect(renders).toBe(before);
  });

  const press = (target: Element, key: string) =>
    act(async () => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });

  it('marks the bubble as opening a menu and says whether it is open', async () => {
    await renderButton(1, 'output', 1);
    expect(bubble().getAttribute('aria-haspopup')).toBe('menu');
    expect(bubble().getAttribute('aria-expanded')).toBe('false');
    await act(async () => bubble().click());
    expect(bubble().getAttribute('aria-expanded')).toBe('true');
  });

  it('focuses the first row on open and moves between rows with the arrow keys', async () => {
    await renderButton(1, 'output', 1);
    await act(async () => bubble().click());
    expect(document.activeElement).toBe(rows()[0]);

    await press(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(rows()[1]);
    await press(document.activeElement!, 'ArrowDown');
    expect(document.activeElement).toBe(rows()[0]);
    await press(document.activeElement!, 'ArrowUp');
    expect(document.activeElement).toBe(rows()[1]);
    await press(document.activeElement!, 'Home');
    expect(document.activeElement).toBe(rows()[0]);
    await press(document.activeElement!, 'End');
    expect(document.activeElement).toBe(rows()[1]);
  });

  it('closes on Escape and gives focus back to the bubble', async () => {
    await renderButton(1, 'output', 1);
    await act(async () => bubble().click());
    await press(document.activeElement!, 'Escape');

    expect(rows()).toHaveLength(0);
    expect(document.activeElement).toBe(bubble());
    expect(bubble().getAttribute('aria-expanded')).toBe('false');
  });

  it('jumps straight to the one link when the bubble is pressed with a key', async () => {
    await renderButton(1, 'output', 0);
    await press(bubble(), 'Enter');
    await act(async () => bubble().click());

    expect(mocks.scrollToNode).toHaveBeenCalledWith('node:2', undefined, 'connection-button-2-input-0');
    expect(rows()).toHaveLength(0);
  });

  it('still opens the popover for several links pressed with a key', async () => {
    await renderButton(1, 'output', 1);
    await press(bubble(), 'Enter');
    await act(async () => bubble().click());

    expect(mocks.scrollToNode).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(2);
  });

  it('opens the connection picker for an unlinked bubble, as before', async () => {
    workflow().nodes[1].inputs![0].link = null;
    workflow().links = workflow().links.filter((link) => link[0] !== 1);
    workflow().nodes[0].outputs![0].links = [];
    await renderButton(2, 'input', 0);
    await act(async () => bubble().click());
    // The picker is its own chunk.
    await act(async () => { await vi.dynamicImportSettled(); });

    expect(rows()).toHaveLength(0);
    expect(document.querySelector('[data-testid="connection-picker"]')).not.toBeNull();
  });
});

describe('Back pill', () => {
  let container: HTMLDivElement;
  let root: Root;
  let observerCallback: IntersectionObserverCallback | null;

  const record = (landedNodeId = 3) =>
    useLinkJumpStore.getState().recordJump({
      scopeKey: 'root',
      origin: { nodeId: 1, direction: 'output', slotIndex: 1, itemKey: 'node:1', nodeLabel: 'Load Checkpoint', slotLabel: 'CLIP' },
      landed: { nodeId: landedNodeId, direction: 'input', slotIndex: 0, itemKey: `node:${landedNodeId}`, nodeLabel: 'Positive', slotLabel: 'clip' },
    });
  const pill = () => document.querySelector<HTMLElement>('.link-back-pill');
  const intersect = (isIntersecting: boolean) =>
    act(async () => observerCallback?.(
      [{ isIntersecting } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    ));

  beforeEach(() => {
    mocks.state = { scopeStack: [{ type: 'root' }], scrollToNode: mocks.scrollToNode };
    mocks.scrollToNode.mockClear();
    mocks.expand.mockClear();
    useLinkJumpStore.setState({ lastJump: null });
    observerCallback = null;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) { observerCallback = callback; }
      observe() {}
      disconnect() {}
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    const card = document.createElement('div');
    card.id = 'node-card-3';
    container.appendChild(card);
    root = createRoot(container.appendChild(document.createElement('div')));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('names the origin and jumps back to it with the ring', async () => {
    record();
    await act(async () => root.render(<LinkBackPill />));

    expect(pill()?.textContent).toContain('Back to Load Checkpoint · CLIP');
    await act(async () => pill()!.querySelector('button')!.click());

    expect(mocks.expand).toHaveBeenCalledWith('node:1');
    expect(mocks.scrollToNode).toHaveBeenCalledWith('node:1', undefined, 'connection-button-1-output-1');
    expect(pill()).toBeNull();
  });

  it('stops waiting for a landed card that never renders, and goes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      record(99);
      await act(async () => root.render(<LinkBackPill />));
      expect(pill()).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(LANDED_CARD_WAIT_MS - 100); });
      expect(pill()).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(200); });
      expect(pill()).toBeNull();
      expect(useLinkJumpStore.getState().lastJump).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes when an edit deletes the node it came from or landed on', async () => {
    mocks.state.workflow = makeWorkflow();
    record();
    await act(async () => root.render(<LinkBackPill />));
    expect(pill()).not.toBeNull();

    const edited = makeWorkflow();
    edited.nodes = edited.nodes.filter((node) => node.id !== 1);
    mocks.state.workflow = edited;
    await act(async () => root.render(<LinkBackPill key="after-edit" />));
    expect(pill()).toBeNull();
    expect(useLinkJumpStore.getState().lastJump).toBeNull();
  });

  it('is dismissed with ×', async () => {
    record();
    await act(async () => root.render(<LinkBackPill />));
    await act(async () => pill()!.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());

    expect(pill()).toBeNull();
    expect(useLinkJumpStore.getState().lastJump).toBeNull();
  });

  it('is replaced by the next jump', async () => {
    record();
    await act(async () => root.render(<LinkBackPill />));
    await act(async () => {
      useLinkJumpStore.getState().recordJump({
        scopeKey: 'root',
        origin: { nodeId: 2, direction: 'input', slotIndex: 0, itemKey: 'node:2', nodeLabel: 'KSampler', slotLabel: 'model' },
        landed: { nodeId: 1, direction: 'output', slotIndex: 0, itemKey: 'node:1', nodeLabel: 'Load Checkpoint', slotLabel: 'MODEL' },
      });
    });

    expect(pill()?.textContent).toContain('Back to KSampler · model');
  });

  it('goes once the card it landed on has been seen and scrolls fully away', async () => {
    record();
    await act(async () => root.render(<LinkBackPill />));

    // Not yet on screen while the jump's own scroll brings it in: stays.
    await intersect(false);
    expect(pill()).not.toBeNull();

    await intersect(true);
    await intersect(false);
    expect(pill()).toBeNull();
  });

  it('keeps clear of the bookmarks bar when it floats beside the pill', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
    const gutter = document.createElement('div');
    gutter.setAttribute('data-bookmark-gutter', 'true');
    gutter.getBoundingClientRect = () => ({ left: 334, right: 374, top: 0, bottom: 10_000, width: 40, height: 10_000, x: 334, y: 0, toJSON() {} }) as DOMRect;
    container.appendChild(gutter);
    record();
    await act(async () => root.render(<LinkBackPill />));
    const row = pill()!;
    row.getBoundingClientRect = () => ({ left: 0, right: 390, top: 700, bottom: 744, width: 390, height: 44, x: 0, y: 700, toJSON() {} }) as DOMRect;
    await act(async () => window.dispatchEvent(new Event('resize')));

    expect(row.style.paddingRight).toBe(`${16 + 64}px`);
    expect(row.style.paddingLeft).toBe('16px');
  });

  it('hides outside the scope the jump happened in', async () => {
    record();
    mocks.state.scopeStack = [{ type: 'root' }, { type: 'subgraph', id: 'sg', placeholderNodeId: 9 }];
    await act(async () => root.render(<LinkBackPill />));

    expect(pill()).toBeNull();
  });
});

describe('bookmarkClearance', () => {
  const row = { left: 0, right: 390, top: 700, bottom: 744 };

  it('leaves the row alone when the bar is elsewhere or absent', () => {
    expect(bookmarkClearance(row, null)).toEqual({ left: 0, right: 0 });
    // Above the pill's row.
    expect(bookmarkClearance(row, { left: 334, right: 374, top: 300, bottom: 600 })).toEqual({ left: 0, right: 0 });
  });

  it('gives up the right side when the bar floats on the right over the row', () => {
    expect(bookmarkClearance(row, { left: 334, right: 374, top: 520, bottom: 720 })).toEqual({ left: 0, right: 64 });
  });

  it('gives up the left side when the bar is on the left', () => {
    expect(bookmarkClearance(row, { left: 16, right: 56, top: 690, bottom: 760 })).toEqual({ left: 64, right: 0 });
  });
});
