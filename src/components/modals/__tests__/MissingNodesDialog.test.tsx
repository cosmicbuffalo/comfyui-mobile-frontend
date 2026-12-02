import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useDomHostStore } from '@/domHost/store';
import { MissingNodesDialog } from '../MissingNodesDialog';

const mocks = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('@/hooks/useWorkflow', () => ({
  useWorkflowStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector(mocks.state),
    { getState: () => mocks.state },
  ),
}));
vi.mock('@/utils/customNodesManagerCache', () => ({ prefetchCustomNodesData: vi.fn() }));

const LOADED_AT = 1000;

/** One server node, one frontend-only node a pack registers, one from no installed pack. */
function makeWorkflow(): Workflow {
  const node = (id: number, type: string) => ({
    id, type, pos: [0, id * 100], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {},
  });
  return {
    last_node_id: 3,
    last_link_id: 0,
    nodes: [node(1, 'KSampler'), node(2, 'PackNote'), node(3, 'NotInstalled')],
    links: [],
    groups: [],
    config: {},
    version: 0.4,
  } as unknown as Workflow;
}

describe('MissingNodesDialog and the extension host', () => {
  let container: HTMLDivElement;
  let root: Root;

  const listed = () => [...document.querySelectorAll('.missing-node-type')].map((el) => el.textContent);
  const host = (state: Partial<ReturnType<typeof useDomHostStore.getState>>) =>
    act(async () => { useDomHostStore.setState(state); });

  beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.state = {
      workflow: makeWorkflow(),
      nodeTypes: { KSampler: {} } as unknown as NodeTypes,
      workflowLoadedAt: LOADED_AT,
    };
    useDomHostStore.setState({ hostState: 'idle', settledLoadedAt: null, virtualTypes: {} });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  it('waits for the host before naming anything missing, then leaves out what a pack registered', async () => {
    // The host is still fetching and running the packs' scripts for this load.
    useDomHostStore.setState({ hostState: 'started', settledLoadedAt: null });
    await act(async () => root.render(<MissingNodesDialog />));
    expect(listed()).toEqual([]);

    // It built the pack's frontend-only node, and then finished the load.
    await host({ virtualTypes: { PackNote: true } });
    expect(listed()).toEqual([]);
    await host({ settledLoadedAt: LOADED_AT });
    expect(listed()).toEqual(['NotInstalled']);
  });

  it('does not take a pass over an earlier load as this one being settled', async () => {
    useDomHostStore.setState({ hostState: 'started', settledLoadedAt: LOADED_AT - 1 });
    await act(async () => root.render(<MissingNodesDialog />));
    expect(listed()).toEqual([]);
  });

  it('does not wait on a host that never started or that failed', async () => {
    await act(async () => root.render(<MissingNodesDialog />));
    expect(listed()).toEqual(['PackNote', 'NotInstalled']);

    await host({ hostState: 'failed' });
    expect(listed()).toEqual(['PackNote', 'NotInstalled']);
  });
});
