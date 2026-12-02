import { describe, it, expect } from 'vitest';
import type { NodeTypeDefinition, WorkflowNode } from '@/api/types';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs';
import { getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { fillWidgetValueGap } from '@/utils/widgetValueGap';

const typeDef = {
  input: { required: { seed: ['INT', {}], steps: ['INT', { default: 20 }] } },
  input_order: { required: ['seed', 'steps'] },
} as unknown as NodeTypeDefinition;

const node = (type: string, widgets_values: unknown[]): WorkflowNode => ({
  id: 1, type, pos: [0, 0], size: [100, 100], flags: {}, order: 0, mode: 0,
  inputs: [], outputs: [], properties: {}, widgets_values,
} as unknown as WorkflowNode);

describe('widgets_values that end at a seed', () => {
  it('keeps the control_after_generate slot stock creates before the next widget', () => {
    const defs = getActiveNodeInputDefinitions(typeDef, node('Source', [5]));
    expect(defs.find((d) => d.name === 'steps')?.widgetIndex).toBe(2);
    const widgets = getWidgetDefinitions({ Source: typeDef } as never, node('Source', [5]));
    expect(widgets.find((d) => d.name === 'steps')?.widgetIndex).toBe(2);
  });

  it('writes an edit of the next widget after the control slot', () => {
    const source = node('Source', [5]);
    const index = getActiveNodeInputDefinitions(typeDef, source).find((d) => d.name === 'steps')?.widgetIndex ?? -1;
    const filled = fillWidgetValueGap(source, index, { workflow: { nodes: [source], links: [] } as never, nodeTypes: { Source: typeDef } as never });
    const values = [...(filled.widgets_values as unknown[])];
    values[index] = 30;
    expect(values).toEqual([5, 'randomize', 30]);
  });

  it('reserves no slot for a node type that strips the control', () => {
    const defs = getActiveNodeInputDefinitions(typeDef, node('RandomSeedNoise', [5]));
    expect(defs.find((d) => d.name === 'steps')?.widgetIndex).toBe(1);
  });

  it('still reads a present slot as the next widget when it holds a number', () => {
    const defs = getActiveNodeInputDefinitions(typeDef, node('Source', [5, 30]));
    expect(defs.find((d) => d.name === 'steps')?.widgetIndex).toBe(1);
  });
});
