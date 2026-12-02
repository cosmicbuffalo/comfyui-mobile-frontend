import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowInput, WorkflowOutput } from '@/api/types';
import { NodeCardConnections } from '../Connections';
import { MAX_REMEMBERED_WORKFLOWS, useConnectionOverflowStore } from '@/hooks/useConnectionOverflow';
import { useConnectionSectionFoldsStore } from '@/hooks/useConnectionSectionFolds';

let connectionButtonsVisible = true;
let collapsedItems: Record<string, boolean> = {};
let nodeTypes: object | null = null;
const WORKFLOW_KEY = 'workflow-a';

vi.mock('@/components/WorkflowPanel/NodeCard/Connections/ConnectionButton', () => ({
  ConnectionButton: ({ direction, slotIndex }: { direction: string; slotIndex: number }) => (
    <div data-testid={`connection-${direction}-${slotIndex}`} />
  ),
}));

vi.mock('@/hooks/useWorkflow', () => ({
  useWorkflowStore: (selector: (state: object) => unknown) =>
    selector({ connectionButtonsVisible, nodeTypes, collapsedItems, workflow: null, scopeStack: [{ type: 'root' }], currentWorkflowKey: WORKFLOW_KEY }),
}));

// A node with many slots: five inputs, nine outputs, three of them wired.
const inputs: WorkflowInput[] = [
  { name: 'fl2va_model', type: 'MODEL', link: 1 },
  { name: 'ref2va_model', type: 'MODEL', link: null },
  { name: 'external_width_override', type: 'INT', link: null },
  { name: 'external_height_override', type: 'INT', link: null },
  { name: 'external_prompt', type: 'STRING', link: 2 },
];
const outputs: WorkflowOutput[] = [
  'guide', 'duration', 'positive_prompt', 'width', 'height', 'model',
  'fl2va_requested', 'inpaint_requested', 'frame_rate',
].map((name, index) => ({ name, type: 'INT', links: index === 0 || index === 8 ? [10 + index] : [] }));

const KEY = 'node-key';

describe('NodeCardConnections overflow', () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = () =>
    act(async () => {
      root.render(
        <NodeCardConnections
          nodeId={2730}
          nodeHierarchicalKey={KEY}
          nodeType="ExampleNode"
          inputs={inputs}
          outputs={outputs}
          allInputs={inputs}
          allOutputs={outputs}
        />,
      );
    });
  const shown = () =>
    [...container.querySelectorAll<HTMLElement>('[data-testid^="connection-"]')].map(
      (el) => el.dataset.testid,
    );
  const more = () => container.querySelector<HTMLButtonElement>('[data-connection-overflow="more"]');
  const fewer = () => container.querySelector<HTMLButtonElement>('[data-connection-overflow="fewer"]');

  beforeEach(() => {
    connectionButtonsVisible = true;
    collapsedItems = {};
    nodeTypes = null;
    useConnectionSectionFoldsStore.setState({ collapsedItemKeys: [] });
    useConnectionOverflowStore.setState({ expandedByWorkflow: {}, revealedByItemKey: {} });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('shows the first two slots per side and folds the rest into one summary row', async () => {
    await render();

    expect(shown()).toEqual([
      'connection-input-0', 'connection-input-1', 'connection-output-0', 'connection-output-1',
    ]);
    // 3 inputs + 7 outputs folded; external_prompt and frame_rate are wired.
    expect(more()?.textContent).toBe('10 more connections3 in · 7 out · 2 linked');
    expect(fewer()).toBeNull();
  });

  it('expands to every slot, remembers it per node, and folds back with Show fewer', async () => {
    await render();
    await act(async () => more()!.click());

    expect(shown()).toHaveLength(14);
    expect(more()).toBeNull();
    expect(useConnectionOverflowStore.getState().expandedByWorkflow).toEqual({ [WORKFLOW_KEY]: [KEY] });

    await act(async () => fewer()!.click());
    expect(shown()).toHaveLength(4);
    expect(useConnectionOverflowStore.getState().expandedByWorkflow).toEqual({});
  });

  it('remembers Show all per workflow, for only the most recent workflows', async () => {
    const store = useConnectionOverflowStore.getState();
    store.setExpanded('workflow-b', KEY, true);
    await render();
    // The same node key in another workflow stays folded.
    expect(shown()).toHaveLength(4);

    for (let i = 0; i < MAX_REMEMBERED_WORKFLOWS + 5; i += 1) {
      useConnectionOverflowStore.getState().setExpanded(`w${i}`, KEY, true);
    }
    const remembered = Object.keys(useConnectionOverflowStore.getState().expandedByWorkflow);
    expect(remembered).toHaveLength(MAX_REMEMBERED_WORKFLOWS);
    expect(remembered.at(-1)).toBe(`w${MAX_REMEMBERED_WORKFLOWS + 4}`);
    expect(remembered).not.toContain('workflow-b');
  });

  it('draws a revealed slot in slot order and takes it out of the count', async () => {
    await render();
    await act(async () => useConnectionOverflowStore.getState().reveal(KEY, 'output', 8));

    expect(shown()).toEqual([
      'connection-input-0', 'connection-input-1',
      'connection-output-0', 'connection-output-1', 'connection-output-8',
    ]);
    expect(more()?.textContent).toBe('9 more connections3 in · 6 out · 1 linked');
  });

  it('drops revealed rows when the section or the card folds', async () => {
    await render();
    await act(async () => useConnectionOverflowStore.getState().reveal(KEY, 'output', 8));

    await act(async () => useConnectionSectionFoldsStore.getState().toggleCollapsed(KEY));
    expect(useConnectionOverflowStore.getState().revealedByItemKey[KEY]).toBeUndefined();

    await act(async () => useConnectionSectionFoldsStore.getState().toggleCollapsed(KEY));
    await act(async () => useConnectionOverflowStore.getState().reveal(KEY, 'input', 4));
    collapsedItems = { [KEY]: true };
    await render();
    expect(useConnectionOverflowStore.getState().revealedByItemKey[KEY]).toBeUndefined();
  });

  it('uses the singular for one folded slot and shows no row when nothing folds', async () => {
    const three = outputs.slice(0, 3);
    await act(async () => {
      root.render(
        <NodeCardConnections
          nodeId={1} nodeHierarchicalKey="small" nodeType="X"
          inputs={inputs.slice(0, 2)} outputs={three}
          allInputs={inputs.slice(0, 2)} allOutputs={three}
        />,
      );
    });
    expect(more()?.textContent).toBe('1 more connection1 out');

    await act(async () => {
      root.render(
        <NodeCardConnections
          nodeId={1} nodeHierarchicalKey="small" nodeType="X"
          inputs={inputs.slice(0, 2)} outputs={three.slice(0, 2)}
          allInputs={inputs.slice(0, 2)} allOutputs={three.slice(0, 2)}
        />,
      );
    });
    expect(more()).toBeNull();
    expect(fewer()).toBeNull();
  });

  it('never folds a required input that nothing feeds', async () => {
    nodeTypes = {
      ExampleNode: { input: { required: { external_height_override: ['INT', {}], external_prompt: ['STRING', {}] } } },
    };
    await render();

    // external_height_override is required and unwired, so it stays drawn;
    // external_prompt is required but wired, so it may fold.
    expect(shown()).toEqual([
      'connection-input-0', 'connection-input-1', 'connection-input-3',
      'connection-output-0', 'connection-output-1',
    ]);
    expect(more()?.textContent).toBe('9 more connections2 in · 7 out · 2 linked');
  });

  it('keeps the hidden-connections line unchanged when connection buttons are hidden', async () => {
    connectionButtonsVisible = false;
    await render();

    expect(container.textContent).toBe('14 hidden connections');
    expect(more()).toBeNull();
  });
});
