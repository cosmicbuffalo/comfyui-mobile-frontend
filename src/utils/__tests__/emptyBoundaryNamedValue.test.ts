import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { restoreWidgetValues, writeNamedWidgetValues } from '../restoreWidgetValues';

const nodeTypes = {
  Size: {
    name: 'Size', display_name: 'Size', category: 'test', description: '', output_node: true,
    input: { required: { width: ['INT', {}], height: ['INT', {}] } },
    input_order: { required: ['width', 'height'] }, output: [], output_name: [],
  },
} as unknown as NodeTypes;

/** `seed` has an entry and a value left over, and is linked to nothing inside. */
const workflow = (innerType = 'Size', seedLinked = false): Workflow => {
  const names = ['seed', 'width', 'height'];
  const links = [
    ...(seedLinked ? [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 2, target_slot: 0, type: 'INT' }] : []),
    { id: 2, origin_id: -10, origin_slot: 1, target_id: 1, target_slot: 0, type: 'INT' },
    { id: 3, origin_id: -10, origin_slot: 2, target_id: 1, target_slot: 1, type: 'INT' },
  ];
  const inner = (id: number, type: string, inputs: [string, number][]) => ({
    id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
    inputs: inputs.map(([name, link]) => ({ name, type: 'INT', link, widget: { name } })), widgets_values: [1, 2],
  });
  return {
    nodes: [{
      id: 50, type: 'sg', pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, outputs: [],
      inputs: names.map((name) => ({ name, type: 'INT', link: null, ...(name === 'seed' ? {} : { widget: { name } }) })),
      widgets_values: [5, 128, 160], widgets_values_named: { seed: 5, width: 128, height: 160 },
    }],
    links: [], groups: [], config: {}, version: 0.4, last_node_id: 60, last_link_id: 10,
    definitions: { subgraphs: [{
      id: 'sg', name: 'Sub', outputs: [],
      inputs: names.map((name) => ({ id: name, name, type: 'INT', linkIds: links.filter((l) => l.origin_slot === names.indexOf(name)).map((l) => l.id) })),
      nodes: [
        inner(1, 'Size', [['width', 2], ['height', 3]]),
        ...(seedLinked ? [inner(2, innerType, [['seed', 1]])] : []),
      ],
      links,
    }] },
  } as unknown as Workflow;
};

describe('a named value for a subgraph input linked to nothing', () => {
  it('is skipped, and the rest are placed by name', () => {
    const prompt = buildPromptFromWorkflow(workflow(), nodeTypes) as Record<string, { inputs: unknown }>;
    expect(prompt['50:1'].inputs).toEqual({ width: 128, height: 160 });
    const host = writeNamedWidgetValues(restoreWidgetValues(workflow(), nodeTypes), nodeTypes).nodes[0];
    expect(host.widgets_values).toEqual([128, 160]);
    expect((host as { widgets_values_named?: unknown }).widgets_values_named).toEqual({ width: 128, height: 160 });
  });

  it('still leaves the array alone when the input feeds a missing node', () => {
    expect(restoreWidgetValues(workflow('Uninstalled', true), nodeTypes).nodes[0].widgets_values).toEqual([5, 128, 160]);
  });
});
