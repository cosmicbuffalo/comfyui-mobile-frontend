import { flushDomHosts } from '@/domHost/bridge';
import { useQueueStore } from '@/hooks/useQueue';
import { isWorkflowModified, useWorkflowStore } from '@/hooks/useWorkflow';
import { tabsForSavedWorkflow } from '@/hooks/useWorkflow/sessions';
import { resolveWorkflowTabRunKey } from './workflowTabActivity';

/**
 * A save replaced `filename`: another tab holding the old file must not save
 * over the new one. A clean, idle tab closes. One with changes or a run stays
 * open as an unsaved workflow.
 */
export function releaseReplacedTabs(filename: string, savingId: string | null) {
  const replaced = [...tabsForSavedWorkflow(useWorkflowStore.getState(), filename)]
    .filter((id) => id !== savingId);
  if (replaced.length === 0) return;

  // Check for desktop panel edits before closing a clean destination tab.
  flushDomHosts();
  const queue = useQueueStore.getState();
  const runningPromptIds = queue.running.map((item) => item.prompt_id);
  const waiting = [...queue.pending.map((item) => item.prompt_id), ...Object.keys(queue.shadowQueueJobs)];
  for (const id of replaced) {
    const state = useWorkflowStore.getState();
    const tab = state.activeSessionId === id ? state : state.parkedSessions[id];
    if (tab?.workflowSource?.type !== 'user') continue;
    // Keep the editor available for output routing and the next loop run.
    const busy = state.infiniteLoopSessionId === id || state.isLoadingBySession[id] || tab.isExecuting || resolveWorkflowTabRunKey({
      sessionId: id,
      activeSessionId: state.activeSessionId,
      sessionExecutingPromptId: tab.executingPromptId,
      runningPromptIds,
      promptToSession: state.promptToSession,
    }) !== null || waiting.some((promptId) => state.promptToSession[promptId] === id);
    if (busy || isWorkflowModified(tab.workflow, tab.originalWorkflow)) {
      state.repointSavedWorkflow(tab.workflowSource.filename, null, id);
    } else {
      state.closeSession(id);
    }
  }
}
