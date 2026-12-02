import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { NodeCard } from '@/components/WorkflowPanel/NodeCard';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { useQueueStore } from '@/hooks/useQueue';
import { useBookmarksStore } from '@/hooks/useBookmarks';
import { useWorkflowSelectionStore } from '@/hooks/useWorkflowSelection';
import { useDomHostStore, type DomHostEntry } from '@/domHost/store';
import { makeLocationPointer } from '@/utils/mobileLayout';

// The panel itself is the extension host's; this is about what the card adds.
vi.mock('@/components/DesktopPanels/DesktopPanelSlot', () => ({ DesktopPanelSlot: () => null }));

const TYPE = 'Image Comparer [Test Pack]';
const KEY = makeLocationPointer({ type: 'node', nodeId: 7, subgraphId: null });
let host: HTMLDivElement; let root: Root;
const image = (name: string) => ({ filename: name, subfolder: '', type: 'temp' });
function Harness() { const node = useWorkflowStore(s => s.workflow!.nodes[0]); return <NodeCard node={node} onImageClick={vi.fn()} />; }

beforeEach(() => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  const node: WorkflowNode = { id: 7, itemKey: KEY, type: TYPE, pos: [0, 0], size: [420, 360], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['{}'] };
  const workflow = { nodes: [node], links: [], groups: [], config: {}, version: 0.4, last_node_id: 7, last_link_id: 0 } as Workflow;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes: { [TYPE]: { input: { required: { image_a: ['IMAGE'], image_b: ['IMAGE'], configuration: ['STRING', { widgetType: 'TEST_PACK_IMAGE_REVIEW' }] } }, output: [], output_node: true, name: TYPE, display_name: TYPE, description: '', python_module: 'custom_nodes.test_pack', category: 'test' } } as unknown as NodeTypes,
    collapsedItems: {}, hiddenItems: {}, connectionHighlightModes: {}, nodeOutputs: {}, nodeComparerOutputs: { '7': { a: [image('a1.png')], b: [image('b1.png')] } }, nodeTextOutputs: {}, latentPreviews: {}, isExecuting: false, executingPromptId: null, currentWorkflowKey: null });
  useWorkflowErrorsStore.setState({ error: null, nodeErrors: {}, errorsDismissed: false }); useQueueStore.setState({ running: [], pending: [], completing: [] }); useBookmarksStore.setState({ bookmarkedItems: [] }); useWorkflowSelectionStore.setState({ selectionMode: false, selectedKeys: [] });
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); useDomHostStore.setState({ entries: {} }); });

it('shows its own comparer for a comparer whose pack draws none', async () => {
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('.image-comparer')).not.toBeNull();
});

it('leaves the comparison to a comparer\'s desktop panel when it shows one', async () => {
  useDomHostStore.setState({ entries: { [KEY]: { itemKey: KEY, status: 'ready', hiddenWidgetNames: ['configuration'] } as unknown as DomHostEntry } });
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('.image-comparer')).toBeNull();
});
