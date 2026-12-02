import { useEffect, useMemo } from 'react';
import type { WorkflowInput, WorkflowNode } from '@/api/types';
import { ConnectionButton } from './Connections/ConnectionButton';
import { ConnectionsSectionHeader } from './Connections/ConnectionsSectionHeader';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useNodeWorkflow } from '@/hooks/useNodeWorkflow';
import { useConnectionSectionFoldsStore } from '@/hooks/useConnectionSectionFolds';
import {
  CONNECTION_ROWS_PER_SIDE,
  connectionSlotKey,
  expandedItemKeysFor,
  useConnectionOverflowStore,
} from '@/hooks/useConnectionOverflow';
import { ChevronDownIcon } from '@/components/icons';
import { Collapsible } from '@/components/Collapsible';
import { useI18n } from '@/i18n';
import { getScopedWorkflowView } from '@/utils/canonicalWorkflowOps';
import { getScopedUeLinkMap, ueSlotKey } from '@/utils/useEverywhere';

interface NodeCardConnectionsProps {
  nodeId: number;
  nodeHierarchicalKey: string;
  nodeType: string;
  inputs: WorkflowInput[];
  outputs: WorkflowNode['outputs'];
  allInputs: WorkflowInput[];
  allOutputs: WorkflowNode['outputs'];
}

interface SlotEntry<T> {
  slot: T;
  slotIndex: number;
  /** Drawn in the grid; false when folded into the "N more" row. */
  shown: boolean;
}

const EMPTY_REVEALED: string[] = [];

export function NodeCardConnections({
  nodeId,
  nodeHierarchicalKey,
  nodeType,
  inputs,
  outputs,
  allInputs,
  allOutputs,
}: NodeCardConnectionsProps) {
  const { t } = useI18n();
  const connectionButtonsVisible = useWorkflowStore((s) => s.connectionButtonsVisible);
  const nodeTypes = useWorkflowStore((s) => s.nodeTypes);
  const expanded = useConnectionSectionFoldsStore((s) =>
    !s.collapsedItemKeys.includes(nodeHierarchicalKey),
  );
  const toggleExpanded = useConnectionSectionFoldsStore((s) => s.toggleCollapsed);
  const cardCollapsed = useWorkflowStore((s) => Boolean(s.collapsedItems[nodeHierarchicalKey]));
  const workflowKey = useWorkflowStore((s) => s.currentWorkflowKey) ?? '';
  const showAll = useConnectionOverflowStore((s) =>
    expandedItemKeysFor(s, workflowKey).includes(nodeHierarchicalKey),
  );
  const revealed = useConnectionOverflowStore(
    (s) => s.revealedByItemKey[nodeHierarchicalKey] ?? EMPTY_REVEALED,
  );
  const setShowAll = useConnectionOverflowStore((s) => s.setExpanded);
  const clearRevealed = useConnectionOverflowStore((s) => s.clearRevealed);

  // Rows a jump revealed stay until the card or its connections section is
  // folded; reopening starts again from the first two rows per side.
  useEffect(() => {
    if (cardCollapsed || !expanded) clearRevealed(nodeHierarchicalKey);
  }, [cardCollapsed, expanded, clearRevealed, nodeHierarchicalKey]);

  const requiredInputNames = useMemo(() => {
    if (!nodeType || !nodeTypes) return new Set<string>();
    const typeDef = nodeTypes[nodeType];
    if (!typeDef?.input?.required) return new Set<string>();
    return new Set(Object.keys(typeDef.input.required));
  }, [nodeType, nodeTypes]);

  // A required input nothing feeds must stay in sight, or the card would hide
  // the one row that explains why the run fails. Use Everywhere feeds an input
  // with no link of its own, and a subgraph boundary feed is an ordinary link,
  // so only an input with neither counts as unfed.
  // This card's view of the graph, not the live workflow: the whole graph changes on every
  // edit anywhere, and this only needs the broadcasts that reach this node.
  const workflow = useNodeWorkflow(nodeId);
  const scopeStack = useWorkflowStore((s) => s.scopeStack);
  const topScopeFrame = scopeStack?.[scopeStack.length - 1];
  const currentSubgraphId = topScopeFrame?.type === 'subgraph' ? topScopeFrame.id : null;
  const ueLinks = useMemo(
    () => getScopedUeLinkMap(
      workflow,
      currentSubgraphId,
      workflow ? getScopedWorkflowView(workflow, currentSubgraphId) : null,
    ),
    [workflow, currentSubgraphId],
  );
  const isUnfedRequired = (input: WorkflowInput, slotIndex: number) =>
    input.link == null
    && requiredInputNames.has(input.name)
    && !ueLinks.has(ueSlotKey(nodeId, slotIndex));

  const connectionCount = inputs.length + outputs.length;

  // Each side shows its first rows in slot order, plus any a jump revealed;
  // the rest fold into one "N more connections" row under the grid.
  const inputEntries: SlotEntry<WorkflowInput>[] = inputs.map((input, visibleIdx) => {
    const originalIdx = allInputs.indexOf(input);
    const slotIndex = originalIdx >= 0 ? originalIdx : visibleIdx;
    return {
      slot: input,
      slotIndex,
      shown: showAll || visibleIdx < CONNECTION_ROWS_PER_SIDE
        || revealed.includes(connectionSlotKey('input', slotIndex))
        || isUnfedRequired(input, slotIndex),
    };
  });
  const outputEntries: SlotEntry<WorkflowNode['outputs'][number]>[] = outputs.map((output, visibleIdx) => {
    const originalIdx = allOutputs.indexOf(output);
    // Synthesized outputs (an Anything Everywhere node's broadcast
    // side) are not in `allOutputs`, so they carry the slot they
    // stand for in `slot_index` rather than relying on position.
    const slotIndex = originalIdx >= 0
      ? originalIdx
      : output.slot_index ?? visibleIdx;
    return {
      slot: output,
      slotIndex,
      shown: showAll || visibleIdx < CONNECTION_ROWS_PER_SIDE
        || revealed.includes(connectionSlotKey('output', slotIndex)),
    };
  });
  const foldedInputs = inputEntries.filter((entry) => !entry.shown);
  const foldedOutputs = outputEntries.filter((entry) => !entry.shown);
  const foldedCount = foldedInputs.length + foldedOutputs.length;
  const foldedLinked =
    foldedInputs.filter((entry) => entry.slot.link != null).length
    + foldedOutputs.filter((entry) => (entry.slot.links?.length ?? 0) > 0).length;
  const canFold =
    inputs.length > CONNECTION_ROWS_PER_SIDE || outputs.length > CONNECTION_ROWS_PER_SIDE;

  if (connectionCount === 0) return null;
  if (!connectionButtonsVisible) {
    return (
      <div className="connection-hidden-summary node-connections mb-3 px-1 text-center text-xs uppercase tracking-wide text-slate-500">
        {connectionCount === 1
          ? t('{count} hidden connection', { count: connectionCount })
          : t('{count} hidden connections', { count: connectionCount })}
      </div>
    );
  }

  return (
    // px-1 keeps the connection buttons clear of the node card's
    // `overflow-hidden` edge so the navigation highlight ring (box-shadow spread)
    // shows in full instead of being clipped on the outer side.
    <div className="node-connections mb-3 px-1">
      <ConnectionsSectionHeader
        hasInputs={inputs.length > 0}
        hasOutputs={outputs.length > 0}
        expanded={expanded}
        onToggle={() => toggleExpanded(nodeHierarchicalKey)}
      />

      <Collapsible open={expanded}>
        <div className="grid grid-cols-2 gap-3 pt-1.5">
          <div>
            {inputs.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {inputEntries.filter((entry) => entry.shown).map(({ slot: input, slotIndex }) => (
                <ConnectionButton
                  key={`input-${slotIndex}`}
                  slot={input}
                  nodeId={nodeId}
                  direction="input"
                  slotIndex={slotIndex}
                  isRequired={requiredInputNames.has(input.name)}
                />
              ))}
            </div>
            )}
          </div>

          <div className="flex flex-col items-end">
            {outputs.length > 0 && (
            <div className="flex flex-col gap-1.5 w-full items-end">
              {outputEntries.filter((entry) => entry.shown).map(({ slot: output, slotIndex }) => (
                <ConnectionButton
                  key={`output-${slotIndex}`}
                  slot={output}
                  nodeId={nodeId}
                  direction="output"
                  slotIndex={slotIndex}
                />
              ))}
            </div>
            )}
          </div>
        </div>
        {foldedCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAll(workflowKey, nodeHierarchicalKey, true)}
            aria-expanded={false}
            data-connection-overflow="more"
            className="mt-1.5 flex min-h-11 w-full items-center gap-2 rounded-lg border border-white/10 bg-slate-950/60 px-3 text-left text-xs text-slate-400 hover:bg-slate-900/80"
          >
            <span className="font-semibold text-slate-200">
              {foldedCount === 1
                ? t('{count} more connection', { count: foldedCount })
                : t('{count} more connections', { count: foldedCount })}
            </span>
            <span className="min-w-0 truncate">
              {foldedInputs.length > 0 && t('{count} in', { count: foldedInputs.length })}
              {foldedInputs.length > 0 && foldedOutputs.length > 0 && ' · '}
              {foldedOutputs.length > 0 && t('{count} out', { count: foldedOutputs.length })}
              {foldedLinked > 0 && (
                <>
                  {' · '}
                  <span className="text-cyan-300">{t('{count} linked', { count: foldedLinked })}</span>
                </>
              )}
            </span>
            <ChevronDownIcon className="ml-auto h-4 w-4 shrink-0" />
          </button>
        )}
        {showAll && canFold && (
          <button
            type="button"
            onClick={() => {
              setShowAll(workflowKey, nodeHierarchicalKey, false);
              clearRevealed(nodeHierarchicalKey);
            }}
            aria-expanded
            data-connection-overflow="fewer"
            className="mt-1.5 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-slate-950/60 px-3 text-xs text-slate-400 hover:bg-slate-900/80"
          >
            {t('Show fewer')}
            <ChevronDownIcon className="h-4 w-4 rotate-180" />
          </button>
        )}
      </Collapsible>
    </div>
  );
}
