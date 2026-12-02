import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { buildWorkflowPromptInputs } from '../workflowInputs';
import { makeLocationPointer } from '@/utils/mobileLayout';

// Core CurveEditor: stock's graphToPrompt sends a `curve` widget's value as
// { __type__: 'CURVE', __value__: <curve> } (utils/executionUtil.ts).
const curve = { points: [[0, 0], [0.5, 0.7], [1, 1]], interpolation: 'monotone_cubic' };
const curveEditor = { name: 'CurveEditor', display_name: 'Curve Editor', description: '', python_module: 'comfy_extras.nodes_curve', category: 'utils', output_name: ['CURVE'], output: ['CURVE'],
  input: { required: { curve: ['CURVE', { default: { points: [[0, 0], [1, 1]], interpolation: 'monotone_cubic' }, socketless: true }] }, optional: { histogram: ['HISTOGRAM', {}] } } } as unknown as NodeTypeDefinition;
const node = (values: unknown[]): WorkflowNode => ({
  id: 1, itemKey: makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null }), type: 'CurveEditor', inputs: [{ name: 'histogram', type: 'HISTOGRAM', link: null }],
  outputs: [], widgets_values: values, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {},
});
const workflow = (n: WorkflowNode): Workflow => ({ nodes: [n], links: [], groups: [], last_node_id: 1, last_link_id: 0, config: {}, extra: {}, version: 0.4 });

describe('CURVE prompt values', () => {
  it('sends a curve wrapped with its type marker, as stock does', () => {
    const n = node([curve]);
    expect(buildWorkflowPromptInputs(workflow(n), { CurveEditor: curveEditor }, n, n.type, new Set([1]), null))
      .toEqual({ curve: { __type__: 'CURVE', __value__: curve } });
  });

  it('wraps the default a node without a saved curve starts with', () => {
    const n = node([]);
    expect(buildWorkflowPromptInputs(workflow(n), { CurveEditor: curveEditor }, n, n.type, new Set([1]), null))
      .toEqual({ curve: { __type__: 'CURVE', __value__: { points: [[0, 0], [1, 1]], interpolation: 'monotone_cubic' } } });
  });
});
