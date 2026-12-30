import { getComfySettings } from '@/api/comfySettingsClient';
import { responseErrorMessage } from '@/api/client/errorMessage';
import { trackPreparingRun } from '@/hooks/usePreparingRuns';
import { readHostOrders } from '@/domHost/start';
import { whenOrdersRead } from '@/domHost/orderPending';
import { applyDomHostVirtualNodes, dispatchDomHostMessage, flushDomHosts, passPromptThroughDomHost, queueThroughDomHost, runDomHostQueueHook, serializeDomHostPrompt } from '@/domHost/bridge';
import { applyAllPrimitivesToGraph } from "@/utils/primitiveWriteThrough";
import {t} from "@/i18n";
import type {Workflow, WorkflowNode} from "@/api/types";
import {useWorkflowErrorsStore, type NodeError} from "@/hooks/useWorkflowErrors";
import * as api from "@/api/client";
import {useQueueStore} from "@/hooks/useQueue";
import {collectQueueSeeds, computeQueueWorkflowDiff, selectDiffBase, withoutSeedFieldChanges} from "@/utils/workflowDiff";
import {QUEUE_WORKFLOW_LABEL_EXTRA_DATA_KEY} from "@/utils/queueWorkflowLabel";
import {useSeedStore} from "@/hooks/useSeed";
import {effectivePreviewMethod, previewMethodExtraData, useGenerationSettingsStore} from "@/hooks/useGenerationSettings";
import {obfuscateQueuedInputPaths} from "@/utils/inputPathAliases";
import { syncWiredNumberValues } from "@/utils/wiredNumbers";
import {advanceValueControls} from "@/utils/valueControls";
import {readControlBefore, keepFirstRunValues, recordOrdinaryRun} from "@/utils/controlMode";
import {afterQueuePrompt, buildQueuePrompt, readVhsQueueSettings} from "@/utils/buildPromptFromWorkflow";
import {expandWorkflowSubgraphs} from "@/utils/expandWorkflowSubgraphs";
import {type SeedMode, isSpecialSeedValue, findSeedWidgetIndex, getWidgetIndexForInput, generateSeedFromNode, clampSeedToNodeBounds, hasSeedControlWidget, findSeedControlWidgetIndex, nodeTypeStripsSeedControl, resolveSpecialSeedToUse, stepSeedValue, getSeedInputOptions} from "@/utils/seedUtils";
import {injectMarketingNote} from "@/utils/marketingNote";
import {collectOasisPreviewIoIds, ensureOasisPreviewIoIds} from "@/utils/nodeFrontendPreviews";
import {addUseEverywhereLinks} from "@/utils/useEverywhere";
import {isNetworkFetchError} from "@/utils/networkFetchError";
import { isSubgraphPlaceholder, findSubgraph } from "@/utils/canonicalWorkflowOps";
import {materializePromotedValues, nextPromotedNumericValue, promotedSeedValueBelowHost, promotedSeedValueSource, resolvePromotedSeedControls, type PromotedSeedControl} from "@/utils/promotedSeedControls";
import {resolveNodeIdentityFromHierarchicalKey} from "@/utils/workflowHierarchy";
import {validateAndNormalizeWorkflow, validateForUse} from "@/utils/workflowValidator";
import {writeNamedWidgetValues} from "@/utils/restoreWidgetValues";
import {applyWidgetVariation, formatVariationValue} from "@/utils/widgetVariations";
import {HIDDEN_WORKFLOW_EXTRA_DATA_KEY, isWorkflowHidden} from "@/utils/workflowHidden";
import {promptLoadsHiddenFile} from "@/utils/hiddenInputReferences";
import {useOutputsStore} from "@/hooks/useOutputs";
import {stripWorkflowClientMetadata} from "./metadataNormalization";
import {applySeedOverridesForExpansion, buildSubgraphSeedWidgetDescriptors, inferSeedMode} from "./seedExpansion";
import {capPromptToSession} from "./sessions";
import {getWorkflowSignature} from "./signature";
import {queueWorkflowLabel, yieldToBrowserPaint} from "./helpers";
import {isUnknownSession, patchParkedSession, patchSessionWorkflow, resolveWriteTarget, writeNodeKeyedField} from "./writeTarget";
import type {SeedLastValues, WorkflowGet, WorkflowSet, WorkflowState} from "./state";
import {createApplyNodeErrors} from "./nodeErrors";
import {applyBoundingBoxResult, readBoundingBoxOutput} from '@/utils/boundingBoxes';
import {captureQueuedWebcams} from '@/utils/webcamCapture';
import {runSeedBump} from '@/utils/seedBump';
import {applyViewportValues, writeCameraConfigs} from '@/utils/load3dPrompt';
import {recordOnTab} from './runRecords';
import {collectAllWorkflowNodes} from '@/utils/workflowNodes';

let queueLatentSeq = 0;

/** How long a Run waits for the server's node definitions before giving up. */
export const NODE_TYPES_WAIT_MS = 30_000;

/** Resolves once node types are in the store, or after NODE_TYPES_WAIT_MS without them. */
function whenNodeTypesLoad(get: WorkflowGet): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + NODE_TYPES_WAIT_MS;
    const check = () => {
      if (get().nodeTypes || Date.now() >= deadline) resolve();
      else setTimeout(check, 100);
    };
    check();
  });
}

export function createExecutionActions(set: WorkflowSet, get: WorkflowGet) {
    const applyNodeErrors = createApplyNodeErrors(set, get);

const setExecutionState: WorkflowState["setExecutionState"] = (
  isExecuting,
  executingNodeHierarchicalKey,
  executingPromptId,
  progress,
  executingNodePath,
  sessionId,
) => {
  set((state) => {
    // Route execution updates for a parked (background-executing) session
    // into its snapshot. Only the scalar execution fields are tracked
    // there; per-node duration stats are intentionally skipped for
    // non-visible sessions.
    const parked = resolveWriteTarget(state, sessionId);
    if (parked) {
      const identity =
        isExecuting && executingNodeHierarchicalKey && parked.workflow
          ? resolveNodeIdentityFromHierarchicalKey(
              parked.workflow,
              executingNodeHierarchicalKey,
              parked.pointerByHierarchicalKey,
            )
          : null;
      const nextPromptId = isExecuting
        ? (executingPromptId ?? parked.executingPromptId)
        : null;
      return {
        parkedSessions: {
          ...state.parkedSessions,
          [sessionId as string]: {
            ...parked,
            isExecuting,
            progress,
            executingPromptId: nextPromptId,
            executingNodeId: isExecuting
              ? (identity ? String(identity.nodeId) : parked.executingNodeId)
              : null,
            executingNodeHierarchicalKey: isExecuting
              ? (executingNodeHierarchicalKey ??
                 parked.executingNodeHierarchicalKey)
              : null,
            executingNodePath: isExecuting
              ? (executingNodePath !== undefined
                  ? executingNodePath
                  : parked.executingNodePath)
              : null,
          },
        },
      };
    }

    const now = Date.now();
    const resolvedExecutingNodeId =
      isExecuting && executingNodeHierarchicalKey && state.workflow
        ? (() => {
            const identity = resolveNodeIdentityFromHierarchicalKey(
              state.workflow,
              executingNodeHierarchicalKey,
              state.pointerByHierarchicalKey,
            );
            return identity ? String(identity.nodeId) : null;
          })()
        : null;
    const nextExecutingPromptId = isExecuting
      ? (executingPromptId ?? state.executingPromptId)
      : null;
    const promptChanged =
      Boolean(nextExecutingPromptId) &&
      nextExecutingPromptId !== state.executingPromptId;
    const nextExecutingNodeId = !isExecuting
      ? null
      : resolvedExecutingNodeId !== null
        ? resolvedExecutingNodeId
        : promptChanged
          ? null
          : state.executingNodeId;
    const nextExecutingHierarchicalKey = !isExecuting
      ? null
      : executingNodeHierarchicalKey !== null
        ? executingNodeHierarchicalKey
        : promptChanged
          ? null
          : state.executingNodeHierarchicalKey;
    const nextExecutingNodePath = !isExecuting
      ? null
      : executingNodePath !== undefined
        ? executingNodePath
        : promptChanged
          ? null
          : state.executingNodePath;
    const nextState: Partial<WorkflowState> = {
      isExecuting,
      executingNodeId: nextExecutingNodeId,
      executingNodeHierarchicalKey: nextExecutingHierarchicalKey,
      executingNodePath: nextExecutingNodePath,
      executingPromptId: nextExecutingPromptId,
      progress,
    };

    if (!isExecuting) {
      if (state.executionStartTime && state.workflow) {
        const durationMs = now - state.executionStartTime;
        const signature = getWorkflowSignature(state.workflow);
        const prev = state.workflowDurationStats[signature];
        const count = (prev?.count ?? 0) + 1;
        const avgMs = prev
          ? (prev.avgMs * prev.count + durationMs) / count
          : durationMs;
        nextState.workflowDurationStats = {
          ...state.workflowDurationStats,
          [signature]: { avgMs, count },
        };
      }
      nextState.executionStartTime = null;
      return nextState;
    }

    if (promptChanged) {
      nextState.executionStartTime = now;
    }

    return nextState;
  });
};

const setNodeOutput: WorkflowState["setNodeOutput"] = (
  itemKey,
  images,
  sessionId,
) => {
  set((state) =>
    writeNodeKeyedField(state, sessionId, itemKey, "nodeOutputs", images),
  );
};

const setNodeComparerOutput: WorkflowState["setNodeComparerOutput"] = (
  itemKey,
  output,
  sessionId,
) => {
  set((state) =>
    writeNodeKeyedField(
      state,
      sessionId,
      itemKey,
      "nodeComparerOutputs",
      output,
    ),
  );
};

const setNodeTextOutput: WorkflowState["setNodeTextOutput"] = (
  itemKey,
  text,
  sessionId,
) => {
  set(state => writeNodeKeyedField(state, sessionId, itemKey, "nodeTextOutputs", text));
};

const clearNodeOutputs: WorkflowState["clearNodeOutputs"] = () => {
  set({ nodeOutputs: {}, nodeKjPreviews: {}, nodeComparerOutputs: {}, nodeTextOutputs: {}, nodeBoundingBoxOutputs: {} });
};

const setNodeBoundingBoxResult: WorkflowState["setNodeBoundingBoxResult"] = (key, output, sessionId) => {
  set(state => {
    if (isUnknownSession(state, sessionId)) return {};
    const workflowPatch = patchSessionWorkflow(
      state,
      sessionId,
      workflow => applyBoundingBoxResult(workflow, state.nodeTypes, key, output),
    );
    const outputPatch = writeNodeKeyedField(
      { ...state, ...workflowPatch },
      sessionId,
      key,
      "nodeBoundingBoxOutputs",
      readBoundingBoxOutput(output),
    );
    return { ...workflowPatch, ...outputPatch };
  });
};

const setLatentPreviewTiles: WorkflowState["setLatentPreviewTiles"] = (urls, itemKey, sessionId) => {
  const state = get();
  const parked = resolveWriteTarget(state, sessionId);
  const target = parked ?? state;
  const fresh = urls.filter((url): url is string => Boolean(url));
  if (!itemKey || (sessionId && sessionId !== state.activeSessionId && !parked)) { fresh.forEach((url) => URL.revokeObjectURL(url)); return; }
  // The node card renders whatever is current, so the outgoing frames are
  // never referenced again once this set() commits — unlike the queue
  // card, which needs the one-generation buffer below.
  const previousTiles = target.latentPreviewTiles?.[itemKey];
  const previousSingle = target.latentPreviews?.[itemKey];
  const retired = new Set<string>(previousTiles
    ? previousTiles.filter((url): url is string => Boolean(url))
    : (previousSingle ? [previousSingle] : []));
  for (const url of fresh) retired.delete(url);
  retired.forEach((url) => URL.revokeObjectURL(url));

  const first = fresh[0];
  set((state) => {
    const latentPreviews = { ...target.latentPreviews };
    if (first) latentPreviews[itemKey] = first;
    else delete latentPreviews[itemKey];
    const latentPreviewTiles = { ...target.latentPreviewTiles };
    if (urls.length > 1) latentPreviewTiles[itemKey] = urls;
    else delete latentPreviewTiles[itemKey];
    const patch = { latentPreviews, latentPreviewTiles };
    return parked ? patchParkedSession(state, sessionId!, patch) : patch;
  });
};

const setLatentPreview: WorkflowState["setLatentPreview"] = (url, itemKey, sessionId) => {
  setLatentPreviewTiles([url], itemKey, sessionId);
};

// Completion retains binary-only output frames in their existing URL-owning map.
// Explicit resets and execution errors still release everything.
const clearAllLatentPreviews: WorkflowState["clearAllLatentPreviews"] = (sessionId, keepBinaryOutputs = false) => {
  const state = get();
  const parked = sessionId !== undefined && sessionId !== state.activeSessionId
    ? (sessionId ? state.parkedSessions[sessionId] : undefined)
    : null;
  if (parked === undefined) return;
  const target = parked ?? state;
  const nodes = target.workflow ? collectAllWorkflowNodes(target.workflow) : [];
  const retained = new Set(nodes.filter(node => keepBinaryOutputs && node.type === 'SaveImageWebsocket'
    && !target.nodeOutputs?.[String(node.id)]?.length).map(node => node.itemKey));
  const latentPreviews = Object.fromEntries(Object.entries(target.latentPreviews ?? {}).filter(([key]) => retained.has(key)));
  const latentPreviewTiles = Object.fromEntries(Object.entries(target.latentPreviewTiles ?? {}).filter(([key]) => retained.has(key)));
  const revoked = new Set<string>();
  for (const [key, url] of Object.entries(target.latentPreviews ?? {})) if (!retained.has(key)) revoked.add(url);
  for (const [key, tiles] of Object.entries(target.latentPreviewTiles ?? {})) {
    if (!retained.has(key)) for (const url of tiles) if (url) revoked.add(url);
  }
  revoked.forEach((url) => URL.revokeObjectURL(url));
  const patch = { latentPreviews, latentPreviewTiles };
  set(parked ? patchParkedSession(state, sessionId as string, patch) : patch);
};

const setQueueLatentPreviewTiles: WorkflowState["setQueueLatentPreviewTiles"] = (
  promptId,
  urls,
) => {
  const fresh = urls.filter((url): url is string => Boolean(url));
  if (!promptId || fresh.length === 0) { fresh.forEach((url) => URL.revokeObjectURL(url)); return; }
  const prev = get().latentPreviewByPrompt[promptId];
  // Keep a one-frame buffer: revoke the frames TWO generations back (which the
  // card has long stopped referencing) but keep the immediately-previous
  // set alive, so a still-decoding displayed frame is never revoked out
  // from under the <img>. Without this the streaming previews would still be
  // freed each step, but the currently-shown one stays valid.
  const retired = new Set<string>();
  if (prev?.prevTiles) {
    for (const url of prev.prevTiles) {
      if (url) retired.add(url);
    }
  } else if (prev?.prevUrl) {
    retired.add(prev.prevUrl);
  }
  // A tile that has not changed this generation is carried forward by
  // reference, so it must survive the retirement sweep.
  for (const url of fresh) retired.delete(url);
  retired.forEach((url) => URL.revokeObjectURL(url));

  queueLatentSeq += 1;
  set((state) => ({
    latentPreviewByPrompt: {
      ...state.latentPreviewByPrompt,
      [promptId]: {
        url: fresh[0],
        prevUrl: prev?.url,
        seq: queueLatentSeq,
        ...(urls.length > 1 ? { tiles: urls, prevTiles: prev?.tiles } : {}),
      },
    },
  }));
};

const setQueueLatentPreview: WorkflowState["setQueueLatentPreview"] = (promptId, url) => {
  setQueueLatentPreviewTiles(promptId, [url]);
};

// Revoke + drop every prompt's latent preview. Called at run start (not at
// run end) so the just-finished run's last frame keeps painting in the
// queue card until its real output decodes and swaps in — avoiding a flash
// of a revoked blob URL.

const clearQueueLatentPreviews: WorkflowState["clearQueueLatentPreviews"] = () => {
  const previews = get().latentPreviewByPrompt;
  if (Object.keys(previews).length === 0) return;
  const revoked = new Set<string>();
  for (const entry of Object.values(previews)) {
    revoked.add(entry.url);
    if (entry.prevUrl) revoked.add(entry.prevUrl);
    for (const url of entry.tiles ?? []) if (url) revoked.add(url);
    for (const url of entry.prevTiles ?? []) if (url) revoked.add(url);
  }
  revoked.forEach((url) => URL.revokeObjectURL(url));
  set({ latentPreviewByPrompt: {} });
};

const addPromptOutputs: WorkflowState["addPromptOutputs"] = (
  promptId,
  images,
  sessionId,
) => {
  if (!promptId || images.length === 0) return;
  set((state) => {
    const parked = resolveWriteTarget(state, sessionId);
    if (parked) {
      return patchParkedSession(state, sessionId as string, {
        promptOutputs: {
          ...parked.promptOutputs,
          [promptId]: [
            ...(parked.promptOutputs[promptId] ?? []),
            ...images,
          ],
        },
      });
    }
    return {
      promptOutputs: {
        ...state.promptOutputs,
        [promptId]: [...(state.promptOutputs[promptId] ?? []), ...images],
      },
    };
  });
};

const clearPromptOutputs: WorkflowState["clearPromptOutputs"] = (
  promptId,
  sessionId,
) => {
  if (!promptId) {
    set((state) => {
      // When a session is named, scope the clear to that session only —
      // a single session's event must never wipe every tab's outputs/routing.
      if (sessionId) {
        const parked = resolveWriteTarget(state, sessionId);
        if (parked) {
          return patchParkedSession(state, sessionId as string, {
            promptOutputs: {},
          });
        }
        return { promptOutputs: {} };
      }
      // Only a truly unscoped call (no promptId AND no sessionId) clears all.
      const parkedSessions = Object.fromEntries(
        Object.entries(state.parkedSessions).map(([sid, snap]) => [
          sid,
          { ...snap, promptOutputs: {} },
        ]),
      );
      return {
        promptOutputs: {},
        parkedSessions,
        promptToSession: {},
      };
    });
    return;
  }
  set((state) => {
    const parked = resolveWriteTarget(state, sessionId);
    // Intentionally leave the promptToSession entry in place: it's bounded
    // by capPromptToSession and pruned on session close, and keeping it
    // means a late straggler message for this finished prompt still routes
    // to its owning tab instead of falling back to the active one.
    if (parked) {
      if (!parked.promptOutputs[promptId]) return {};
      const nextPromptOutputs = { ...parked.promptOutputs };
      delete nextPromptOutputs[promptId];
      return patchParkedSession(state, sessionId as string, {
        promptOutputs: nextPromptOutputs,
      });
    }
    if (!state.promptOutputs[promptId]) return {};
    const next = { ...state.promptOutputs };
    delete next[promptId];
    return { promptOutputs: next };
  });
};

const setRunCount: WorkflowState["setRunCount"] = (count) => {
  set({ runCount: Math.max(1, Math.floor(count)) });
};

const markConsumedHiddenInput: WorkflowState["markConsumedHiddenInput"] = () => {
  // Sticky: never cleared by removing the input again. Cleared only when the
  // tab's content is (loading another workflow, or a new one).
  if (get().consumedHiddenInput) return;
  set({ consumedHiddenInput: true });
};

const setInfiniteLoop: WorkflowState["setInfiniteLoop"] = (val) => {
  // Toggling infinite mode for the visible session is the single source of
  // truth: enabling it for the active session implicitly disables it for
  // whichever other session previously held it.
  const { activeSessionId } = get();
  set({
    infiniteLoop: val,
    infiniteLoopSessionId: val ? activeSessionId : null,
    // Arming waits for an explicit Run; disarming clears the wait.
    infiniteLoopAwaitingRun: val,
  });
};

const setIsStopping: WorkflowState["setIsStopping"] = (val) => {
  set({ isStopping: val });
};

const setSavingSessionId: WorkflowState["setSavingSessionId"] = (id) => {
  set({ savingSessionId: id });
};

const setFollowQueue: WorkflowState["setFollowQueue"] = (followQueue) => {
  set({ followQueue });
};

const queueWorkflow: WorkflowState["queueWorkflow"] = async (
  count,
  requestedSessionId,
  isInfiniteReEnqueue,
  queueFront,
  variations,
  preparing,
) => {
  // The tab this Run belongs to is the one on screen when it was asked for;
  // every wait below can outlast a tab switch.
  const sessionId = requestedSessionId ?? get().activeSessionId;
  // Run is offered before the server's node definitions arrive; a Run tapped
  // then waits for them instead of failing.
  if (get().workflow && !get().nodeTypes) {
    const loaded = whenNodeTypesLoad(get);
    await (preparing ? loaded : trackPreparingRun(loaded));
  }
  // Saved values are read in the order the extension host reports for each
  // custom node; a Run before it has read them waits, as a wrapped Run does.
  // A tab that is not on screen has no host nodes: the host reads the order
  // of each of its types instead.
  const offscreen = sessionId != null && sessionId !== get().activeSessionId ? get().parkedSessions[sessionId]?.workflow : null;
  const nodeTypesForOrders = get().nodeTypes;
  const ordersRead = offscreen ? (nodeTypesForOrders ? readHostOrders(offscreen, nodeTypesForOrders) : null) : whenOrdersRead(get);
  if (ordersRead) await (preparing ? ordersRead : trackPreparingRun(ordersRead));
  // Desktop panels debounce their edits; take them before reading the workflow.
  flushDomHosts();
  // A failure belongs to the tab that asked for the Run, which may have been switched away from.
  const reportToRunTab = (message: string) => {
    const cur = get();
    if (sessionId == null || sessionId === cur.activeSessionId) useWorkflowErrorsStore.getState().setError(message);
    else if (cur.parkedSessions[sessionId]) useWorkflowErrorsStore.getState().setSessionError(sessionId, message);
  };
  // A Run goes through the app.queuePrompt wrappers desktop extensions
  // installed, as on desktop; their innermost call lands back here (preparing).
  // Only for the tab on screen: the extensions see that tab's graph.
  const onScreen = () => sessionId == null || sessionId === get().activeSessionId;
  if (!variations && !preparing && onScreen()) {
    let routed: Promise<boolean | null> | null = null;
    try {
      routed = queueThroughDomHost(count, Boolean(queueFront), { sessionId, isInfiniteReEnqueue, preparing: true }, onScreen);
    } catch (error) {
      routed = Promise.reject(error);
    }
    if (routed) {
      try {
        const queued = await trackPreparingRun(routed);
        if (queued !== null) return queued;
      } catch (error) {
        console.error("An extension's queue wrapper failed:", error);
        const failure = t("An extension failed while preparing the workflow.");
        reportToRunTab(failure);
        return false;
      }
    }
  }
  // graphToPrompt's first step: frontend-only nodes desktop extensions run
  // push their values into the graph. One that throws stops the run.
  try {
    applyDomHostVirtualNodes();
  } catch (error) {
    reportToRunTab(error instanceof Error ? error.message : String(error));
    return false;
  }
  flushDomHosts();
  const state = get();
  const sid = sessionId ?? state.activeSessionId;
  // A null sid (no sessions registered yet — e.g. tests that set workflow
  // directly) still targets the flat "active" fields.
  const isActive = sid == null || sid === state.activeSessionId;
  const parked = !isActive ? state.parkedSessions[sid!] : null;
  const nodeTypes = state.nodeTypes;
  const sourceWorkflow = isActive ? state.workflow : parked?.workflow ?? null;
  // Seeds: the seed store always mirrors the active session; parked
  // sessions carry their own seed maps in their snapshot.
  const seedModes = isActive
    ? useSeedStore.getState().seedModes
    : parked?.seedModes ?? {};
  const seedLastValues = isActive
    ? useSeedStore.getState().seedLastValues
    : parked?.seedLastValues ?? {};

  if (count < 1 || (!isActive && !parked)) return false;
  if (!sourceWorkflow || !nodeTypes) {
    useWorkflowErrorsStore
      .getState()
      .setError(t("Node types are still loading. Try again in a moment."));
    return false;
  }

  // Write helpers route per-iteration mutations to flat fields (active) or
  // the owning session's snapshot (parked).
  //
  // CRITICAL: these run AFTER awaits (the paint yield + each /api/prompt
  // round-trip). The user can switch tabs mid-enqueue, which folds this
  // session from active→parked. So each write must re-resolve where session
  // `sid` lives RIGHT NOW — trusting the captured `isActive` here would
  // write this enqueue's seed/workflow mutations into whatever tab became
  // active, silently overwriting it.
  const liveTarget = (): "active" | "parked" | "gone" => {
    const cur = get();
    if (sid == null || sid === cur.activeSessionId) return "active";
    if (sid && cur.parkedSessions[sid]) return "parked";
    return "gone"; // session was closed mid-flight — drop the write.
  };
  const writeWorkflow = (wf: Workflow) => {
    const target = liveTarget();
    if (target === "active") {
      runSeedBump(() => set({ workflow: wf }));
    } else if (target === "parked") {
      set((s) => ({
        parkedSessions: {
          ...s.parkedSessions,
          [sid!]: { ...s.parkedSessions[sid!], workflow: wf },
        },
      }));
    }
  };
  const writeSeedLastValues = (vals: SeedLastValues) => {
    const target = liveTarget();
    if (target === "active") {
      useSeedStore.getState().setSeedLastValues(vals);
    } else if (target === "parked") {
      set((s) => ({
        parkedSessions: {
          ...s.parkedSessions,
          [sid!]: { ...s.parkedSessions[sid!], seedLastValues: vals },
        },
      }));
    }
  };
  const writeExpandedMaps = (
    idMap: Record<string, string>,
    pathMap: Record<string, string>,
  ) => {
    const target = liveTarget();
    if (target === "active") {
      set({ expandedNodeIdMap: idMap, expandedNodePathMap: pathMap });
    } else if (target === "parked") {
      set((s) => ({
        parkedSessions: {
          ...s.parkedSessions,
          [sid!]: {
            ...s.parkedSessions[sid!],
            expandedNodeIdMap: idMap,
            expandedNodePathMap: pathMap,
          },
        },
      }));
    }
  };

  if (liveTarget() === "active") useWorkflowErrorsStore.getState().setError(null);
  if (liveTarget() === "active") set({ isLoading: true });
  if (sid) {
    set((s) => ({
      isLoadingBySession: { ...s.isLoadingBySession, [sid]: true },
    }));
  }

  try {
    await yieldToBrowserPaint();
    // Edits made while the run was being prepared stay in the session.
    const liveWorkflow = () => {
      const target = liveTarget();
      return target === "active" ? get().workflow : target === "parked" ? get().parkedSessions[sid!]?.workflow : null;
    };
    const startWorkflow = liveWorkflow() ?? sourceWorkflow;

    // Oasis preview results travel over an io_id-only websocket event.
    // Desktop's DOM widget normally mints that id, but it never runs in
    // this frontend, so guarantee a stable id before prompt construction
    // and persist it into the canonical workflow for event routing.
    const reservedOasisIds = [
      ...(isActive ? [] : [state.workflow]),
      ...Object.entries(state.parkedSessions)
        .filter(([otherSid]) => isActive || otherSid !== sid)
        .map(([, snapshot]) => snapshot.workflow),
    ].flatMap((otherWorkflow) => (
      collectOasisPreviewIoIds(otherWorkflow, nodeTypes)
    ));
    // graphToPrompt runs every PrimitiveNode's applyToGraph before it
    // serializes, so the targets hold what the primitives send.
    let currentWorkflow = applyAllPrimitivesToGraph(ensureOasisPreviewIoIds(
      syncWiredNumberValues(startWorkflow, nodeTypes, node => node.type === 'PrimitiveNode'),
      nodeTypes,
      undefined,
      reservedOasisIds,
    ), nodeTypes);
    if (currentWorkflow !== startWorkflow) writeWorkflow(currentWorkflow);
    let nextSeedLastValues: SeedLastValues = { ...seedLastValues };
    // Promoted seeds whose placeholder holds no value execute the inner
    // widget's own value, so that is the one a control advances. Collected
    // while the placeholders are processed ("subgraphId:nodeId" -> index ->
    // seed) and applied once every definition has been walked.
    let pendingInteriorSeeds = new Map<string, Map<number, number>>();

    // Process seed mode for a single node; mutates seedOverrides and
    // nextSeedLastValues in-place. Overrides are keyed by scoped key
    // ("nodeId" at root, "subgraphId:nodeId" inside a definition) so a
    // root node and an inner node sharing a numeric ID can't clobber
    // each other; queueing remaps them to expanded node IDs.
    // Seeds are handled in two passes, the order stock uses by default
    // (Comfy.WidgetControlMode "after"): a control_after_generate never
    // changes the seed a run is sent with -- the run executes the value as it
    // stands, and the control advances it for the NEXT run once this one is
    // queued. "prepare" runs before the prompt is built and settles only what
    // can never be sent as-is (-1/-2/-3 values, and seeds whose mode is our
    // own store's rather than a control widget's). "advance" runs after a
    // successful queue and applies every control_after_generate.
    const processSeedNode = (
      sourceNode: WorkflowNode,
      seedOverrides: Record<string, number>,
      scopeSubgraphId: string | null,
      phase: "prepare" | "advance",
      baselineWorkflow?: Workflow,
      baselineNode?: WorkflowNode,
    ): WorkflowNode => {
      const isPlaceholder = isSubgraphPlaceholder(sourceNode, currentWorkflow);
      // Every promoted seed whose interior widget carries control_after_generate
      // advances on its own, from THAT control -- stock's
      // applyPromotedWidgetControl. The placeholder owns each value; the
      // interior node owns each mode. The single-seed path below is left with
      // the seeds this does not cover (no interior control, or a legacy
      // sentinel still in the slot).
      const controlledSeedIndices = new Set<number>();
      let node = sourceNode;
      if (isPlaceholder && Array.isArray(sourceNode.widgets_values)) {
        const writes: Array<{ control: PromotedSeedControl; next: number }> = [];
        const baselineControls = baselineWorkflow && baselineNode
          ? resolvePromotedSeedControls(baselineWorkflow, nodeTypes, baselineNode)
          : [];
        for (const control of resolvePromotedSeedControls(currentWorkflow, nodeTypes, sourceNode)) {
          const source = promotedSeedValueSource(sourceNode, control);
          if (phase === "advance" && baselineWorkflow && baselineNode) {
            const baselineControl = baselineControls.find((candidate) => (
              candidate.inputSlot === control.inputSlot
              && candidate.valueIndex === control.valueIndex
            ));
            const baselineSource = baselineControl
              ? promotedSeedValueSource(baselineNode, baselineControl)
              : null;
            // A user edit made during the request wins. Advance only the value
            // and mode that actually produced the queued prompt.
            if (
              !baselineControl
              || baselineControl.mode !== control.mode
              || !baselineSource
              || !Object.is(baselineSource.value, source.value)
            ) {
              continue;
            }
          }
          // A legacy sentinel (-1/-2/-3, written by older mobile versions) is a
          // mode, not a value. The interior control now says what the mode is,
          // and stock would send the sentinel verbatim and fail validation, so
          // step from the value beneath it and give the slot a concrete one.
          const heldSentinel =
            control.isSeed
            && source.holder === "placeholder"
            && isSpecialSeedValue(Number(source.value));
          const current = Number(heldSentinel ? promotedSeedValueBelowHost(control) : source.value);
          controlledSeedIndices.add(control.valueIndex);
          const usable = Number.isFinite(current) && !isSpecialSeedValue(current);
          let next: number;
          if (phase === "prepare" || heldSentinel) {
            // Only a sentinel is settled before the run: it is sent as the
            // value beneath it, and the control advances that afterwards.
            if (!heldSentinel) continue;
            next = usable ? current : generateSeedFromNode(nodeTypes, control.node);
          } else {
            if (control.isSeed) {
              switch (control.mode) {
                case "randomize": next = generateSeedFromNode(nodeTypes, control.node); break;
                case "increment": next = stepSeedValue(control.numericOptions, usable ? current : 0, 1); break;
                case "decrement": next = stepSeedValue(control.numericOptions, usable ? current : 0, -1); break;
                default: continue;
              }
            } else {
              const controlled = nextPromotedNumericValue(control, current);
              if (controlled === undefined) continue;
              next = controlled;
            }
          }
          writes.push({
            control,
            next: control.isSeed
              ? clampSeedToNodeBounds(next, nodeTypes, control.node)
              : next,
          });
        }
        if (writes.length > 0) {
          // Each instance keeps its own value on the placeholder, as stock
          // does, so a host that holds none gets its empty slots filled with
          // the values they run rather than null.
          const length = Math.max(...writes.map(({ control }) => control.valueIndex)) + 1;
          const values = materializePromotedValues(currentWorkflow, nodeTypes, sourceNode, length);
          if (values) {
            for (const { control, next } of writes) values[control.valueIndex] = next;
            node = { ...sourceNode, widgets_values: values };
          } else {
            // Some slot below could not be traced, so filling the host would
            // leave a null behind. Write each value where it currently lives.
            const hostValues = [...sourceNode.widgets_values];
            for (const { control, next } of writes) {
              if (promotedSeedValueSource(sourceNode, control).holder === "placeholder") {
                hostValues[control.valueIndex] = next;
                continue;
              }
              const hop = control.trace.hops.find((candidate) => (
                Array.isArray(candidate.node.widgets_values) &&
                candidate.node.widgets_values[candidate.valueIndex] != null
              ));
              const key = hop
                ? `${hop.subgraphId}:${hop.node.id}`
                : `${control.subgraphId}:${control.node.id}`;
              const pending = pendingInteriorSeeds.get(key) ?? new Map<number, number>();
              pending.set(hop ? hop.valueIndex : control.seedWidgetIndex, next);
              pendingInteriorSeeds.set(key, pending);
            }
            node = { ...sourceNode, widgets_values: hostValues };
          }
        }
      }
      // Subgraph placeholders (e.g. a promoted noise_seed on a video
      // model's subgraph) aren't real ComfyUI node types, so nodeTypes
      // has no schema for them — findSeedWidgetIndex needs the same
      // resolved descriptor list the UI uses to locate a promoted seed.
      const widgetDescriptors = isPlaceholder
        ? buildSubgraphSeedWidgetDescriptors(currentWorkflow, nodeTypes, node)
        : undefined;
      const seedIndex = findSeedWidgetIndex(currentWorkflow, nodeTypes, node, {
        widgetDescriptors,
      });
      if (seedIndex === null) return node;
      if (!Array.isArray(node.widgets_values)) return node;
      if (controlledSeedIndices.has(seedIndex)) return node;
      // Stock never runs a control whose widget is fed by a link
      // (applyWidgetControl returns early), so neither the seed nor its mode
      // matters here: the value comes from upstream. That includes an interior
      // seed the subgraph boundary feeds -- advancing it would only rewrite a
      // dead value inside the definition.
      if (!isPlaceholder && (node.inputs ?? []).some((input) =>
        input.link != null &&
        Boolean(input.widget?.name) &&
        getWidgetIndexForInput(currentWorkflow, nodeTypes, node, input.widget!.name) === seedIndex
      )) {
        return node;
      }

      // Subgraphs never promote a stock control_after_generate widget
      // adjacent to the seed by position — only an explicit
      // proxyWidgets entry can surface one. Guessing seedIndex + 1 for
      // a placeholder can land on an unrelated widget (e.g. a model
      // combo) that also happens to hold a non-empty string.
      const controlWidgetIndex = isPlaceholder
        ? findSeedControlWidgetIndex(widgetDescriptors)
        : seedIndex + 1;
      const hasControlWidget =
        controlWidgetIndex !== null &&
        hasSeedControlWidget(node, node.widgets_values[controlWidgetIndex]);
      const controlWidgetMode =
        hasControlWidget && typeof node.widgets_values[controlWidgetIndex!] === "string"
          ? (node.widgets_values[controlWidgetIndex!] as SeedMode)
          : null;
      const mode =
        controlWidgetMode ??
        seedModes[node.id] ??
        inferSeedMode(currentWorkflow, nodeTypes, node);

      if (hasControlWidget) {
        if (phase === "prepare") return node;
        if (baselineNode && Array.isArray(baselineNode.widgets_values)) {
          if (
            !Object.is(baselineNode.widgets_values[seedIndex], node.widgets_values[seedIndex])
            || !Object.is(
              baselineNode.widgets_values[controlWidgetIndex!],
              node.widgets_values[controlWidgetIndex!],
            )
          ) {
            return node;
          }
        }
        if (!mode || mode === "fixed") return node;
        const currentSeed = Number(node.widgets_values[seedIndex]) || 0;
        let nextSeed: number;
        switch (mode) {
          case "randomize": nextSeed = generateSeedFromNode(nodeTypes, node); break;
          case "increment": nextSeed = stepSeedValue(getSeedInputOptions(nodeTypes, node), currentSeed, 1); break;
          case "decrement": nextSeed = stepSeedValue(getSeedInputOptions(nodeTypes, node), currentSeed, -1); break;
          default: return node;
        }
        const newWidgetValues = [...node.widgets_values];
        newWidgetValues[seedIndex] = clampSeedToNodeBounds(nextSeed, nodeTypes, node);
        return { ...node, widgets_values: newWidgetValues };
      }

      // Everything below is settled before the run, never after it.
      if (phase === "advance") return node;
      const rawSeed = Number(node.widgets_values[seedIndex]);
      const lastSeed = nextSeedLastValues[node.id] ?? null;
      let seedToUse: number | null = null;
      if (isSpecialSeedValue(rawSeed)) {
        seedToUse = resolveSpecialSeedToUse(rawSeed, lastSeed, nodeTypes, node);
      } else if (nodeTypeStripsSeedControl(node.type)) {
        // For a node that encodes its mode in the seed value itself (rgthree's
        // Seed), a non-special value IS the fixed seed and there is no second
        // mode source -- upstream's getSeedToUse() returns it verbatim.
        //
        // The mode store must not get a vote here. It is persisted to
        // localStorage and is only updated when the mode is changed through our
        // UI, so typing a number straight into the seed field (or loading a
        // workflow whose mode was inferred under the old heuristic) would leave
        // a stale "randomize" behind and silently re-roll a seed the user had
        // pinned.
        return node;
      } else if (mode && mode !== "fixed") {
        if (mode === "randomize") {
          seedToUse = generateSeedFromNode(nodeTypes, node);
        } else if (mode === "increment") {
          const base = typeof lastSeed === "number" ? lastSeed : rawSeed;
          seedToUse = base + 1;
        } else if (mode === "decrement") {
          const base = typeof lastSeed === "number" ? lastSeed : rawSeed;
          seedToUse = base - 1;
        }
      }
      if (seedToUse === null) return node;
      // Never hand the node a seed outside its declared range, or ComfyUI
      // silently drops that node's branch at validation.
      seedToUse = clampSeedToNodeBounds(seedToUse, nodeTypes, node);
      const overrideKey =
        scopeSubgraphId == null
          ? String(node.id)
          : `${scopeSubgraphId}:${node.id}`;
      seedOverrides[overrideKey] = seedToUse;
      nextSeedLastValues = { ...nextSeedLastValues, [node.id]: seedToUse };
      // A slot holding a sentinel (-1/-2/-3) encodes its mode in the value, so
      // the value must stay. A concrete slot gets the generated seed written
      // back — what stock's control_after_generate does — otherwise the card
      // shows the load-time seed forever while every run quietly executes
      // another (the override above never reaches widgets_values).
      if (isSpecialSeedValue(rawSeed)) return node;
      const nextWidgetValues = [...node.widgets_values];
      nextWidgetValues[seedIndex] = seedToUse;
      return { ...node, widgets_values: nextWidgetValues };
    };

    // ComfyUI implements `front` by assigning successively more-negative
    // queue numbers. Sending every member of a batch with `front: true`
    // therefore executes the batch backwards. The first response gives
    // us its authoritative priority; place later members fractionally
    // after it (but before the next integer priority) to retain the
    // workflow/seed order while the whole batch remains at the front.
    // One seed pass over root nodes and every definition's nodes. Writes that
    // land beneath a placeholder (see pendingInteriorSeeds) are applied once
    // every definition has been walked.
    const runSeedPass = (
      workflow: Workflow,
      seedOverrides: Record<string, number>,
      phase: "prepare" | "advance",
      baselineWorkflow?: Workflow,
    ): Workflow => {
      pendingInteriorSeeds = new Map();
      const updatedNodes = workflow.nodes.map((node) => {
        const baselineNode = baselineWorkflow?.nodes.find((candidate) => candidate.id === node.id);
        return processSeedNode(
          node,
          seedOverrides,
          null,
          phase,
          baselineWorkflow,
          baselineNode,
        );
      });
      const updatedSubgraphDefs = (workflow.definitions?.subgraphs ?? []).map((sg) => {
        const baselineDefinition = findSubgraph(baselineWorkflow, sg.id);
        const updatedSgNodes = (sg.nodes ?? []).map((node) => {
          const baselineNode = baselineDefinition?.nodes?.find(
            (candidate) => candidate.id === node.id,
          );
          return processSeedNode(
            node,
            seedOverrides,
            sg.id,
            phase,
            baselineWorkflow,
            baselineNode,
          );
        });
        const changed = updatedSgNodes.some((n, idx) => n !== (sg.nodes ?? [])[idx]);
        return changed ? { ...sg, nodes: updatedSgNodes } : sg;
      }).map((sg) => {
        if (![...pendingInteriorSeeds.keys()].some((key) => key.startsWith(`${sg.id}:`))) return sg;
        return {
          ...sg,
          nodes: (sg.nodes ?? []).map((node) => {
            const writes = pendingInteriorSeeds.get(`${sg.id}:${node.id}`);
            if (!writes || !Array.isArray(node.widgets_values)) return node;
            const values = [...node.widgets_values];
            for (const [index, seed] of writes) values[index] = seed;
            return { ...node, widgets_values: values };
          }),
        };
      });
      return {
        ...workflow,
        nodes: updatedNodes,
        definitions: workflow.definitions
          ? { ...workflow.definitions, subgraphs: updatedSubgraphDefs }
          : workflow.definitions,
      };
    };

    // VHS's graphToPrompt hook stamps its output settings from the user's
    // ComfyUI settings over whatever the workflow was saved with.
    // One snapshot of the settings serves both readers, so they agree.
    const settingsSnapshot = getComfySettings();
    settingsSnapshot.catch(() => {});
    const [vhsSettings, controlBefore] = await Promise.all([readVhsQueueSettings(nodeTypes, settingsSnapshot), readControlBefore(settingsSnapshot)]);
    let frontBatchBaseNumber: number | null = null;
    let queuedCount = 0;
    for (let i = 0; i < count; i++) {
      if (liveTarget() === 'gone') return false;
      // Stock runs the widgets' beforeQueued before it reads the graph, so a
      // value one of them writes is in this prompt.
      if (liveTarget() === 'active') {
        runDomHostQueueHook('beforeQueued');
        flushDomHosts();
      }
      currentWorkflow = liveWorkflow() ?? currentWorkflow;
      currentWorkflow = await captureQueuedWebcams(currentWorkflow, nodeTypes, sid, liveWorkflow);
      currentWorkflow = syncWiredNumberValues(currentWorkflow, nodeTypes);
      const seedOverrides: Record<string, number> = {};
      // A variation run deliberately skips seed handling entirely. Its whole
      // point is that ONE input differs between the queued runs, so a seed set
      // to randomize/increment must not advance underneath it — every run
      // reuses the seed exactly as it currently stands. Skipping this block
      // also keeps the run from writing anything back into the session: the
      // variation lives only in the per-iteration clone below, so the user's
      // widget still reads what it read before they pressed Run variations.
      if (!variations) {
        const graph = liveTarget() === "active" ? get().originalWorkflow : get().parkedSessions[sid!]?.originalWorkflow;
        if (!controlBefore) recordOrdinaryRun(graph ?? null, currentWorkflow);
        if (controlBefore) {
          currentWorkflow = keepFirstRunValues(graph ?? null, currentWorkflow, (wf) => (
            advanceValueControls(runSeedPass(wf, {}, "advance"), null, nodeTypes)
          ));
        }
        currentWorkflow = runSeedPass(currentWorkflow, seedOverrides, "prepare");
        writeSeedLastValues(nextSeedLastValues);
        writeWorkflow(currentWorkflow);
      }

      // What THIS iteration executes. Identical to currentWorkflow for a normal
      // run; for a variation run it carries this iteration's value for the one
      // varied widget. Never written back to the store — see above.
      const variationValue = variations ? variations.values[i] : undefined;
      const iterationWorkflow = variations
        ? applyWidgetVariation(currentWorkflow, variations, variationValue, nodeTypes)
        : currentWorkflow;
      // Never queue an unchanged workflow under a variation's label.
      if (!iterationWorkflow) continue;
      // Immutable snapshot of the values/modes this request is about to use.
      // Post-queue advancement compares against it so a conflicting live edit
      // made during the network round trip is never overwritten.
      const advanceBaseline = currentWorkflow;

      // Repair link/slot consistency BEFORE building the executed prompt,
      // not only before embedding the workflow in the PNG (see below). An
      // edit can leave a link present in the `links` table while the target
      // node's inputs[].link still points elsewhere (e.g. after pasting and
      // wiring up a section). Persistence/embed already repairs this, so the
      // saved workflow looks correct — but the prompt is built from
      // inputs[].link, so without this it would silently drop that
      // connection and the downstream branch never executes.
      const validatedForQueue = validateForUse(iterationWorkflow, nodeTypes);

      // A placeholder seed slot still holding a sentinel (-1 from a load
      // this session hasn't touched) keeps its value in widgets_values —
      // processSeedNode writes concrete slots back but leaves sentinels,
      // since for them the value IS the mode. Patch a throwaway clone, used
      // only for this expansion pass, so the resolved seed propagates into
      // the inner node instead of the sentinel. For a written-back concrete
      // slot this is a no-op (the override equals the slot).
      const workflowForExpansion = applySeedOverridesForExpansion(
        validatedForQueue,
        nodeTypes,
        seedOverrides,
      );

      // Expand JIT for prompt building (one-way, ephemeral — no sync-back needed).
      // promptKeyMap maps each expanded node's numeric ID to its hierarchical
      // execution ID (e.g. "50:7" for inner node 7 inside placeholder 50),
      // matching the ID scheme used by the main ComfyUI frontend. Use
      // Everywhere's broadcasts become links first, as UE does at queue time.
      const { workflow: expandedForQueue, promptKeyMap } = expandWorkflowSubgraphs(
        addUseEverywhereLinks(workflowForExpansion, nodeTypes),
        nodeTypes,
      );

      // Build mapping from WS node IDs back to canonical itemKeys.
      // ComfyUI may report either expanded numeric IDs or hierarchical prompt keys,
      // so we store both forms for robust node-progress routing.
      {
        const idMap: Record<string, string> = {};
        const pathMap: Record<string, string> = {};

        // Build lookup: placeholder node ID → subgraph definition UUID.
        // Needed for deriving itemKeys of expanded inner nodes that lack one.
        const placeholderToSgId = new Map<string, string>();
        const subgraphDefs = currentWorkflow.definitions?.subgraphs ?? [];
        const sgIdSet = new Set(subgraphDefs.map((sg) => sg.id));
        for (const node of currentWorkflow.nodes) {
          if (sgIdSet.has(node.type)) {
            placeholderToSgId.set(String(node.id), node.type);
          }
        }

        for (const node of expandedForQueue.nodes) {
          const promptKey = promptKeyMap.get(node.id);
          let resolvedKey = node.itemKey ?? null;

          // Expanded subgraph inner nodes may lack itemKey when the user
          // hasn't navigated into that subgraph scope yet.  Derive from
          // the prompt key hierarchy: "placeholderId:innerNodeId".
          if (!resolvedKey && promptKey) {
            const colonIdx = promptKey.indexOf(':');
            if (colonIdx !== -1) {
              const placeholderId = promptKey.substring(0, colonIdx);
              const innerNodeId = promptKey.substring(colonIdx + 1);
              const sgId = placeholderToSgId.get(placeholderId);
              // Only handle single-level nesting (no further colons)
              if (sgId && !innerNodeId.includes(':')) {
                resolvedKey = `root/subgraph:${sgId}/node:${innerNodeId}`;
              }
            }
          }

          if (!resolvedKey) continue;
          idMap[String(node.id)] = resolvedKey;
          if (promptKey) idMap[promptKey] = resolvedKey;
        }
        for (const [expandedId, promptKey] of promptKeyMap) {
          pathMap[String(expandedId)] = promptKey;
          pathMap[promptKey] = promptKey;
        }
        writeExpandedMaps(idMap, pathMap);
      }

      // Remap scoped seed overrides ("nodeId" / "subgraphId:nodeId") to
      // expanded node IDs by walking each prompt key's placeholder path
      // down to the definition that owns the innermost node.
      const subgraphDefsById = new Map(
        (currentWorkflow.definitions?.subgraphs ?? []).map((sg) => [sg.id, sg]),
      );
      const scopedOverrideKeyForPromptKey = (promptKey: string): string | null => {
        const segments = promptKey.split(":");
        if (segments.length === 1) return segments[0];
        let scopeNodes = currentWorkflow.nodes;
        let scopeSgId: string | null = null;
        for (let s = 0; s < segments.length - 1; s += 1) {
          const placeholderId = Number(segments[s]);
          const placeholder = scopeNodes.find((n) => n.id === placeholderId);
          const sg = placeholder ? subgraphDefsById.get(placeholder.type) : undefined;
          if (!sg) return null;
          scopeSgId = sg.id;
          scopeNodes = sg.nodes ?? [];
        }
        return `${scopeSgId}:${segments[segments.length - 1]}`;
      };
      const expandedSeedOverrides: Record<number, number> = {};
      for (const node of expandedForQueue.nodes) {
        const promptKey = promptKeyMap.get(node.id) ?? String(node.id);
        const scopedKey = scopedOverrideKeyForPromptKey(promptKey);
        if (scopedKey != null && seedOverrides[scopedKey] !== undefined) {
          expandedSeedOverrides[node.id] = seedOverrides[scopedKey];
        }
      }

      const prompt = await buildQueuePrompt(expandedForQueue, promptKeyMap, nodeTypes, expandedSeedOverrides);
      const cameraWrites = await applyViewportValues(prompt, iterationWorkflow, nodeTypes);
      if (!variations && cameraWrites.size) {
        // Stock writes the sent camera into the node while queueing.
        if (liveTarget() !== 'gone') recordOnTab(set, sid, (workflow) =>
          writeCameraConfigs(workflow, cameraWrites, { workflow: iterationWorkflow, nodeTypes }));
        currentWorkflow = writeCameraConfigs(currentWorkflow, cameraWrites);
      }
      if (liveTarget() === 'active') await serializeDomHostPrompt(prompt, iterationWorkflow, { seedOverrides });

      // The seeds this iteration actually runs with, read off the built prompt
      // rather than the workflow. A frontend-generated seed does not reliably
      // reach widgets_values: promoted/special-value seeds are applied as
      // ephemeral overrides here, and seeds on nodes inside a subgraph
      // definition are never walked by the workflow diff. The prompt is the one
      // place every seed is already resolved.
      const executedSeeds = collectQueueSeeds(prompt, iterationWorkflow);

      // Infinite-loop safety: if an infinite re-enqueue would submit the
      // exact same prompt as last time (e.g. a fixed seed), the loop would
      // just regenerate an identical result forever. Stop and explain.
      const promptSignature = JSON.stringify(prompt);
      if (
        isInfiniteReEnqueue &&
        sid &&
        promptSignature === get().lastPromptSignatureBySession[sid]
      ) {
        set({ infiniteLoopSessionId: null });
        const stopTarget = liveTarget();
        if (stopTarget === "active") set({ infiniteLoop: false });
        const stopMessage = t("Infinite generation stopped: the workflow would re-run an identical prompt (likely a fixed seed), producing the same result over and over. Set a seed widget to randomize — or change an input — to keep generating new outputs.");
        if (stopTarget === "active") useWorkflowErrorsStore.getState().setError(stopMessage);
        else if (stopTarget === "parked") useWorkflowErrorsStore.getState().setSessionError(sid, stopMessage);
        return false;
      }

      // Embed the canonical workflow (not expanded) so desktop ComfyUI can reload it correctly.
      // Run validateAndNormalizeWorkflow to repair any stale SubgraphIO.linkIds before embedding.
      let queuedWorkflow = validateAndNormalizeWorkflow(stripWorkflowClientMetadata(iterationWorkflow), nodeTypes);
      let queuedPrompt: Record<string, unknown> = prompt;
      if (useGenerationSettingsStore.getState().obfuscateSharedInputPaths) {
        // It reads host values by slot, so from the unwritten layout.
        const obfuscated = await obfuscateQueuedInputPaths(prompt, validateForUse(queuedWorkflow, nodeTypes), nodeTypes);
        queuedPrompt = obfuscated.prompt;
        // The paths it replaced are in the named copy of each value too.
        queuedWorkflow = writeNamedWidgetValues(obfuscated.workflow, nodeTypes);
      }
      // Embed a hidden credit note above the top-left-most node (opt-out).
      // Only ever added to this embedded copy — never the in-app workflow —
      // so it stays invisible/unselectable in the mobile UI. Recomputed from
      // the current geometry each run, so it tracks the top-left node even
      // after a tidy-layout reflow.
      if (useGenerationSettingsStore.getState().marketingNoteEnabled) {
        queuedWorkflow = injectMarketingNote(queuedWorkflow);
      }
      const metadataFilename = isActive ? state.currentFilename : parked?.currentFilename ?? null;
      const metadataSource = isActive ? state.workflowSource : parked?.workflowSource ?? null;
      const baseWorkflowLabel = queueWorkflowLabel(metadataFilename, metadataSource);
      // Without this every run in a variation batch is an identically-named
      // queue card and the comparison it exists for is unreadable.
      const metadataWorkflowLabel = variations
        ? `${baseWorkflowLabel} · ${variations.widgetName}: ${formatVariationValue(variationValue)}`
        : baseWorkflowLabel;
      // Hidden by where the recipe came from, OR by what it has taken in.
      //
      // The second half matters on its own: a workflow nobody hid, loading an
      // input that somebody did, produces an output that is just as much of
      // that input as the input was — and landing it in the grid in plain view
      // undoes the hiding entirely.
      //
      // That answer is recorded when the file is PICKED, where its own hidden
      // flag is known exactly, source and folder inheritance included. It used
      // to be re-derived here by scanning every widget value in the prompt
      // against the hidden set, which could not work: a widget value is a bare
      // relative path naming no source, so the scan tried all three and every
      // ancestor folder, and a hidden OUTPUT folder `portraits` silently hid
      // runs that loaded the unrelated INPUT `portraits/ref.png`.
      //
      // The pick-time mark cannot see a path typed by hand, one a loaded
      // workflow brought with it, or a file hidden after it was picked, so the
      // file-picker inputs of THIS prompt are also checked against the hidden
      // set, each in the one source it loads from (see promptLoadsHiddenFile).
      // Read from `prompt`, not `queuedPrompt`: obfuscation rewrites input
      // paths into opaque hashes.
      const hiddenWorkflow = isWorkflowHidden(metadataSource, metadataFilename)
        || (isActive ? state.consumedHiddenInput : Boolean(parked?.consumedHiddenInput))
        || promptLoadsHiddenFile(prompt, nodeTypes, useOutputsStore.getState().hiddenIds);
      const previewMethod = effectivePreviewMethod();
      // VHS's optional animated latent protocol is enabled through
      // workflow metadata rather than ComfyUI's preview_method field.
      // Write both true and false so a desktop-authored workflow cannot
      // override the mobile user's current latent-preview preference.
      queuedWorkflow = {
        ...queuedWorkflow,
        extra: {
          ...(queuedWorkflow.extra ?? {}),
          VHS_latentpreview: previewMethod !== 'none',
          VHS_latentpreviewrate:
            queuedWorkflow.extra?.VHS_latentpreviewrate ?? 0,
          ...vhsSettings,
        },
      };
      const promptRequest: api.PromptQueueRequest = {
        prompt: queuedPrompt,
        client_id: api.clientId,
        ...(queueFront
          ? frontBatchBaseNumber == null
            ? { front: true }
            : { number: frontBatchBaseNumber + i / (count + 1) }
          : {}),
        extra_data: {
          [QUEUE_WORKFLOW_LABEL_EXTRA_DATA_KEY]: metadataWorkflowLabel,
          extra_pnginfo: {
            workflow: queuedWorkflow,
          },
          ...(hiddenWorkflow ? { [HIDDEN_WORKFLOW_EXTRA_DATA_KEY]: true } : {}),
          ...previewMethodExtraData(),
        },
      };
      // Parse ComfyUI's node_errors map (array or {errors:[…]} form) into our
      // NodeError shape. ComfyUI returns this both on a hard reject (HTTP 400)
      // AND on a partial accept (HTTP 200) when it queues the valid output
      // nodes but excludes branches with a validation error (e.g. an
      // out-of-range value) — so we must check it on success too.
      const parseQueueNodeErrors = (raw: unknown): Record<string, NodeError[]> => {
        const parsed: Record<string, NodeError[]> = {};
        if (!raw || typeof raw !== "object") return parsed;
        for (const [nodeId, nodeError] of Object.entries(raw)) {
          const errorsArray = Array.isArray(nodeError)
            ? nodeError
            : (typeof nodeError === "object" &&
                nodeError !== null &&
                "errors" in nodeError &&
                Array.isArray((nodeError as { errors?: unknown[] }).errors))
            ? (nodeError as { errors: Array<{
                type: string;
                message: string;
                details: string;
                extra_info?: { input_name?: string };
              }> }).errors
            : [];
          if (errorsArray && errorsArray.length > 0) {
            parsed[nodeId] = errorsArray.map((e) => ({
              type: e.type,
              message: e.message,
              details: e.details,
              inputName: e.extra_info?.input_name,
            }));
          }
        }
        return parsed;
      };

      const send = (request: api.PromptQueueRequest) => fetch('/api/prompt', {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      // Extensions' graphToPrompt / api.queuePrompt wrappers see the prompt
      // first, as stock's graphToPrompt and api.queuePrompt would hand it them.
      const hostedChain = liveTarget() === "active"
        ? passPromptThroughDomHost(
            { output: promptRequest.prompt, workflow: queuedWorkflow },
            promptRequest.front ? -1 : (promptRequest.number ?? 0),
            (data, number, options) => {
              // As stock's api.queuePrompt builds the body from the final number and options.
              const base = { ...promptRequest };
              delete base.front;
              delete base.number;
              const extraData: Record<string, unknown> = { ...promptRequest.extra_data, extra_pnginfo: { ...(promptRequest.extra_data?.extra_pnginfo as Record<string, unknown> | undefined), workflow: writeNamedWidgetValues(data.workflow as Workflow, nodeTypes) } };
              if (options?.previewMethod && options.previewMethod !== 'default') extraData.preview_method = options.previewMethod;
              return send({
                ...base,
                prompt: data.output,
                ...(options?.partialExecutionTargets && { partial_execution_targets: options.partialExecutionTargets }),
                extra_data: extraData,
                ...(number === -1 ? { front: true } : number !== 0 ? { number } : {}),
              });
            },
          )
        : null;
      // The inner call of a wrapped Run is already shown by the outer one.
      const hosted = await (hostedChain && !preparing ? trackPreparingRun(hostedChain) : hostedChain);
      // A wrapper that chose not to queue this run.
      if (hosted && !hosted.response) continue;
      const response = hosted?.response ?? await send(promptRequest);

      if (!response.ok) {
        const errorData = await response.json();
        const nodeErrors = parseQueueNodeErrors(errorData.node_errors);
        if (Object.keys(nodeErrors).length > 0) {
          applyNodeErrors(nodeErrors, true, sid);
        }

        // The auth node refuses a prompt naming a model the account may not
        // use, through validate_prompt's own return shape — so it arrives here
        // as an ordinary 400 rather than needing its own handling. It carries
        // no node_errors, because the model can be named from anywhere in the
        // prompt; name the models instead, or the user is told a model is
        // unavailable with no way to tell WHICH.
        const blockedModels = (() => {
          const detail = errorData.error as {
            type?: unknown;
            extra_info?: { models?: unknown };
          } | undefined;
          if (detail?.type !== 'model_not_visible') return '';
          const models = detail.extra_info?.models;
          if (!Array.isArray(models)) return '';
          const named = models.filter((m): m is string => typeof m === 'string');
          return named.length > 0 ? ` (${named.join(', ')})` : '';
        })();

        const rejection = new Error(
          (responseErrorMessage(errorData) || t("Failed to queue prompt"))
          + blockedModels,
        );
        throw rejection;
      }

      // Record which session owns this prompt_id for websocket routing.
      try {
        const okData = (await response.json()) as {
          prompt_id?: string;
          number?: unknown;
          node_errors?: unknown;
        };
        if (
          queueFront
          && frontBatchBaseNumber == null
          && typeof okData.number === 'number'
          && Number.isFinite(okData.number)
        ) {
          frontBatchBaseNumber = okData.number;
        }
        // A 200 with node_errors means ComfyUI queued the valid outputs but
        // SILENTLY dropped the branches it couldn't validate. Surface those
        // loudly (fromRun) so the user sees which node failed — with
        // jump-to-node — on whatever panel they're on, instead of wondering
        // why part of their workflow never ran.
        const partialErrors = parseQueueNodeErrors(okData?.node_errors);
        if (Object.keys(partialErrors).length > 0) {
          applyNodeErrors(partialErrors, true, sid);
        } else {
          // Clean accept — clear any stale validation errors from a prior
          // partial/failed queue so the badges don't linger after a fix.
          // Only the submitting tab's own: another tab may be on screen.
          const target = liveTarget();
          if (target === "active") useWorkflowErrorsStore.getState().clearNodeErrors();
          else if (target === "parked") {
            // Its earlier failure banner is stale too once a run is accepted.
            useWorkflowErrorsStore.getState().setSessionNodeErrors(sid!, null);
            useWorkflowErrorsStore.getState().clearSessionError(sid!);
          }
        }
        const promptId = okData?.prompt_id;
        if (promptId && sid) {
          // Prompts still in the backend queue must keep their routing
          // entry even if the map is over the cap (a long/infinite run can
          // accumulate >200 entries); only finished ones are safe to evict.
          const q = useQueueStore.getState();
          const activePromptIds = new Set<string>([
            promptId,
            ...q.running.map((item) => item.prompt_id),
            ...q.pending.map((item) => item.prompt_id),
          ]);
          set((s) => ({
            promptToSession: capPromptToSession(
              {
                ...s.promptToSession,
                [promptId]: sid,
              },
              activePromptIds,
            ),
            // A run was actually queued for the loop owner, so it is no
            // longer "armed but awaiting Run" — the idle-resume driver
            // may keep the loop going from here on.
            ...(sid === s.infiniteLoopSessionId && s.infiniteLoopAwaitingRun
              ? { infiniteLoopAwaitingRun: false }
              : {}),
          }));
        }
        if (promptId) {
          useQueueStore.getState().registerLocalPrompt(promptId);
          useQueueStore.getState().recordQueuedPrompt(promptId, promptRequest, {
            sessionId: sid,
            variation: Boolean(variations),
          });
          let workflowDiffForMetadata: ReturnType<typeof computeQueueWorkflowDiff> | undefined;
          // Compute & store this queue item's workflow diff (prompt
          // preview) against the session's rolling base, then advance the
          // base for next time. See selectDiffBase for the "same diff
          // until you make a change" rule.
          try {
            const fresh = get();
            // Re-resolve where this session lives now (it may have been
            // switched active→parked during the fetch); see liveTarget.
            const diffTarget = liveTarget();
            const diffUseFlat = diffTarget === "active";
            const parkedForDiff =
              diffTarget === "parked" && sid ? fresh.parkedSessions[sid] : null;
            const diffBase = diffUseFlat
              ? fresh.diffBaseWorkflow
              : parkedForDiff?.diffBaseWorkflow ?? null;
            const lastEnqueued = diffUseFlat
              ? fresh.lastEnqueuedWorkflow
              : parkedForDiff?.lastEnqueuedWorkflow ?? null;
            const originalForSession = diffUseFlat
              ? fresh.originalWorkflow
              : parkedForDiff?.originalWorkflow ?? null;
            const { base, nextDiffBase } = selectDiffBase(
              currentWorkflow,
              lastEnqueued,
              diffBase,
              originalForSession,
              nodeTypes,
            );
            // Target the iteration's workflow so a variation run's card shows
            // the value it is testing. The rolling base below still advances on
            // currentWorkflow, so the variation never leaks into the diff the
            // NEXT ordinary run is measured against.
            const diff = computeQueueWorkflowDiff(base, iterationWorkflow, nodeTypes);
            if (executedSeeds.length > 0) {
              diff.seeds = executedSeeds;
              // A randomized top-level seed also lands in widgets_values, so
              // without this it reads twice: once as a change the user never
              // made, once as the seed the run used.
              diff.nodeChanges = withoutSeedFieldChanges(diff.nodeChanges, executedSeeds);
            }
            workflowDiffForMetadata = diff;
            useQueueStore.getState().recordWorkflowDiff(promptId, diff);
            const enqueuedSnapshot = structuredClone(currentWorkflow);
            if (diffUseFlat) {
              set({
                diffBaseWorkflow: nextDiffBase,
                lastEnqueuedWorkflow: enqueuedSnapshot,
              });
            } else if (diffTarget === "parked" && sid) {
              set((s) => ({
                parkedSessions: {
                  ...s.parkedSessions,
                  [sid]: {
                    ...s.parkedSessions[sid],
                    diffBaseWorkflow: nextDiffBase,
                    lastEnqueuedWorkflow: enqueuedSnapshot,
                  },
                },
              }));
            }
          } catch (diffErr) {
            console.warn("Failed to compute queue workflow diff:", diffErr);
          }
          api.upsertQueuePromptMetadata({
            promptId,
            workflowLabel: metadataWorkflowLabel,
            workflowSource: metadataSource ?? undefined,
            sessionId: sid ?? undefined,
            clientId: api.clientId,
            workflowDiff: workflowDiffForMetadata,
          }).catch((metadataErr) => {
            console.warn("Failed to save mobile queue metadata:", metadataErr);
          });
        }
        // Remember this prompt so an infinite loop can detect a stuck
        // (identical) re-enqueue on the next iteration.
        if (sid) {
          set((s) => ({
            lastPromptSignatureBySession: {
              ...s.lastPromptSignatureBySession,
              [sid]: promptSignature,
            },
          }));
        }
      } catch {
        // Response body not JSON / already consumed — routing falls back
        // to the active session in the websocket handler.
      }

      if (liveTarget() === 'active') runDomHostQueueHook('afterQueued');
      queuedCount += 1;

      // The run is queued with the seeds it was sent; now advance every
      // control_after_generate for the next one, as stock's afterQueued does.
      // A run that failed to queue threw above and advances nothing.
      if (!variations) {
        // Advance the session's workflow as it is NOW: the user may have
        // edited it during the request, and writing back the copy captured
        // before it would silently undo those edits.
        const target = liveTarget();
        if (target === "gone") break;
        const live = target === "active"
          ? get().workflow
          : get().parkedSessions[sid!]?.workflow;
        if (live) currentWorkflow = live;
        // In before mode the controls already moved ahead of this run.
        if (!controlBefore) currentWorkflow = runSeedPass(currentWorkflow, {}, "advance", advanceBaseline);
        currentWorkflow = afterQueuePrompt(currentWorkflow, advanceBaseline, nodeTypes, !controlBefore);
        writeWorkflow(currentWorkflow);
      }
    }
    // Stock tells listeners once its batch is queued, with how many went in.
    if (queuedCount > 0 && liveTarget() === 'active') dispatchDomHostMessage('promptQueued', { number: queueFront ? -1 : 0, batchCount: queuedCount });
    // Every member declined by a wrapper is a Run that sent nothing.
    return queuedCount > 0;
  } catch (err) {
    console.error("Failed to queue prompt:", err);
    const failure = (
        // The browser's network-failure TypeError message ("Load failed" on
        // Safari) is meaningless in the error toast; name the real problem.
        isNetworkFetchError(err)
          ? t("Could not reach the server — check your connection and try again.")
          : err instanceof Error
            ? err.message
            : t("Failed to queue workflow")
    );
    // A run from a tab that is not on screen must not take over the banner of
    // the tab that is; its tab carries the warning marker instead.
    const failedTarget = liveTarget();
    if (failedTarget === "active") useWorkflowErrorsStore.getState().setError(failure);
    else if (failedTarget === "parked") useWorkflowErrorsStore.getState().setSessionError(sid!, failure);
    return false;
  } finally {
    // Keep the submit feedback visible until the queued prompt is
    // observable, instead of flashing back to Run while queue sync lags.
    // This refresh is best-effort. The prompt POST above is the source of
    // truth for whether queueing succeeded; turning a later refresh
    // failure into a rejected result can make native callers retry and
    // accidentally submit the same generation twice.
    try {
      await useQueueStore.getState().fetchQueue();
    } catch (refreshErr) {
      console.warn("Failed to refresh queue after prompt submission:", refreshErr);
    }
    if (liveTarget() === "active") set({ isLoading: false });
    if (sid) {
      set((s) => {
        const next = { ...s.isLoadingBySession };
        delete next[sid];
        return { isLoadingBySession: next };
      });
    }
  }
};

  return { markConsumedHiddenInput, setNodeBoundingBoxResult, setExecutionState, setNodeOutput, setNodeComparerOutput, setNodeTextOutput, clearNodeOutputs, setLatentPreviewTiles, setLatentPreview, clearAllLatentPreviews, setQueueLatentPreviewTiles, setQueueLatentPreview, clearQueueLatentPreviews, addPromptOutputs, clearPromptOutputs, setRunCount, setInfiniteLoop, setIsStopping, setSavingSessionId, setFollowQueue, queueWorkflow };
}
