import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workflow, WorkflowNode, NodeTypeDefinition } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { buildWorkflowPromptInputs } from '@/utils/workflowInputs';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { LtxLoraControls } from '../LtxLoraControls';
import { NodeCardParameters } from '../Parameters';
import { useParameterSectionFoldsStore } from '@/hooks/useParameterSectionFolds';

vi.mock('@/components/InputControls/WidgetControl', () => ({ WidgetControl: ({ name, value, onChange, disabled, type, options }: { name: string; value: unknown; onChange: (v: unknown) => void; disabled: boolean; type: string; options?: unknown }) =>
  <label>{name}{type === 'COMBO' ? <select aria-label={name} value={String(value)} disabled={disabled} onChange={e => onChange(e.target.value)}>{(options as string[]).map(v => <option key={v}>{v}</option>)}</select> :
    <input aria-label={name} value={String(value)} disabled={disabled} onChange={e => onChange(Number(e.target.value))} />}</label> }));
const key = makeLocationPointer({ type: 'node', nodeId: 9, subgraphId: null });
const rows = [{ on: true, lora: 'example.safetensors', str: 0.8, v: 0.6, a: 1, t: 0.7 }];
const definition = { input: { required: { model: ['MODEL'], mode: [['normal', 'ltx', 'minimax']], stack_data: ['STRING', { default: '[]' }] }, hidden: { available_loras: [['example.safetensors', 'other.safetensors']] } }, output: ['MODEL'], name: 'LTX_lora_loader' } as unknown as NodeTypeDefinition;
let host: HTMLDivElement; let root: Root;
const current = () => useWorkflowStore.getState().workflow!.nodes[0];
const savedRows = () => JSON.parse(String((current().widgets_values as unknown[])[1]));
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent === text)!;
function Harness({ disabled = false }: { disabled?: boolean }) { const node = useWorkflowStore(s => s.workflow!.nodes[0]); return <LtxLoraControls node={node} disabled={disabled} />; }
async function change(label: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
}
beforeEach(() => {
  const node: WorkflowNode = { id: 9, itemKey: key, type: 'LTX_lora_loader', pos: [0, 0], size: [420, 240], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: { stack_data: JSON.stringify(rows), retained: true }, widgets_values: ['ltx', JSON.stringify(rows)] };
  useWorkflowStore.setState({ workflow: { nodes: [node], links: [], groups: [], config: {}, version: 0.4, last_node_id: 9, last_link_id: 0 } as Workflow, nodeTypes: { LTX_lora_loader: definition } });
  vi.stubGlobal('fetch', vi.fn());
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); useWorkflowStore.setState({ workflow: null, nodeTypes: null }); });
it('round-trips stock properties, widget JSON and prompt after strength and picker edits', async () => {
  await act(async () => root.render(<Harness />));
  await change('Strength', '1.256');
  await change('Selected LoRA', 'other.safetensors');
  expect(savedRows()).toEqual([{ ...rows[0], str: 1.26, lora: 'other.safetensors' }]);
  expect(current().properties).toEqual({ retained: true, stack_data: JSON.stringify(savedRows()) });
  const saved = JSON.parse(JSON.stringify(current()));
  expect(buildWorkflowPromptInputs(useWorkflowStore.getState().workflow!, { LTX_lora_loader: definition }, saved, saved.type, new Set([9]), null)).toEqual({ mode: 'ltx', stack_data: current().properties.stack_data });
  expect([...host.querySelector<HTMLSelectElement>('select')!.options].map(o => o.value)).toEqual(['None', 'example.safetensors', 'other.safetensors']);
  expect(fetch).not.toHaveBeenCalled();
});
it('adds, reorders, toggles and removes stock rows and caps at ten', async () => {
  await act(async () => root.render(<Harness />));
  await act(async () => button('Add Lora').click());
  expect(savedRows()[1]).toEqual({ on: true, lora: 'None', str: 1, v: 1, a: 1, t: 1 });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Move row 2 up"]')!.click());
  expect(savedRows()[1]).toEqual(rows[0]);
  await act(async () => button('Enabled').click());
  expect(savedRows()[0].on).toBe(false);
  await act(async () => button('Disabled').click());
  await act(async () => button('Remove').click());
  expect(savedRows()).toEqual(rows);
  for (let i = 0; i < 9; i++) await act(async () => button('Add Lora').click());
  expect(button('Add Lora').disabled).toBe(true);
});
it('shows only mode-specific multipliers and locks linked or bypassed stacks', async () => {
  await act(async () => root.render(<Harness />));
  expect(host.textContent).toContain('Video multiplier'); expect(host.textContent).toContain('Audio multiplier');
  expect(host.textContent).not.toContain('Text multiplier');
  await act(async () => { useWorkflowStore.setState(s => ({ workflow: { ...s.workflow!, nodes: [{ ...current(), widgets_values: ['minimax', JSON.stringify(rows)] }] } })); });
  expect(host.textContent).toContain('Text multiplier'); expect(host.textContent).not.toContain('Video multiplier');
  current().inputs = [{ name: 'stack_data', type: 'STRING', link: 1 }];
  await act(async () => root.render(<Harness />)); expect(button('Add Lora').disabled).toBe(true);
  current().inputs = [];
  await act(async () => root.render(<Harness disabled />)); expect(button('Add Lora').disabled).toBe(true);
});
it('preserves missing filenames and restores legacy row defaults without rewriting on mount', async () => {
  const legacy = JSON.stringify([{ on: true, lora: 'missing.safetensors', str: 0.5 }]);
  current().properties.stack_data = legacy;
  const before = JSON.stringify(current());
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('[role="status"]')?.textContent).toContain('missing.safetensors');
  expect(JSON.stringify(current())).toBe(before);
  await change('Video multiplier', '0.75');
  expect(savedRows()).toEqual([{ on: true, lora: 'missing.safetensors', str: 0.5, v: 0.75, a: 1, t: 1 }]);
});
it('uses no multipliers in normal mode and never falls back to a global LoRA catalog', async () => {
  current().widgets_values = ['normal', JSON.stringify(rows)];
  useWorkflowStore.setState({ nodeTypes: { LTX_lora_loader: { ...definition, input: { required: definition.input.required } }, LoraLoader: { ...definition, input: { required: { lora_name: [['unfiltered.safetensors']] } } } } });
  await act(async () => root.render(<Harness />));
  expect(host.textContent).not.toContain('multiplier');
  expect([...host.querySelector<HTMLSelectElement>('select')!.options].map(o => o.value)).toEqual(['None']);
  expect(fetch).not.toHaveBeenCalled();
});

it('renders rows in Parameters instead of the raw stack JSON', async () => {
  useParameterSectionFoldsStore.setState({ collapsedItemKeys: [] });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  await act(async () => root.render(<NodeCardParameters
    node={current()} isBypassed={false} isKSampler={false} workflowExists nodeTypesExists
    visibleInputWidgets={[{ widgetIndex: 0, name: 'mode', type: 'COMBO', value: 'ltx', inputIndex: -1, options: ['normal', 'ltx', 'minimax'] }]}
    visibleWidgets={[{ widgetIndex: 1, name: 'stack_data', type: 'STRING', value: JSON.stringify(rows), inputIndex: -1 }]}
    errorInputNames={new Set()} onUpdateNodeWidget={() => {}} onUpdateNodeWidgets={() => {}}
    getWidgetIndexForInput={() => null} findSeedWidgetIndex={() => null} setSeedMode={() => {}}
    isWidgetPinned={() => false} toggleWidgetPin={() => {}} showFastGroupConfig={false} setShowFastGroupConfig={() => {}}
  />));
  expect(host.querySelector('.ltx-lora-controls')).not.toBeNull();
  expect(host.textContent).not.toContain('stack_data');
  expect(host.querySelectorAll('[data-lora-row]')).toHaveLength(1);
});
