import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeWorkflow, mountCards, type Chain, type Mounted } from './renderCostFixture';

// NodeCard asks for its own item key once per render; tally those calls.
vi.mock('@/utils/itemKeys', async (original) => (await import('./countingItemKeys')).countingItemKeys(original as never));

// Resolving a card's Use Everywhere links is the costly part of its connection rows.
const ueResolutions = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/utils/useEverywhere', async (original) => {
  const real = await original<typeof import('@/utils/useEverywhere')>();
  return { ...real, getScopedUeLinkMap: (...args: Parameters<typeof real.getScopedUeLinkMap>) => { ueResolutions.count += 1; return real.getScopedUeLinkMap(...args); } };
});

const CHAINS = 60; // 240 nodes, 4000 node types in the catalogue

const chainIds = (chain: Chain) => [chain.source, chain.set, chain.get, chain.consumer];
const keyOf = (id: number) => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === id)!.itemKey!;

describe('render cost of a large workflow', () => {
  let mounted: Mounted | null = null;
  afterEach(async () => { await mounted?.unmount(); mounted = null; });

  async function setup(options: { subgraph?: boolean } = {}) {
    const { workflow, chains } = makeWorkflow(CHAINS, options);
    mounted = await mountCards(workflow);
    expect(mounted.rendered()).toHaveLength(CHAINS * 4);
    mounted.reset();
    return { chains, mounted };
  }

  it('folding one card re-renders that card, not the list', async () => {
    const { chains, mounted } = await setup();
    const id = chains[3].consumer;
    await act(async () => { useWorkflowStore.getState().setItemCollapsed(keyOf(id), true); });
    expect(mounted.rendered()).toContain(id);
    expect(mounted.rendered().length).toBeLessThanOrEqual(2);
  });

  it('editing one value re-renders only the cards that read it', async () => {
    const { chains, mounted } = await setup();
    const chain = chains[7];
    await act(async () => { useWorkflowStore.getState().updateNodeWidget(keyOf(chain.source), 0, 42, 'value'); });
    const rendered = mounted.rendered();
    // The source, the relay pair and the consumer reading it through them.
    expect(rendered).toContain(chain.source);
    expect(rendered).toContain(chain.consumer);
    expect(rendered.every((id) => chainIds(chain).includes(id))).toBe(true);
  });

  it('editing one value does not resolve broadcast links for every card', async () => {
    const { chains } = await setup();
    ueResolutions.count = 0;
    await act(async () => { useWorkflowStore.getState().updateNodeWidget(keyOf(chains[5].source), 0, 9, 'value'); });
    // Only the chain's own four cards may recompute (each may do so a few times), not all 240.
    expect(ueResolutions.count).toBeLessThanOrEqual(chainIds(chains[5]).length * 4);
  });

  it('toggling bypass re-renders only the cards joined to that node', async () => {
    const { chains, mounted } = await setup();
    const chain = chains[11];
    await act(async () => { useWorkflowStore.getState().toggleBypass(keyOf(chain.source)); });
    const rendered = mounted.rendered();
    expect(rendered).toContain(chain.source);
    expect(rendered.every((id) => chainIds(chain).includes(id))).toBe(true);
    expect(useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === chain.source)!.mode).toBe(4);
  });

  it('shows an edit made upstream of a relay on the card that reads it, with other chains untouched', async () => {
    const { chains, mounted } = await setup();
    const [a, b] = [chains[1], chains[2]];
    await act(async () => { useWorkflowStore.getState().updateNodeWidget(keyOf(a.source), 0, 7, 'value'); });
    expect(mounted.rendered()).toContain(a.consumer);
    expect(mounted.rendered()).not.toContain(b.consumer);
  });

  it('keeps whole-graph reactivity when the workflow has a subgraph', async () => {
    const { chains, mounted } = await setup({ subgraph: true });
    await act(async () => { useWorkflowStore.getState().updateNodeWidget(keyOf(chains[0].source), 0, 5, 'value'); });
    expect(mounted.rendered()).toContain(chains[0].consumer);
    expect(mounted.rendered().length).toBeGreaterThan(chainIds(chains[0]).length);
  });
});
