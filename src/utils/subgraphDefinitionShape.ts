/**
 * The parts of a serialized subgraph definition that only the desktop frontend
 * reads, and that mobile therefore has no reason to invent for itself — until
 * it writes a definition of its own, at which point leaving them out is fatal.
 *
 * Before 1.63.0, stock's `Subgraph` constructor ends with:
 *
 *   this.inputNode.configure(data.inputNode)
 *   this.outputNode.configure(data.outputNode)
 *
 * and `SubgraphIONodeBase.configure` opens with `this._boundingRect.set(data.bounding)`.
 * There is no guard on either: `data.inputNode` being absent throws
 * "Cannot read properties of undefined (reading 'bounding')" out of
 * `loadSubgraphs`, which stock calls AFTER it has cleared the canvas and
 * without a try/catch anywhere above it. The workflow does not fail to open —
 * it disappears.
 *
 * `version`/`revision`/`state` are the schema's other required fields. They
 * cost nothing to supply and their absence is a validation alert.
 *
 * All 280 subgraph definitions in ComfyUI's template corpus carry these five
 * fields, with `inputNode.id` always -10 and `outputNode.id` always -20 — the
 * same sentinels the boundary links already use as their endpoints.
 */

import type { Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import {
  SUBGRAPH_INPUT_NODE_ID,
  SUBGRAPH_OUTPUT_NODE_ID,
} from '@/utils/canonicalWorkflowOps';

// Stock 1.63.0 `subgraph/subgraphIoNodeDefaults.ts`: a missing IO node is
// placed beside the interior nodes, input on the left and output on the right.
const IO_NODE_WIDTH = 75;
const IO_NODE_HEIGHT = 100;
const IO_NODE_GAP = 100;

type Bounding = [number, number, number, number];

function hasBounding(value: unknown): boolean {
  const bounding = (value as { bounding?: unknown } | undefined)?.bounding;
  return Array.isArray(bounding) && bounding.length === 4 && bounding.every((n) => Number.isFinite(n));
}

function interiorBounds(nodes: WorkflowSubgraphDefinition['nodes']): { left: number; top: number; right: number } {
  const placed = (nodes ?? []).flatMap((node) => {
    const x = node.pos?.[0];
    const y = node.pos?.[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
    const width = node.size?.[0];
    const right = x + (Number.isFinite(width) ? width : 0);
    return Number.isFinite(right) ? [{ x, y, right }] : [];
  });
  if (placed.length === 0) return { left: 0, top: 0, right: 0 };
  return {
    left: Math.min(...placed.map((node) => node.x)),
    top: Math.min(...placed.map((node) => node.y)),
    right: Math.max(...placed.map((node) => node.right)),
  };
}

function inputNodeBounding(def: WorkflowSubgraphDefinition): Bounding {
  const { left, top } = interiorBounds(def.nodes);
  return [left - IO_NODE_GAP - IO_NODE_WIDTH, top, IO_NODE_WIDTH, IO_NODE_HEIGHT];
}

function outputNodeBounding(def: WorkflowSubgraphDefinition): Bounding {
  const { right, top } = interiorBounds(def.nodes);
  return [right + IO_NODE_GAP, top, IO_NODE_WIDTH, IO_NODE_HEIGHT];
}

function isCompleteState(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return ['lastGroupId', 'lastNodeId', 'lastLinkId', 'lastRerouteId'].every(
    (key) => typeof state[key] === 'number',
  );
}

/**
 * Fill in whatever a definition is missing of the desktop-only envelope,
 * leaving anything already there exactly as it is — a definition that came
 * from stock must round-trip untouched.
 */
export function ensureSubgraphDefinitionEnvelope(
  def: WorkflowSubgraphDefinition,
): WorkflowSubgraphDefinition {
  const needsInputNode = !hasBounding(def.inputNode);
  const needsOutputNode = !hasBounding(def.outputNode);
  const needsVersion = def.version !== 1;
  const needsRevision = typeof def.revision !== 'number';
  const needsState = !isCompleteState(def.state);
  if (!needsInputNode && !needsOutputNode && !needsVersion && !needsRevision && !needsState) {
    return def;
  }

  const maxNodeId = Math.max(0, ...(def.nodes ?? []).map((node) => node.id));
  const maxLinkId = Math.max(0, ...(def.links ?? []).map((link) => link.id));
  const maxGroupId = Math.max(0, ...(def.groups ?? []).map((group) => group.id ?? 0));

  return {
    ...def,
    ...(needsInputNode
      ? { inputNode: { ...def.inputNode, id: def.inputNode?.id ?? SUBGRAPH_INPUT_NODE_ID, bounding: inputNodeBounding(def) } }
      : {}),
    ...(needsOutputNode
      ? { outputNode: { ...def.outputNode, id: def.outputNode?.id ?? SUBGRAPH_OUTPUT_NODE_ID, bounding: outputNodeBounding(def) } }
      : {}),
    ...(needsVersion ? { version: 1 } : {}),
    ...(needsRevision ? { revision: 0 } : {}),
    ...(needsState
      ? {
          // Merged, not replaced: a definition's `state` also carries this
          // app's own item colour, which a wholesale rewrite would drop.
          state: {
            ...(def.state ?? {}),
            lastGroupId: typeof def.state?.lastGroupId === 'number' ? def.state.lastGroupId : maxGroupId,
            lastNodeId: typeof def.state?.lastNodeId === 'number' ? def.state.lastNodeId : maxNodeId,
            lastLinkId: typeof def.state?.lastLinkId === 'number' ? def.state.lastLinkId : maxLinkId,
            lastRerouteId: typeof def.state?.lastRerouteId === 'number' ? def.state.lastRerouteId : 0,
          },
        }
      : {}),
  };
}

/** Apply {@link ensureSubgraphDefinitionEnvelope} to every definition, at any depth. */
export function ensureSubgraphDefinitionEnvelopes(workflow: Workflow): Workflow {
  const defs = workflow.definitions?.subgraphs;
  if (!defs || defs.length === 0) return workflow;

  let changed = false;
  const next = defs.map((def) => {
    const withEnvelope = ensureSubgraphDefinitionEnvelope(def);
    // Definitions may nest, even though stock flattens them on serialize.
    const nested = withEnvelope.definitions?.subgraphs;
    const withNested = nested
      ? (ensureSubgraphDefinitionEnvelopes(withEnvelope as unknown as Workflow) as unknown as WorkflowSubgraphDefinition)
      : withEnvelope;
    if (withNested !== def) changed = true;
    return withNested;
  });

  if (!changed) return workflow;
  return { ...workflow, definitions: { ...workflow.definitions, subgraphs: next } };
}

/**
 * Raise the root link- and node-id allocators past every id actually in use,
 * subgraph interiors included.
 *
 * Stock hands out the next link id as `graph.state.lastLinkId + 1`, and a
 * subgraph does not have its own counter — `Subgraph.state` returns the ROOT
 * graph's. So one allocator covers the whole file, and mobile numbering a
 * definition's interior links past it leaves stock ready to reissue an id that
 * is already in use. The next connection drawn inside that subgraph would land
 * on `_links.set(existingId, …)` and quietly overwrite a live link.
 *
 * Stock 1.57.0 closed this on its own side: `mintLinkId` now skips any id
 * already live under the root graph, subgraphs included. We keep writing a
 * correct counter anyway, because a saved file is opened by whatever frontend
 * the user's ComfyUI pins, and older ones still take `lastLinkId + 1` blind.
 * On 1.57.0+ a correct counter just means that skip never has to fire.
 *
 * The node counter is raised the same way. Stock repairs `lastNodeId` from the
 * nodes as it loads (`LGraph.add` calls `syncLastNodeId`), so there it is only
 * about the saved file agreeing with itself — which other tools read. Mobile
 * allocates node ids from a scan, so Create / Move into subgraph can leave the
 * new placeholder above the counter.
 *
 * Returns the workflow unchanged when the counter is already clear, so a file
 * that needs no repair keeps its identity through the validator.
 */
export function reconcileIdAllocators(workflow: Workflow): Workflow {
  let maxLinkId = 0;
  let maxNodeId = 0;
  for (const link of workflow.links ?? []) {
    if (typeof link?.[0] === 'number') maxLinkId = Math.max(maxLinkId, link[0]);
  }
  for (const node of workflow.nodes ?? []) {
    if (typeof node?.id === 'number') maxNodeId = Math.max(maxNodeId, node.id);
  }

  const walk = (defs: WorkflowSubgraphDefinition[] | undefined): void => {
    for (const def of defs ?? []) {
      for (const link of def.links ?? []) {
        if (typeof link.id === 'number') maxLinkId = Math.max(maxLinkId, link.id);
      }
      for (const node of def.nodes ?? []) {
        if (typeof node?.id === 'number') maxNodeId = Math.max(maxNodeId, node.id);
      }
      walk(def.definitions?.subgraphs);
    }
  };
  walk(workflow.definitions?.subgraphs);

  const state = workflow.state;
  const declaredLink = Math.max(
    workflow.last_link_id ?? 0,
    typeof state?.lastLinkId === 'number' ? state.lastLinkId : 0,
  );
  const declaredNode = Math.max(
    workflow.last_node_id ?? 0,
    typeof state?.lastNodeId === 'number' ? state.lastNodeId : 0,
  );
  const raiseLinks = maxLinkId > declaredLink;
  const raiseNodes = maxNodeId > declaredNode;
  if (!raiseLinks && !raiseNodes) return workflow;

  return {
    ...workflow,
    ...(raiseLinks ? { last_link_id: maxLinkId } : {}),
    ...(raiseNodes ? { last_node_id: maxNodeId } : {}),
    // Only touch `state` when the file already carries one: writing a partial
    // one where stock expects all four counters would trade this problem for a
    // validation alert.
    ...(state
      ? {
          state: {
            ...state,
            ...(raiseLinks ? { lastLinkId: maxLinkId } : {}),
            ...(raiseNodes ? { lastNodeId: maxNodeId } : {}),
          },
        }
      : {}),
  };
}
