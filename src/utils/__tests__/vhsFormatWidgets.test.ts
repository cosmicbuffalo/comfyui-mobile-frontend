import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { buildWorkflowPromptInputs, rebuildDynamicComboNode } from '../workflowInputs';
import { getInputWidgetDefinitions, getWidgetDefinitions } from '../widgetDefinitions';

// The shape VHS_VideoCombine publishes: each format's extra widgets ride on
// the `format` combo's `formats` option.
const videoCombine: NodeTypeDefinition = {
  input: {
    required: {
      images: ['IMAGE'],
      frame_rate: ['FLOAT', { default: 8 }],
      format: [['image/gif', 'video/h264-mp4', 'video/ProRes'], {
        formats: {
          'video/h264-mp4': [
            ['pix_fmt', ['yuv420p', 'yuv420p10le']],
            ['crf', 'INT', { default: 19, min: 0, max: 100 }],
            ['save_metadata', 'BOOLEAN', { default: true }],
          ],
          'video/ProRes': [['profile', ['lt', 'standard', 'hq'], { default: 'hq' }]],
        },
      }],
    },
  },
  input_order: { required: ['images', 'frame_rate', 'format'], optional: [] },
  output: ['VHS_FILENAMES'],
  output_name: ['Filenames'],
  name: 'VHS_VideoCombine',
  display_name: 'Video Combine',
  description: '',
  python_module: '',
  category: '',
} as unknown as NodeTypeDefinition;

function combineNode(widgets_values: Record<string, unknown>): WorkflowNode {
  return {
    id: 1, type: 'VHS_VideoCombine', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [
      { name: 'images', type: 'IMAGE', link: null },
      { name: 'crf', type: 'INT', link: null, widget: { name: 'crf' } },
    ],
    outputs: [], properties: {}, widgets_values,
  };
}

function promptFor(node: WorkflowNode) {
  const workflow = { last_node_id: 1, last_link_id: 0, nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
  return buildWorkflowPromptInputs(workflow, { VHS_VideoCombine: videoCombine }, node, node.type, new Set([1]), null);
}

describe('VHS_VideoCombine format widgets', () => {
  it('queues the saved values of the selected format', () => {
    const inputs = promptFor(combineNode({ frame_rate: 24, format: 'video/h264-mp4', pix_fmt: 'yuv420p10le', crf: 23, save_metadata: false }));
    expect(inputs).toMatchObject({ frame_rate: 24, format: 'video/h264-mp4', pix_fmt: 'yuv420p10le', crf: 23, save_metadata: false });
  });

  it('falls back to each widget default the way VHS builds it, including a combo first entry', () => {
    const inputs = promptFor(combineNode({ frame_rate: 8, format: 'video/h264-mp4' }));
    expect(inputs).toMatchObject({ pix_fmt: 'yuv420p', crf: 19, save_metadata: true });
  });

  it('sends nothing extra for a format without widgets', () => {
    const inputs = promptFor(combineNode({ frame_rate: 8, format: 'image/gif', crf: 23 }));
    expect(inputs).not.toHaveProperty('crf');
  });

  it('shows the selected format widgets right after format', () => {
    const node = combineNode({ frame_rate: 8, format: 'video/h264-mp4', crf: 23 });
    const types = { VHS_VideoCombine: videoCombine };
    expect(getInputWidgetDefinitions(types, node).map((def) => [def.name, def.value])).toEqual([
      ['format', 'video/h264-mp4'], ['pix_fmt', 'yuv420p'],
    ]);
    expect(getWidgetDefinitions(types, node).map((def) => [def.name, def.value])).toEqual([
      ['frame_rate', 8], ['crf', 23], ['save_metadata', true],
    ]);
  });

  it('switching format drops the old format values and sockets so the new ones start at their defaults', () => {
    const node = combineNode({ frame_rate: 8, format: 'video/h264-mp4', crf: 23, pix_fmt: 'yuv420p10le' });
    node.inputs[1].link = 7;
    const formatDef = videoCombine.input!.required!.format as [unknown[], Record<string, unknown>];
    const rebuilt = rebuildDynamicComboNode(node, videoCombine, 'format', formatDef, -1, 'video/ProRes')!;
    expect(rebuilt.node.widgets_values).toEqual({ frame_rate: 8, format: 'video/ProRes' });
    expect(rebuilt.node.inputs.map((input) => input.name)).toEqual(['images']);
    expect(rebuilt.removedLinkIds).toEqual([7]);
    expect(promptFor(rebuilt.node)).toMatchObject({ format: 'video/ProRes', profile: 'hq' });
  });
});
