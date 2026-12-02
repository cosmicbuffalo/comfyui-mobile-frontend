import type { Workflow, WorkflowLink, WorkflowNode, WorkflowSubgraphLink } from '@/api/types';
import { findSubgraph, getLinkOriginId, getLinkTargetId, scopeGroups } from '@/utils/canonicalWorkflowOps';
import { collectBypassGroupTargetNodes } from '@/utils/workflowHierarchy';

// rgthree's mode nodes are frontend-only, so their behaviour has to be redone
// here. Ported from src_web/comfyui: base_node_mode_changer.ts (Fast Bypasser /
// Fast Muter), node_mode_repeater.ts, node_mode_relay.ts and the connection
// walk in utils.ts (getConnectedNodesInfo / shouldPassThrough).

export const RGTHREE_FAST_BYPASSER = 'Fast Bypasser (rgthree)';
export const RGTHREE_FAST_MUTER = 'Fast Muter (rgthree)';
const REPEATER = 'Mute / Bypass Repeater (rgthree)';
const RELAY = 'Mute / Bypass Relay (rgthree)';

const MODE_ALWAYS = 0;
const MODE_MUTE = 2;
const MODE_BYPASS = 4;
const MODE_NOTHING = -99;

type AnyLink = WorkflowLink | WorkflowSubgraphLink;
interface Scope {
  subgraphId: string | null;
  nodes: WorkflowNode[];
  links: AnyLink[];
}

function scopeOf(workflow: Workflow, subgraphId: string | null): Scope | null {
  if (subgraphId == null) return { subgraphId, nodes: workflow.nodes, links: workflow.links };
  const subgraph = findSubgraph(workflow, subgraphId);
  return subgraph ? { subgraphId, nodes: subgraph.nodes ?? [], links: subgraph.links ?? [] } : null;
}

function isPassThrough(node: WorkflowNode): boolean {
  return node.type.includes('Reroute') || node.type.includes('Node Combiner') || node.type.includes('Node Collector');
}

// getConnectedNodesInfo: each linked node in slot order, walking on through a
// pass-through node's own links, then the pass-throughs dropped.
function connectedNodes(scope: Scope, start: WorkflowNode, direction: 'input' | 'output'): WorkflowNode[] {
  const byId = new Map(scope.nodes.map((node) => [node.id, node]));
  const linkById = new Map(scope.links.map((link) => [Array.isArray(link) ? link[0] : link.id, link]));
  const found: WorkflowNode[] = [];
  const visit = (current: WorkflowNode) => {
    const linkIds = direction === 'input'
      ? current.inputs.map((input) => input.link)
      : current.outputs.flatMap((output) => output.links ?? []);
    for (const linkId of linkIds) {
      const link = linkId == null ? undefined : linkById.get(linkId);
      if (!link) continue;
      const other = byId.get(direction === 'input' ? getLinkOriginId(link) : getLinkTargetId(link));
      if (!other || found.includes(other)) continue;
      found.push(other);
      if (isPassThrough(other)) visit(other);
    }
  };
  visit(start);
  return found.filter((node) => !isPassThrough(node));
}

/** The nodes a Fast Bypasser / Fast Muter toggles, in its row order. */
export function rgthreeLinkedInputNodes(workflow: Workflow, subgraphId: string | null, node: WorkflowNode): WorkflowNode[] {
  const scope = scopeOf(workflow, subgraphId);
  return scope ? connectedNodes(scope, node, 'input') : [];
}

// FastGroupsToggleRowWidget.doModeChange (fast_groups_muter.ts) and
// BaseNodeModeChanger's row toggle share this: the Muters turn their targets
// off with NEVER (2), the Bypassers with BYPASS (4); both turn them on with
// ALWAYS (0).
export function rgthreeToggleModeOff(nodeType: string): number {
  return /muter/i.test(nodeType) ? MODE_MUTE : MODE_BYPASS;
}

interface FastGroupRow {
  itemKey: string;
  isEngaged: boolean;
}

/** The mode changes one row press makes, applying `toggleRestriction`. */
export function planFastGroupToggle<T extends FastGroupRow>(
  rows: T[],
  pressed: T,
  restriction: string,
  modeOff: number,
  // Fast Bypasser / Fast Muter rows turn on when their node is at modeOff,
  // not whenever they read as off (base_node_mode_changer.ts).
  turnOn = !pressed.isEngaged,
): Array<{ itemKey: string; mode: number }> {
  const changes: Array<{ itemKey: string; mode: number }> = [];
  if (turnOn && restriction.includes(' one')) {
    for (const row of rows) {
      if (row !== pressed) changes.push({ itemKey: row.itemKey, mode: modeOff });
    }
  } else if (!turnOn && restriction === 'always one') {
    // The last row that is on refuses to turn off.
    turnOn = rows.every((row) => row === pressed || !row.isEngaged);
  }
  changes.push({ itemKey: pressed.itemKey, mode: turnOn ? 0 : modeOff });
  return changes;
}

/**
 * Set node modes in one scope, then follow every rgthree reaction desktop's
 * mode setter triggers: a Repeater whose mode changed repeats it onto the
 * nodes wired into it (or onto its groups' nodes when nothing is wired), and
 * each Relay re-sends the settled mode of its inputs to its Repeaters.
 */
function settleScope(workflow: Workflow, scope: Scope, changes: Map<number, number>): { modes: Map<number, number>; reacted: Set<number> } {
  const modes = new Map(scope.nodes.map((node) => [node.id, node.mode ?? 0]));
  const byId = new Map(scope.nodes.map((node) => [node.id, node]));
  const nodeWithMode = (node: WorkflowNode) => ({ ...node, mode: modes.get(node.id) ?? node.mode });
  // The nodes a Repeater or Relay set, which desktop sets through changeModeOfNodes.
  const reacted = new Set<number>();

  const setMode = (nodeId: number, mode: number, reaction = true) => {
    if (modes.get(nodeId) === mode) return;
    modes.set(nodeId, mode);
    if (reaction) reacted.add(nodeId);
    const node = byId.get(nodeId);
    if (node?.type !== REPEATER) return;
    const targets = connectedNodes(scope, node, 'input').filter((target) => target.type !== RELAY);
    if (targets.length > 0) {
      for (const target of targets) setMode(target.id, mode);
      return;
    }
    for (const group of scopeGroups(workflow, scope.subgraphId)) {
      const members = collectBypassGroupTargetNodes(workflow, group.id, scope.subgraphId, { includeDescendantGroups: true })
        .filter((member) => (member.subgraphId ?? null) === scope.subgraphId)
        .map((member) => member.nodeId);
      if (!members.includes(nodeId)) continue;
      for (const member of members) if (member !== nodeId) setMode(member, mode);
    }
  };

  for (const [nodeId, mode] of changes) setMode(nodeId, mode, false);

  // A Relay polls its inputs every 500ms on desktop; settle it here instead.
  for (let pass = 0; pass < 8; pass++) {
    let moved = false;
    for (const relay of scope.nodes) {
      if (relay.type !== RELAY || relay.inputs[0]?.link == null) continue;
      const outputs = connectedNodes(scope, relay, 'output');
      if (outputs.length === 0) continue;
      let mode: number | undefined;
      for (const input of connectedNodes(scope, relay, 'input').map(nodeWithMode)) {
        const inputMode = input.mode ?? 0;
        if (mode === undefined) mode = inputMode;
        else if (mode === inputMode && (mode === MODE_MUTE || mode === MODE_BYPASS)) continue;
        else if (inputMode === MODE_ALWAYS || mode === MODE_ALWAYS) mode = MODE_ALWAYS;
        else mode = undefined;
      }
      if (mode === undefined) continue;
      const property = { [MODE_MUTE]: 'on_muted_inputs', [MODE_BYPASS]: 'on_bypassed_inputs', [MODE_ALWAYS]: 'on_any_active_inputs' }[mode];
      const option = property ? (relay.properties as Record<string, unknown> | undefined)?.[property] : undefined;
      const mapped = { ACTIVE: MODE_ALWAYS, MUTE: MODE_MUTE, BYPASS: MODE_BYPASS, NOTHING: MODE_NOTHING }[String(option)] ?? mode;
      if (mapped === MODE_NOTHING) continue;
      for (const output of outputs) {
        if (modes.get(output.id) === mapped) continue;
        setMode(output.id, mapped);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return { modes, reacted };
}

function withScopeModes(workflow: Workflow, subgraphId: string | null, modes: Map<number, number>): Workflow {
  const apply = (nodes: WorkflowNode[]) => {
    let changed = false;
    const next = nodes.map((node) => {
      const mode = modes.get(node.id);
      if (mode === undefined || mode === (node.mode ?? 0)) return node;
      changed = true;
      return { ...node, mode };
    });
    return changed ? next : nodes;
  };
  if (subgraphId == null) {
    const nodes = apply(workflow.nodes);
    return nodes === workflow.nodes ? workflow : { ...workflow, nodes };
  }
  const subgraphs = workflow.definitions?.subgraphs ?? [];
  let changed = false;
  const nextSubgraphs = subgraphs.map((sg) => {
    if (sg.id !== subgraphId) return sg;
    const nodes = apply(sg.nodes ?? []);
    if (nodes === sg.nodes) return sg;
    changed = true;
    return { ...sg, nodes };
  });
  return changed ? { ...workflow, definitions: { ...workflow.definitions, subgraphs: nextSubgraphs } } : workflow;
}

/**
 * changeModeOfNodes (utils.ts, reduceNodesDepthFirst): a subgraph node passes
 * the mode on to every node of its definition, and of definitions nested in
 * it. Returns only those inner changes. Like desktop, this writes the shared
 * definition, so every instance follows.
 */
export function rgthreeSubgraphInteriorModes(
  workflow: Workflow,
  subgraphId: string | null,
  changes: Array<{ nodeId: number; mode: number }>,
): Array<{ nodeId: number; mode: number; subgraphId: string }> {
  const definitions = new Map((workflow.definitions?.subgraphs ?? []).map((sg) => [sg.id, sg]));
  const out: Array<{ nodeId: number; mode: number; subgraphId: string }> = [];
  const visit = (nodes: WorkflowNode[], nodeId: number, mode: number, seen: Set<string>) => {
    const definition = definitions.get(nodes.find((n) => n.id === nodeId)?.type ?? '');
    if (!definition || seen.has(definition.id)) return;
    const inner = new Set(seen).add(definition.id);
    for (const child of definition.nodes ?? []) {
      out.push({ nodeId: child.id, mode, subgraphId: definition.id });
      visit(definition.nodes ?? [], child.id, mode, inner);
    }
  };
  const scopeNodes = scopeOf(workflow, subgraphId)?.nodes ?? [];
  for (const { nodeId, mode } of changes) visit(scopeNodes, nodeId, mode, new Set(subgraphId == null ? [] : [subgraphId]));
  return out;
}

/**
 * Set modes in one scope and apply the Repeater / Relay reactions. A subgraph
 * node a Repeater or Relay sets takes its inner nodes along, as desktop's
 * changeModeOfNodes does; the caller decides that for the direct changes.
 */
export function setRgthreeModes(workflow: Workflow, subgraphId: string | null, changes: Array<{ nodeId: number; mode: number }>): Workflow {
  const scope = scopeOf(workflow, subgraphId);
  if (!scope) return workflow;
  const { modes, reacted } = settleScope(workflow, scope, new Map(changes.map((c) => [c.nodeId, c.mode])));
  let result = withScopeModes(workflow, subgraphId, modes);
  const byScope = new Map<string, Array<{ nodeId: number; mode: number }>>();
  for (const change of rgthreeSubgraphInteriorModes(workflow, subgraphId, [...reacted].map((nodeId) => ({ nodeId, mode: modes.get(nodeId)! })))) {
    byScope.set(change.subgraphId, [...(byScope.get(change.subgraphId) ?? []), change]);
  }
  for (const [innerId, innerChanges] of byScope) result = setRgthreeModes(result, innerId, innerChanges);
  return result;
}

function scopeIds(workflow: Workflow): Array<string | null> {
  return [null, ...(workflow.definitions?.subgraphs ?? []).map((sg) => sg.id)];
}

/**
 * After an edit changed node modes, apply the reactions desktop's rgthree
 * nodes would have to those changes. A no-op unless a Repeater or Relay sits in
 * a scope whose modes moved.
 */
export function followRgthreeModeChanges(previous: Workflow, next: Workflow): Workflow {
  let result = next;
  for (const subgraphId of scopeIds(next)) {
    const before = scopeOf(previous, subgraphId);
    const after = scopeOf(next, subgraphId);
    if (!before || !after) continue;
    if (!after.nodes.some((node) => node.type === REPEATER || node.type === RELAY)) continue;
    const oldModes = new Map(before.nodes.map((node) => [node.id, node.mode ?? 0]));
    const changes = after.nodes
      .filter((node) => oldModes.has(node.id) && oldModes.get(node.id) !== (node.mode ?? 0))
      .map((node) => ({ nodeId: node.id, mode: node.mode ?? 0 }));
    if (changes.length === 0) continue;
    // Replay from the previous modes so a Repeater sees its own change.
    const replayFrom = withScopeModes(result, subgraphId, oldModes);
    result = setRgthreeModes(replayFrom, subgraphId, changes);
  }
  return result;
}
