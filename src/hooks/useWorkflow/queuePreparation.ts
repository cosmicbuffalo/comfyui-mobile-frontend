import type { NodeTypes, Workflow } from '@/api/types';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { buildQueuePrompt } from '@/utils/buildPromptFromWorkflow';
import { expandWorkflowSubgraphs } from '@/utils/expandWorkflowSubgraphs';
import { obfuscateQueuedInputPaths } from '@/utils/inputPathAliases';
import { applyViewportValues } from '@/utils/load3dPrompt';
import { writeNamedWidgetValues } from '@/utils/restoreWidgetValues';
import { addUseEverywhereLinks } from '@/utils/useEverywhere';
import { validateAndNormalizeWorkflow, validateForUse } from '@/utils/workflowValidator';
import { stripWorkflowClientMetadata } from './metadataNormalization';
import { applySeedOverridesForExpansion } from './seedExpansion';

export function expandForQueue(workflow: Workflow, nodeTypes: NodeTypes, seedOverrides?: Record<string, number>) {
  const validated = validateForUse(workflow, nodeTypes);
  // Resolve promoted seed sentinels only on the copy being expanded.
  const ready = seedOverrides ? applySeedOverridesForExpansion(validated, nodeTypes, seedOverrides) : validated;
  return expandWorkflowSubgraphs(addUseEverywhereLinks(ready, nodeTypes), nodeTypes);
}

export async function prepareQueuePrompt(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  expanded = expandForQueue(workflow, nodeTypes),
  seedOverrides?: Record<number, number>,
) {
  const prompt = await buildQueuePrompt(expanded.workflow, expanded.promptKeyMap, nodeTypes, seedOverrides);
  const cameraWrites = await applyViewportValues(prompt, workflow, nodeTypes);
  return { prompt, cameraWrites };
}

export async function prepareQueuePayload(prompt: Record<string, unknown>, workflow: Workflow, nodeTypes: NodeTypes) {
  const embedded = validateAndNormalizeWorkflow(stripWorkflowClientMetadata(workflow), nodeTypes);
  if (!useGenerationSettingsStore.getState().obfuscateSharedInputPaths) return { prompt, workflow: embedded };
  // Read host values by slot, then regenerate their named copies after aliasing.
  const hidden = await obfuscateQueuedInputPaths(prompt, validateForUse(embedded, nodeTypes), nodeTypes);
  return { prompt: hidden.prompt, workflow: writeNamedWidgetValues(hidden.workflow, nodeTypes) };
}
