import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { isWorkflowModified } from '@/hooks/useWorkflow/signature';
import { queueAndGetPromptRequest } from './helpers/queueAndGetEmbeddedWorkflow';

const nodeTypes = {
  Preview3DAdvanced: {
    input: { required: { viewport_state: ['LOAD_3D', {}], width: ['INT', { default: 1024 }], height: ['INT', { default: 1024 }] } },
    input_order: { required: ['viewport_state', 'width', 'height'] },
    output: [],
    output_node: true,
  },
} as unknown as NodeTypes;

const workflow = {
  last_node_id: 1,
  last_link_id: 0,
  links: [],
  nodes: [{ id: 1, type: 'Preview3DAdvanced', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['', 1024, 1024] }],
} as unknown as Workflow;

beforeEach(() => {
  useWorkflowStore.setState({ workflow: structuredClone(workflow), originalWorkflow: structuredClone(workflow), nodeTypes });
});
afterEach(() => vi.unstubAllGlobals());

describe('queueing a 3D viewport node', () => {
  it('sends the camera and records it without marking the workflow edited', async () => {
    const first = await queueAndGetPromptRequest();
    expect(first.prompt).toMatchObject({ 1: { inputs: { viewport_state: { camera_info: { fov: 35 }, model_3d_info: [] } } } });
    // Stock serializes the workflow before the widget writes the camera.
    const embedded = (request: typeof first) => (request.extra_data!.extra_pnginfo as { workflow: Workflow }).workflow.nodes[0].properties;
    expect(embedded(first)['Camera Config']).toBeUndefined();

    const { workflow: live, originalWorkflow } = useWorkflowStore.getState();
    expect(live!.nodes[0].properties['Camera Config']).toMatchObject({ state: { fov: 35 } });
    expect(isWorkflowModified(live, originalWorkflow)).toBe(false);

    const second = await queueAndGetPromptRequest();
    expect(embedded(second)['Camera Config']).toMatchObject({ state: { fov: 35 } });
  });
});
