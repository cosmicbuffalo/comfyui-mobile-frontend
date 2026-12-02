import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useDomHostStore, type DomHostEntry } from '@/domHost/store';
import { resetCardBodies } from '@/utils/cardBodies';
import { FakeIntersectionObserver } from './fakeIntersectionObserver';
import { makeNodeTypes, makeWorkflow, mountCards, type Mounted } from './renderCostFixture';

// The panel is the extension host's own; what matters here is when the card
// asks for it.
vi.mock('@/components/DesktopPanels/DesktopPanelSlot', () => ({
  DesktopPanelSlot: ({ itemKey }: { itemKey: string }) => <div className="stub-panel-slot" data-item-key={itemKey} />,
}));

describe('an extension panel whose card has no body yet', () => {
  let mounted: Mounted | null = null;
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    resetCardBodies();
    useDomHostStore.setState({ entries: {} });
  });

  it('is kept by the host and attaches when the body is built later', async () => {
    const { workflow } = makeWorkflow(10);
    mounted = await mountCards(workflow, makeNodeTypes(), { startsNear: () => false });
    const node = useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 4)!;
    const entry = { itemKey: node.itemKey!, nodeId: 4, pack: 'some_pack', status: 'ready', hiddenWidgetNames: [], unsupported: [], version: 1 } as DomHostEntry;
    // The host publishes its entry whether or not the card is drawn in full.
    await act(async () => { useDomHostStore.setState({ entries: { [node.itemKey!]: entry } }); });
    expect(document.querySelectorAll('.stub-panel-slot').length).toBe(0);
    expect(useDomHostStore.getState().entries[node.itemKey!]).toBe(entry);

    await act(async () => { FakeIntersectionObserver.approach(document.getElementById('node-card-wrapper-4')!); });
    const slots = document.querySelectorAll('.stub-panel-slot');
    expect(slots.length).toBe(1);
    expect((slots[0] as HTMLElement).dataset.itemKey).toBe(node.itemKey);
  });
});
