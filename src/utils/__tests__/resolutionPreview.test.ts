import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { buildWorkflowPromptInputs } from '../workflowInputs';
import { getWidgetDefinitions, resolutionPreview } from '../widgetDefinitions';

const selector = {
  input: {
    required: {
      aspect_ratio: ['COMBO', { default: '1:1 (Square)', options: ['1:1 (Square)', '16:9 (Widescreen)'] }],
      megapixels: ['FLOAT', { default: 1, min: 0.1, max: 16, step: 0.1 }],
      multiple: ['INT', { default: 8, min: 8, max: 128, step: 4, advanced: true }],
    },
    optional: { preview: ['RESOLUTION_PREVIEW', { socketless: true, ratio_widget: 'aspect_ratio', megapixels_widget: 'megapixels', multiple_widget: 'multiple' }] },
  },
  input_order: { required: ['aspect_ratio', 'megapixels', 'multiple'], optional: ['preview'] },
  output: ['INT', 'INT'], output_name: ['width', 'height'], name: 'ResolutionSelector', display_name: 'Resolution Selector', description: '', python_module: 'comfy_extras.nodes_resolution', category: 'utils',
} as unknown as NodeTypeDefinition;

const node: WorkflowNode = {
  id: 1, type: 'ResolutionSelector', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {},
  widgets_values: ['16:9 (Widescreen)', 1.5, 64],
};

describe('ResolutionSelector preview', () => {
  it('computes the output size the way the node does', () => {
    expect(resolutionPreview('1:1 (Square)', 1, 8)).toEqual({ width: 1024, height: 1024 });
    expect(resolutionPreview('16:9 (Widescreen)', 1.5, 64)).toEqual({ width: 1664, height: 960 });
  });

  it('shows the size in place of an unsupported control and keeps it out of the prompt', () => {
    const preview = getWidgetDefinitions({ ResolutionSelector: selector }, node).find((def) => def.name === 'preview');
    expect(preview).toMatchObject({ type: 'RESOLUTION_PREVIEW', value: { width: 1664, height: 960 } });
    const workflow = { last_node_id: 1, last_link_id: 0, nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
    expect(buildWorkflowPromptInputs(workflow, { ResolutionSelector: selector }, node, node.type, new Set([1]), null))
      .toEqual({ aspect_ratio: '16:9 (Widescreen)', megapixels: 1.5, multiple: 64 });
  });
});
