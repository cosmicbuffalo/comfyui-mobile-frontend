import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { getWidgetDefinitions, resolveSubgraphPlaceholderWidgetDefs } from '../widgetDefinitions';
import { rebuildDynamicComboNode } from '../workflowInputs';
import { readGroupRows } from '../workflowInputs/dynamicGroups';

const group: [string, Record<string, unknown>] = ['COMFY_DYNAMICGROUP_V3', {
  min: 0, max: 2, template: { required: { weight: ['FLOAT', { default: 1 }] } },
}];
const type = { input: { required: { rows: group, tail: ['INT', { default: 9 }] } }, output: [], name: 'Grouped', display_name: 'Grouped', description: '', python_module: '', category: 'test' } as NodeTypeDefinition;
const node = (values: unknown[]): WorkflowNode => ({
  id: 1, type: 'Grouped', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
  properties: {}, inputs: [], outputs: [], widgets_values: values,
});
const workflow = (n: WorkflowNode): Workflow => ({ nodes: [n], links: [], groups: [], config: {}, version: 1, last_node_id: 1, last_link_id: 0 });
const inputs = (wf: Workflow, types: NodeTypes, key = '1') =>
  (buildPromptFromWorkflow(wf, types)[key] as { inputs: Record<string, unknown> }).inputs;

describe('persisted DynamicGroup layout', () => {
  it('preserves saved rows above max and the tail through edit, reorder, removal and JSON round trips', () => {
    const n = node([3, 0.1, 0.2, 0.3, 99]);
    const types = { Grouped: type };
    const rows = readGroupRows(n, 'rows', 0, group[1]);
    expect(rows).toEqual([{ weight: 0.1 }, { weight: 0.2 }, { weight: 0.3 }]);
    expect(inputs(workflow(n), types)).toEqual({ 'rows.0.weight': 0.1, 'rows.1.weight': 0.2, 'rows.2.weight': 0.3, tail: 99 });
    expect(getWidgetDefinitions(types, n).map(w => [w.type, w.widgetIndex])).toEqual([['DYNAMIC_GROUP', 0], ['INT', 4]]);
    const moved = rebuildDynamicComboNode(n, type, 'rows', group, 0, { rows: [rows[2], rows[0], { weight: 0.4 }], order: [2, 0, 1] })!;
    expect(moved.node.widgets_values).toEqual([3, 0.3, 0.1, 0.4, 99]);
    expect(rebuildDynamicComboNode(n, type, 'rows', group, 0, { rows: [...rows, rows[0]], order: [0, 1, 2, -1] })).toBeNull();
    const removed = rebuildDynamicComboNode(moved.node, type, 'rows', group, 0, { rows: [rows[2], rows[0]], order: [0, 1] })!;
    expect(removed.node.widgets_values).toEqual([2, 0.3, 0.1, 99]);
    expect(inputs(JSON.parse(JSON.stringify(workflow(removed.node))), types)).toEqual({ 'rows.0.weight': 0.3, 'rows.1.weight': 0.1, tail: 99 });
  });

  it('rejects an implausible saved count instead of allocating unbounded rows', () => {
    expect(() => buildPromptFromWorkflow(workflow(node([1_000_000_000, 99])), { Grouped: type }))
      .toThrow('Invalid saved row count');
  });

  it('retains named auxiliary values when reordering saved rows', () => {
    const namedGroup: typeof group = [group[0], { ...group[1], template: { required: { seed: ['INT', { control_after_generate: true }] } } }];
    const namedType = { ...type, input: { required: { rows: namedGroup, tail: ['INT', {}] } } } as NodeTypeDefinition;
    const n = { ...node([]), widgets_values: {
      rows: 3, 'rows.0.seed': 11, 'rows.0.seed.0': 'fixed',
      'rows.1.seed': 22, 'rows.1.seed.0': 'increment',
      'rows.2.seed': 33, 'rows.2.seed.0': 'decrement', tail: 99,
    } };
    const rows = readGroupRows(n, 'rows', 0, namedGroup[1]);
    const moved = rebuildDynamicComboNode(n, namedType, 'rows', namedGroup, 0, { rows: [rows[2], rows[0]], order: [2, 0] })!;
    expect(moved.node.widgets_values).toEqual({ rows: 2, 'rows.0.seed': 33, 'rows.0.seed.0': 'decrement',
      'rows.1.seed': 11, 'rows.1.seed.0': 'fixed', tail: 99 });
    expect(inputs(workflow(moved.node), { Grouped: namedType })).toEqual({ 'rows.0.seed': 33, 'rows.1.seed': 11, tail: 99 });
  });

  it('preserves an over-limit group nested in a DynamicCombo when switching away and back', () => {
    const combo = ['COMFY_DYNAMICCOMBO_V3', { options: [
      { key: 'on', inputs: { required: { rows: group } } }, { key: 'off', inputs: { required: {} } },
    ] }] as [string, Record<string, unknown>];
    const nested = { ...type, input: { required: { mode: combo, tail: ['INT', { default: 9 }] } } } as NodeTypeDefinition;
    const n = node(['on', 3, 0.1, 0.2, 0.3, 99]);
    expect(inputs(workflow(n), { Grouped: nested })).toMatchObject({ 'mode.rows.2.weight': 0.3, tail: 99 });
    expect(getWidgetDefinitions({ Grouped: nested }, n).find(w => w.name === 'tail')?.widgetIndex).toBe(5);
    const off = rebuildDynamicComboNode(n, nested, 'mode', combo, 0, 'off')!;
    expect(off.node.widgets_values).toEqual(['off', 99]);
    const on = rebuildDynamicComboNode(off.node, nested, 'mode', combo, 0, 'on')!;
    // Stock puts back what the option held when it was switched away.
    expect(on.node.widgets_values).toEqual(['on', 3, 0.1, 0.2, 0.3, 99]);
  });

  it('keeps auxiliary seed controls with their rows and skips socket-only fields', () => {
    const seededGroup: typeof group = [group[0], { ...group[1], template: { required: {
      seed: ['INT', { default: 0, control_after_generate: true }], image: ['IMAGE', {}], weight: ['FLOAT', { default: 1 }],
    } } }];
    const seeded = { ...type, input: { required: { rows: seededGroup, tail: ['INT', {}] } } } as NodeTypeDefinition;
    const n = node([3, 11, 'fixed', 0.1, 22, 'increment', 0.2, 33, 'decrement', 0.3, 99]);
    const rows = readGroupRows(n, 'rows', 0, seededGroup[1]);
    expect(rows.map(row => [row.seed, row.weight])).toEqual([[11, 0.1], [22, 0.2], [33, 0.3]]);
    expect(inputs(workflow(n), { Grouped: seeded })).toMatchObject({ 'rows.2.seed': 33, 'rows.2.weight': 0.3, tail: 99 });
    expect(getWidgetDefinitions({ Grouped: seeded }, n).find(w => w.name === 'tail')?.widgetIndex).toBe(10);
    const moved = rebuildDynamicComboNode(n, seeded, 'rows', seededGroup, 0, { rows: [rows[2], rows[0]], order: [2, 0] })!;
    expect(moved.node.widgets_values).toEqual([2, 33, 'decrement', 0.3, 11, 'fixed', 0.1, 99]);
    const added = rebuildDynamicComboNode({ ...moved.node, widgets_values: [1, 33, 'decrement', 0.3, 99] }, seeded, 'rows', seededGroup, 0,
      { rows: [rows[2], { seed: 44, weight: 0.4 }], order: [0, -1] })!;
    expect(added.node.widgets_values).toEqual([2, 33, 'decrement', 0.3, 44, 'randomize', 0.4, 99]);
  });

  it('resolves a promoted over-limit row without losing the later widget on save and reopen', () => {
    const inner = node([3, 0.1, 0.2, 0.3, 99]);
    inner.inputs = [{ name: 'rows.2.weight', type: 'FLOAT', link: 1, widget: { name: 'rows.2.weight' } }];
    const host = { ...node([0.8]), id: 10, type: 'sg', inputs: [{ name: 'weight', type: 'FLOAT', link: null, widget: { name: 'weight' } }] };
    const wf: Workflow = { ...workflow(host), definitions: { subgraphs: [{ id: 'sg', name: 'Group', nodes: [inner], outputs: [],
      inputs: [{ name: 'weight', type: 'FLOAT', linkIds: [1] }],
      links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'FLOAT' }],
    }] } };
    const types = { Grouped: type };
    expect(resolveSubgraphPlaceholderWidgetDefs(host, wf, types)[0]?.value).toBe(0.8);
    expect(inputs(JSON.parse(JSON.stringify(wf)), types, '10:1')).toEqual({ 'rows.0.weight': 0.1, 'rows.1.weight': 0.2, 'rows.2.weight': 0.8, tail: 99 });
  });
});
