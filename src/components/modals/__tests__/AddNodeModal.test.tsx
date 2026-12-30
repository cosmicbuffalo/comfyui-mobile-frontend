import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import type { FrontendNodeType, NewNodeState } from '@/domHost/frontendNodes';
import { useWorkflowStore } from '@/hooks/useWorkflow';

const PICKER: FrontendNodeType = { type: 'Group Switcher (pack)', displayName: 'Group Switcher (pack)', category: 'pack', pack: 'pack' };
const mocks = vi.hoisted(() => ({ list: vi.fn(), build: vi.fn() }));
vi.mock('@/domHost/frontendNodes', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/domHost/frontendNodes')>(),
  listFrontendNodeTypes: mocks.list,
}));
vi.mock('@/domHost/start', () => ({ loadDomHost: async () => ({ domHost: { newNodeState: mocks.build } }) }));

const { AddNodeModal } = await import('../AddNodeModal');
const { CORE_FRONTEND_TYPES } = await import('@/domHost/frontendNodes');

const state: NewNodeState = {
  size: [240, 60], flags: {}, inputs: [], outputs: [{ name: 'OPT_CONNECTION', type: '*', links: null }], properties: { sort: 'position' },
};
let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

const result = (name: string) => [...document.querySelectorAll('button')].find((button) => button.textContent?.startsWith(name));
const nodes = () => useWorkflowStore.getState().workflow!.nodes;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.list.mockResolvedValue([...CORE_FRONTEND_TYPES, PICKER]);
  useWorkflowStore.setState({ nodeTypes: { Known: { input: {}, output: [], name: 'Known', display_name: 'Known' } } as unknown as NodeTypes });
  useWorkflowStore.getState().loadWorkflow({ version: 0.4, last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {} } as unknown as Workflow, 'sample.json');
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root.render(<AddNodeModal isOpen onClose={onClose} />));
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

describe('AddNodeModal and nodes the server does not define', () => {
  it('adds a pack node as its own class builds it', async () => {
    mocks.build.mockResolvedValue(state);
    await act(async () => result(PICKER.type)!.click());
    expect(mocks.build).toHaveBeenCalledWith(PICKER.type, 'pack');
    expect(nodes()).toHaveLength(1);
    expect(nodes()[0]).toMatchObject({ type: PICKER.type, ...state });
    expect(nodes()[0].widgets_values ?? []).toEqual([]);
    expect(onClose).toHaveBeenCalled();
  });

  it('stays open and says so when the pack does not register the node', async () => {
    mocks.build.mockResolvedValue(null);
    await act(async () => result(PICKER.type)!.click());
    expect(nodes()).toHaveLength(0);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelector('.add-node-error')?.textContent).toContain(PICKER.type);
  });

  it('adds only the second choice when it is tapped while a pack still loads', async () => {
    let finish!: (built: NewNodeState) => void;
    mocks.build.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await act(async () => result(PICKER.type)!.click());
    await act(async () => result('Known')!.click());
    await act(async () => finish(state));
    expect(nodes().map((node) => node.type)).toEqual(['Known']);
  });

  it('adds nothing when the menu is closed while the pack loads', async () => {
    let finish!: (value: NewNodeState) => void;
    mocks.build.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    await act(async () => result(PICKER.type)!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label^="Close"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => finish(state));
    expect(nodes()).toHaveLength(0);
  });

  it("adds ComfyUI's own note without loading any pack", async () => {
    await act(async () => result('Note')!.click());
    expect(mocks.build).not.toHaveBeenCalled();
    expect(nodes()[0]).toMatchObject({ type: 'Note', widgets_values: [''], color: '#432' });
  });
});
