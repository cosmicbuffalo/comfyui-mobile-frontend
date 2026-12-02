import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { CustomComboControl } from '../CustomComboControl';

// Mirrors the mock the other pack-control tests use (packControlHarness.tsx):
// WidgetControl's own behaviour (debounce, react-select, modals) is exercised by its own tests. This test is about
// CustomComboControl using the shared control — not re-testing WidgetControl.
vi.mock('@/components/InputControls/WidgetControl', () => ({
  WidgetControl: ({ name, type, value, onChange, disabled }: { name: string; type: string; value: unknown; onChange: (v: unknown) => void; disabled: boolean }) =>
    <label>{name}<input aria-label={name} data-type={type} value={String(value)} disabled={disabled} onChange={e => onChange(type === 'INT' ? Number(e.target.value) : e.target.value)} /></label>,
}));

const key = makeLocationPointer({ type: 'node', nodeId: 7, subgraphId: null });
let host: HTMLDivElement;
let root: Root;
const current = () => useWorkflowStore.getState().workflow!.nodes[0];
function Harness({ disabled = false }: { disabled?: boolean }) {
  const node = useWorkflowStore(s => s.workflow!.nodes[0]);
  return <CustomComboControl node={node} disabled={disabled} />;
}
const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const type = async (label: string, value: string) => act(async () => {
  const el = input(label);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

function makeNode(widgets_values: unknown[]): WorkflowNode {
  return { id: 7, itemKey: key, type: 'CustomCombo', pos: [0, 0], size: [240, 200], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values };
}

beforeEach(() => {
  useWorkflowStore.setState({
    workflow: { nodes: [makeNode(['a', 0, 'a', 'b', ''])], links: [], groups: [], config: {}, version: 0.4, last_node_id: 7, last_link_id: 0 } as Workflow,
    nodeTypes: {},
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkflowStore.setState({ workflow: null, nodeTypes: null });
});

it('renders Choice, Index and each option through the shared WidgetControl, not a raw select/input', async () => {
  await act(async () => root.render(<Harness />));
  expect(host.querySelector('select')).toBeNull();
  expect(input('Choice')).not.toBeNull();
  expect(input('Choice').getAttribute('data-type')).toBe('COMBO');
  expect(input('Index').getAttribute('data-type')).toBe('INT');
  expect(input('Option 1').getAttribute('data-type')).toBe('STRING');
  expect(input('Option 1').value).toBe('a');
  expect(input('Option 2').value).toBe('b');
  expect(input('Option 3').value).toBe('');
});

it('picking a Choice option updates the index and keeps the empty tail row', async () => {
  await act(async () => root.render(<Harness />));
  await type('Choice', 'b');
  expect(current().widgets_values).toEqual(['b', 1, 'a', 'b', '']);
});

it('editing Index to a filled row re-selects its option', async () => {
  await act(async () => root.render(<Harness />));
  await type('Index', '1');
  expect(current().widgets_values).toEqual(['b', 1, 'a', 'b', '']);
});

it('typing into the trailing empty option opens a new empty tail row', async () => {
  await act(async () => root.render(<Harness />));
  await type('Option 3', 'c');
  expect(current().widgets_values).toEqual(['a', 0, 'a', 'b', 'c', '']);
});

it('emptying the penultimate option drops the stale tail row', async () => {
  await act(async () => root.render(<Harness disabled={false} />));
  await type('Option 2', '');
  // 'b' emptied leaves ['a', ''] with '' as both the new penultimate and the
  // tail — the adapter drops the now-redundant trailing empty row.
  expect(current().widgets_values).toEqual(['a', 0, 'a', '']);
});

it('disables every row on a bypassed node', async () => {
  await act(async () => root.render(<Harness disabled />));
  expect(input('Choice').disabled).toBe(true);
  expect(input('Index').disabled).toBe(true);
  expect(input('Option 1').disabled).toBe(true);
});
