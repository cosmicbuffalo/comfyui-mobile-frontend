import type {
  NodeTypes,
  Workflow,
  WorkflowSubgraphDefinition,
  WorkflowSubgraphLink,
} from '@/api/types';
import { SUBGRAPH_INPUT_NODE_ID, SUBGRAPH_OUTPUT_NODE_ID, findSubgraph } from '@/utils/canonicalWorkflowOps';
import { rebuildDefinitionLinkIds } from '@/utils/workflowValidator';
import { normalizeSubgraphPlaceholders } from '@/utils/normalizeSubgraphPlaceholders';
import { boundaryWidgetNames, reconcileInstanceWidgetValues } from '@/utils/instanceWidgetValues';

/**
 * Re-point every boundary link at its slot's new index after a slot was
 * removed, and drop the links belonging to the removed slot itself. Boundary
 * links address their slot positionally, so a removal that leaves them alone
 * silently rewires the slots after it.
 */
export function reindexBoundaryLinks(
  links: WorkflowSubgraphLink[],
  direction: 'input' | 'output',
  removedIndex: number,
): WorkflowSubgraphLink[] {
  return links.flatMap((link) => {
    if (direction === 'input') {
      if (link.origin_id !== SUBGRAPH_INPUT_NODE_ID) return [link];
      if (link.origin_slot === removedIndex) return [];
      return link.origin_slot > removedIndex
        ? [{ ...link, origin_slot: link.origin_slot - 1 }]
        : [link];
    }
    if (link.target_id !== SUBGRAPH_OUTPUT_NODE_ID) return [link];
    if (link.target_slot === removedIndex) return [];
    return link.target_slot > removedIndex
      ? [{ ...link, target_slot: link.target_slot - 1 }]
      : [link];
  });
}

function slotWired(
  links: WorkflowSubgraphLink[],
  direction: 'input' | 'output',
  slotIndex: number,
): boolean {
  return links.some((link) =>
    direction === 'input'
      ? link.origin_id === SUBGRAPH_INPUT_NODE_ID && link.origin_slot === slotIndex
      : link.target_id === SUBGRAPH_OUTPUT_NODE_ID && link.target_slot === slotIndex,
  );
}

/** Slot indices wired before the mutation and unwired after, highest first. */
function orphanedSlotIndices(
  beforeSg: WorkflowSubgraphDefinition,
  afterSg: WorkflowSubgraphDefinition,
  direction: 'input' | 'output',
): number[] {
  const beforeLinks = beforeSg.links ?? [];
  const afterLinks = afterSg.links ?? [];
  const slots = (direction === 'input' ? afterSg.inputs : afterSg.outputs) ?? [];
  const orphans: number[] = [];
  slots.forEach((_slot, index) => {
    if (slotWired(beforeLinks, direction, index) && !slotWired(afterLinks, direction, index)) {
      orphans.push(index);
    }
  });
  return orphans.reverse();
}

/**
 * Demote boundary slots orphaned by a node delete or link disconnect inside a
 * subgraph, carrying every instance value by name.
 *
 * Stock keeps the slot (the user removes it explicitly) and only demotes it:
 * SubgraphNode's `input-disconnected` handler drops the promoted widget once
 * no interior link feeds a widget, so the instance stops serializing a value
 * for it and the input loses its `widget`. The values after it move up one, so
 * this has to run in the mutation epilogue, where "wired before, unwired
 * after" is still observable, and carry each value against the pre-mutation
 * boundary order by name.
 *
 * `before` is the workflow as it stood when the mutation started; `after` is
 * the mutated one. Slot lists must be untouched between the two (deletes and
 * disconnects only change nodes/links), which is what keeps the index
 * comparison aligned; if they differ the sweep declines to guess.
 */
export function demoteOrphanedBoundarySlots(
  before: Workflow,
  after: Workflow,
  nodeTypes: NodeTypes | null,
  subgraphId: string,
): Workflow {
  const beforeSg = findSubgraph(before, subgraphId);
  const afterSg = findSubgraph(after, subgraphId);
  if (!beforeSg || !afterSg) return after;
  if (
    (beforeSg.inputs ?? []).length !== (afterSg.inputs ?? []).length
    || (beforeSg.outputs ?? []).length !== (afterSg.outputs ?? []).length
  ) {
    return after;
  }
  if (orphanedSlotIndices(beforeSg, afterSg, 'input').length === 0) return after;

  const next = normalizeSubgraphPlaceholders({
    ...after,
    definitions: {
      ...(after.definitions ?? {}),
      subgraphs: (after.definitions?.subgraphs ?? []).map((entry) =>
        entry.id === subgraphId ? rebuildDefinitionLinkIds(entry) : entry,
      ),
    },
  });

  // By-name carry against the PRE-mutation order — the resolver is only
  // trustworthy on `before`, where the interior links still exist.
  const previousNames = boundaryWidgetNames(beforeSg, nodeTypes, before);
  const currentNames = boundaryWidgetNames(
    findSubgraph(next, subgraphId),
    nodeTypes, next,
  );
  const unchanged =
    previousNames.length === currentNames.length
    && previousNames.every((name, index) => name === currentNames[index]);
  return unchanged
    ? next
    : reconcileInstanceWidgetValues(next, subgraphId, nodeTypes, previousNames);
}
