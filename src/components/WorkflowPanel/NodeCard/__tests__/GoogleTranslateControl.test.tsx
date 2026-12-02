import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workflow, WorkflowNode, NodeTypes } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { buildWorkflowPromptInputs, getNodeWidgetIndexMap } from '@/utils/workflowInputs';
import { GoogleTranslateControl } from '../GoogleTranslateControl';

let root: Root;
let container: HTMLDivElement;
const types = { GoogleTranslateTextNode: {
  input: { required: { from_translate: [['auto', 'fr'], {}], to_translate: [['en', 'fr'], {}], manual_translate: ['BOOLEAN', {}], text: ['STRING', { multiline: true }] } },
  input_order: { required: ['from_translate', 'to_translate', 'manual_translate', 'text'] },
} } as unknown as NodeTypes;
const fixture = (): WorkflowNode => ({ id: 1, itemKey: makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null }), type: 'GoogleTranslateTextNode',
  pos: [0, 0], size: [300, 200], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: { label: 'Translate' },
  widgets_values: ['auto', 'en', true, 'Manual Trasnlate', 'bonjour'] });
let node: WorkflowNode;
beforeEach(() => {
  node = fixture();
  useWorkflowStore.setState({ nodeTypes: types, workflow: { id: 'neutral-workflow', last_node_id: 1, last_link_id: 0, nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as Workflow });
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const render = async (disabled = false) => act(async () => root.render(<GoogleTranslateControl node={node} disabled={disabled} />));
const click = async () => act(async () => container.querySelector('button')!.click());
it('uses only the local endpoint and round-trips the text slot without changing the button or properties', async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ translate_prompt: 'hello' }) }); vi.stubGlobal('fetch', fetcher);
  await render(); await click();
  expect(fetcher).toHaveBeenCalledWith('/alekpet/translate_manual', expect.objectContaining({ method: 'POST', body: JSON.stringify({ prompt: 'bonjour', srcTrans: 'auto', toTrans: 'en' }) }));
  const workflow = JSON.parse(JSON.stringify(useWorkflowStore.getState().workflow)) as Workflow;
  expect(workflow.nodes[0]).toEqual({ ...fixture(), widgets_values: ['auto', 'en', true, 'Manual Trasnlate', 'hello'] });
  expect(buildWorkflowPromptInputs(workflow, types, workflow.nodes[0], node.type, new Set([1]), getNodeWidgetIndexMap(workflow, workflow.nodes[0]))).toEqual({ from_translate: 'auto', to_translate: 'en', manual_translate: true, 'Manual Trasnlate': 'Manual Trasnlate', text: 'hello' });
});
it('requires manual mode and refuses linked inputs or bypassed nodes', async () => {
  vi.stubGlobal('fetch', vi.fn());
  node.widgets_values = ['auto', 'en', false, 'Manual Trasnlate', 'bonjour']; await render(); await click();
  expect(fetch).not.toHaveBeenCalled();
  node = fixture(); node.inputs = [{ name: 'text', type: 'STRING', link: 4 }]; await render(); await click(); expect(fetch).not.toHaveBeenCalled();
  node = fixture(); await render(true); await click(); expect(fetch).not.toHaveBeenCalled();
});
it('reports failure and leaves the saved text alone', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false })); await render(); await click();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Translation failed');
  expect(useWorkflowStore.getState().workflow?.nodes[0].widgets_values).toEqual(fixture().widgets_values);
});
it('does not overwrite text edited while a translation is pending', async () => {
  let finish!: (value: unknown) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => { finish = resolve; })));
  await render(); await click();
  useWorkflowStore.getState().applyNodeEdit(node.itemKey!, { 4: 'new text' });
  await act(async () => finish({ ok: true, json: async () => ({ translate_prompt: 'hello' }) }));
  expect((useWorkflowStore.getState().workflow?.nodes[0].widgets_values as unknown[] | undefined)?.[4]).toBe('new text');
});
