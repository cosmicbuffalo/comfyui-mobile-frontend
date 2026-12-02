import type { Workflow, WorkflowNode } from '@/api/types';
import { getSetGetName, isGetNode, isSetGetNode, isSetNode } from './setGetNodes';
import { isUseEverywhereNode } from './useEverywhere';

interface RenderIndex {
  workflow: Workflow;
  structure: object;
  nodes: Map<number, WorkflowNode>;
  incoming: Map<number, number[]>;
  dependencies: Map<number, number[]>;
  /** Set relay ids by shared name, any relay family (a superset is safe). */
  setters: Map<string, number[]>;
  /** Every node reachable from this one by a link or a relay pairing. */
  neighbourhoods: Map<number, number[]>;
  globalValues: boolean;
}

// Build structural information once per immutable workflow update, rather than
// once per card/connection. Weak keys let undo snapshots and closed tabs expire.
const indexes = new WeakMap<Workflow, RenderIndex>();
let latest: RenderIndex | undefined;

function sameExcept(a: object, b: object, ...ignored: string[]): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((key) => !ignored.includes(key));
  return keys.length === Object.keys(right).filter((key) => !ignored.includes(key)).length
    && keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key]);
}

// Nodes that act on other nodes' modes by group membership or a toggler list,
// not only along links. Their own cards read modes the link graph does not reach.
const MODE_CONTROLLER = /bypass|mute|unmute|fast (groups|actions)/i;
const isModeController = (node: WorkflowNode) => MODE_CONTROLLER.test(node.type);

/** Whether a node change leaves the graph's structure alone, so cached dependency lists stay valid. */
function sameNodeStructure(before: WorkflowNode, node: WorkflowNode): boolean {
  if (before === node) return true;
  if (before.id !== node.id) return false;
  // A relay's name pairs it with its other half, so renaming one rewires the graph.
  if (isSetGetNode(node) && before.widgets_values !== node.widgets_values) return false;
  return sameExcept(before, node, 'widgets_values', 'mode');
}

function indexFor(workflow: Workflow): RenderIndex {
  const cached = indexes.get(workflow);
  if (cached) return cached;
  const previous = latest;
  const nodes = new Map(workflow.nodes.map((node) => [node.id, node]));
  const sameStructure = previous != null
    && sameExcept(previous.workflow, workflow, 'nodes')
    && previous.workflow.nodes.length === workflow.nodes.length
    && workflow.nodes.every((node, i) => sameNodeStructure(previous.workflow.nodes[i], node));
  const incoming = sameStructure ? previous.incoming : new Map<number, number[]>();
  if (!sameStructure) {
    for (const [, origin, , target] of workflow.links ?? []) {
      const sources = incoming.get(target) ?? [];
      sources.push(origin);
      incoming.set(target, sources);
    }
  }
  const index: RenderIndex = {
    workflow, nodes, incoming,
    structure: sameStructure ? previous.structure : {},
    dependencies: sameStructure ? previous.dependencies : new Map(),
    setters: sameStructure ? previous.setters : buildSetters(workflow),
    neighbourhoods: sameStructure ? previous.neighbourhoods : new Map(),
    // Use Everywhere broadcasts, promotions and proxy widgets have dependencies
    // beyond drawn root links and relay names. Keep their full-workflow invalidation.
    globalValues: sameStructure ? previous.globalValues : Boolean(
      workflow.definitions?.subgraphs?.length
      || workflow.nodes.some((node) => isUseEverywhereNode(node) || node.properties?.ue_convert),
    ),
  };
  indexes.set(workflow, index);
  latest = index;
  return index;
}

function buildSetters(workflow: Workflow): Map<string, number[]> {
  const setters = new Map<string, number[]>();
  for (const node of workflow.nodes) {
    if (!isSetNode(node)) continue;
    const name = getSetGetName(node);
    if (name) setters.set(name, [...(setters.get(name) ?? []), node.id]);
  }
  return setters;
}

/** The nodes joined to this one by any link or relay pairing, in either direction. */
function neighbourhoodFor(index: RenderIndex, nodeId: number): number[] {
  const cached = index.neighbourhoods.get(nodeId);
  if (cached) return cached;
  const adjacent = new Map<number, number[]>();
  const join = (a: number, b: number) => {
    adjacent.set(a, [...(adjacent.get(a) ?? []), b]);
    adjacent.set(b, [...(adjacent.get(b) ?? []), a]);
  };
  for (const [, origin, , target] of index.workflow.links ?? []) join(origin, target);
  for (const node of index.workflow.nodes) {
    if (!isGetNode(node)) continue;
    const name = getSetGetName(node);
    if (name) for (const setter of index.setters.get(name) ?? []) join(node.id, setter);
  }
  const seen = new Set<number>([nodeId]);
  const pending = [nodeId];
  while (pending.length) {
    for (const next of adjacent.get(pending.pop()!) ?? []) {
      if (!seen.has(next)) { seen.add(next); pending.push(next); }
    }
  }
  const result = [...seen];
  for (const id of result) index.neighbourhoods.set(id, result);
  return result;
}

function dependenciesFor(index: RenderIndex, nodeId: number): number[] {
  const cached = index.dependencies.get(nodeId);
  if (cached) return cached;
  // Follow the whole upstream chain, including reroutes. An editor can display
  // a connected primitive's value even though that value lives on another card.
  const ids = new Set<number>();
  const pending = [nodeId];
  while (pending.length) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    pending.push(...(index.incoming.get(id) ?? []));
    // A Get reads its value from the Set of the same name, wirelessly.
    const node = index.nodes.get(id);
    if (node && isGetNode(node)) {
      const name = getSetGetName(node);
      if (name) pending.push(...(index.setters.get(name) ?? []));
    }
  }
  const result = [...ids];
  index.dependencies.set(nodeId, result);
  return result;
}

/**
 * A render snapshot for one node. Unrelated root widget edits reuse the prior
 * snapshot; topology, labels, metadata, this node and upstream values refresh
 * it. Store actions must continue reading getState() when mutating the graph.
 */
export function createNodeWorkflowSelector(nodeId: number) {
  let previous: {
    index: RenderIndex;
    nodes: Array<WorkflowNode | undefined>;
    modes: Array<number | undefined>;
    result: Workflow;
  } | undefined;
  return ({ workflow }: { workflow: Workflow | null }): Workflow | null => {
    if (!workflow) { previous = undefined; return null; }
    const index = indexFor(workflow);
    if (index.globalValues) { previous = undefined; return workflow; }
    const nodes = dependenciesFor(index, nodeId).map((id) => index.nodes.get(id));
    // A node's mode (bypass, mute) shows on everything it is joined to, not
    // only what reads its value, so it is tracked over the whole neighbourhood.
    // A mode controller's card shows the modes of nodes it reaches by group, so it watches all.
    const self = index.nodes.get(nodeId);
    const modes = self && isModeController(self)
      ? workflow.nodes.map((n) => n.mode)
      : neighbourhoodFor(index, nodeId).map((id) => index.nodes.get(id)?.mode);
    const prior = previous;
    if (prior && prior.index.structure === index.structure
      && nodes.length === prior.nodes.length
      && nodes.every((node, i) => node === prior.nodes[i])
      && modes.length === prior.modes.length
      && modes.every((mode, i) => mode === prior.modes[i])) return prior.result;
    previous = { index, nodes, modes, result: workflow };
    return workflow;
  };
}
