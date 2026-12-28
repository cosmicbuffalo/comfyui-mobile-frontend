import type { Workflow } from '@/api/types';
import { carryExecuted } from '@/utils/controlMode';
import { runRecord } from '@/utils/seedBump';
import { resolveNodeByHierarchicalKey, resolveScopeForHierarchicalKey } from '@/utils/canonicalWorkflowOps';
import { recordModelResult } from '@/utils/load3dState';
import type { WorkflowSet } from './state';

/**
 * Records on a tab's nodes what stock writes there without marking the workflow
 * edited: `record` patches the loaded baseline too, as no undo step.
 */
export function recordOnTab(set: WorkflowSet, sessionId: string | null, record: (workflow: Workflow) => Workflow): void {
  runRecord(() => set((state) => {
    const parked = sessionId && sessionId !== state.activeSessionId;
    const held = parked ? state.parkedSessions[sessionId] : state;
    if (!held) return {};
    const workflow = held.workflow && record(held.workflow);
    const originalWorkflow = held.originalWorkflow && record(held.originalWorkflow);
    if (workflow === held.workflow && originalWorkflow === held.originalWorkflow) return {};
    carryExecuted(held.originalWorkflow, originalWorkflow);
    const patch = { workflow, originalWorkflow };
    return parked
      ? { parkedSessions: { ...state.parkedSessions, [sessionId]: { ...state.parkedSessions[sessionId], ...patch } } }
      : patch;
  }));
}

/** A node's model output, as stock's 3D viewer records it for the next run. */
export function recordModelOutput(
  set: WorkflowSet,
  sessionId: string | null,
  itemKeys: string[],
  output: unknown,
): void {
  // Most outputs are images; only a model one is worth a store write.
  const data = output as { '3d'?: unknown; result?: unknown };
  if (!data['3d'] && !data.result) return;
  recordOnTab(set, sessionId, (workflow) => {
    const targets = new Set<string>();
    for (const itemKey of itemKeys) {
      const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
      const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
      if (node) targets.add(`${scope.subgraphId ?? ''}|${node.id}`);
    }
    return recordModelResult(workflow, targets, output);
  });
}
