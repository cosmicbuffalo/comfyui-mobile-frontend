import { describe, it, expect } from 'vitest';
import type { NodeTypeDefinition, NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildDefaultWidgetValues, buildWorkflowPromptInputs, getActiveNodeInputDefinitions } from '@/utils/workflowInputs';
import { getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { fillWidgetValueGap } from '@/utils/widgetValueGap';

// Stock adds value-control widgets after any FLOAT (useFloatWidget: one,
// default 'fixed') or COMBO (useComboWidget: the mode plus control_filter_list)
// that declares control_after_generate. Both are saved in widgets_values.
const typeDef = {
  name: 'Source', output: [],
  input: { required: {
    strength: ['FLOAT', { default: 0.5, min: 0, max: 1, step: 0.01, control_after_generate: true }],
    style: [['a', 'b', 'c'], { control_after_generate: true }],
    kind: ['COMBO', { options: ['x', 'y'], control_after_generate: 'increment' }],
    steps: ['INT', { default: 20, min: 1, max: 100 }],
  } },
  input_order: { required: ['strength', 'style', 'kind', 'steps'] },
} as unknown as NodeTypeDefinition;
const types = { Source: typeDef } as unknown as NodeTypes;
const saved = [0.25, 'fixed', 'b', 'randomize', '', 'y', 'increment', '', 30];
const node = (widgets_values: unknown[]): WorkflowNode => ({
  id: 1, type: 'Source', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values,
} as unknown as WorkflowNode);

describe('value-control slots after FLOAT and COMBO inputs', () => {
  it('builds a fresh node with the control slots stock saves', () => {
    expect(buildDefaultWidgetValues(typeDef)).toEqual([0.5, 'fixed', 'a', 'randomize', '', 'x', 'increment', '', 20]);
  });

  it('reads every widget from its own slot on load', () => {
    const indexes = Object.fromEntries(getActiveNodeInputDefinitions(typeDef, node(saved)).map((d) => [d.name, d.widgetIndex]));
    expect(indexes).toEqual({ strength: 0, style: 2, kind: 5, steps: 8 });
    const widgets = Object.fromEntries(getWidgetDefinitions(types, node(saved)).map((d) => [d.name, d.value]));
    expect(widgets).toMatchObject({ strength: 0.25, steps: 30 });
  });

  it('sends the saved values, not the control slots, in the prompt', () => {
    const n = node(saved);
    const workflow = { nodes: [n], links: [], groups: [], config: {}, version: 0.4, last_node_id: 1, last_link_id: 0 } as unknown as Workflow;
    expect(buildWorkflowPromptInputs(workflow, types, n, 'Source', new Set([1]), null)).toEqual({ strength: 0.25, style: 'b', kind: 'y', steps: 30 });
  });

  it('fills a short array with the control defaults before a later write', () => {
    const filled = fillWidgetValueGap(node([0.25]), 8, { workflow: { nodes: [], links: [] } as never, nodeTypes: types });
    expect(filled.widgets_values).toEqual([0.25, 'fixed', 'a', 'randomize', '', 'x', 'increment', '']);
  });
});
