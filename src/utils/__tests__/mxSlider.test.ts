import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { buildWorkflowPromptInputs } from '../workflowInputs';
import { mxSliderEdit, readMxSlider } from '../mxSlider';

const slider = (properties: Record<string, unknown>, widgets: unknown[] = [20, 20, 0]): WorkflowNode => ({
  id: 1, type: 'mxSlider', pos: [0, 0], size: [210, 30], flags: {}, order: 0, mode: 0, inputs: [],
  outputs: [{ name: '', type: 'INT', links: null }], properties, widgets_values: widgets,
});

const type = {
  input: { required: {
    Xi: ['INT', { default: 20 }], Xf: ['FLOAT', { default: 20 }], isfloatX: ['INT', { default: 0, min: 0, max: 1 }],
  } },
  input_order: { required: ['Xi', 'Xf', 'isfloatX'] },
  output: ['*'], output_name: ['X'], name: 'mxSlider', display_name: 'Slider', description: '', python_module: '', category: 'utils/mxToolkit',
} as unknown as NodeTypeDefinition;

describe('mxSlider', () => {
  it('reads properties the way onPropertyChanged settles them', () => {
    expect(readMxSlider(slider({ value: 3.14159, min: 0, max: 10, step: 0, decimals: 7 }))).toEqual({
      value: 3.1416, min: 0, max: 10, step: 1, decimals: 4, snap: true,
    });
  });

  it('places an edited value like a drag: snapped to the step, inside the range', () => {
    const node = slider({ value: 1, min: 0, max: 2, step: 0.25, decimals: 2, snap: true });
    expect(mxSliderEdit(node, 1.4)).toEqual({ value: 1.5, widgets: { 0: 1, 1: 1.5, 2: 1 } });
    expect(mxSliderEdit(node, 9).value).toBe(2);
  });

  it('queues the value from properties, as desktop rewrites the widgets on load', () => {
    const node = slider({ value: 0.75, min: 0, max: 1, step: 0.05, decimals: 2 }, [20, 20, 0]);
    const workflow = { last_node_id: 1, last_link_id: 0, nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as Workflow;
    expect(buildWorkflowPromptInputs(workflow, { mxSlider: type }, node, 'mxSlider', new Set([1]), null)).toEqual({ Xi: 0, Xf: 0.75, isfloatX: 1 });
  });
});
