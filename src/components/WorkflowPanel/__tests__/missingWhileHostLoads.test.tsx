import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useDomHostStore } from '@/domHost/store';
import { resetCardBodies } from '@/utils/cardBodies';
import { makeNodeTypes, makeWorkflow, mountCards, type Mounted } from './renderCostFixture';

// A type with no server definition may be one a pack's script registers
// client-side. Until the extension host has finished with the load, its card
// must wait, not announce a missing node.
describe('a card whose type the server does not know, while the extension host loads', () => {
  let mounted: Mounted | null = null;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    resetCardBodies();
    useDomHostStore.setState({ hostState: 'idle', settledLoadedAt: null, virtualTypes: {} });
  });

  const card = () => document.getElementById('node-card-wrapper-4')!;
  const saysMissing = () => card().querySelector('.missing-node-body') !== null;
  const saysLoading = () => card().querySelector('.node-card-type-loading') !== null;

  async function mount() {
    const { workflow } = makeWorkflow(10);
    workflow.nodes.find((n) => n.id === 4)!.type = 'PackOnlyType';
    useDomHostStore.setState({ hostState: 'started', settledLoadedAt: null, virtualTypes: {} });
    mounted = await mountCards(workflow, makeNodeTypes());
  }

  it('shows loading, with no missing-node message or mark', async () => {
    await mount();
    expect(saysLoading()).toBe(true);
    expect(saysMissing()).toBe(false);
    expect(card().querySelector('[aria-label="Missing node"]')).toBeNull();
  });

  it('becomes a missing node once the host has finished without registering the type', async () => {
    await mount();
    await act(async () => { useDomHostStore.setState({ settledLoadedAt: useWorkflowStore.getState().workflowLoadedAt }); });
    expect(saysLoading()).toBe(false);
    expect(saysMissing()).toBe(true);
  });

  it('never says missing when the host registers the type', async () => {
    await mount();
    await act(async () => {
      useDomHostStore.setState({ virtualTypes: { PackOnlyType: true }, settledLoadedAt: useWorkflowStore.getState().workflowLoadedAt });
    });
    expect(saysLoading()).toBe(false);
    expect(saysMissing()).toBe(false);
  });

  it('says missing straight away when the host is not running', async () => {
    const { workflow } = makeWorkflow(10);
    workflow.nodes.find((n) => n.id === 4)!.type = 'PackOnlyType';
    useDomHostStore.setState({ hostState: 'failed', settledLoadedAt: null, virtualTypes: {} });
    mounted = await mountCards(workflow, makeNodeTypes());
    expect(saysMissing()).toBe(true);
  });
});
