import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { NodeCard } from '@/components/WorkflowPanel/NodeCard';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';

const key = (nodeId: number) => makeLocationPointer({ type: 'node', nodeId, subgraphId: null });

it('uses the wired number bounds and step when editing a PrimitiveNode card', async () => {
  const base = { pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {} } as const;
  const nodes = [
    { ...base, id: 1, itemKey: key(1), type: 'PrimitiveNode', inputs: [], outputs: [{ name: 'INT', type: 'INT', links: [1] }], widgets_values: [16, 'fixed'] },
    { ...base, id: 2, itemKey: key(2), type: 'Target', inputs: [{ name: 'amount', type: 'INT', link: 1, widget: { name: 'amount' } }], outputs: [], widgets_values: [16] },
  ] as unknown as WorkflowNode[];
  const workflow: Workflow = { nodes, links: [[1, 1, 0, 2, 0, 'INT']], groups: [], config: {}, version: 0.4, last_node_id: 2, last_link_id: 1 };
  const nodeTypes = { Target: { input: { required: { amount: ['INT', { min: 10, max: 22, step: 3 }] } }, output: [] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow, nodeTypes, scopeStack: [{ type: 'root' }] });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  function Harness() {
    return <NodeCard node={useWorkflowStore(s => s.workflow!.nodes[0])} />;
  }
  try {
    await act(async () => root.render(<Harness />));
    const input = host.querySelector<HTMLInputElement>('.number-input-field-INT')!;
    expect(input.value).toBe('16');
    const stepper = host.querySelector('.number-stepper-container-INT')!;
    await act(async () => stepper.querySelector<HTMLButtonElement>('button[aria-label="Increase value"]')!.click());
    expect(input.value).toBe('19');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '100');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    expect(input.value).toBe('22');
    expect(useWorkflowStore.getState().workflow!.nodes.map(n => (n.widgets_values as unknown[])[0])).toEqual([22, 22]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
