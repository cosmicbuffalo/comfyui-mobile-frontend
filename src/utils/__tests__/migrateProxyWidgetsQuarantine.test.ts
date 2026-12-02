import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { migrateProxyWidgets } from '@/utils/migrateProxyWidgets';
import { createEmptyMobileLayout } from '@/utils/mobileLayout';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';

// Stock's flushProxyWidgetMigration: every legacy entry is handled on its own;
// what cannot be resolved goes to `properties.proxyWidgetErrorQuarantine` with
// a reason code and the value it held, and `proxyWidgets` is deleted.

const SG = 'quarantine-sg';

function node(id: number, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [], outputs: [], properties: {}, widgets_values: [], ...extra,
  } as WorkflowNode;
}

const NODE_TYPES = {
  Consumer: {
    input: { required: { steps: ['INT', { default: 20 }], cfg: ['FLOAT', { default: 8 }], seed: ['INT', { default: 0 }] } },
    input_order: { required: ['steps', 'cfg', 'seed'] },
    output: ['LATENT'], output_name: ['LATENT'], name: 'Consumer', display_name: 'Consumer',
    description: '', python_module: '', category: 'test',
  },
} as unknown as NodeTypes;

/**
 * Boundary input `steps` promotes the consumer's steps; the consumer's cfg and
 * seed have no boundary input, and only `steps` has a saved slot.
 */
function fixture(proxyWidgets: unknown, widgetsValues: unknown[], hostProperties: Record<string, unknown> = {}): Workflow {
  const definition = {
    id: SG, name: 'Quarantine', groups: [], outputs: [],
    inputs: [{ id: 'in-steps', name: 'steps', type: 'INT', linkIds: [1] }],
    nodes: [
      node(5, 'Consumer', {
        inputs: [{ name: 'steps', type: 'INT', link: 1, widget: { name: 'steps' } }],
        outputs: [{ name: 'LATENT', type: 'LATENT', links: [] }],
        widgets_values: [20, 8, 0, 'randomize'],
      }),
    ],
    links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 5, target_slot: 0, type: 'INT' }],
  } as unknown as WorkflowSubgraphDefinition;
  return {
    nodes: [node(100, SG, {
      inputs: [{ name: 'steps', type: 'INT', link: null, widget: { name: 'steps' } }],
      properties: { proxyWidgets, ...hostProperties }, widgets_values: widgetsValues,
    })],
    links: [], groups: [], config: {}, version: 0.4, last_node_id: 100, last_link_id: 1,
    definitions: { subgraphs: [definition] },
  } as unknown as Workflow;
}

const host = (workflow: Workflow) => workflow.nodes[0];
const boundary = (workflow: Workflow) => workflow.definitions!.subgraphs![0];

describe('migrateProxyWidgets — entries that cannot be resolved', () => {
  it('quarantines a missing node with its value and still migrates the rest', () => {
    const { workflow, report } = migrateProxyWidgets(fixture([['5', 'steps'], ['9', 'steps']], [30, 40]), NODE_TYPES);
    expect(host(workflow).properties.proxyWidgets).toBeUndefined();
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['9', 'steps'], reason: 'missingSourceNode', hostValue: 40, attemptedAtVersion: 1 },
    ]);
    expect(host(workflow).widgets_values).toEqual([30]);
    expect(report).toMatchObject({ linked: 1, quarantined: 1, skipped: 0 });
  });

  it('quarantines a `-1` entry and gives its value to the input of that name', () => {
    const { workflow } = migrateProxyWidgets(fixture([['5', 'cfg'], ['-1', 'steps']], [4.5, 33]), NODE_TYPES);
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['-1', 'steps'], reason: 'missingSourceNode', hostValue: 33, attemptedAtVersion: 1 },
    ]);
    // cfg had no slot saved, but its node definition gives it one, as stock's
    // configure does; it becomes a boundary input after steps.
    expect(boundary(workflow).inputs!.map((input) => input.name)).toEqual(['steps', 'cfg']);
    expect(boundary(workflow).nodes[0].inputs.map((input) => input.name)).toEqual(['steps', 'cfg']);
    expect(host(workflow).widgets_values).toEqual([33, 4.5]);
  });

  it('records no hostValue for an entry past the end of widgets_values', () => {
    const { workflow } = migrateProxyWidgets(fixture([['5', 'steps'], ['9', 'cfg']], [30]), NODE_TYPES);
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['9', 'cfg'], reason: 'missingSourceNode', attemptedAtVersion: 1 },
    ]);
  });

  it('quarantines a value control, which has no input slot', () => {
    const { workflow } = migrateProxyWidgets(
      fixture([['5', 'steps'], ['5', 'control_after_generate']], [30, 'fixed']), NODE_TYPES,
    );
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['5', 'control_after_generate'], reason: 'missingSubgraphInput', hostValue: 'fixed', attemptedAtVersion: 1 },
    ]);
  });

  it('quarantines a widget the node does not have', () => {
    const { workflow } = migrateProxyWidgets(fixture([['5', 'nonexistent']], [1]), NODE_TYPES);
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['5', 'nonexistent'], reason: 'missingSourceWidget', hostValue: 1, attemptedAtVersion: 1 },
    ]);
  });

  it('quarantines every entry naming a node whose type is not installed', () => {
    const input = fixture([['5', 'steps']], [30]);
    boundary(input).nodes[0].type = 'NotInstalled';
    const { workflow } = migrateProxyWidgets(input, NODE_TYPES);
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['5', 'steps'], reason: 'missingSourceWidget', hostValue: 30, attemptedAtVersion: 1 },
    ]);
  });

  it('merges into an existing quarantine, skipping an entry it already holds', () => {
    const existing = { originalEntry: ['9', 'steps'], reason: 'missingSourceNode', hostValue: 1, attemptedAtVersion: 1 };
    const { workflow } = migrateProxyWidgets(
      fixture([['9', 'steps'], ['8', 'cfg', '3']], [40, 50], { proxyWidgetErrorQuarantine: [existing] }), NODE_TYPES,
    );
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toEqual([
      existing,
      { originalEntry: ['8', 'cfg', '3'], reason: 'missingSourceNode', hostValue: 50, attemptedAtVersion: 1 },
    ]);
  });

  it('strips a legacy `<id>: ` prefix from a widget name that does not resolve as written', () => {
    const { workflow, report } = migrateProxyWidgets(fixture([['5', '12: steps']], [30]), NODE_TYPES);
    expect(report.linked).toBe(1);
    expect(host(workflow).properties.proxyWidgets).toBeUndefined();
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toBeUndefined();
    expect(host(workflow).widgets_values).toEqual([30]);
  });

  it('leaves a list stock cannot parse alone', () => {
    const input = fixture([[5, 'steps']], [30]);
    const { workflow } = migrateProxyWidgets(input, NODE_TYPES);
    expect(host(workflow).properties.proxyWidgets).toEqual([[5, 'steps']]);
    expect(host(workflow).properties.proxyWidgetErrorQuarantine).toBeUndefined();
  });

  it('without node types, keeps the legacy list when an undecidable entry holds a value', () => {
    const { workflow, report } = migrateProxyWidgets(fixture([['5', 'steps'], ['5', 'cfg']], [30, 4.5]));
    expect(report.skipped).toBe(1);
    expect(host(workflow).properties.proxyWidgets).toEqual([['5', 'steps'], ['5', 'cfg']]);
  });
});

/**
 * Stock's SubgraphNode._applyPromotedWidgetValues on a file without a legacy
 * list: values positional over the widget-backed boundary inputs, a
 * quarantined `-1` hostValue winning for its input name.
 */
function stockReadPromoted(workflow: Workflow): Record<string, unknown> {
  const definition = workflow.definitions!.subgraphs![0];
  const placeholder = workflow.nodes[0];
  const quarantine = (placeholder.properties.proxyWidgetErrorQuarantine ?? []) as Array<{ originalEntry: string[]; hostValue?: unknown }>;
  const byName = new Map([...quarantine].reverse()
    .filter((entry) => entry.originalEntry[0] === '-1' && entry.hostValue !== undefined)
    .map((entry) => [entry.originalEntry[1], entry.hostValue]));
  const values = (placeholder.widgets_values ?? []) as unknown[];
  const read: Record<string, unknown> = {};
  let index = 0;
  (definition.inputs ?? []).forEach((input, slot) => {
    const link = definition.links.find((candidate) => candidate.origin_id === -10 && candidate.origin_slot === slot);
    const target = definition.nodes.find((candidate) => candidate.id === link?.target_id)?.inputs[link!.target_slot];
    if (!target?.widget) return;
    read[input.name!] = byName.has(input.name!) ? byName.get(input.name!) : values[index];
    index += 1;
  });
  return read;
}

describe('a mobile load and save keeps what a desktop load shows', () => {
  it('reads back on desktop as the legacy file does', () => {
    useWorkflowStore.setState({
      workflow: null, originalWorkflow: null, nodeTypes: null, hiddenItems: {}, collapsedItems: {},
      mobileLayout: createEmptyMobileLayout(), itemKeyByPointer: {}, pointerByHierarchicalKey: {},
      scopeStack: [{ type: 'root' }], currentWorkflowKey: null, sessions: [], activeSessionId: null,
      parkedSessions: {}, promptToSession: {}, isLoadingBySession: {},
    });
    useWorkflowStore.getState().setNodeTypes(NODE_TYPES);
    useWorkflowStore.getState().loadWorkflow(
      fixture([['5', 'cfg'], ['-1', 'steps'], ['9', 'seed']], [4.5, 33, 7]), 'legacy.json', { fresh: true },
    );
    const saved = getWorkflowForPersistence(useWorkflowStore.getState().workflow!)!;
    expect(saved.nodes[0].properties.proxyWidgets).toBeUndefined();
    // The desktop load of the legacy file: steps rescued by name from the
    // quarantine, cfg migrated into an input of its own, the missing node's
    // value kept only in the quarantine.
    expect(stockReadPromoted(saved)).toEqual({ steps: 33, cfg: 4.5 });
    expect(saved.nodes[0].properties.proxyWidgetErrorQuarantine).toEqual([
      { originalEntry: ['-1', 'steps'], reason: 'missingSourceNode', hostValue: 33, attemptedAtVersion: 1 },
      { originalEntry: ['9', 'seed'], reason: 'missingSourceNode', hostValue: 7, attemptedAtVersion: 1 },
    ]);
  });
});
