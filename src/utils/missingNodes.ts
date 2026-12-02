import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { isRelayNode } from '@/utils/setGetNodes';
import { useDomHostStore } from '@/domHost/store';

const nonEmptyRecords = new WeakSet<object>();

/**
 * Whether a record has no keys. The server's node catalogue holds thousands of
 * entries and this runs once per node per render, so a non-empty one is
 * remembered by identity rather than having its keys listed again each call
 * (V8 lists every key even for a for-in that stops at the first).
 */
function isEmptyRecord(record: object): boolean {
  if (nonEmptyRecords.has(record)) return false;
  if (Object.keys(record).length === 0) return true;
  nonEmptyRecords.add(record);
  return false;
}

/** A frontend-only node a desktop extension registered and the host runs (a note, a preset picker). */
export function isHostedVirtualNode(node: WorkflowNode): boolean {
  return Boolean(node?.type) && useDomHostStore.getState().virtualTypes[node.type] === true;
}

// Node types the mobile frontend renders/handles itself, so they are never
// "missing" even when absent from the server's object_info. Set/Get are handled
// separately (they pass through as relays and are stripped from the prompt).
const HANDLED_BUILTIN_TYPES = new Set([
  'Note',
  'Reroute',
  'PrimitiveNode',
  'MarkdownNote',
  'GraphInput',
  'GraphOutput',
]);

// Reroute variants (e.g. "Reroute (rgthree)", "mxReroute") are virtual
// passthrough nodes registered client-side by their extension, so they never
// appear in the server's object_info even when the pack is installed. Treat
// any reroute as handled rather than producing a false "missing node"; the
// prompt builders resolve the known ones (PASS_THROUGH_VIRTUAL_NODES).
function isRerouteType(type: string): boolean {
  return /reroute/i.test(type);
}

// rgthree registers a family of UI-only "virtual" nodes purely client-side (no
// Python class), so they never appear in object_info even when the pack is
// installed — just like its reroute. Without this, an installed rgthree would
// still render these as red "Missing Node" cards (hiding their custom controls,
// e.g. the Fast Groups Bypasser group toggles). Real rgthree nodes that DO have
// backends (Seed, Power Lora Loader, Context, …) appear in object_info and are
// matched there, so they're unaffected.
const RGTHREE_VIRTUAL_TYPES = new Set([
  'Fast Groups Bypasser (rgthree)',
  'Fast Groups Muter (rgthree)',
  'Fast Bypasser (rgthree)',
  'Fast Muter (rgthree)',
  'Fast Actions Button (rgthree)',
  'Mute / Bypass Repeater (rgthree)',
  'Mute / Bypass Relay (rgthree)',
  'Node Collector (rgthree)',
  'Random Unmuter (rgthree)',
  'Label (rgthree)',
  'Bookmark (rgthree)',
]);


/**
 * Whether a node's type is an uninstalled custom node — i.e. it has no server
 * definition (object_info) and isn't a type the frontend handles itself. Returns
 * false while nodeTypes is still null/empty (object_info not loaded yet) so we
 * never flag a whole workflow as "missing" during the initial load.
 *
 * Subgraph placeholder nodes (type === a subgraph UUID) are NOT excluded here —
 * pass `isPlaceholder` from the caller, or use collectMissingNodeTypes which
 * filters them via the workflow's subgraph ids.
 */
export function isUninstalledNodeType(
  node: WorkflowNode,
  nodeTypes: NodeTypes | null | undefined,
): boolean {
  return isUnhandledNodeType(node, nodeTypes) && !isHostedVirtualNode(node);
}

/**
 * isUninstalledNodeType before the extension host has had its say: no server
 * definition and not a type this app handles itself. A desktop extension may
 * still register it client-side.
 */
export function isUnhandledNodeType(
  node: WorkflowNode,
  nodeTypes: NodeTypes | null | undefined,
): boolean {
  const type = node.type;
  if (!type) return false;
  if (!nodeTypes || isEmptyRecord(nodeTypes)) return false;
  // A type that is only some class's display name is missing, as on desktop.
  if (nodeTypes[type]) return false;
  if (HANDLED_BUILTIN_TYPES.has(type)) return false;
  if (isRerouteType(type)) return false;
  if (RGTHREE_VIRTUAL_TYPES.has(type)) return false;
  // Easy-Use's bookmark is a client-side node like rgthree's.
  if (type === 'easy bookmark') return false;
  if (isRelayNode(node)) return false;
  return true;
}

/**
 * Unique node types in a workflow (root + subgraphs) that are not installed on
 * the server, in document order, as stock app.loadGraphData reports them: only
 * active nodes (not muted or bypassed), and subgraph nodes only in definitions
 * an active placeholder reaches (isAncestorPathActive). Placeholders are excluded.
 */
export function collectMissingNodeTypes(
  workflow: Workflow | null | undefined,
  nodeTypes: NodeTypes | null | undefined,
): string[] {
  if (!workflow || !nodeTypes || isEmptyRecord(nodeTypes)) return [];
  // collectSubgraphDefinitions: nested definitions count too, first one wins.
  const definitions = new Map<string, WorkflowSubgraphDefinition>();
  const gather = (list: WorkflowSubgraphDefinition[] | undefined) => {
    for (const definition of list ?? []) {
      if (!definition?.id || definitions.has(definition.id)) continue;
      definitions.set(definition.id, definition);
      gather((definition as { definitions?: { subgraphs?: WorkflowSubgraphDefinition[] } }).definitions?.subgraphs);
    }
  };
  gather(workflow.definitions?.subgraphs);
  const isActive = (node: WorkflowNode) => node.mode !== 2 && node.mode !== 4;
  const reached = new Set<string>();
  const reach = (nodes: WorkflowNode[] | undefined) => {
    for (const node of nodes ?? []) {
      if (!node || !isActive(node) || !definitions.has(node.type) || reached.has(node.type)) continue;
      reached.add(node.type);
      reach(definitions.get(node.type)!.nodes);
    }
  };
  reach(workflow.nodes);
  const seen = new Set<string>();
  const missing: string[] = [];
  const collect = (nodes: WorkflowNode[] | undefined) => {
    for (const node of nodes ?? []) {
      const type = node?.type;
      if (!type || seen.has(type) || definitions.has(type) || !isActive(node)) continue;
      if (isUninstalledNodeType(node, nodeTypes)) {
        seen.add(type);
        missing.push(type);
      }
    }
  };
  collect(workflow.nodes);
  for (const [id, definition] of definitions) if (reached.has(id)) collect(definition.nodes);
  return missing;
}
