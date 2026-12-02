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
import { makeLocationPointer } from '@/utils/mobileLayout';
import { kjPreviewNodeKey, updateKjPreview } from '@/utils/kjPreview';

let host: HTMLDivElement; let root: Root;
const key = makeLocationPointer({ type: 'node', nodeId: 5, subgraphId: null });
const frame = (step: number) => ({ step, mime: 'image/jpeg', src: `data:image/jpeg;base64,step${step}` });
function Harness() { const node = useWorkflowStore(s => s.workflow!.nodes[0]); return <NodeCard node={node} />; }
const shown = () => host.querySelector('.kj-step-preview img')?.getAttribute('src');
const label = () => host.querySelector('.kj-step-label')?.textContent;
const scrub = (index: number) => {
  const input = host.querySelector<HTMLInputElement>('.kj-step-scrubber')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(index));
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
beforeEach(() => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  // Shaped like a stock-saved node: the pack's preview DOM widget doesn't serialize.
  const node: WorkflowNode = { id: 5, itemKey: key, type: 'ModelPreviewOverrideKJ', pos: [0, 0], size: [360, 480], flags: {}, order: 0, mode: 0, inputs: [{ name: 'model', type: 'MODEL', link: null }], outputs: [{ name: 'MODEL', type: 'MODEL', links: [] }], properties: { kjPovPanelH: 140 }, widgets_values: [512, 85, true, 1, 12, 'none'] };
  const workflow = { nodes: [node], links: [], groups: [], config: {}, version: 0.4, last_node_id: 5, last_link_id: 0 } as Workflow;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes: { ModelPreviewOverrideKJ: { input: { required: { model: ['MODEL'], max_resolution: ['INT', { default: 512 }], jpeg_quality: ['INT', { default: 85 }], suppress_default_preview: ['BOOLEAN', { default: true }], preview_frames: ['INT', { default: 1 }], preview_fps: ['INT', { default: 12 }] }, optional: { tiny_vae: [['none']] } }, output: ['MODEL'], output_node: false, name: 'ModelPreviewOverrideKJ', display_name: 'Model Preview Override', description: '', python_module: '', category: 'test' } } as unknown as NodeTypes,
    collapsedItems: {}, hiddenItems: {}, connectionHighlightModes: {}, nodeOutputs: {}, nodeComparerOutputs: {}, nodeKjPreviews: { [key]: { sample: 1, total: 4, frames: [frame(0), frame(1), frame(2)] } }, nodeTextOutputs: {}, latentPreviews: {}, isExecuting: false, executingPromptId: null, currentWorkflowKey: null });
  useWorkflowErrorsStore.setState({ error: null, nodeErrors: {}, errorsDismissed: false }); useQueueStore.setState({ running: [], pending: [], completing: [] }); useBookmarksStore.setState({ bookmarkedItems: [] }); useWorkflowSelectionStore.setState({ selectionMode: false, selectedKeys: [] });
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('follows the newest step live, holds a scrubbed step as samples arrive, and never edits the node', async () => {
  const before = JSON.stringify(useWorkflowStore.getState().workflow);
  await act(async () => root.render(<Harness />));
  expect(shown()).toContain('step2');
  expect(label()).toBe('Step 2 / 4');
  await act(async () => scrub(0));
  expect(shown()).toContain('step0');
  const push = (step: number) => useWorkflowStore.setState(s => ({ nodeKjPreviews: { [key]: { ...s.nodeKjPreviews[key], frames: [...s.nodeKjPreviews[key].frames, frame(step)] } } }));
  await act(async () => push(3));
  expect(label()).toBe('Step 0 / 4');
  const live = host.querySelector<HTMLButtonElement>('.kj-step-live')!;
  expect(live.getAttribute('aria-pressed')).toBe('false');
  await act(async () => live.click());
  expect(shown()).toContain('step3');
  await act(async () => push(4));
  expect(label()).toBe('Step 4 / 4');
  expect(JSON.stringify(useWorkflowStore.getState().workflow)).toBe(before);
});

it('starts a new sample from its first step when the pack resets the schedule', async () => {
  await act(async () => root.render(<Harness />));
  await act(async () => scrub(1));
  const next = updateKjPreview(useWorkflowStore.getState().nodeKjPreviews[key], { step: 0, total: 2, sigmas: [1, 0], image: 'bmV3' })!;
  await act(async () => useWorkflowStore.setState({ nodeKjPreviews: { [key]: next } }));
  expect(label()).toBe('Step 0 / 2');
  expect(host.querySelector<HTMLInputElement>('.kj-step-scrubber')!.disabled).toBe(true);
});

it('shows nothing for other node types or before any step arrives', async () => {
  useWorkflowStore.setState({ nodeKjPreviews: {} });
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('.kj-step-preview')).toBeNull();
});

it('maps the pack display path through subgraph placeholders to the interior node', () => {
  const inner = { id: 3, type: 'ModelPreviewOverrideKJ' } as WorkflowNode;
  const workflow = { nodes: [{ id: 12, type: 'sub-def' }], definitions: { subgraphs: [{ id: 'sub-def', nodes: [inner, { id: 4, type: 'KSampler' }] }] } } as unknown as Workflow;
  expect(kjPreviewNodeKey(workflow, '12:3')).toBe('root/subgraph:sub-def/node:3');
  expect(kjPreviewNodeKey(workflow, '12:4')).toBeNull();
  expect(kjPreviewNodeKey(workflow, '99:3')).toBeNull();
});
