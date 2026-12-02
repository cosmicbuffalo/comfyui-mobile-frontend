import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useSeedStore } from '@/hooks/useSeed';
import { useParameterSectionFoldsStore } from '@/hooks/useParameterSectionFolds';
import { buildWorkflowPromptInputs } from '@/utils/workflowInputs';
import { NodeCardParameters } from '../Parameters';

vi.mock('@/components/InputControls/WidgetControl', () => ({
  WidgetControl: ({ name, value, onChange, options }: { name: string; value: unknown; onChange: (value: unknown) => void; options?: string[] }) => options
    ? <select aria-label={name} value={String(value)} onChange={e => onChange(e.target.value)}>{options.map(v => <option key={v}>{v}</option>)}</select>
    : <input aria-label={name} value={String(value)} onChange={e => onChange(Number(e.target.value))} />,
}));
let root: Root, host: HTMLDivElement;
const types = Object.fromEntries(['Seed (rgthree)', 'KSampler'].map(name => [name, {
  name, input: { required: { seed: ['INT', { default: 0, min: 0, max: 1000 }] } }, input_order: { required: ['seed'] }, output: ['INT'],
}])) as unknown as NodeTypes;
function Harness() {
  const workflow = useWorkflowStore(s => s.workflow)!;
  const node = workflow.nodes[0];
  const update = (_id: number, values: Record<number, unknown>) => useWorkflowStore.getState().applyNodeEdit(node.itemKey!, values);
  return <NodeCardParameters node={node} isBypassed={false} isKSampler={node.type === 'KSampler'} workflowExists nodeTypesExists
    visibleInputWidgets={[]} visibleWidgets={[{ name: 'seed', type: 'INT', value: (node.widgets_values as unknown[])[0], widgetIndex: 0 }]}
    errorInputNames={new Set()} onUpdateNodeWidget={(i, v) => update(node.id, { [i]: v })} onUpdateNodeWidgets={v => update(node.id, v)}
    getWidgetIndexForInput={() => 0} findSeedWidgetIndex={() => 0}
    setSeedMode={(id, mode) => useSeedStore.getState().setSeedMode(id, mode, { workflow, nodeTypes: types, updateNodeWidgets: update })}
    isWidgetPinned={() => false} toggleWidgetPin={() => {}} showFastGroupConfig={false} setShowFastGroupConfig={() => {}} />;
}
beforeEach(() => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  useParameterSectionFoldsStore.setState({ collapsedItemKeys: [] });
  useSeedStore.setState({ seedModes: {}, seedLastValues: { 7: 23 } });
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks();
  useWorkflowStore.setState({ workflow: null, nodeTypes: null }); useSeedStore.setState({ seedModes: {}, seedLastValues: {} });
});
async function load(type: string, values: unknown[]) {
  const node: WorkflowNode = { id: 7, itemKey: 'root/node:7', type, pos: [0, 0], size: [300, 300], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: { retained: true }, widgets_values: values };
  useWorkflowStore.setState({ workflow: { nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as unknown as Workflow, nodeTypes: types, scopeStack: [] });
  await act(async () => root.render(<Harness />));
}
function assertSaved(values: unknown[], seed: number) {
  const workflow = JSON.parse(JSON.stringify(useWorkflowStore.getState().workflow!)) as Workflow;
  expect(workflow.nodes[0].widgets_values).toEqual(values);
  expect(workflow.nodes[0].properties).toEqual({ retained: true });
  expect(buildWorkflowPromptInputs(workflow, types, workflow.nodes[0], workflow.nodes[0].type, new Set([7]), null)).toEqual({ seed });
}
it('preserves rgthree action ordering, sentinels, last seed and stale positional slots', async () => {
  await load('Seed (rgthree)', [8, '', 'retained']);
  const click = async (label: string) => act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === label)!.click());
  await click('🎲 Randomize each time');
  assertSaved([-1, '', 'retained'], -1);
  await click('♻️ Use last queued seed (23)');
  assertSaved([23, '', 'retained'], 23);
  vi.spyOn(Math, 'random').mockReturnValue(0.25);
  await click('🎲 New fixed random');
  assertSaved([250, '', 'retained'], 250);
  expect(useSeedStore.getState().seedModes[7]).toBe('fixed');
});
it('edits KSampler seed and companion mode without sending the mode in the prompt', async () => {
  await load('KSampler', [8, 'fixed', 'retained']);
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>('[aria-label="seed"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '31');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    const select = host.querySelector<HTMLSelectElement>('[aria-label="Control mode"]')!;
    select.value = 'increment'; select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  assertSaved([31, 'increment', 'retained'], 31);
  expect(useSeedStore.getState().seedModes[7]).toBe('increment');
});
