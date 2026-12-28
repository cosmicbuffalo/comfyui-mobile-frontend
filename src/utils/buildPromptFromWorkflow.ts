import { dedupeSubgraphNodeIds } from '@/utils/dedupeSubgraphNodeIds';
import { normalizeConfiguredTopology } from '@/utils/normalizeConfiguredTopology';
import { restoreSchemaWidgetInputs } from '@/utils/restoreSchemaWidgetInputs';
import { buildPromptMetadata } from '@/utils/promptMetadata';
import type { NodeTypes, Workflow } from '@/api/types';
import { expandWorkflowSubgraphs, isInertMode } from '@/utils/expandWorkflowSubgraphs';
import { buildMissingNodePromptInputs, buildWorkflowPromptInputs, getNodeWidgetIndexMap } from '@/utils/workflowInputs';
import { isHostedVirtualNode, isUninstalledNodeType } from '@/utils/missingNodes';
import { isRelayNode } from '@/utils/setGetNodes';
import { addUseEverywhereLinks, isUseEverywhereNode } from '@/utils/useEverywhere';
import { validateForUse } from '@/utils/workflowValidator';
import { restoreWidgetValues } from '@/utils/restoreWidgetValues';
import { getComfySettings } from '@/api/comfySettingsClient';
import { syncWiredNumberValues } from '@/utils/wiredNumbers';
import { afterPackWidgetsQueued } from '@/utils/packAfterQueued';
import { advanceValueControls } from '@/utils/valueControls';

// A missing node's entry has no class_type, as stock sends it.
type PromptEntry = { class_type: string; inputs: Record<string, unknown>; _meta: ReturnType<typeof buildPromptMetadata> };
export type QueuePrompt = Record<string, PromptEntry>;

/**
 * Classify every node of an expanded workflow and build its prompt entry: the
 * synchronous core shared by the queue, bulk process and buildPromptFromWorkflow.
 */
function buildExpandedPrompt(
  expanded: Workflow,
  promptKeyMap: Map<number, string>,
  nodeTypes: NodeTypes,
  seedOverrides?: Record<number, number>,
  keepFilenameTokens?: boolean,
): QueuePrompt {
  const prompt: QueuePrompt = {};
  const allowedNodeIds = new Set<number>();
  const classTypeById = new Map<number, string>();

  for (const node of expanded.nodes) {
    // Bypassed (4) and muted (2) nodes are both absent from ComfyUI's
    // prompt; resolveSource treats mode-2 sources as gone, so emitting
    // a muted node here would strand its consumers with null inputs.
    if (isInertMode(node.mode)) continue;
    // SetNode/GetNode are virtual relays: consumers already resolve
    // through them to the real source (resolveSource), so drop them
    // from the prompt. Leaving them out of allowedNodeIds means the
    // emit loop below skips them too.
    if (isRelayNode(node)) continue;
    // Anything Everywhere nodes are no-op broadcasters with no outputs;
    // their routing is already links. A `ue_convert` node is a real node
    // that also broadcasts, so it stays.
    if (isUseEverywhereNode(node)) continue;
    // A frontend-only node a desktop extension registered (isVirtualNode):
    // stock leaves it out; whatever it sends went in through applyToGraph.
    if (isHostedVirtualNode(node)) continue;
    // LiteGraph registers a node under its class name only.
    const classType = nodeTypes[node.type] ? node.type : null;
    if (classType) {
      allowedNodeIds.add(node.id);
      classTypeById.set(node.id, classType);
    } else if (isUninstalledNodeType(node, nodeTypes)) {
      allowedNodeIds.add(node.id);
    }
  }

  for (const node of expanded.nodes) {
    if (isInertMode(node.mode)) continue;
    const classType = classTypeById.get(node.id);
    const promptKey = promptKeyMap.get(node.id) ?? String(node.id);
    if (!classType) {
      if (allowedNodeIds.has(node.id)) {
        prompt[promptKey] = {
          inputs: buildMissingNodePromptInputs(expanded, nodeTypes, node, allowedNodeIds, promptKeyMap),
          _meta: buildPromptMetadata(node, node.type, ''),
        } as PromptEntry;
      }
      continue;
    }
    const inputs = buildWorkflowPromptInputs(
      expanded,
      nodeTypes,
      node,
      classType,
      allowedNodeIds,
      getNodeWidgetIndexMap(expanded, node),
      seedOverrides,
      promptKeyMap,
      keepFilenameTokens,
    );
    prompt[promptKey] = { class_type: classType, inputs, _meta: buildPromptMetadata(node, classType, nodeTypes[classType]?.display_name) };
  }
  return prompt;
}

// ── The queue-time steps, shared by queueWorkflow and bulk process ─────────

/**
 * The widget hooks desktop runs once a prompt was accepted (afterQueued), beside
 * the seed pass: every other control_after_generate, then the packs' widget steps. `queued`
 * is the workflow the prompt was built from.
 */
export function afterQueuePrompt(
  workflow: Workflow,
  queued: Workflow | null,
  nodeTypes: NodeTypes | null,
  advanceControls = true,
): Workflow {
  const advanced = advanceControls ? advanceValueControls(workflow, queued, nodeTypes) : workflow;
  return afterPackWidgetsQueued(advanced, queued, nodeTypes);
}

/** VHS's graphToPrompt hook stamps its output settings from the user's ComfyUI settings. */
export async function readVhsQueueSettings(
  nodeTypes: NodeTypes,
  snapshot?: Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (!nodeTypes.VHS_VideoCombine) return {};
  try {
    const settings = await (snapshot ?? getComfySettings());
    return {
      VHS_latentpreviewrate: settings['VHS.LatentPreviewRate'] ?? 0,
      VHS_MetadataImage: settings['VHS.MetadataImage'] ?? true,
      VHS_KeepIntermediate: settings['VHS.KeepIntermediate'] ?? true,
    };
  } catch (error) {
    console.warn('[vhs] Could not read the VHS settings; sending the workflow\'s own', error);
    return {};
  }
}

/**
 * Build the prompt a queued run sends from an expanded workflow: the pack
 * settings its inputs read, then every node's entry.
 */
export async function buildQueuePrompt(
  expanded: Workflow,
  promptKeyMap: Map<number, string>,
  nodeTypes: NodeTypes,
  seedOverrides?: Record<number, number>,
): Promise<QueuePrompt> {
  return buildExpandedPrompt(expanded, promptKeyMap, nodeTypes, seedOverrides);
}

/**
 * Convert a canonical workflow into the ComfyUI `/api/prompt` execution map
 * (`{ [promptKey]: { class_type, inputs } }`).
 *
 * The synchronous validate → expand → classify → build-inputs pipeline, for
 * callers that need the prompt a workflow describes rather than a run of it.
 *
 * It leaves out every queue-time step (controller settling, pack settings,
 * server refreshes, run checks).
 */
export function buildPromptFromWorkflow(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  options?: { keepFilenameTokens?: boolean },
): Record<string, unknown> {
  // Repair link/slot consistency before building the prompt — the prompt is
  // built from inputs[].link, so a stale link would silently drop a branch.
  const restored = restoreSchemaWidgetInputs(restoreWidgetValues(normalizeConfiguredTopology(dedupeSubgraphNodeIds(workflow)), nodeTypes), nodeTypes);
  const synced = syncWiredNumberValues(restored, nodeTypes, node => node.type === 'PrimitiveNode');
  const validated = validateForUse(synced, nodeTypes);

  // Expand subgraph placeholders to flat prompt keys (e.g. "50:7"), once Use
  // Everywhere's broadcasts are links like UE makes them at queue time.
  const { workflow: expanded, promptKeyMap } = expandWorkflowSubgraphs(addUseEverywhereLinks(validated, nodeTypes), nodeTypes);

  return buildExpandedPrompt(expanded, promptKeyMap, nodeTypes, undefined, options?.keepFilenameTokens);
}
