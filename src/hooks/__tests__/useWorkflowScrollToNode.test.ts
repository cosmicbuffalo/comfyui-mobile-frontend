import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow } from '@/api/types';
import { createEmptyMobileLayout, makeLocationPointer } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { useConnectionOverflowStore } from '../useConnectionOverflow';
import { useConnectionSectionFoldsStore } from '../useConnectionSectionFolds';
import { useGenerationSettingsStore } from '../useGenerationSettings';

const nodeKey = makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null });

const workflow: Workflow = {
  last_node_id: 1,
  last_link_id: 0,
  nodes: [{
    id: 1,
    itemKey: nodeKey,
    type: 'Any',
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
  }],
  links: [],
  groups: [],
  config: {},
  version: 1,
};

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    right: 100,
    bottom: top + height,
    left: 0,
    width: 100,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function mountScrollFixture(anchorTop: number, scrollHeight: number, clientHeight: number) {
  const container = document.createElement('div');
  container.dataset.nodeList = 'true';
  const anchor = document.createElement('div');
  anchor.id = 'node-anchor-1';
  const card = document.createElement('div');
  card.id = 'node-card-1';
  container.append(anchor, card);
  document.body.appendChild(container);

  Object.defineProperty(container, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(container, 'clientHeight', { configurable: true, value: clientHeight });
  Object.defineProperty(container, 'scrollTop', { configurable: true, writable: true, value: 0 });
  container.getBoundingClientRect = () => rect(0, clientHeight);
  anchor.getBoundingClientRect = () => rect(anchorTop, 1);
  card.getBoundingClientRect = () => rect(anchorTop, 100);
  const scrollTo = vi.fn();
  container.scrollTo = scrollTo;

  return { container, card, scrollTo };
}

describe('scrollToNode arrival behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });
    useWorkflowStore.setState({
      workflow,
      hiddenItems: {},
      collapsedItems: {},
      mobileLayout: createEmptyMobileLayout(),
      itemKeyByPointer: { [nodeKey]: nodeKey },
      pointerByHierarchicalKey: { [nodeKey]: nodeKey },
    });
  });

  afterEach(() => {
    document.querySelector('[data-node-list="true"]')?.remove();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('waits for stable layout and flashes immediately when already at the destination', () => {
    const { card, scrollTo } = mountScrollFixture(0, 400, 200);

    useWorkflowStore.getState().scrollToNode(nodeKey);

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(card.classList.contains('highlight-pulse')).toBe(true);
  });

  it('reveals a folded connection row it is about to flash before measuring the card', () => {
    useConnectionOverflowStore.setState({ expandedByWorkflow: {}, revealedByItemKey: {} });
    useConnectionSectionFoldsStore.setState({ collapsedItemKeys: [nodeKey] });
    const { container } = mountScrollFixture(0, 400, 200);
    const anchor = container.querySelector<HTMLElement>('#node-anchor-1')!;
    const measuredWith: Array<string[] | undefined> = [];
    const original = anchor.getBoundingClientRect;
    anchor.getBoundingClientRect = () => {
      measuredWith.push(useConnectionOverflowStore.getState().revealedByItemKey[nodeKey]);
      return original();
    };

    useWorkflowStore.getState().scrollToNode(nodeKey, undefined, 'connection-button-1-output-7');

    // The row is in the card (and its section unfolded) from the very first
    // measurement, so the alignment never aims at a card that then grows.
    expect(measuredWith.length).toBeGreaterThan(0);
    expect(measuredWith[0]).toEqual(['output:7']);
    expect(useConnectionSectionFoldsStore.getState().collapsedItemKeys).not.toContain(nodeKey);
  });

  it('leaves other cards alone when the flash target is on a different node', () => {
    useConnectionOverflowStore.setState({ expandedByWorkflow: {}, revealedByItemKey: {} });
    mountScrollFixture(0, 400, 200);

    useWorkflowStore.getState().scrollToNode(nodeKey, undefined, 'connection-button-4-input-3');

    expect(useConnectionOverflowStore.getState().revealedByItemKey).toEqual({});
  });

  it('reveals the ancestors of the target rather than trusting the caller to', () => {
    const reveal = vi.fn();
    useWorkflowStore.setState({ revealNodeWithParents: reveal as never });
    mountScrollFixture(0, 400, 200);

    useWorkflowStore.getState().scrollToNode(nodeKey);

    // There is no case for scrolling to something still buried in a collapsed
    // group, so the reveal is not a step a caller can omit.
    expect(reveal).toHaveBeenCalledWith(nodeKey);
  });

  it('travels to the scope the target lives in before looking for it', () => {
    const inner = makeLocationPointer({ type: 'node', nodeId: 9, subgraphId: 'sg-a' });
    useWorkflowStore.setState({
      workflow: {
        ...workflow,
        nodes: [
          ...workflow.nodes,
          { ...workflow.nodes[0], id: 5, type: 'sg-a', itemKey: 'root/node:5' },
        ],
        definitions: {
          subgraphs: [
            {
              id: 'sg-a',
              name: 'Inner',
              inputs: [],
              outputs: [],
              links: [],
              nodes: [{ ...workflow.nodes[0], id: 9, itemKey: inner }],
            },
          ],
        },
      } as Workflow,
      scopeStack: [{ type: 'root' }],
      itemKeyByPointer: { [inner]: inner },
      pointerByHierarchicalKey: { [inner]: inner },
    });
    mountScrollFixture(0, 400, 200);

    useWorkflowStore.getState().scrollToNode(inner);

    // Scrolling to a node in a subgraph you are not standing in is the same
    // request, so the scope moves rather than the jump finding nothing.
    expect(useWorkflowStore.getState().scopeStack).toEqual([
      { type: 'root' },
      { type: 'subgraph', id: 'sg-a', placeholderNodeId: 5 },
    ]);
  });

  it('does not issue corrective scrolls when the container is already at its end', () => {
    const { card, scrollTo } = mountScrollFixture(50, 100, 100);

    useWorkflowStore.getState().scrollToNode(nodeKey);
    vi.advanceTimersByTime(250);

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(card.classList.contains('highlight-pulse')).toBe(true);
  });
  describe('smooth scrolling preference', () => {
    afterEach(() => {
      useGenerationSettingsStore.setState(useGenerationSettingsStore.getInitialState());
    });

    it('animates the jump by default', () => {
      const { scrollTo } = mountScrollFixture(300, 1000, 200);
      useWorkflowStore.getState().scrollToNode(nodeKey);
      expect(scrollTo.mock.calls[0][0]).toMatchObject({ behavior: 'smooth' });
    });

    it('lands instantly when smooth scrolling is off', () => {
      useGenerationSettingsStore.setState({ smoothScrolling: false });
      const { scrollTo } = mountScrollFixture(300, 1000, 200);
      useWorkflowStore.getState().scrollToNode(nodeKey);
      expect(scrollTo.mock.calls[0][0]).toMatchObject({ behavior: 'auto' });
    });

    it('lands instantly in low resource mode even with smooth scrolling on', () => {
      useGenerationSettingsStore.setState({ smoothScrolling: true, lowResourceMode: true });
      const { scrollTo } = mountScrollFixture(300, 1000, 200);
      useWorkflowStore.getState().scrollToNode(nodeKey);
      expect(scrollTo.mock.calls[0][0]).toMatchObject({ behavior: 'auto' });
    });

    it('still lights the connection ring once an instant jump has landed', () => {
      useGenerationSettingsStore.setState({ smoothScrolling: false });
      const { card } = mountScrollFixture(0, 400, 200);
      const button = document.createElement('button');
      button.id = 'connection-button-1-output-7';
      card.appendChild(button);

      useWorkflowStore.getState().scrollToNode(nodeKey, undefined, 'connection-button-1-output-7');
      vi.advanceTimersByTime(1000);

      expect(button.classList.contains('connection-highlight-pulse')).toBe(true);
    });
  });

  it('holds the card outline as long as the connection ring after a connection jump', () => {
    const { card } = mountScrollFixture(0, 400, 200);
    const button = document.createElement('button');
    button.id = 'connection-button-1-output-7';
    card.appendChild(button);

    useWorkflowStore.getState().scrollToNode(nodeKey, undefined, 'connection-button-1-output-7');
    vi.advanceTimersByTime(4000);
    // Past the old 1.2s pulse: both still lit, together.
    expect(card.classList.contains('highlight-pulse')).toBe(true);
    expect(card.classList.contains('highlight-hold')).toBe(true);
    expect(button.classList.contains('connection-highlight-pulse')).toBe(true);

    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(card.classList.contains('highlight-pulse')).toBe(false);
    expect(button.classList.contains('connection-highlight-pulse')).toBe(false);
  });

  it('keeps the short pulse for a plain jump to a node', () => {
    const { card } = mountScrollFixture(0, 400, 200);
    useWorkflowStore.getState().scrollToNode(nodeKey);
    expect(card.classList.contains('highlight-hold')).toBe(false);
    vi.advanceTimersByTime(1300);
    expect(card.classList.contains('highlight-pulse')).toBe(false);
  });
});
