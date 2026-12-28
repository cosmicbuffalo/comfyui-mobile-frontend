import { syncWiredNumberValues } from './wiredNumbers';
import type { Workflow } from '@/api/types';
import { stripWorkflowClientMetadata, useWorkflowStore } from '@/hooks/useWorkflow';
import { validateAndNormalizeWorkflow } from '@/utils/workflowValidator';

export function getWorkflowForPersistence(
  canonicalWorkflow: Workflow | null,
): Workflow | null {
  if (!canonicalWorkflow) {
    return null;
  }
  const nodeTypes = useWorkflowStore.getState().nodeTypes;
  const synced = nodeTypes ? syncWiredNumberValues(canonicalWorkflow, nodeTypes) : canonicalWorkflow;
  const stripped = stripWorkflowClientMetadata(synced);
  return validateAndNormalizeWorkflow(stripped, nodeTypes);
}
