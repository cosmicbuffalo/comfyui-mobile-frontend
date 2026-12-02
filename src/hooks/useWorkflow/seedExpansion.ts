import type { Workflow, WorkflowNode, NodeTypes } from "@/api/types";
import type { SeedMode } from "@/utils/seedUtils";
import {
  findSeedWidgetIndex,
  getSpecialSeedMode,
} from "@/utils/seedUtils";
import {
  resolveSubgraphBoundaryInputWidgetDefs,
  resolveSubgraphBoundaryWidgetDefs,
  resolveSubgraphPlaceholderInputWidgetDefs,
  resolveSubgraphPlaceholderWidgetDefs,
} from "@/utils/widgetDefinitions";
import { isSubgraphPlaceholder } from "@/utils/canonicalWorkflowOps";
import { collectAllWorkflowNodes } from "@/utils/workflowNodes";
import { resolvePromotedSeedControls } from "@/utils/promotedSeedControls";

/**
 * Seed-mode inference and subgraph-placeholder seed patching. Pure functions
 * over the workflow graph — extracted from the useWorkflow store body so they
 * are unit-testable without a store (mirrors `./metadataNormalization`).
 */

// Combined widget-descriptor list for a subgraph placeholder node, mirroring
// what NodeCard.tsx builds for the UI — needed so findSeedWidgetIndex (and
// findSeedControlWidgetIndex) can locate a promoted seed on a placeholder,
// whose node.type is a subgraph UUID with no entry in nodeTypes/object_info.
// Deliberately excludes proxy-promoted descriptors (resolveSubgraphProxy*).
// Their widgetIndex is offset by PROXY_INDEX_OFFSET (10000) as a sentinel
// meaning "route this through the inner node via proxyRoutes" — it is not a
// real position in this node's own widgets_values. The UI (NodeCard.tsx)
// knows to check proxyRoutes before falling back to a direct widgets_values
// read/write; the queue-time code below (processSeedNode,
// applySeedOverridesForExpansion) does not have that routing and indexes
// widgets_values directly, so an offset index here would silently read out
// of bounds and, on write, corrupt widgets_values into a huge sparse array.
export function buildSubgraphSeedWidgetDescriptors(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
) {
  const slotPromotedInput = resolveSubgraphPlaceholderInputWidgetDefs(node, workflow, nodeTypes);
  const boundaryPromotedInput = resolveSubgraphBoundaryInputWidgetDefs(node, workflow, nodeTypes);
  const slotPromoted = resolveSubgraphPlaceholderWidgetDefs(node, workflow, nodeTypes);
  const boundaryPromoted = resolveSubgraphBoundaryWidgetDefs(node, workflow, nodeTypes);
  return [
    ...slotPromotedInput,
    ...boundaryPromotedInput,
    ...slotPromoted,
    ...boundaryPromoted,
  ];
}

/**
 * `findSeedWidgetIndex` that can see a subgraph placeholder's seed.
 *
 * A placeholder's `type` is a subgraph UUID, so `nodeTypes` has no schema for
 * it and the bare lookup returns null — the seed is only findable through the
 * promoted-widget descriptors built above. Every caller that skipped them was
 * therefore correct for ordinary nodes and blind for placeholders, which is
 * subtle enough that three of them got it wrong in different ways: a promoted
 * seed's randomize mode was dropped on workflow switch, and the executed-seed
 * write-back registered as a user edit in undo and in the queue-card diff.
 *
 * Prefer this over calling `findSeedWidgetIndex` directly unless the caller has
 * already built descriptors for another reason.
 */
export function resolveSeedWidgetIndex(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
): number | null {
  const widgetDescriptors = isSubgraphPlaceholder(node, workflow)
    ? buildSubgraphSeedWidgetDescriptors(workflow, nodeTypes, node)
    : undefined;
  return findSeedWidgetIndex(workflow, nodeTypes, node, { widgetDescriptors });
}

/**
 * Every widget slot on `node` that queue time may rewrite as a seed.
 *
 * `resolveSeedWidgetIndex` answers for one seed, but a placeholder can expose
 * several values that follow their own interior control_after_generate, and
 * queue time advances each of them. Anything deciding "did the user change
 * this node" (undo, the queue diff's base) has to ignore all of them, or a run
 * that re-rolls the second seed reads as an edit.
 */
export function resolveSeedWidgetIndices(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
): Set<number> {
  const indices = new Set<number>();
  const primary = resolveSeedWidgetIndex(workflow, nodeTypes, node);
  if (primary !== null && primary >= 0) indices.add(primary);
  if (isSubgraphPlaceholder(node, workflow)) {
    for (const control of resolvePromotedSeedControls(workflow, nodeTypes, node)) {
      indices.add(control.valueIndex);
    }
  }
  return indices;
}

/**
 * Build a throwaway workflow clone with fresh seed overrides applied to
 * subgraph placeholder nodes' widgets_values, for use ONLY when expanding
 * subgraphs to build the queued prompt — never assign the result back to the
 * persisted workflow.
 *
 * Context: a subgraph placeholder's promoted seed whose slot holds a special
 * sentinel (-1/-2/-3) gets its resolved value recorded in `seedOverrides`
 * (keyed by the placeholder's own node id) rather than written into its
 * widgets_values — for those slots the value IS the mode, so it must stay.
 * (A concrete slot is written back by processSeedNode and needs no patch;
 * its override is applied here as a harmless no-op.)
 *
 * But expandWorkflowSubgraphs treats a promoted widget's value on the
 * placeholder as authoritative and pushes it down into the inner node it
 * proxies to (so user edits on the placeholder card propagate). Without this
 * patch, expansion would push the placeholder's stale saved seed right back
 * over the freshly-randomized one, silently undoing the override every time
 * a prompt is queued — the seed would never actually randomize.
 */
export function applySeedOverridesForExpansion(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
  seedOverrides: Record<string, number>,
): Workflow {
  // A placeholder nested inside another subgraph's definition is keyed
  // "<definitionId>:<nodeId>", the scope its executable inner node resolves by.
  const patchNodes = (
    nodes: WorkflowNode[],
    keyFor: (node: WorkflowNode) => string,
  ): WorkflowNode[] => {
    let changed = false;
    const patched = nodes.map((node) => {
      const override = seedOverrides[keyFor(node)];
      if (override === undefined || !Array.isArray(node.widgets_values)) return node;
      if (!isSubgraphPlaceholder(node, workflow)) return node;
      const descriptors = buildSubgraphSeedWidgetDescriptors(workflow, nodeTypes, node);
      const seedIndex = findSeedWidgetIndex(workflow, nodeTypes, node, {
        widgetDescriptors: descriptors,
      });
      if (seedIndex === null) return node;
      changed = true;
      const newValues = [...node.widgets_values];
      newValues[seedIndex] = override;
      return { ...node, widgets_values: newValues };
    });
    return changed ? patched : nodes;
  };

  const rootNodes = patchNodes(workflow.nodes, (n) => String(n.id));
  const definitions = workflow.definitions?.subgraphs;
  let nextDefinitions = definitions;
  if (definitions) {
    let defsChanged = false;
    const mapped = definitions.map((sg) => {
      const nodes = patchNodes(sg.nodes ?? [], (n) => `${sg.id}:${n.id}`);
      if (nodes === (sg.nodes ?? [])) return sg;
      defsChanged = true;
      return { ...sg, nodes };
    });
    if (defsChanged) nextDefinitions = mapped;
  }
  if (rootNodes === workflow.nodes && nextDefinitions === definitions) return workflow;
  return {
    ...workflow,
    nodes: rootNodes,
    ...(nextDefinitions !== definitions && {
      definitions: { ...workflow.definitions, subgraphs: nextDefinitions },
    }),
  } as Workflow;
}

export function inferSeedMode(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  node: WorkflowNode,
): SeedMode {
  const validModes = ["fixed", "randomize", "increment", "decrement"];
  if (Array.isArray(node.widgets_values)) {
    const modeValue = node.widgets_values.find(
      (value) =>
        typeof value === "string" && validModes.includes(value.toLowerCase()),
    );
    if (typeof modeValue === "string") {
      const lowered = modeValue.toLowerCase();
      if (validModes.includes(lowered)) {
        return lowered as SeedMode;
      }
    }
  }

  const seedIndex = resolveSeedWidgetIndex(workflow, nodeTypes, node);
  if (seedIndex !== null && Array.isArray(node.widgets_values)) {
    const seedValue = Number(node.widgets_values[seedIndex]);
    const specialMode = getSpecialSeedMode(seedValue);
    if (specialMode) {
      return specialMode;
    }
    // No control widget and no special value: the seed is a plain number, and a
    // plain number is a FIXED seed.
    //
    // Do not reach for a shape heuristic here ("has a SEED INT output, has
    // empty trailing widgets, carries randomMin/randomMax properties" =>
    // `randomize`). Every one of those is true of EVERY rgthree Seed node --
    // it sets randomMin/randomMax in its constructor -- so it reads concrete
    // seeds as randomize too. It buys nothing either: a freshly created
    // rgthree Seed holds -1, which the special-value check above already
    // reads as `randomize`.
    //
    // rgthree's own getSeedToUse() is unambiguous here: -1/-2/-3 are the three
    // dynamic modes and anything else is returned verbatim.
    return "fixed";
  }

  return "fixed";
}

// Derive seed modes for every root + inner-subgraph node that has a seed widget.
export function deriveSeedModes(
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
): Record<number, SeedMode> {
  const seedModes: Record<number, SeedMode> = {};
  if (!nodeTypes) return seedModes;
  const allNodesForSeed = collectAllWorkflowNodes(workflow);
  for (const node of allNodesForSeed) {
    const seedWidgetIndex = resolveSeedWidgetIndex(workflow, nodeTypes, node);
    if (seedWidgetIndex !== null) {
      seedModes[node.id] = inferSeedMode(workflow, nodeTypes, node);
    }
  }
  return seedModes;
}
