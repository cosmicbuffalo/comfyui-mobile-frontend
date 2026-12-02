import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { createNodeWorkflowSelector } from '../nodeWorkflowView';

function node(id: number, type = 'PrimitiveInt'): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 100], flags: {}, order: id,
    mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [id] };
}
function workflow(): Workflow {
  return { nodes: [node(1), node(2), node(3)], links: [], groups: [],
    last_node_id: 3, last_link_id: 0, version: 0.4, config: {} };
}
function edit(value: Workflow, id: number): Workflow {
  return { ...value, nodes: value.nodes.map((n) => n.id === id ? { ...n, widgets_values: [99] } : n) };
}

describe('node workflow render snapshots', () => {
  it('skips unrelated widget edits, then returns the complete latest graph for a relevant edit', () => {
    const select = createNodeWorkflowSelector(1);
    const original = workflow();
    const unrelated = edit(original, 2);
    expect(select({ workflow: original })).toBe(original);
    expect(select({ workflow: unrelated })).toBe(original);
    const own = edit(unrelated, 1);
    expect(select({ workflow: own })).toBe(own);
    expect(select({ workflow: own })?.nodes[1].widgets_values).toEqual([99]);
  });

  it('updates through an upstream reroute chain, including cycles', () => {
    const original = workflow();
    original.links = [[1, 1, 0, 2, 0, 'INT'], [2, 2, 0, 3, 0, 'INT'], [3, 3, 0, 2, 1, 'INT']];
    const select = createNodeWorkflowSelector(3);
    select({ workflow: original });
    const changed = edit(original, 1);
    expect(select({ workflow: changed })).toBe(changed);
  });

  it.each(['title', 'properties', 'inputs'] as const)('refreshes other cards for a changed %s', (field) => {
    const original = workflow();
    const select = createNodeWorkflowSelector(1);
    select({ workflow: original });
    const changes = { title: 'Renamed', properties: { label: 'renamed' }, inputs: [{ name: 'x', type: 'INT', link: null }] };
    const changed = { ...original, nodes: original.nodes.map((n) => n.id === 2 ? { ...n, [field]: changes[field] } : n) };
    expect(select({ workflow: changed })).toBe(changed);
  });

  it('refreshes on connection changes, node removal, metadata changes and undo', () => {
    let current = workflow();
    const original = current;
    const select = createNodeWorkflowSelector(1);
    select({ workflow: current });
    for (const change of [
      { links: [[1, 2, 0, 1, 0, 'INT']] as Workflow['links'] },
      { nodes: current.nodes.slice(0, 2) },
      { widget_idx_map: { '1': { amount: 0 } } },
    ]) {
      current = { ...current, ...change };
      expect(select({ workflow: current })).toBe(current);
    }
    expect(select({ workflow: original })).toBe(original);
    expect(select({ workflow: null })).toBeNull();
    expect(select({ workflow: original })).toBe(original);
  });

  // Deliberately different from before: a mode change (bypass, mute) used to
  // refresh every card. A card only shows the mode of nodes joined to it by a
  // link or a relay name, so only those cards refresh; see the relay suite below.
  it('refreshes a joined card, and only that one, for a changed mode', () => {
    const original = workflow();
    original.links = [[1, 2, 0, 1, 0, 'INT']];
    const joined = createNodeWorkflowSelector(1);
    const apart = createNodeWorkflowSelector(3);
    joined({ workflow: original });
    apart({ workflow: original });
    const changed = { ...original, nodes: original.nodes.map((n) => n.id === 2 ? { ...n, mode: 4 } : n) };
    expect(joined({ workflow: changed })).toBe(changed);
    expect(apart({ workflow: changed })).toBe(original);
  });

  it('keeps subgraph and promoted values globally reactive', () => {
    const original = workflow();
    original.definitions = { subgraphs: [{ id: 'subgraph', nodes: [], links: [] }] };
    const select = createNodeWorkflowSelector(1);
    select({ workflow: original });
    const changed = edit(original, 2);
    expect(select({ workflow: changed })).toBe(changed);
  });
});

describe('node workflow render snapshots through wireless relays', () => {
  const relay = (id: number, type: string, name: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
    ...node(id, type), widgets_values: [name], ...extra,
  });
  /** 1 -> Set(2,"a") ... Get(3,"a") -> 4, plus an unrelated pair 5 -> Set(6,"b") ... Get(7,"b") -> 8. */
  function relayed(): Workflow {
    return {
      nodes: [
        node(1), relay(2, 'SetNode', 'a'), relay(3, 'GetNode', 'a'), node(4),
        node(5), relay(6, 'SetNode', 'b'), relay(7, 'GetNode', 'b'), node(8),
      ],
      links: [[1, 1, 0, 2, 0, 'INT'], [2, 3, 0, 4, 0, 'INT'], [3, 5, 0, 6, 0, 'INT'], [4, 7, 0, 8, 0, 'INT']],
      groups: [], last_node_id: 8, last_link_id: 4, version: 0.4, config: {},
    };
  }
  const patch = (value: Workflow, id: number, change: Partial<WorkflowNode>): Workflow =>
    ({ ...value, nodes: value.nodes.map((n) => n.id === id ? { ...n, ...change } : n) });
  /** Selects as `cardId`, then reports whether `next` refreshed it. */
  const refreshes = (cardId: number, from: Workflow, next: Workflow) => {
    const select = createNodeWorkflowSelector(cardId);
    select({ workflow: from });
    return select({ workflow: next }) === next;
  };

  it('refreshes the reading card for a value edit upstream of the relay, but not an unrelated chain', () => {
    const original = relayed();
    expect(refreshes(4, original, edit(original, 1))).toBe(true);
    expect(refreshes(3, original, edit(original, 1))).toBe(true);
    expect(refreshes(4, original, edit(original, 5))).toBe(false);
    expect(refreshes(8, original, edit(original, 1))).toBe(false);
  });

  it('follows a chain of relays to its source', () => {
    // 5 -> Set(6,"b") ... Get(7,"b") -> Set(2,"a") ... Get(3,"a") -> 4
    const hop: Workflow = { ...relayed(), links: [[1, 7, 0, 2, 0, 'INT'], [2, 3, 0, 4, 0, 'INT'], [3, 5, 0, 6, 0, 'INT']] };
    expect(refreshes(4, hop, edit(hop, 5))).toBe(true);
    expect(refreshes(4, hop, edit(hop, 8))).toBe(false);
  });

  it.each([2, 3])('refreshes on renaming relay %i, which rewires the pair', (id) => {
    const original = relayed();
    expect(refreshes(4, original, patch(original, id, { widgets_values: ['b'] }))).toBe(true);
    // A relay rename is a structural change, so it refreshes cards beyond the pair too.
    expect(refreshes(8, original, patch(original, id, { widgets_values: ['b'] }))).toBe(true);
  });

  it('refreshes when a relay is added, removed or its source is rewired', () => {
    const original = relayed();
    expect(refreshes(4, original, { ...original, nodes: original.nodes.filter((n) => n.id !== 2) })).toBe(true);
    expect(refreshes(4, original, { ...original, nodes: [...original.nodes, relay(9, 'SetNode', 'a')] })).toBe(true);
    expect(refreshes(4, original, { ...original, links: [[1, 5, 0, 2, 0, 'INT'], ...original.links.slice(1)] })).toBe(true);
  });

  it.each([
    ['title', { title: 'Renamed' }],
    ['type', { type: 'OtherType' }],
    ['properties', { properties: { label: 'x' } }],
  ] as const)('refreshes for a %s change of the source', (_field, change) => {
    const original = relayed();
    expect(refreshes(4, original, patch(original, 1, change as Partial<WorkflowNode>))).toBe(true);
    expect(refreshes(4, original, patch(original, 2, change as Partial<WorkflowNode>))).toBe(true);
  });

  it.each([[4, 'bypass'], [2, 'mute']])('refreshes joined cards for mode %i (%s) of a relay or a source, not others', (mode) => {
    const original = relayed();
    for (const id of [1, 2, 3]) expect(refreshes(4, original, patch(original, id, { mode }))).toBe(true);
    expect(refreshes(1, original, patch(original, 4, { mode }))).toBe(true);
    expect(refreshes(8, original, patch(original, 1, { mode }))).toBe(false);
    expect(refreshes(4, original, patch(original, 5, { mode }))).toBe(false);
  });

  it('refreshes a node that toggles modes by group for any mode change, and no other card', () => {
    const original = relayed();
    original.nodes.push(node(9, 'Fast Groups Bypasser (rgthree)'));
    expect(refreshes(9, original, patch(original, 1, { mode: 4 }))).toBe(true);
    expect(refreshes(9, original, patch(original, 5, { mode: 2 }))).toBe(true);
    expect(refreshes(8, original, patch(original, 1, { mode: 4 }))).toBe(false);
  });

  it('keeps Use Everywhere broadcasts globally reactive: added, retargeted, removed', () => {
    const original = relayed();
    const withUe = { ...original, nodes: [...original.nodes, node(9, 'Anything Everywhere')] };
    expect(refreshes(8, original, withUe)).toBe(true);
    expect(refreshes(8, withUe, edit(withUe, 1))).toBe(true);
    expect(refreshes(8, withUe, patch(withUe, 9, { widgets_values: ['retargeted'] }))).toBe(true);
    expect(refreshes(8, withUe, original)).toBe(true);
    const converted = patch(original, 1, { properties: { ue_convert: true } });
    expect(refreshes(8, converted, edit(converted, 2))).toBe(true);
  });

  it('keeps subgraph scopes globally reactive', () => {
    const original = { ...relayed(), definitions: { subgraphs: [{ id: 'subgraph', nodes: [], links: [] }] } } as Workflow;
    expect(refreshes(8, original, edit(original, 1))).toBe(true);
  });
});
