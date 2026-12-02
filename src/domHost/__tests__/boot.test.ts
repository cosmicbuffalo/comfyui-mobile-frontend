import { afterEach, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useDomHostStore } from '../store';

vi.mock('../controller', () => ({ startDomHost: () => { throw new Error('no host'); } }));

afterEach(() => useDomHostStore.setState({ hostState: 'idle' }));

it('loads the host for a workflow with custom nodes and falls back when it fails', async () => {
  const { installDomHostBoot } = await import('../boot');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const nodeTypes = { Custom: { name: 'Custom', python_module: 'custom_nodes.Pack', input: { required: {} }, output: [] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow: { nodes: [], links: [], groups: [], config: {}, version: 0.4, last_node_id: 0, last_link_id: 0 } as unknown as Workflow, nodeTypes });
  installDomHostBoot();
  expect(useDomHostStore.getState().hostState).toBe('idle');
  useWorkflowStore.setState({ workflow: { nodes: [{ id: 1, type: 'Custom', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [] }], links: [], groups: [], config: {}, version: 0.4, last_node_id: 1, last_link_id: 0 } as unknown as Workflow });
  expect(useDomHostStore.getState().hostState).toBe('started');
  await vi.waitFor(() => expect(useDomHostStore.getState().hostState).toBe('failed'));
});
