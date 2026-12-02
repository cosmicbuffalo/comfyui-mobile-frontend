import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow } from '@/api/types';
import { useWorkflowStore } from '../useWorkflow';
import { useGenerationSettingsStore } from '../useGenerationSettings';

/**
 * A bookmark jump in a workflow of several hundred nodes, against a simulated
 * node list. jsdom lays nothing out, so the list below models what the browser
 * does to a long list on the way to a far target:
 *
 * - a group's cards are only drawn once it is open, and in a large workflow the
 *   render that draws them lands well after the jump started;
 * - a card away from the viewport skips layout (`content-visibility: auto`): its
 *   slot holds a placeholder size, and the card inside measures as nothing until
 *   it nears the viewport;
 * - a card is laid out at its real height once it has been on screen, so every
 *   position past it moves while the list scrolls by.
 *
 * The bookmark bar navigates with `jumpToWorkflowItem`, which is what these
 * call.
 */

const GROUPS = 20;
const NODES_PER_GROUP = 20;
const NODE_COUNT = GROUPS * NODES_PER_GROUP;
const GROUP_HEADER = 56;
const GROUP_GAP = 12;
/** What a skipped card's slot claims before it has been laid out. */
const PLACEHOLDER_HEIGHT = 320;
const realHeight = (nodeId: number) => (nodeId % 3 === 0 ? 900 : 420);

function makeLargeWorkflow(): Workflow {
  const nodes = Array.from({ length: NODE_COUNT }, (_, i) => ({
    id: i + 1,
    type: 'Probe',
    pos: [0, i * 400],
    size: [300, 350],
    flags: {},
    order: i,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
  }));
  const groups = Array.from({ length: GROUPS }, (_, g) => ({
    id: g + 1,
    title: `Group ${g + 1}`,
    bounding: [-20, g * NODES_PER_GROUP * 400 - 50, 400, NODES_PER_GROUP * 400],
    color: '#335',
    flags: {},
  }));
  return {
    last_node_id: NODE_COUNT,
    last_link_id: 0,
    nodes,
    links: [],
    groups,
    config: {},
    version: 0.4,
  } as unknown as Workflow;
}

interface SimGroup {
  itemKey: string;
  nodeIds: number[];
  wrapper: HTMLElement;
  /** Whether its cards are in the DOM. */
  drawn: boolean;
}

interface SimOptions {
  /** How long after a group opens its cards are drawn. */
  drawDelayMs: number;
  /** Whether a card that has not been laid out measures as nothing. */
  skippedCardsMeasureEmpty: boolean;
  viewportHeight: number;
}

/** The simulated Workflow panel list. */
function mountSimulatedList(options: SimOptions) {
  const LIST_TOP = 70;
  const state = useWorkflowStore.getState();
  const list = document.createElement('div');
  list.dataset.nodeList = 'true';
  document.body.appendChild(list);
  let scrollTop = 0;
  const laidOut = new Set<number>();
  const groups: SimGroup[] = state.mobileLayout.root.map((ref) => {
    const itemKey = ref.type === 'group' ? ref.itemKey! : '';
    const nodeIds = (state.mobileLayout.groups[itemKey] ?? []).flatMap((child) =>
      child.type === 'node' ? [child.id] : []);
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-reposition-item', `group-${itemKey}`);
    list.appendChild(wrapper);
    return { itemKey, nodeIds, wrapper, drawn: false };
  });

  const slotHeight = (nodeId: number) => (laidOut.has(nodeId) ? realHeight(nodeId) : PLACEHOLDER_HEIGHT);

  /** Content-space top of every drawn element, walking the list in order. */
  const layout = () => {
    const tops = new Map<string, { top: number; height: number }>();
    let y = 0;
    for (const group of groups) {
      const groupTop = y;
      y += GROUP_HEADER;
      if (group.drawn) {
        for (const nodeId of group.nodeIds) {
          tops.set(`node-${nodeId}`, { top: y, height: slotHeight(nodeId) });
          y += slotHeight(nodeId);
        }
      }
      tops.set(`group-${group.itemKey}`, { top: groupTop, height: y - groupTop });
      y += GROUP_GAP;
    }
    return { tops, height: y };
  };
  const contentHeight = () => layout().height;
  const maxScroll = () => Math.max(0, contentHeight() - options.viewportHeight);
  const rectAt = (top: number, height: number) =>
    new DOMRect(0, LIST_TOP + top - scrollTop, 390, height);

  /** Cards on screen get laid out at their real size, as the browser does. */
  const layOutVisible = () => {
    let changed = true;
    // Sizes changing can bring more cards on screen.
    while (changed) {
      changed = false;
      for (const [key, box] of layout().tops) {
        if (!key.startsWith('node-')) continue;
        const nodeId = Number(key.slice('node-'.length));
        if (laidOut.has(nodeId)) continue;
        if (box.top + box.height > scrollTop && box.top < scrollTop + options.viewportHeight) {
          laidOut.add(nodeId);
          changed = true;
        }
      }
    }
  };

  let animation: ReturnType<typeof setTimeout> | null = null;
  const setScroll = (top: number) => {
    scrollTop = Math.max(0, Math.min(top, maxScroll()));
    layOutVisible();
    list.dispatchEvent(new Event('scroll'));
  };
  Object.defineProperty(list, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      if (animation) clearTimeout(animation);
      setScroll(value);
    },
  });
  Object.defineProperty(list, 'clientHeight', { configurable: true, get: () => options.viewportHeight });
  Object.defineProperty(list, 'scrollHeight', { configurable: true, get: contentHeight });
  list.getBoundingClientRect = () => new DOMRect(0, LIST_TOP, 390, options.viewportHeight);
  list.scrollTo = ((arg: ScrollToOptions) => {
    if (animation) clearTimeout(animation);
    const to = Math.max(0, Math.min(arg.top ?? 0, maxScroll()));
    if (arg.behavior !== 'smooth') {
      setTimeout(() => setScroll(to), 0);
      return;
    }
    // A smooth scroll heads for the offset it was given, in steps; a new
    // scroll replaces it, as in the browser.
    const from = scrollTop;
    const steps = 6;
    let step = 0;
    const tick = () => {
      step += 1;
      setScroll(from + ((to - from) * step) / steps);
      if (step < steps) animation = setTimeout(tick, 40);
      else animation = null;
    };
    animation = setTimeout(tick, 40);
  }) as typeof list.scrollTo;

  const scrollIntoView = (element: Element) => (arg?: ScrollIntoViewOptions | boolean) => {
    const behavior = typeof arg === 'object' ? arg.behavior : 'auto';
    const offset = element.getBoundingClientRect().top - LIST_TOP;
    list.scrollTo({ top: scrollTop + offset, behavior });
  };

  const drawGroup = (group: SimGroup) => {
    if (group.drawn) return;
    group.drawn = true;
    for (const nodeId of group.nodeIds) {
      const slot = document.createElement('div');
      slot.className = 'node-list-card-slot';
      slot.setAttribute('data-reposition-item', `node-${nodeId}`);
      const anchor = document.createElement('div');
      anchor.id = `node-anchor-${nodeId}`;
      const card = document.createElement('div');
      card.id = `node-card-${nodeId}`;
      slot.append(anchor, card);
      const box = () => layout().tops.get(`node-${nodeId}`) ?? { top: 0, height: 0 };
      slot.getBoundingClientRect = () => rectAt(box().top, box().height);
      anchor.getBoundingClientRect = () => rectAt(box().top, 0);
      card.getBoundingClientRect = () => {
        const { top, height } = box();
        const empty = options.skippedCardsMeasureEmpty && !laidOut.has(nodeId);
        return rectAt(top, empty ? 0 : height);
      };
      slot.scrollIntoView = scrollIntoView(slot);
      anchor.scrollIntoView = scrollIntoView(anchor);
      group.wrapper.appendChild(slot);
    }
    layOutVisible();
  };
  const undrawGroup = (group: SimGroup) => {
    group.drawn = false;
    group.wrapper.replaceChildren();
  };
  for (const group of groups) {
    group.wrapper.getBoundingClientRect = () => {
      const box = layout().tops.get(`group-${group.itemKey}`)!;
      return rectAt(box.top, box.height);
    };
    group.wrapper.scrollIntoView = scrollIntoView(group.wrapper);
  }

  /** Draw what the store says is open: at once on mount, late after a change. */
  const sync = (initial: boolean) => {
    const { collapsedItems } = useWorkflowStore.getState();
    for (const group of groups) {
      const open = !collapsedItems[group.itemKey];
      if (!open && group.drawn) undrawGroup(group);
      if (open && !group.drawn) {
        if (initial) drawGroup(group);
        else setTimeout(() => {
          if (!useWorkflowStore.getState().collapsedItems[group.itemKey]) drawGroup(group);
        }, options.drawDelayMs);
      }
    }
  };
  sync(true);
  layOutVisible();
  const unsubscribe = useWorkflowStore.subscribe((next, prev) => {
    if (next.collapsedItems !== prev.collapsedItems) sync(false);
  });

  return {
    list,
    groups,
    /** Distance of an element's top from the top of the list. */
    offsetOf: (element: Element | null) =>
      element ? Math.round(element.getBoundingClientRect().top - LIST_TOP) : null,
    destroy: () => {
      unsubscribe();
      if (animation) clearTimeout(animation);
      list.remove();
    },
  };
}

const LAYOUTS = [
  { name: 'phone', viewportHeight: 700 },
  { name: 'desktop', viewportHeight: 900 },
] as const;

describe.each(LAYOUTS)('a bookmark jump in a large workflow ($name)', ({ viewportHeight }) => {
  let sim: ReturnType<typeof mountSimulatedList> | null = null;
  let arrivals = 0;
  const onArrival = () => { arrivals += 1; };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16) as unknown as number);
    useWorkflowStore.getState().loadWorkflow(makeLargeWorkflow(), 'large.json');
    arrivals = 0;
    window.addEventListener('workflow-node-highlighted', onArrival);
  });

  afterEach(() => {
    window.removeEventListener('workflow-node-highlighted', onArrival);
    sim?.destroy();
    sim = null;
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useGenerationSettingsStore.setState(useGenerationSettingsStore.getInitialState());
  });

  const groupKeyOf = (groupIndex: number) =>
    useWorkflowStore.getState().workflow!.groups![groupIndex].itemKey!;
  const nodeKeyOf = (nodeId: number) =>
    useWorkflowStore.getState().workflow!.nodes.find((node) => node.id === nodeId)!.itemKey!;

  describe.each([
    { motion: 'smooth', smoothScrolling: true },
    { motion: 'instant', smoothScrolling: false },
  ])('with $motion scrolling', ({ smoothScrolling }) => {
    beforeEach(() => {
      useGenerationSettingsStore.setState({ smoothScrolling, lowResourceMode: false });
    });

    it('lands on a node in a collapsed group whose cards are drawn a second after it opens', () => {
      // Every other group folded on the way, and the target's own group too.
      const { setItemCollapsed } = useWorkflowStore.getState();
      for (let g = 0; g < GROUPS; g += 2) setItemCollapsed(groupKeyOf(g), true);
      setItemCollapsed(groupKeyOf(GROUPS - 2), true);
      sim = mountSimulatedList({ drawDelayMs: 1000, skippedCardsMeasureEmpty: false, viewportHeight });
      const target = NODE_COUNT - 30;

      useWorkflowStore.getState().jumpToWorkflowItem({ kind: 'node', itemKey: nodeKeyOf(target) });
      vi.advanceTimersByTime(6000);

      expect(sim.offsetOf(document.getElementById(`node-anchor-${target}`))).toBe(0);
      expect(arrivals).toBe(1);
    });

    it('lands on a node whose card skips layout until it nears the viewport', () => {
      sim = mountSimulatedList({ drawDelayMs: 0, skippedCardsMeasureEmpty: true, viewportHeight });
      const target = NODE_COUNT - 30;

      useWorkflowStore.getState().jumpToWorkflowItem({ kind: 'node', itemKey: nodeKeyOf(target) });
      vi.advanceTimersByTime(6000);

      expect(sim.offsetOf(document.getElementById(`node-anchor-${target}`))).toBe(0);
      expect(arrivals).toBe(1);
    });

    it('lands on a group even though the cards above it change size on the way', () => {
      sim = mountSimulatedList({ drawDelayMs: 0, skippedCardsMeasureEmpty: false, viewportHeight });
      const groupKey = groupKeyOf(GROUPS - 2);

      useWorkflowStore.getState().jumpToWorkflowItem({ kind: 'group', itemKey: groupKey, groupKey });
      vi.advanceTimersByTime(6000);

      const wrapper = document.querySelector(`[data-reposition-item="group-${groupKey}"]`);
      expect(sim.offsetOf(wrapper)).toBe(0);
      expect(arrivals).toBe(1);
    });

    it('gives up cleanly on a target that is never drawn', () => {
      const { setItemCollapsed } = useWorkflowStore.getState();
      setItemCollapsed(groupKeyOf(GROUPS - 2), true);
      // Its cards would only arrive long after any reasonable wait.
      sim = mountSimulatedList({ drawDelayMs: 60_000, skippedCardsMeasureEmpty: false, viewportHeight });
      const abandoned = vi.fn();
      window.addEventListener('workflow-jump-abandoned', abandoned);
      const scrollTo = vi.spyOn(sim.list, 'scrollTo');

      useWorkflowStore.getState().jumpToWorkflowItem({
        kind: 'node',
        itemKey: nodeKeyOf((GROUPS - 2) * NODES_PER_GROUP + 5),
      });
      vi.advanceTimersByTime(2500);
      window.removeEventListener('workflow-jump-abandoned', abandoned);

      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(arrivals).toBe(0);
      // Nothing keeps polling or moving the list after giving up.
      scrollTo.mockClear();
      vi.advanceTimersByTime(5000);
      expect(scrollTo).not.toHaveBeenCalled();
    });
  });
});
