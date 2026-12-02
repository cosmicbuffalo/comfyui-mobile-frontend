import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { migrateProxyWidgets } from '@/utils/migrateProxyWidgets';

const SG = 'primitive-bypass';

function makeNode(id: number, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [], outputs: [], properties: {}, widgets_values: [], ...extra,
  } as WorkflowNode;
}

// A legacy placeholder promoting a PrimitiveNode that feeds two inner widgets.
function fixture(hostValues: unknown[][], primitive: Partial<WorkflowNode> = {}) {
  const definition = {
    id: SG, name: 'Bypass', groups: [], outputs: [], inputs: [],
    nodes: [
      makeNode(5, 'PrimitiveNode', {
        title: 'size', outputs: [{ name: 'INT', type: 'INT', links: [1, 2]}],
        widgets_values: [1024, 'fixed'], ...primitive,
      }),
      makeNode(6, 'Consumer', { inputs: [{ name: 'width', type: 'INT', link: 1, widget: { name: 'width' } }], widgets_values: [512] }),
      makeNode(7, 'Consumer', { inputs: [{ name: 'height', type: 'INT', link: 2, widget: { name: 'height' } }], widgets_values: [512] }),
    ],
    links: [
      { id: 1, origin_id: 5, origin_slot: 0, target_id: 6, target_slot: 0, type: 'INT' },
      { id: 2, origin_id: 5, origin_slot: 0, target_id: 7, target_slot: 0, type: 'INT' },
    ],
  } as unknown as WorkflowSubgraphDefinition;
  const hosts = hostValues.map((values, index) => makeNode(100 + index, SG, {
    properties: { proxyWidgets: [['5', 'value']] }, widgets_values: values,
  }));
  return {
    nodes: hosts, links: [], groups: [], config: {}, version: 0.4, last_node_id: 101, last_link_id: 2,
    definitions: { subgraphs: [definition] },
  } as unknown as Workflow;
}

describe('migrateProxyWidgets — an entry naming a PrimitiveNode', () => {
  it('becomes a boundary input named after the primitive, wired to every target', () => {
    const { workflow } = migrateProxyWidgets(fixture([[]]));
    const definition = workflow.definitions!.subgraphs![0];
    expect(definition.inputs).toHaveLength(1);
    expect(definition.inputs![0]).toMatchObject({ name: 'size', type: 'INT' });
    const boundaryLinks = definition.links!.filter((link) => link.origin_id === -10);
    expect(boundaryLinks.map((link) => [link.origin_slot, link.target_id, link.target_slot]))
      .toEqual([[0, 6, 0], [0, 7, 0]]);
    expect(definition.links!.some((link) => link.origin_id === 5)).toBe(false);
    expect(definition.inputs![0].linkIds).toEqual(boundaryLinks.map((link) => link.id));
    for (const id of [6, 7]) {
      const inner = definition.nodes.find((node) => node.id === id)!;
      expect(boundaryLinks.map((link) => link.id)).toContain(inner.inputs[0].link);
    }
    const primitive = definition.nodes.find((node) => node.id === 5)!;
    expect(primitive.outputs[0].links).toEqual([]);
    expect(primitive.properties).toMatchObject({ proxyBypassedToSubgraphInput: 'size' });

    const host = workflow.nodes[0];
    expect(host.properties?.proxyWidgets).toBeUndefined();
    // No host value: the primitive's own value seeds the new input.
    expect(host.widgets_values).toEqual([1024]);
    expect(workflow.last_link_id).toBeGreaterThanOrEqual(Math.max(...boundaryLinks.map((link) => link.id)));
  });

  it('keeps the host value, and later instances find the input through the marker', () => {
    const { workflow } = migrateProxyWidgets(fixture([[768], [640]]));
    expect(workflow.definitions!.subgraphs![0].inputs).toHaveLength(1);
    expect(workflow.nodes.map((node) => node.widgets_values)).toEqual([[768], [640]]);
    expect(workflow.nodes.every((node) => node.properties?.proxyWidgets === undefined)).toBe(true);
  });

  it('names an untitled primitive after its class title, and a type-titled one after the widget', () => {
    const untitled = migrateProxyWidgets(fixture([[]], { title: undefined })).workflow;
    expect(untitled.definitions!.subgraphs![0].inputs![0].name).toBe('Primitive');
    const typeTitled = migrateProxyWidgets(fixture([[]], { title: 'PrimitiveNode' })).workflow;
    expect(typeTitled.definitions!.subgraphs![0].inputs![0].name).toBe('value');
  });

  it('quarantines the entry with its value when the targets cannot take the primitive type', () => {
    const input = fixture([[768]], { outputs: [{ name: 'STRING', type: 'STRING', links: [1, 2] }] });
    const { workflow, report } = migrateProxyWidgets(input);
    expect(report.quarantined).toBe(1);
    expect(workflow.nodes[0].properties?.proxyWidgets).toBeUndefined();
    expect(workflow.nodes[0].properties?.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['5', 'value'], reason: 'primitiveBypassFailed', hostValue: 768, attemptedAtVersion: 1 },
    ]);
    expect(workflow.definitions!.subgraphs![0].inputs).toEqual([]);
  });
});
