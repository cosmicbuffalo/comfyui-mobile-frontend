import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useDomHostStore } from '@/domHost/store';
import { useWorkflowStore, type ScopeFrame } from '@/hooks/useWorkflow';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import {
  cardBodyKey, ensureCardBody, isCardBodyReady, markCardBodies, reportCardBodyReady, resetCardBodies, useCardBodiesStore,
} from '@/utils/cardBodies';
import { scrollToJumpTarget } from '@/utils/jumpScroll';
import { useWorkflowPanelScrollMemory } from '@/components/WorkflowPanel/useWorkflowPanelScrollMemory';
import { FakeIntersectionObserver } from './fakeIntersectionObserver';
import { makeNodeTypes, makeWorkflow, mountCards, type Mounted } from './renderCostFixture';

const CHAINS = 60; // 240 nodes
const NEAR_IDS = 12;

const idOf = (element: Element) => Number(element.id.replace('node-card-wrapper-', ''));
const nearTop = (element: Element) => idOf(element) <= NEAR_IDS;
const pending = () => document.querySelectorAll('.node-card-body-pending').length;
const cards = () => document.querySelectorAll('[id^="node-card-wrapper-"]').length;
const cardOf = (id: number) => document.getElementById(`node-card-wrapper-${id}`)!;
const bodyBuilt = (id: number) => !cardOf(id).querySelector('.node-card-body-pending');
const keyOfNode = (id: number) => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === id)!.itemKey!;
const flush = async () => { await act(async () => { await Promise.resolve(); }); };

describe('card bodies are built when their card is near the list', () => {
  let mounted: Mounted | null = null;
  afterEach(async () => {
    // End any jump a test left in flight, so its hold is released before the next test.
    scrollToJumpTarget({ resolve: () => null, mountTimeoutMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await mounted?.unmount();
    mounted = null;
    resetCardBodies();
  });

  const mountFar = async () => {
    const { workflow } = makeWorkflow(CHAINS);
    mounted = await mountCards(workflow, makeNodeTypes(), { startsNear: nearTop });
    await flush();
  };

  it('has a body only for the cards near the top after load', async () => {
    await mountFar();
    expect(cards()).toBe(CHAINS * 4);
    expect(pending()).toBe(CHAINS * 4 - NEAR_IDS);
  });

  it('asks for a margin of a screen or two around the list', async () => {
    await mountFar();
    expect(FakeIntersectionObserver.margins.length).toBeGreaterThan(0);
    for (const margin of FakeIntersectionObserver.margins) expect(margin).toBe('200% 0px 200% 0px');
  });

  it('builds a far card when it comes near, and keeps it built after it leaves', async () => {
    await mountFar();
    expect(bodyBuilt(200)).toBe(false);
    await act(async () => { FakeIntersectionObserver.approach(cardOf(200)); });
    expect(bodyBuilt(200)).toBe(true);
    expect(pending()).toBe(CHAINS * 4 - NEAR_IDS - 1);
    await act(async () => { FakeIntersectionObserver.leave(cardOf(200)); });
    expect(bodyBuilt(200)).toBe(true);
  });

  it('keeps what lives only in a built body when the card scrolls away', async () => {
    await mountFar();
    await act(async () => { FakeIntersectionObserver.approach(cardOf(200)); });
    const field = cardOf(200).querySelector('.node-expanded-content')!.firstElementChild!;
    await act(async () => { FakeIntersectionObserver.leave(cardOf(200)); });
    expect(cardOf(200).querySelector('.node-expanded-content')!.firstElementChild).toBe(field);
  });

  it('gives an unbuilt body a height, so the list keeps its length', async () => {
    await mountFar();
    const heights = [...document.querySelectorAll<HTMLElement>('.node-card-body-pending')].map((el) => Number.parseFloat(el.style.height));
    expect(heights.length).toBeGreaterThan(0);
    for (const height of heights) expect(height).toBeGreaterThan(0);
  });

  describe('everything that scrolls to a card gets its body', () => {
    const FAR = 200;
    const target = () => ({ id: FAR, itemKey: keyOfNode(FAR) });

    const callers: Array<[string, () => void]> = [
      ['a jump to a node (search result, bookmark, go-to)', () => useWorkflowStore.getState().jumpToWorkflowItem({ kind: 'node', itemKey: target().itemKey })],
      ['scrollToNode (execution follower, new node)', () => useWorkflowStore.getState().scrollToNode(target().itemKey)],
      ['link navigation and its Back pill', () => useWorkflowStore.getState().scrollToNode(target().itemKey, undefined, `connection-button-${FAR}-input-0`)],
      ['the error jump to a widget row', () => useWorkflowStore.getState().jumpToWorkflowItem({ kind: 'widget', itemKey: target().itemKey, nodeId: FAR, domId: `widget-row-${FAR}-strength` } as never)],
    ];

    it.each(callers)('%s', async (_name, call) => {
      await mountFar();
      expect(bodyBuilt(FAR)).toBe(false);
      await act(async () => { call(); });
      expect(bodyBuilt(FAR)).toBe(true);
      // and nothing else was built for it
      expect(pending()).toBe(CHAINS * 4 - NEAR_IDS - 1);
    });

    it('does not build the cards a jump scrolls past, and builds the ones around where it stops', async () => {
      await mountFar();
      // A jump that finds nothing gives up after 30 ms.
      scrollToJumpTarget({ resolve: () => null, mountTimeoutMs: 30 });
      await act(async () => { FakeIntersectionObserver.approach(cardOf(100)); });
      expect(bodyBuilt(100)).toBe(false);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
      expect(bodyBuilt(100)).toBe(true);
    });

    it('ensureCardBody resolves once the body is in the DOM', async () => {
      await mountFar();
      const key = cardBodyKey(useWorkflowStore.getState().workflowLoadedAt, target().itemKey);
      let result: boolean | null = null;
      const waiting = ensureCardBody(key).then((ok) => { result = ok; });
      expect(result).toBeNull();
      await act(async () => { await waiting; });
      expect(result).toBe(true);
      expect(isCardBodyReady(key)).toBe(true);
      expect(bodyBuilt(FAR)).toBe(true);
    });

    it('ensureCardBody gives up on a card that is not drawn, and builds it if it is drawn later', async () => {
      await mountFar();
      const key = cardBodyKey(useWorkflowStore.getState().workflowLoadedAt, 'not a card');
      expect(await ensureCardBody(key, 20)).toBe(false);
      expect(useCardBodiesStore.getState().needed[key]).toBe(true);
    });
  });

  describe('bookkeeping', () => {
    it('stops saying a body is in the DOM once its card has left it', async () => {
      await mountFar();
      const key = cardBodyKey(useWorkflowStore.getState().workflowLoadedAt, keyOfNode(200));
      await act(async () => { FakeIntersectionObserver.approach(cardOf(200)); });
      expect(isCardBodyReady(key)).toBe(true);
      await mounted!.unmount();
      expect(isCardBodyReady(key)).toBe(false);
    });

    it('forgets the bodies asked for by an older load when a new load starts', () => {
      markCardBodies(['100|a', '100|b']);
      expect(Object.keys(useCardBodiesStore.getState().needed).sort()).toEqual(['100|a', '100|b']);
      markCardBodies(['200|a']);
      expect(Object.keys(useCardBodiesStore.getState().needed)).toEqual(['200|a']);
    });
  });

  describe('scroll restoration', () => {
    const CARDS = 14;
    const ESTIMATE = 100;
    const REAL = 300;
    // A panel the extension host draws makes the anchor card itself taller, late.
    let panelExtra = 0;
    const heightOf = (i: number) => (useCardBodiesStore.getState().needed[`1|k${i}`] ? REAL : ESTIMATE) + (i === 9 ? panelExtra : 0);
    const topOf = (i: number) => { let top = 0; for (let n = 0; n < i; n += 1) top += heightOf(n); return top; };

    function Restore({ scope = [{ type: 'root' }] as ScopeFrame[] }) {
      const ref = useRef<HTMLDivElement>(null);
      useWorkflowPanelScrollMemory(ref, 'session', scope);
      return (
        <div
          ref={(el) => {
            ref.current = el;
            if (!el || (el as { __scrollTop?: number }).__scrollTop !== undefined) return;
            (el as { __scrollTop?: number }).__scrollTop = 0;
            Object.defineProperty(el, 'scrollTop', {
              configurable: true,
              get: () => (el as { __scrollTop?: number }).__scrollTop ?? 0,
              set: (value: number) => { (el as { __scrollTop?: number }).__scrollTop = Math.max(0, value); },
            });
          }}
          data-node-list="true"
        >
          {Array.from({ length: CARDS }, (_, i) => <div key={i} data-card-body-key={`1|k${i}`} data-card-item-key={`k${i}`} data-index={i} />)}
        </div>
      );
    }

    const restoreAgainst = async (state: object, scope?: ScopeFrame[], afterRender?: (list: () => HTMLElement) => void, waitMs = 400) => {
      useWorkflowStore.setState({ activeSessionId: 'session', ...state } as never);
      // jsdom lays nothing out: a card is ESTIMATE tall until its body is asked for, REAL after.
      const rect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect')!;
      const client = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!;
      Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
        const list = this.dataset.nodeList ? this : this.parentElement;
        const scrollTop = (list as { scrollTop?: number } | null)?.scrollTop ?? 0;
        const index = this.dataset.index ? Number(this.dataset.index) : -1;
        const top = index < 0 ? 0 : topOf(index) - scrollTop;
        const height = index < 0 ? 0 : heightOf(index);
        return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) };
      };
      Object.defineProperty(Element.prototype, 'clientHeight', { value: 400, configurable: true });
      // No NodeCard here to say a body is built: say so for every body asked for.
      const stopReady = useCardBodiesStore.subscribe((state) => { for (const key of Object.keys(state.needed)) reportCardBodyReady(key); });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => { root.render(<Restore scope={scope} />); });
        afterRender?.(() => container.firstElementChild as HTMLElement);
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, waitMs)); });
        const list = container.firstElementChild as HTMLElement & { scrollTop: number };
        const listTop = list.getBoundingClientRect().top;
        const tops = Array.from(list.children, (child) => child.getBoundingClientRect().top - listTop);
        return { scrollTop: list.scrollTop, topOfCard: (i: number) => tops[i] };
      } finally {
        // leave unmounting to the caller's reads above; restore globals last
        await act(async () => root.unmount());
        container.remove();
        stopReady();
        Object.defineProperty(Element.prototype, 'getBoundingClientRect', rect);
        Object.defineProperty(Element.prototype, 'clientHeight', client);
      }
    };
    const builtKeys = () => Object.keys(useCardBodiesStore.getState().needed).filter((k) => k.startsWith('1|k'));

    it('puts the card the position was saved against back where it was, whatever the estimates were', async () => {
      // Saved when every card above was built (REAL tall): card 9 sat 40 px above the top.
      const saved = 9 * REAL + 40 - 40 - 40;
      const result = await restoreAgainst({
        workflowPanelScrollTops: { root: saved },
        workflowPanelScrollAnchors: { root: { key: 'k9', offset: -40 } },
      });
      expect(Math.round(result.topOfCard(9))).toBe(-40);
    });

    it('does not build the cards above the anchor', async () => {
      await restoreAgainst({
        workflowPanelScrollTops: { root: 2600 },
        workflowPanelScrollAnchors: { root: { key: 'k9', offset: -40 } },
      });
      const built = builtKeys();
      expect(built).toContain('1|k9');
      expect(built).not.toContain('1|k0');
      expect(built).not.toContain('1|k4');
      expect(built.length).toBeLessThanOrEqual(7);
    });

    it('keeps correcting until the extension host has settled and the card above has grown', async () => {
      panelExtra = 0;
      useDomHostStore.setState({ hostState: 'started', settledLoadedAt: null });
      useWorkflowStore.setState({ workflowLoadedAt: 7 });
      const result = await restoreAgainst({
        workflowPanelScrollTops: { root: 100 },
        workflowPanelScrollAnchors: { root: { key: 'k9', offset: -40 } },
      }, undefined, (list) => {
        // The host settles after a while; its panel then mounts and the anchor card grows,
        // which a browser with scroll anchoring on answers by holding the card below it in place.
        setTimeout(() => useDomHostStore.setState({ hostState: 'started', settledLoadedAt: 7 }), 250);
        setTimeout(() => {
          panelExtra = 500;
          const el = list();
          if (el.style.overflowAnchor !== 'none') el.scrollTop += 500;
        }, 400);
      }, 1800);
      panelExtra = 0;
      useDomHostStore.setState({ hostState: 'idle', settledLoadedAt: null });
      expect(Math.round(result.topOfCard(9))).toBe(-40);
    });

    it('restores each scope against its own anchor', async () => {
      const result = await restoreAgainst({
        workflowPanelScrollTops: { root: 100, 'subgraph:inner': 100 },
        workflowPanelScrollAnchors: { root: { key: 'k2', offset: 0 }, 'subgraph:inner': { key: 'k9', offset: -40 } },
      }, [{ type: 'root' }, { type: 'subgraph', id: 'inner', placeholderNodeId: 5 }]);
      expect(Math.round(result.topOfCard(9))).toBe(-40);
    });

    it('falls back to the pixel value when the anchor card is gone, and when there is no anchor', async () => {
      const gone = await restoreAgainst({
        workflowPanelScrollTops: { root: 350 },
        workflowPanelScrollAnchors: { root: { key: 'not there', offset: 0 } },
      });
      expect(gone.scrollTop).toBe(350);
      const none = await restoreAgainst({ workflowPanelScrollTops: { root: 350 }, workflowPanelScrollAnchors: {} });
      expect(none.scrollTop).toBe(350);
    });
  });

  describe('nothing outside the DOM reads a body', () => {
    const edit = () => {
      const state = useWorkflowStore.getState();
      const consumer = state.workflow!.nodes.find((n) => n.id === 4)!;
      state.updateNodeWidget(consumer.itemKey!, 1, 7, 'strength');
    };

    it('builds the same prompt and saves the same workflow with almost no body built as with all of them', async () => {
      const types = makeNodeTypes();
      const { workflow } = makeWorkflow(CHAINS);

      mounted = await mountCards(workflow, types, { startsNear: () => false });
      await flush();
      expect(pending()).toBeGreaterThan(CHAINS * 4 - 3);
      await act(async () => { edit(); });
      const fewPrompt = buildPromptFromWorkflow(useWorkflowStore.getState().workflow!, types);
      const fewSaved = JSON.stringify(getWorkflowForPersistence(useWorkflowStore.getState().workflow!));
      await mounted.unmount();

      mounted = await mountCards(workflow, types);
      await flush();
      expect(pending()).toBe(0);
      await act(async () => { edit(); });
      const allPrompt = buildPromptFromWorkflow(useWorkflowStore.getState().workflow!, types);
      const allSaved = JSON.stringify(getWorkflowForPersistence(useWorkflowStore.getState().workflow!));

      expect(Object.keys(fewPrompt).length).toBeGreaterThan(CHAINS);
      expect(fewPrompt).toEqual(allPrompt);
      expect(fewSaved).toBe(allSaved);
    });
  });
});
