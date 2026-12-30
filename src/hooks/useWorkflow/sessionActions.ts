import type { StoreApi } from "zustand";
import { carryExecuted } from '@/utils/controlMode';
import { syncWiredNumberValues } from '@/utils/wiredNumbers';
import { restoreSchemaWidgetInputs } from '@/utils/restoreSchemaWidgetInputs';
import {t} from "@/i18n";
import type {Workflow} from "@/api/types";
import {useImageViewerStore} from "@/hooks/useImageViewer";
import {useWorkflowErrorsStore} from "@/hooks/useWorkflowErrors";
import {useQueueStore} from "@/hooks/useQueue";
import {useNavigationStore} from "@/hooks/useNavigation";
import {usePinnedWidgetStore} from "@/hooks/usePinnedWidget";
import {useRecentWorkflowsStore} from "@/hooks/useRecentWorkflows";
import {useWorkflowHiddenStore} from "@/hooks/useWorkflowHidden";
import {useWorkflowLineageStore} from "@/hooks/useWorkflowLineage";
import {readLineageStamp, withLineageStamp} from "@/utils/workflowLineage";
import {useSeedStore} from "@/hooks/useSeed";
import {annotateWorkflowInputPaths, hasRecognizedPathAliasShape, restoreWorkflowPathAliases} from "@/utils/inputPathAliases";
import {buildWorkflowCacheKey} from "@/utils/workflowCacheKey";
import {materializeControlledPromotedValues} from "@/utils/promotedSeedControls";
import {applyQuarantinedHostValues} from "@/utils/proxyWidgetQuarantine";
import {addInputFileOptionToNodeTypes} from "@/utils/nodeTypeOptions";
import {computeTidyWorkflowGeometry} from "@/utils/tidyLayout";
import {isMarketingNote} from "@/utils/marketingNote";
import {collectOasisPreviewIoIds, ensureOasisPreviewIoIds} from "@/utils/nodeFrontendPreviews";
import {createLinkIdAllocator} from "@/utils/idAllocation";
import {maxNodeIdAcrossScopes} from "@/utils/canonicalWorkflowOps";
import {normalizeSubgraphPlaceholders} from "@/utils/normalizeSubgraphPlaceholders";
import {restoreWidgetValues, stripNamedWidgetValues} from "@/utils/restoreWidgetValues";
import {isWorkflowModified} from "./signature";
import {registerNodeOutputTypes} from "@/utils/workflowInputs/socketTypes";
import {migrateProxyWidgets} from "@/utils/migrateProxyWidgets";
import { restoreAutogrowInputs } from "@/utils/restoreAutogrowInputs";
import { normalizeConfiguredTopology } from "@/utils/normalizeConfiguredTopology";
import { dedupeSubgraphNodeIds } from "@/utils/dedupeSubgraphNodeIds";
import { pruneDanglingSubgraphLinks } from "@/utils/pruneDanglingSubgraphLinks";
import { orderSubgraphInputs } from "@/utils/orderSubgraphInputs";
import { snapshotLoadUndo } from "@/utils/undoTransaction";
import {runRecord} from "@/utils/seedBump";
import {materializeSubgraphTitles} from "@/utils/materializeSubgraphTitles";
import {annotateWorkflowWithHierarchicalKeys, canonicalizeWorkflowHierarchicalKeys, collectGroupHierarchicalKeys, findSubgraphHierarchicalKey, hasLayoutGroupKeyMismatch, hasMissingHierarchicalKeys, layoutRecordFromPointerRecord, normalizeManuallyHiddenNodeKeys, normalizeMobileLayoutGroupKeys, normalizePointerBooleanRecord, normalizePointerCollapsedRecord, pointerCollapsedRecordFromLayoutRecord, pointerRecordFromLayoutRecord, reconcilePointerRegistry} from "@/utils/workflowHierarchy";
import {isWorkflowHidden} from "@/utils/workflowHidden";
import {isPathAtOrUnder, remapRenamedPath} from "@/utils/pathPrefix";
import {findWorkflowShapeProblem, normalizeWorkflowNodes} from "./metadataNormalization";
import {buildLayoutForWorkflow, findPathToRepositionTarget} from "./layoutOps";
import {deriveSeedModes} from "./seedExpansion";
import {clearPersistedMaskHistory} from "@/utils/maskEditor/historyStorage";
import {collectWorkflowLoadErrors, normalizeWorkflowComboValues} from "./comboValues";
import {MAX_WORKFLOW_SESSIONS, SESSION_STATE_FIELDS, clearedWorkflowContent, findTabForSavedWorkflow, generateSessionId, snapshotFieldValue, type SavedNodeState, type WorkflowSessionSnapshot} from "./sessions";
import type {WorkflowGet, WorkflowOrigin, WorkflowSet, WorkflowState} from "./state";
import {createApplyNodeErrors} from "./nodeErrors";
import {restoreExecutedSeedWidgets} from "@/utils/seedRestore";
import { closeAnyRowMenu } from "@/hooks/useRowMenuStore";
import { useConnectionOverflowStore } from "@/hooks/useConnectionOverflow";
import { useLinkJumpStore } from "@/hooks/useLinkJump";

let addNodeModalRequestId = 0;

// Rows revealed by jumps, and the way back from the last link jump, describe
// the workflow on screen; leaving it for another tab drops them.
function dropLinkJumpTrail() {
  useConnectionOverflowStore.getState().clearAllRevealed();
  useLinkJumpStore.getState().clearJump();
}

export function createSessionActions(set: WorkflowSet, get: WorkflowGet) {
    const applyNodeErrors = createApplyNodeErrors(set, get);

const commitRepositionLayout: WorkflowState["commitRepositionLayout"] = (
  layout,
) => {
  set((state) => {
    const normalized = normalizeMobileLayoutGroupKeys(layout);
    const reconciled = reconcilePointerRegistry(
      normalized,
      state.itemKeyByPointer,
      state.pointerByHierarchicalKey,
    );
    const baseWorkflow = state.workflow
      ? annotateWorkflowWithHierarchicalKeys(
          state.workflow,
          reconciled.layoutToStable,
        )
      : state.workflow;
    if (!baseWorkflow) {
      return {
        workflow: baseWorkflow,
        mobileLayout: normalized,
        itemKeyByPointer: reconciled.layoutToStable,
        pointerByHierarchicalKey: reconciled.stableToLayout,
      };
    }

    // Full tidy-layout recompute: rebuild the entire scope's geometry from
    // the (new) mobile ordering so the desktop canvas mirrors the mobile
    // list left-to-right with no overlaps. Engages on the first reposition
    // and keeps the geometry compliant on every reposition after. Cheap —
    // a single O(n) pass over the layout tree.
    const tidiedWorkflow = computeTidyWorkflowGeometry(
      baseWorkflow,
      normalized,
      state.nodeTypes,
    );
    const nextWorkflow = annotateWorkflowWithHierarchicalKeys(
      tidiedWorkflow,
      reconciled.layoutToStable,
    );
    return {
      workflow: nextWorkflow,
      mobileLayout: normalized,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
    };
  });
};

// Capture the active session's flat fields (+ seed-store maps) into a
// serializable snapshot.

const captureActiveSnapshot = (): WorkflowSessionSnapshot => {
  const state = get();
  const snapshot = {} as WorkflowSessionSnapshot;
  for (const field of SESSION_STATE_FIELDS) {
    (snapshot as Record<string, unknown>)[field] = state[field];
  }
  const seed = useSeedStore.getState();
  snapshot.seedModes = { ...seed.seedModes };
  snapshot.seedLastValues = { ...seed.seedLastValues };
  return snapshot;
};


// Fold the active session's flat fields into parkedSessions[activeId].

const parkActiveSession = () => {
  const { activeSessionId, parkedSessions } = get();
  if (!activeSessionId) return;
  set({
    parkedSessions: {
      ...parkedSessions,
      [activeSessionId]: captureActiveSnapshot(),
    },
  });
};

// Build the flat-field slice to hydrate from a snapshot, and push the
// snapshot's seed maps into the (active-mirroring) seed store.

const flatFieldsFromSnapshot = (
  snapshot: WorkflowSessionSnapshot,
): Partial<WorkflowState> => {
  useSeedStore.getState().setSeedModes({ ...(snapshot.seedModes ?? {}) });
  useSeedStore
    .getState()
    .setSeedLastValues({ ...(snapshot.seedLastValues ?? {}) });
  const slice: Record<string, unknown> = {};
  for (const field of SESSION_STATE_FIELDS) {
    slice[field] = snapshotFieldValue(snapshot, field);
  }
  return slice as Partial<WorkflowState>;
};

// A tab's run failure and validation errors belong to that tab: keep what the
// leaving tab is showing with it (or drop its stale entries), and bring back a
// tab's own on entry without consuming them, so a second visit finds them too.
const parkLeavingTabErrors = (leavingId: string | null) => {
  if (!leavingId) return;
  const errs = useWorkflowErrorsStore.getState();
  // A dismissed banner was acknowledged; parking it would re-raise the toast
  // on return and put a warning marker on the tab the user already dealt with.
  if (errs.errorsDismissed) {
    errs.clearSessionError(leavingId);
    errs.setSessionNodeErrors(leavingId, null);
    return;
  }
  if (errs.error && errs.errorKind === "prompt") errs.setSessionError(leavingId, errs.error);
  else errs.clearSessionError(leavingId);
  const hasRunNodeErrors =
    errs.nodeErrorsFromRun && Object.keys(errs.nodeErrors).length > 0;
  errs.setSessionNodeErrors(
    leavingId,
    hasRunNodeErrors
      ? { errors: errs.nodeErrors, byItemKey: errs.nodeErrorsByItemKey }
      : null,
  );
};

const restoreEnteredTabErrors = (id: string) => {
  const errStore = useWorkflowErrorsStore.getState();
  const incomingNodeErrors = errStore.sessionNodeErrors[id];
  if (incomingNodeErrors) {
    errStore.setNodeErrors(incomingNodeErrors.errors, true, incomingNodeErrors.byItemKey);
  }
  const incomingError = errStore.sessionErrors[id];
  if (incomingError) errStore.setError(incomingError);
};

const switchToSession: WorkflowState["switchToSession"] = (id) => {
  // A row menu names a row in the workflow being left behind.
  closeAnyRowMenu();
  const state = get();
  if (id === state.activeSessionId) return;
  const target = state.parkedSessions[id];
  if (!target) return;
  dropLinkJumpTrail();
  // Persist outgoing session's per-cache-key UI state, then park it.
  if (state.currentFilename) get().saveCurrentWorkflowState();
  const outgoingSnapshot = captureActiveSnapshot();
  const nextParked = { ...state.parkedSessions };
  if (state.activeSessionId) {
    nextParked[state.activeSessionId] = outgoingSnapshot;
  }
  delete nextParked[id];
  parkLeavingTabErrors(state.activeSessionId);
  useWorkflowErrorsStore.getState().clearNodeErrors();
  set({
    ...flatFieldsFromSnapshot(target),
    parkedSessions: nextParked,
    activeSessionId: id,
    isLoading: state.isLoadingBySession[id] ?? false,
    infiniteLoop: state.infiniteLoopSessionId === id,
    // infiniteLoopAwaitingRun is NOT touched here: it guards the loop
    // owner (possibly a parked tab) against auto-starting a run the user
    // never began, so it must survive tab switches. It clears when the
    // owner's run actually starts, or when the loop is disarmed.
  });
  usePinnedWidgetStore
    .getState()
    .restorePinnedWidgetForWorkflow(
      target.currentWorkflowKey ?? "",
      target.workflow ?? ({ nodes: [] } as unknown as Workflow),
    );
  // If the tab we just entered had a run error, surface it now.
  restoreEnteredTabErrors(id);
};

// R2·3 "New workflow tab": a tab with nothing loaded shows the start screen,
// and loadWorkflow fills an active session that has no workflow in place, so
// whatever is opened from that screen lands in this tab rather than another.
const openEmptySession: WorkflowState["openEmptySession"] = () => {
  closeAnyRowMenu();
  const st = get();
  // Already on a tab with nothing loaded (or no tabs at all): that is the
  // empty tab.
  if (st.workflow == null) return true;
  if (st.sessions.length >= MAX_WORKFLOW_SESSIONS) return false;
  dropLinkJumpTrail();
  if (st.currentFilename) get().saveCurrentWorkflowState();
  parkActiveSession();
  parkLeavingTabErrors(st.activeSessionId);
  useWorkflowErrorsStore.getState().clearNodeErrors();
  const newId = generateSessionId();
  set({
    ...clearedWorkflowContent(),
    sessions: [...st.sessions, { id: newId }],
    activeSessionId: newId,
    isLoading: false,
    isExecuting: false,
    executingNodeId: null,
    executingNodeHierarchicalKey: null,
    executingNodePath: null,
    executingPromptId: null,
    progress: 0,
    expandedNodeIdMap: {},
    expandedNodePathMap: {},
    executionStartTime: null,
  });
  useSeedStore.getState().clearSeedState();
  usePinnedWidgetStore.getState().clearCurrentPin();
  useNavigationStore.getState().setCurrentPanel("workflow");
  return true;
};

const repointSavedWorkflow: WorkflowState["repointSavedWorkflow"] = (fromRel, toRel, sessionId) => {
  type Fields = Pick<WorkflowState, "currentFilename" | "filenameIsPlaceholder" | "workflowSource">;
  const repoint = (fields: Fields): Partial<Fields> | null => {
    const source = fields.workflowSource;
    if (source?.type !== "user" || !isPathAtOrUnder(source.filename, fromRel)) return null;
    if (toRel === null) {
      // The file is gone: the tab keeps its content and name, as an unsaved
      // workflow, so Save becomes Save as.
      return { workflowSource: { type: "other", ...(source.hidden ? { hidden: true } : {}) } };
    }
    const filename = remapRenamedPath(source.filename, fromRel, toRel);
    return {
      workflowSource: { ...source, filename },
      currentFilename: fields.currentFilename === source.filename ? filename : fields.currentFilename,
      filenameIsPlaceholder: false,
    };
  };
  const st = get();
  const patch: Partial<WorkflowState> = {};
  const active = sessionId === undefined || sessionId === st.activeSessionId ? repoint(st) : null;
  if (active) Object.assign(patch, active);
  let parked: WorkflowState["parkedSessions"] | null = null;
  for (const [id, snapshot] of Object.entries(st.parkedSessions)) {
    if (sessionId !== undefined && id !== sessionId) continue;
    const changed = repoint(snapshot);
    if (!changed) continue;
    parked ??= { ...st.parkedSessions };
    parked[id] = { ...snapshot, ...changed };
  }
  if (parked) patch.parkedSessions = parked;
  if (Object.keys(patch).length > 0) set(patch);
};

const closeSession: WorkflowState["closeSession"] = (id) => {
  const state = get();
  if (!state.sessions.some((s) => s.id === id)) return;
  // Mask editor undo history is persisted so it survives a refresh, which means
  // nothing else would ever delete it. Scoped to the owning session, so closing
  // one tab cannot discard another tab's history.
  void clearPersistedMaskHistory({ sessionId: id });
  // Revoke the closing session's latent-preview object URLs. They live in
  // the active flat field or the parked snapshot and are otherwise dropped
  // (snapshot discarded / flat field overwritten) without revoking.
  const isActive = id === state.activeSessionId;
  const closingPreviews = isActive
    ? state.latentPreviews
    : state.parkedSessions[id]?.latentPreviews;
  const closingTiles = isActive
    ? state.latentPreviewTiles
    : state.parkedSessions[id]?.latentPreviewTiles;
  const closingUrls = new Set<string>(Object.values(closingPreviews ?? {}));
  for (const tiles of Object.values(closingTiles ?? {})) {
    for (const url of tiles) if (url) closingUrls.add(url);
  }
  closingUrls.forEach((url) => URL.revokeObjectURL(url));
  const remaining = state.sessions.filter((s) => s.id !== id);
  const nextParked = { ...state.parkedSessions };
  delete nextParked[id];
  // Keep a tombstone mapping for the closed session's still-live prompts
  // (running or pending on the backend). Their terminal websocket events
  // still arrive after close; retaining the mapping lets getSessionContext
  // flag them as orphaned and DROP their output/seed/error routing instead
  // of mis-applying it to whatever tab is active. The entries age out via
  // the promptToSession cap once the prompts leave the queue. Completed
  // prompts of the closed session emit nothing more, so they're dropped.
  const queueState = useQueueStore.getState();
  const livePromptIds = new Set<string>([
    ...queueState.running.map((item) => item.prompt_id),
    ...queueState.pending.map((item) => item.prompt_id),
    // Accepted by the server, but not in a queue listing yet.
    ...Object.keys(queueState.shadowQueueJobs),
  ]);
  const nextPromptToSession: Record<string, string> = {};
  const closedSessionPromptIds: string[] = [];
  for (const [promptId, sid] of Object.entries(state.promptToSession)) {
    if (sid !== id) {
      nextPromptToSession[promptId] = sid;
    } else {
      closedSessionPromptIds.push(promptId);
      if (livePromptIds.has(promptId)) nextPromptToSession[promptId] = sid;
    }
  }
  // Drop any still-live queue-store outputs owned by the closed session
  // (completed prompts are pruned as they finish, but an in-flight one may
  // still have a live entry) so livePromptOutputs doesn't leak on close.
  const clearLive = queueState.clearLivePromptOutputs;
  for (const promptId of closedSessionPromptIds) clearLive(promptId);
  // Drop any background-error marker for the closed tab.
  useWorkflowErrorsStore.getState().clearSessionError(id);
  useWorkflowErrorsStore.getState().setSessionNodeErrors(id, null);
  const nextIsLoadingBySession = { ...state.isLoadingBySession };
  delete nextIsLoadingBySession[id];
  const nextLastPromptSignatureBySession = {
    ...state.lastPromptSignatureBySession,
  };
  delete nextLastPromptSignatureBySession[id];
  const nextInfiniteLoopSessionId =
    state.infiniteLoopSessionId === id ? null : state.infiniteLoopSessionId;

  // Closing a parked (non-active) session leaves the active one untouched.
  if (id !== state.activeSessionId) {
    set({
      sessions: remaining,
      parkedSessions: nextParked,
      promptToSession: nextPromptToSession,
      isLoadingBySession: nextIsLoadingBySession,
      lastPromptSignatureBySession: nextLastPromptSignatureBySession,
      infiniteLoopSessionId: nextInfiniteLoopSessionId,
    });
    return;
  }

  // Closing the active session: discard it and activate a neighbour.
  useWorkflowErrorsStore.getState().clearNodeErrors();
  dropLinkJumpTrail();
  if (remaining.length === 0) {
    set({
      ...clearedWorkflowContent(),
      sessions: [],
      activeSessionId: null,
      parkedSessions: {},
      // A run of the closed tab can still finish: see nextPromptToSession.
      promptToSession: nextPromptToSession,
      isLoadingBySession: {},
      lastPromptSignatureBySession: {},
      infiniteLoopSessionId: null,
      closeForNewWorkflowRequest: null,
      isLoading: false,
      isExecuting: false,
      executingNodeId: null,
      executingNodeHierarchicalKey: null,
      executingNodePath: null,
      executingPromptId: null,
      progress: 0,
      expandedNodeIdMap: {},
      expandedNodePathMap: {},
      executionStartTime: null,
    });
    useSeedStore.getState().clearSeedState();
    usePinnedWidgetStore.getState().clearCurrentPin();
    return;
  }
  const closingIndex = state.sessions.findIndex((s) => s.id === id);
  const nextActiveMeta =
    remaining[Math.min(closingIndex, remaining.length - 1)];
  const target = nextParked[nextActiveMeta.id];
  delete nextParked[nextActiveMeta.id];
  set({
    ...(target ? flatFieldsFromSnapshot(target) : {}),
    sessions: remaining,
    activeSessionId: nextActiveMeta.id,
    parkedSessions: nextParked,
    promptToSession: nextPromptToSession,
    isLoadingBySession: nextIsLoadingBySession,
    lastPromptSignatureBySession: nextLastPromptSignatureBySession,
    infiniteLoopSessionId: nextInfiniteLoopSessionId,
    isLoading: nextIsLoadingBySession[nextActiveMeta.id] ?? false,
    infiniteLoop: nextInfiniteLoopSessionId === nextActiveMeta.id,
  });
  if (target) {
    usePinnedWidgetStore
      .getState()
      .restorePinnedWidgetForWorkflow(
        target.currentWorkflowKey ?? "",
        target.workflow ?? ({ nodes: [] } as unknown as Workflow),
      );
  }
  restoreEnteredTabErrors(nextActiveMeta.id);
};

const resolveCloseForNewWorkflow: WorkflowState["resolveCloseForNewWorkflow"] =
  (closeId) => {
    const pending = get().closeForNewWorkflowRequest;
    set({ closeForNewWorkflowRequest: null });
    get().closeSession(closeId);
    if (pending) {
      get().loadWorkflow(pending.workflow, pending.filename, pending.options);
    }
  };

const cancelCloseForNewWorkflow: WorkflowState["cancelCloseForNewWorkflow"] =
  () => {
    set({ closeForNewWorkflowRequest: null });
  };

function snapshot<T>(store: StoreApi<T>) {
  const state = store.getState();
  return () => { if (store.getState() !== state) store.setState(state, true); };
}

const loadWorkflow: WorkflowState["loadWorkflow"] = (workflow, filename, options) => {
  const previous = get();
  const restore = [
    snapshotLoadUndo?.(),
    snapshot(useWorkflowErrorsStore), snapshot(usePinnedWidgetStore), snapshot(useSeedStore),
    snapshot(useLinkJumpStore), snapshot(useConnectionOverflowStore), snapshot(useNavigationStore),
    snapshot(useImageViewerStore), snapshot(useWorkflowLineageStore), snapshot(useRecentWorkflowsStore),
  ];
  try {
    return openWorkflow(workflow, filename, options);
  } catch (error) {
    set(previous, true);
    for (const reset of restore) reset?.();
    const message = `Couldn't load${filename ? ` "${filename}"` : " the workflow"}: ${error instanceof Error ? error.message : error}`;
    if (options?.onLoadError) options.onLoadError(message);
    else useWorkflowErrorsStore.getState().setError(message, "workflow-load");
    return false;
  }
};

const openWorkflow: WorkflowState["loadWorkflow"] = (
  workflow,
  filename,
  options,
) => {
  // Checked here because resolving path aliases comes back for a second pass.
  if (options?.stillWanted && !options.stillWanted()) return false;
  // A row menu names a row in the workflow being left behind.
  closeAnyRowMenu();
  // Reject junk-but-JSON-parseable payloads BEFORE any session
  // bookkeeping: throwing later (normalization, key annotation) used to
  // park the active session first and strand the user on a broken
  // blank tab with no explanation.
  const shapeProblem = findWorkflowShapeProblem(workflow);
  if (shapeProblem) throw new Error(`the file is ${shapeProblem}.`);
  // A saved workflow that is already open: go to its tab instead.
  if (!options?.replaceActive && options?.source?.type === "user") {
    const openTab = findTabForSavedWorkflow(get(), options.source.filename);
    if (openTab) {
      get().switchToSession(openTab);
      if (options.navigate !== false) useNavigationStore.getState().setCurrentPanel("workflow");
      if (!options.keepViewerOpen) useImageViewerStore.getState().setViewerState({ viewerOpen: false });
      return;
    }
  }
  // The file's saved values as stock would restore them, before anything
  // below reads or writes a node's positional array.
  workflow = restoreWidgetValues(workflow, get().nodeTypes);
  // Output metadata stores the authored workflow and the concrete API prompt
  // separately. Restore random (-1) seed widgets from the latter before any
  // cache keys, dirty baselines, seed modes, or layouts are derived.
  if (options?.executedPrompt !== undefined) {
    workflow = restoreExecutedSeedWidgets(
      workflow,
      options.executedPrompt,
      get().nodeTypes,
    );
  }
  const aliasNodeTypes = get().nodeTypes;
  // Converge legacy bare subfolder input values on the annotated shape the
  // pickers write (`sub/img.png [input]`). Before the baselines below, so the
  // normalized value IS the loaded value — and again on the alias-restore
  // re-entry, whose resolved paths come back bare from the alias table.
  if (aliasNodeTypes) {
    workflow = annotateWorkflowInputPaths(workflow, aliasNodeTypes);
  }
  if (
    !options?.pathAliasesResolved
    && aliasNodeTypes
    && hasRecognizedPathAliasShape(workflow, aliasNodeTypes)
  ) {
    return restoreWorkflowPathAliases(workflow, aliasNodeTypes)
      .then((resolvedWorkflow) => {
        return get().loadWorkflow(resolvedWorkflow, filename, {
          ...options,
          pathAliasesResolved: true,
        });
      })
      .catch((error) => {
        console.error("Failed to resolve workflow path aliases:", error);
        useWorkflowErrorsStore.getState().setError(
          t("Unable to resolve local workflow path aliases. Loading their opaque values instead."),
        );
        return get().loadWorkflow(workflow, filename, {
          ...options,
          pathAliasesResolved: true,
        });
      });
  }

  dropLinkJumpTrail();
  // A controlled promoted value its placeholder does not hold (templates ship
  // widgets_values: []) is filled with the value it runs, so each instance
  // advances its own seed and a queue-time write is never read as an edit.
  // Before any baseline below, so the filled workflow IS the loaded one.
  workflow = syncWiredNumberValues(workflow, aliasNodeTypes);
  workflow = materializeControlledPromotedValues(applyQuarantinedHostValues(workflow, aliasNodeTypes), aliasNodeTypes);

  // Session bookkeeping: decide whether this load opens a new tab or
  // replaces the active one in place (reload/revert callers pass
  // replaceActive).
  let reservedOasisIdsForLoad: string[] = [];
  {
    const st = get();
    const replaceActive = options?.replaceActive ?? false;
    // A freshly opened tab must not reuse an io_id owned by a workflow
    // whose prompt may still be running in another tab. Repair before the
    // new workflow becomes active, otherwise an id-only Oasis result can
    // be consumed by the wrong tab during that overlap window.
    reservedOasisIdsForLoad = [
      ...(!replaceActive && st.workflow ? [st.workflow] : []),
      ...Object.values(st.parkedSessions).map((snapshot) => snapshot.workflow),
    ].flatMap((existingWorkflow) => (
      collectOasisPreviewIoIds(existingWorkflow, st.nodeTypes)
    ));
    // Only open a new tab when there's a real current workflow to park.
    // An active session with no workflow (e.g. a freshly reset store)
    // is reused in place rather than spawning an empty tab.
    if (!replaceActive && st.activeSessionId != null && st.workflow != null) {
      if (st.sessions.length >= MAX_WORKFLOW_SESSIONS) {
        set({
          closeForNewWorkflowRequest: { workflow, filename, options },
        });
        return;
      }
      // Persist + park the outgoing active session, then start a fresh
      // session so the body below builds a clean layout/registry.
      if (st.currentFilename) get().saveCurrentWorkflowState();
      parkActiveSession();
      parkLeavingTabErrors(st.activeSessionId);
      const newId = generateSessionId();
      set({
        sessions: [...st.sessions, { id: newId }],
        activeSessionId: newId,
        itemKeyByPointer: {},
        pointerByHierarchicalKey: {},
        collapsedItems: {},
        hiddenItems: {},
        connectionHighlightModes: {},
        nodeOutputs: {},
        nodeComparerOutputs: {},
        nodeKjPreviews: {},
        nodeTextOutputs: {},
        nodeBoundingBoxOutputs: {},
        latentPreviews: {},
        latentPreviewTiles: {},
        promptOutputs: {},
        currentFilename: null,
        filenameIsPlaceholder: false,
        currentWorkflowKey: null,
        isExecuting: false,
        executingNodeId: null,
        executingNodeHierarchicalKey: null,
        executingNodePath: null,
        executingPromptId: null,
        progress: 0,
        expandedNodeIdMap: {},
        expandedNodePathMap: {},
        executionStartTime: null,
        // A new tab has taken in nothing yet. The outgoing tab's own mark
        // was parked with it above.
        consumedHiddenInput: false,
      });
    } else if (st.activeSessionId == null) {
      const newId = generateSessionId();
      set({ sessions: [{ id: newId }], activeSessionId: newId });
    } else if (replaceActive && st.infiniteLoopSessionId === st.activeSessionId) {
      // Reloading/reverting the session that was looping cancels its loop.
      set({ infiniteLoopSessionId: null });
    }
  }
  const {
    currentFilename,
    savedWorkflowStates,
    nodeTypes,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  } = get();
  const fresh = options?.fresh ?? false;
  const source = options?.source ?? { type: "other" as const };
  // A reload keeps where the tab first came from; any other load starts over.
  const openedFrom: WorkflowOrigin | null = options?.replaceActive
    ? get().openedFrom
    : source.type === "file" && (source.assetSource === "output" || source.assetSource === "input")
      ? { source: source.assetSource, filePath: source.filePath }
      : null;
  // Having taken in a hidden file is a fact about a tab's content. A reload
  // or revert (replaceActive) is the same content and keeps its mark; any
  // other load brings in different content and starts unmarked, unless the
  // caller says it arrives marked (a duplicated tab).
  const hiddenInputMark = options?.replaceActive
    ? {}
    : { consumedHiddenInput: options?.consumedHiddenInput ?? false };
  // History entries and output/image files name themselves ("history-<id>.json",
  // an image path); callers that mint their own stand-in name (paste, dropped
  // image) say so explicitly.
  const filenameIsPlaceholder = options?.filenameIsPlaceholder
    ?? (source.type === "history" || source.type === "file");
  // Always reset workflow error/popover state when switching workflows.
  useWorkflowErrorsStore.getState().clearNodeErrors();

  // Stock settles shared node ids and competing links before it configures a graph.
  const topology = normalizeConfiguredTopology(dedupeSubgraphNodeIds({ ...workflow, links: workflow.links ?? [] }));

  // Phase 2: Store canonical form directly — no expansion step.
  // Normalize workflow to ensure required fields exist. Strip any embedded
  // credit note so it never enters the in-app workflow (it's re-injected
  // into the embedded copy at execution time, and must stay invisible /
  // unselectable / undeletable in the mobile UI).
  const normalizedNodes = normalizeWorkflowNodes(topology.nodes).filter(
    (node) => !isMarketingNote(node),
  );

  // Rebuild subgraph placeholder slots from their definitions before anything
  // derives cache keys, layouts or the dirty baseline from them — ComfyUI does
  // the same in SubgraphNode.configure, and a serialized placeholder is
  // routinely a stale subset of its boundary.
  const settled = materializeSubgraphTitles(
    normalizeSubgraphPlaceholders(restoreAutogrowInputs(restoreSchemaWidgetInputs({
      ...topology,
      nodes: normalizedNodes,
    } as Workflow, nodeTypes), nodeTypes), nodeTypes),
  );
  // Once the slots have settled, and before the dirty baseline is taken.
  const pruned = pruneDanglingSubgraphLinks(settled, topology, nodeTypes);
  const placeholderNormalized = nodeTypes ? orderSubgraphInputs(pruned, nodeTypes) : pruned;

  const normalizedWorkflow: Workflow = {
    ...placeholderNormalized,
    nodes: placeholderNormalized.nodes,
    links: placeholderNormalized.links ?? [],
    groups: workflow.groups ?? [],
    config: workflow.config ?? {},
    last_node_id: Math.max(
      workflow.last_node_id ?? 0,
      // Include subgraph inner node IDs — they share the global ID space.
      // Clamp rather than trust: a stale counter in a tool-generated file
      // would mint duplicate ids.
      maxNodeIdAcrossScopes({ ...workflow, nodes: normalizedNodes, last_node_id: 0 }),
    ),
    last_link_id: createLinkIdAllocator(workflow).last,
    version: workflow.version ?? 0.4,
  };
  const canonicalWorkflow = ensureOasisPreviewIoIds(
    canonicalizeWorkflowHierarchicalKeys(
      normalizedWorkflow,
      itemKeyByPointer,
    ),
    nodeTypes,
    undefined,
    reservedOasisIdsForLoad,
  );
  const workflowKey = buildWorkflowCacheKey(
    normalizedWorkflow,
    nodeTypes,
  );
  const pinnedStore = usePinnedWidgetStore.getState();
  const legacyPin = filename
    ? pinnedStore.pinnedWidgets[filename]
    : undefined;
  if (legacyPin && !pinnedStore.pinnedWidgets[workflowKey]) {
    pinnedStore.setPinnedWidget(legacyPin, workflowKey);
  }
  pinnedStore.restorePinnedWidgetForWorkflow(
    workflowKey,
    canonicalWorkflow,
  );

  // Save current workflow state before switching
  if (currentFilename) {
    get().saveCurrentWorkflowState();
  }

  // If loading fresh, clear any saved state for this workflow. Bookmarks are
  // held back from the wipe and re-seeded once the load settles (below):
  // `fresh` means "load the file pristine, discarding the cached widget/fold
  // state from the last edit", but a bookmark is the user's own navigation
  // mark on the workflow rather than cached edit state. They rode along in
  // the same record, so opening a workflow from the workflows list — or
  // hitting Reload — silently dropped every bookmark on it.
  const preservedBookmarks = fresh
    ? savedWorkflowStates[workflowKey]?.bookmarkedItems ?? []
    : [];
  if (fresh && savedWorkflowStates[workflowKey]) {
    const newSavedStates = { ...savedWorkflowStates };
    delete newSavedStates[workflowKey];
    set({ savedWorkflowStates: newSavedStates });
  }

  // Initialize seed modes from workflow (root nodes + inner subgraph nodes)
  const seedModes = deriveSeedModes(canonicalWorkflow, nodeTypes);

  // Check if we have saved state for this workflow (skip if loading fresh)
  let savedState = !fresh ? savedWorkflowStates[workflowKey] : null;
  if (
    !savedState &&
    !fresh &&
    filename &&
    savedWorkflowStates[filename]
  ) {
    savedState = savedWorkflowStates[filename];
    set({
      savedWorkflowStates: {
        ...savedWorkflowStates,
        [workflowKey]: savedWorkflowStates[filename],
      },
    });
  }

  let finalWorkflow = canonicalWorkflow;

  if (savedState) {
    // Loaded workflow prompt/widget values are authoritative; only restore view/UI state from cache.
    const normalizedResult = nodeTypes
      ? normalizeWorkflowComboValues(canonicalWorkflow, nodeTypes)
      : { workflow: canonicalWorkflow, changed: false };
    finalWorkflow = normalizedResult.workflow;
    const normalizedHiddenNodes = normalizeManuallyHiddenNodeKeys(
      finalWorkflow,
      get().hiddenItems,
    );
    const rawCollapsedItems = {
      ...(savedState.collapsedItems ?? {}),
    };
    const rawHiddenItems = {
      ...(savedState.hiddenItems ?? {}),
    };
    const restoredLayout = buildLayoutForWorkflow(
      finalWorkflow,
      normalizedHiddenNodes,
    );
    const reconciled = reconcilePointerRegistry(
      restoredLayout,
      itemKeyByPointer,
      pointerByHierarchicalKey,
    );
    const normalizedHiddenNodesStable = pointerRecordFromLayoutRecord(
      normalizedHiddenNodes,
      reconciled.layoutToStable,
    );
    const normalizedCollapsedItemsStable =
      pointerCollapsedRecordFromLayoutRecord(
        rawCollapsedItems,
        reconciled.layoutToStable,
      );
    const normalizedHiddenItemsStable = pointerRecordFromLayoutRecord(
      rawHiddenItems,
      reconciled.layoutToStable,
    );
    const restoredCollapsedItems = normalizePointerCollapsedRecord(
      {
        ...rawCollapsedItems,
        ...normalizedCollapsedItemsStable,
      },
      reconciled.layoutToStable,
      reconciled.stableToLayout,
    );
    const restoredHiddenItems = normalizePointerBooleanRecord(
      {
        ...rawHiddenItems,
        ...normalizedHiddenItemsStable,
      },
      reconciled.layoutToStable,
      reconciled.stableToLayout,
    );
    const defaultCollapsedItems: Record<string, boolean> = {};
    const restoredWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
      finalWorkflow,
      reconciled.layoutToStable,
    );
    finalWorkflow = restoredWorkflowWithHierarchicalKeys;

    set({
      workflowSource: source,
      openedFrom,
      workflow: restoredWorkflowWithHierarchicalKeys,
      originalWorkflow: structuredClone(
        restoredWorkflowWithHierarchicalKeys,
      ), // Keep original for dirty check
      diffBaseWorkflow: null,
      lastEnqueuedWorkflow: null,
      scopeStack: [{ type: "root" as const }],
      workflowPanelScrollTops: {},
      workflowPanelScrollAnchors: {},
      currentFilename: filename || null,
      filenameIsPlaceholder: filename ? filenameIsPlaceholder : false,
      currentWorkflowKey: workflowKey,
      collapsedItems: {
        ...defaultCollapsedItems,
        ...restoredCollapsedItems,
      },
      hiddenItems: {
        ...restoredHiddenItems,
        ...normalizedHiddenNodesStable,
      },
      mobileLayout: restoredLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
      runCount: 1,
      infiniteLoop: false,
      // Keep the loop owner's armed-but-not-run guard while a loop is
      // still armed (it may belong to a parked tab); reset it only when
      // no loop remains.
      infiniteLoopAwaitingRun: get().infiniteLoopSessionId
        ? get().infiniteLoopAwaitingRun
        : false,
      isStopping: false,
      workflowLoadedAt: Date.now(),
      ...hiddenInputMark,
    });
    // Intentional: always derive seed modes from the loaded workflow.
    useSeedStore.getState().setSeedModes(seedModes);
    useSeedStore.getState().setSeedLastValues({});
    if (options?.navigate !== false) {
      useNavigationStore.getState().setCurrentPanel("workflow");
    }
    if (!options?.keepViewerOpen) {
      useImageViewerStore.getState().setViewerState({
        viewerOpen: false,
        viewerImages: [],
        viewerIndex: 0,
        viewerScale: 1,
        viewerTranslate: { x: 0, y: 0 },
      });
    }
  } else {
    const currentState = get();
    const shouldCarryFoldState =
      currentState.currentWorkflowKey === workflowKey;
    const normalizedHiddenNodes = normalizeManuallyHiddenNodeKeys(
      canonicalWorkflow,
      get().hiddenItems,
    );
    const nextLayout = buildLayoutForWorkflow(
      canonicalWorkflow,
      normalizedHiddenNodes,
    );
    const reconciled = reconcilePointerRegistry(
      nextLayout,
      itemKeyByPointer,
      pointerByHierarchicalKey,
    );
    const normalizedHiddenNodesStable = pointerRecordFromLayoutRecord(
      normalizedHiddenNodes,
      reconciled.layoutToStable,
    );
    const defaultCollapsedItems: Record<string, boolean> = {};
    const carriedCollapsedItems = shouldCarryFoldState
      ? normalizePointerCollapsedRecord(
          currentState.collapsedItems,
          reconciled.layoutToStable,
          reconciled.stableToLayout,
        )
      : {};
    useWorkflowErrorsStore.getState().setError(null);
    const normalizedResult = nodeTypes
      ? normalizeWorkflowComboValues(canonicalWorkflow, nodeTypes)
      : { workflow: canonicalWorkflow, changed: false };
    finalWorkflow = normalizedResult.workflow;
    const normalizedWorkflowWithHierarchicalKeys =
      annotateWorkflowWithHierarchicalKeys(
        finalWorkflow,
        reconciled.layoutToStable,
      );
    finalWorkflow = normalizedWorkflowWithHierarchicalKeys;
    set({
      workflowSource: source,
      openedFrom,
      workflow: normalizedWorkflowWithHierarchicalKeys,
      originalWorkflow: structuredClone(
        normalizedWorkflowWithHierarchicalKeys,
      ),
      diffBaseWorkflow: null,
      lastEnqueuedWorkflow: null,
      scopeStack: [{ type: "root" as const }],
      workflowPanelScrollTops: {},
      workflowPanelScrollAnchors: {},
      currentFilename: filename || null,
      filenameIsPlaceholder: filename ? filenameIsPlaceholder : false,
      currentWorkflowKey: workflowKey,
      collapsedItems: {
        ...defaultCollapsedItems,
        ...carriedCollapsedItems,
      },
      mobileLayout: nextLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
      hiddenItems: normalizedHiddenNodesStable,
      runCount: 1,
      infiniteLoop: false,
      // Keep the loop owner's armed-but-not-run guard while a loop is
      // still armed (it may belong to a parked tab); reset it only when
      // no loop remains.
      infiniteLoopAwaitingRun: get().infiniteLoopSessionId
        ? get().infiniteLoopAwaitingRun
        : false,
      isStopping: false,
      workflowLoadedAt: Date.now(),
      ...hiddenInputMark,
    });
    // Intentional: always derive seed modes from the loaded workflow.
    useSeedStore.getState().setSeedModes(seedModes);
    useSeedStore.getState().setSeedLastValues({});
    if (options?.navigate !== false) {
      useNavigationStore.getState().setCurrentPanel("workflow");
    }
    if (!options?.keepViewerOpen) {
      useImageViewerStore.getState().setViewerState({
        viewerOpen: false,
        viewerImages: [],
        viewerIndex: 0,
        viewerScale: 1,
        viewerTranslate: { x: 0, y: 0 },
      });
    }
  }

  // Re-seed the bookmarks held back from the `fresh` wipe above. Done here,
  // after both load branches, so the pristine-load path is untouched: it still
  // sees no saved state and builds its layout from scratch. The store
  // subscription in useBookmarks then filters these against the workflow that
  // actually loaded, so marks on nodes this version no longer has fall away.
  if (fresh && preservedBookmarks.length > 0) {
    const currentSavedStates = get().savedWorkflowStates;
    const existing = currentSavedStates[workflowKey];
    set({
      savedWorkflowStates: {
        ...currentSavedStates,
        [workflowKey]: {
          ...(existing ?? { nodes: {}, seedModes: {} }),
          bookmarkedItems: [...preservedBookmarks],
        },
      },
    });
  }

  // Resolve — and, for a never-before-seen structure, mint — the lineage this
  // workflow belongs to, then stamp it onto the in-app copy so that saving it
  // under a new name carries the family forward instead of leaving the next
  // open to the fuzzy matcher.
  //
  // Runs here, after both load branches, so it fingerprints the workflow that
  // actually settled: post-normalization, post marketing-note strip. Anything
  // earlier (raw JSON off disk, or straight out of a PNG) carries the credit
  // note that execution injects and load strips, so fingerprinting it would
  // fork the lineage on every single opened output.
  const settledWorkflow = get().workflow;
  if (settledWorkflow) {
    const stamp = useWorkflowLineageStore.getState().resolveLineage(settledWorkflow);
    const stampedWorkflow = stamp
      ? withLineageStamp(settledWorkflow, stamp)
      : settledWorkflow;
    const settledOriginal = get().originalWorkflow;
    // A family founded right now starts from whatever bookmarks this device
    // already had for the workflow, so upgrading to lineages does not read as
    // losing them. Only ever done for a brand-new lineage — seeding an
    // existing one would resurrect bookmarks another device had cleared.
    if (stamp?.createdLineage) {
      const localBookmarks =
        get().savedWorkflowStates[workflowKey]?.bookmarkedItems ?? [];
      if (localBookmarks.length > 0) {
        useWorkflowLineageStore
          .getState()
          .setBookmarks(stamp.lineage, localBookmarks);
      }
    }
    set({
      currentLineageId: stamp?.lineage ?? null,
      ...(stampedWorkflow !== settledWorkflow ? { workflow: stampedWorkflow } : {}),
      // The baseline gets the same stamp. The dirty signature is a full
      // JSON.stringify, so stamping only the live copy would make every
      // freshly loaded workflow read as having unsaved changes.
      ...(stamp && settledOriginal
        ? { originalWorkflow: withLineageStamp(settledOriginal, stamp) }
        : {}),
    });
  } else {
    set({ currentLineageId: null });
  }

  if (nodeTypes) {
    const loadErrors = collectWorkflowLoadErrors(
      finalWorkflow,
      nodeTypes,
    );
    const loadErrorCount = Object.values(loadErrors).reduce(
      (total, nodeErrs) => total + nodeErrs.length,
      0,
    );

    if (loadErrorCount > 0) {
      applyNodeErrors(loadErrors);
      useWorkflowErrorsStore
        .getState()
        .setError(
          loadErrorCount === 1
            ? t("Workflow load error: {count} input references missing options.", { count: loadErrorCount })
            : t("Workflow load error: {count} inputs reference missing options.", { count: loadErrorCount }),
          "workflow-load",
        );
    } else {
      useWorkflowErrorsStore.getState().clearNodeErrors();
    }
  }

  // Track in recent workflows
  if (filename) {
    useRecentWorkflowsStore.getState().addEntry(filename, source);
  }
};

// Close the currently-active workflow tab (activating a neighbour, or
// emptying the store when it was the last tab).

const unloadWorkflow: WorkflowState["unloadWorkflow"] = () => {
  // A row menu names a row in the workflow being left behind.
  closeAnyRowMenu();
  const { activeSessionId } = get();
  if (activeSessionId) {
    get().closeSession(activeSessionId);
  } else {
    useWorkflowErrorsStore.getState().clearNodeErrors();
    set({
      ...clearedWorkflowContent(),
      workflowLoadedAt: Date.now(),
    });
    useSeedStore.getState().clearSeedState();
    usePinnedWidgetStore.getState().clearCurrentPin();
  }
  useNavigationStore.getState().setCurrentPanel("workflow");
  useImageViewerStore.getState().setViewerState({
    viewerOpen: false,
    viewerImages: [],
    viewerIndex: 0,
    viewerScale: 1,
    viewerTranslate: { x: 0, y: 0 },
  });
};

const setSavedWorkflow: WorkflowState["setSavedWorkflow"] = (
  workflow,
  filename,
  sessionId = get().activeSessionId,
  savedFrom,
) => {
  const state = get();
  const active = sessionId === state.activeSessionId;
  const session = active ? state : sessionId ? state.parkedSessions[sessionId] : null;
  if (!session) return;
  if (active) useWorkflowErrorsStore.getState().setError(null);
  // Capture hidden-ness BEFORE we overwrite the source/filename below: if the
  // workflow being saved is hidden, the saved copy (e.g. a Save-As under a new
  // name) must stay hidden too, per "anything created from a hidden workflow
  // stays hidden".
  const wasHidden = isWorkflowHidden(session.workflowSource, session.currentFilename);
  // The written copy carries a map per node; the open one keeps only the array.
  workflow = stripNamedWidgetValues(workflow, state.nodeTypes);
  const workflowKey = buildWorkflowCacheKey(workflow, state.nodeTypes);
  const nextLayout = buildLayoutForWorkflow(
    workflow,
    layoutRecordFromPointerRecord(
      session.hiddenItems,
      session.pointerByHierarchicalKey,
    ),
  );
  const reconciled = reconcilePointerRegistry(
    nextLayout,
    session.itemKeyByPointer,
    session.pointerByHierarchicalKey,
  );
  const workflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    workflow,
    reconciled.layoutToStable,
  );
  const saved = {
    workflow: workflowWithHierarchicalKeys,
    originalWorkflow: structuredClone(workflowWithHierarchicalKeys),
    diffBaseWorkflow: null,
    lastEnqueuedWorkflow: null,
    currentFilename: filename,
    filenameIsPlaceholder: false,
    currentWorkflowKey: workflowKey,
    workflowSource: { type: 'user' as const, filename },
    mobileLayout: nextLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
    // The saved copy was stamped before it was written (see performSave), so
    // the tab just follows whatever it now carries.
    currentLineageId: readLineageStamp(workflow)?.lineage ?? session.currentLineageId,
  };
  // Edits made in the session while the save was in flight stay: the saved copy
  // becomes the baseline and the tab keeps its own newer working copy and layout.
  const editedSince = !!savedFrom
    && session.workflow !== savedFrom
    && isWorkflowModified(session.workflow, savedFrom);
  const applied = editedSince
    ? {
        originalWorkflow: saved.originalWorkflow,
        diffBaseWorkflow: null,
        currentFilename: filename,
        filenameIsPlaceholder: false,
        workflowSource: saved.workflowSource,
        currentLineageId: saved.currentLineageId,
      }
    : saved;
  carryExecuted(session.originalWorkflow, applied.originalWorkflow);
  if (active) {
    set(applied);
  } else if (sessionId && state.parkedSessions[sessionId]) {
    set({ parkedSessions: {
      ...state.parkedSessions,
      [sessionId]: { ...state.parkedSessions[sessionId], ...applied },
    } });
  }
  // Persist hidden provenance onto the saved file's path (no-op if it's
  // already hidden, e.g. saved into a hidden folder or a dot path).
  if (wasHidden) {
    const hiddenStore = useWorkflowHiddenStore.getState();
    const alreadyHidden = isWorkflowHidden(
      { type: 'user', filename },
      filename,
      hiddenStore.hidden,
    );
    if (!alreadyHidden) hiddenStore.toggleHidden(filename);
  }
};

const setNodeTypes: WorkflowState["setNodeTypes"] = (types) => {
  registerNodeOutputTypes(types);
  // Refreshed limits can clamp a Primitive number. Clamp the saved baseline the
  // same way, as a load does before it takes the baseline, so the clamp alone
  // never marks the tab modified.
  // A legacy promoted-widget list that a load could not classify without the
  // definitions is migrated now, in the baseline too, so it is not an edit.
  // Saved values of a node whose definition had not been seen are restored
  // now, into both, so arriving definitions are never an edit.
  const withDefinitions = (wf: Workflow, loaded?: Workflow | null): Workflow => {
    const migrated = migrateProxyWidgets(wf, types).workflow;
    // A host whose group children the file leaves out gets them now.
    const normalized = normalizeSubgraphPlaceholders(migrated, types);
    return orderSubgraphInputs(restoreWidgetValues(normalized, types, migrated === wf ? loaded : null), types);
  };
  // The migration mints ids, so a clean tab's baseline takes the migrated copy
  // rather than a second migration of its own.
  const migratePair = (wf: Workflow | null | undefined, original: Workflow | null | undefined) => {
    const next = wf ? withDefinitions(wf, original) : wf;
    const clean = wf && original && !isWorkflowModified(wf, original);
    return { workflow: next, originalWorkflow: clean ? next : original ? withDefinitions(original) : original };
  };
  runRecord(() => set(state => {
    const active = migratePair(state.workflow, state.originalWorkflow);
    const nextOriginal = active.originalWorkflow ? syncWiredNumberValues(active.originalWorkflow, types) : null;
    carryExecuted(state.originalWorkflow, nextOriginal);
    return {
      nodeTypes: types,
      ...(active.workflow ? { workflow: syncWiredNumberValues(active.workflow, types) } : {}),
      ...(nextOriginal ? { originalWorkflow: nextOriginal } : {}),
      parkedSessions: Object.fromEntries(Object.entries(state.parkedSessions).map(([id, tab]) => {
        const pair = migratePair(tab.workflow, tab.originalWorkflow);
        carryExecuted(tab.originalWorkflow, pair.originalWorkflow);
        return [id, { ...tab, ...(pair.workflow ? pair : {}) }];
      })),
    };
  }));
  const {
    workflow,
    currentWorkflowKey,
    currentFilename,
    savedWorkflowStates,
  } = get();
  if (!workflow) return;
  const nextKey = buildWorkflowCacheKey(workflow, types);
  if (currentWorkflowKey === nextKey) return;

  const nextSavedStates = { ...savedWorkflowStates };
  if (
    currentWorkflowKey &&
    nextSavedStates[currentWorkflowKey] &&
    !nextSavedStates[nextKey]
  ) {
    nextSavedStates[nextKey] = nextSavedStates[currentWorkflowKey];
    delete nextSavedStates[currentWorkflowKey];
  } else if (
    !currentWorkflowKey &&
    currentFilename &&
    nextSavedStates[currentFilename] &&
    !nextSavedStates[nextKey]
  ) {
    nextSavedStates[nextKey] = nextSavedStates[currentFilename];
  }

  const pinnedStore = usePinnedWidgetStore.getState();
  const legacyPin = currentFilename
    ? pinnedStore.pinnedWidgets[currentFilename]
    : undefined;
  const existingPin = currentWorkflowKey
    ? pinnedStore.pinnedWidgets[currentWorkflowKey]
    : undefined;
  if (legacyPin && !pinnedStore.pinnedWidgets[nextKey]) {
    pinnedStore.setPinnedWidget(legacyPin, nextKey);
  } else if (existingPin && !pinnedStore.pinnedWidgets[nextKey]) {
    pinnedStore.setPinnedWidget(existingPin, nextKey);
  }

  set({
    currentWorkflowKey: nextKey,
    savedWorkflowStates: nextSavedStates,
  });
  pinnedStore.restorePinnedWidgetForWorkflow(nextKey, workflow);
};

const addInputComboOption: WorkflowState["addInputComboOption"] = (
  value,
) => {
  const { nodeTypes } = get();
  if (!nodeTypes || !value) return;
  const next = addInputFileOptionToNodeTypes(nodeTypes, value);
  // Only the option lists change (not which node types exist), so the
  // workflow cache key is unaffected — a plain nodeTypes swap is enough,
  // no need for setNodeTypes' cache-key/pin bookkeeping.
  if (next !== nodeTypes) set({ nodeTypes: next });
};

const saveCurrentWorkflowState: WorkflowState["saveCurrentWorkflowState"] =
  () => {
    const {
      workflow,
      currentWorkflowKey,
      savedWorkflowStates,
      collapsedItems,
      hiddenItems,
    } = get();
    const seedModes = useSeedStore.getState().seedModes;
    if (!workflow || !currentWorkflowKey) return;
    const savedBookmarkedItems =
      savedWorkflowStates[currentWorkflowKey]?.bookmarkedItems ?? [];

    // Save current workflow's UI state
    const nodeStates: Record<number, SavedNodeState> = {};
    for (const node of workflow.nodes) {
      nodeStates[node.id] = {
        mode: node.mode,
        flags: node.flags
          ? { collapsed: Boolean(node.flags.collapsed) }
          : undefined,
        widgets_values: node.widgets_values,
      };
    }

    set({
      savedWorkflowStates: {
        ...savedWorkflowStates,
        [currentWorkflowKey]: {
          nodes: nodeStates,
          seedModes: { ...seedModes },
          collapsedItems: { ...collapsedItems },
          hiddenItems: { ...hiddenItems },
          bookmarkedItems: [...savedBookmarkedItems],
        },
      },
    });
  };

const setSearchQuery: WorkflowState["setSearchQuery"] = (query) => {
  set({ searchQuery: query });
};

const setSearchOpen: WorkflowState["setSearchOpen"] = (open) => {
  set({ searchOpen: open });
};

const requestAddNodeModal: WorkflowState["requestAddNodeModal"] = (
  options,
) => {
  set({
    addNodeModalRequest: {
      id: ++addNodeModalRequestId,
      groupId: options?.groupId ?? null,
      subgraphId: options?.subgraphId ?? null,
    },
  });
};

const clearAddNodeModalRequest: WorkflowState["clearAddNodeModalRequest"] =
  () => {
    set({ addNodeModalRequest: null });
  };

const clearEditContainerLabelRequest: WorkflowState["clearEditContainerLabelRequest"] =
  () => {
    set({ editContainerLabelRequest: null });
  };

const prepareRepositionScrollTarget: WorkflowState["prepareRepositionScrollTarget"] =
  (target) => {
    set((state) => {
      const path = findPathToRepositionTarget(state.mobileLayout, target);
      if (!path) return {};

      const nextCollapsedItems = { ...state.collapsedItems };
      for (const groupKey of path.groupKeys) {
        delete nextCollapsedItems[groupKey];
      }
      for (const subgraphId of path.subgraphIds) {
        const key = state.workflow
          ? findSubgraphHierarchicalKey(state.workflow, subgraphId)
          : null;
        if (!key) continue;
        delete nextCollapsedItems[key];
      }
      if (target.type === "group") {
        for (const key of collectGroupHierarchicalKeys(
          state.mobileLayout,
          target.id,
          target.subgraphId ?? null,
        )) {
          nextCollapsedItems[key] = true;
        }
      } else if (target.type === "subgraph") {
        const key = state.workflow
          ? findSubgraphHierarchicalKey(state.workflow, target.id)
          : null;
        if (key) nextCollapsedItems[key] = true;
      }

      return {
        collapsedItems: nextCollapsedItems,
      };
    });
  };

const toggleConnectionButtonsVisible: WorkflowState["toggleConnectionButtonsVisible"] =
  () => {
    set((state) => ({
      connectionButtonsVisible: !state.connectionButtonsVisible,
    }));
  };

const updateWorkflowDuration: WorkflowState["updateWorkflowDuration"] = (
  signature,
  durationMs,
) => {
  if (!signature || durationMs <= 0) return;
  set((state) => {
    const prev = state.workflowDurationStats[signature];
    const count = (prev?.count ?? 0) + 1;
    const avgMs = prev
      ? (prev.avgMs * prev.count + durationMs) / count
      : durationMs;
    return {
      workflowDurationStats: {
        ...state.workflowDurationStats,
        [signature]: { avgMs, count },
      },
    };
  });
};

const clearWorkflowCache: WorkflowState["clearWorkflowCache"] = () => {
  const {
    currentWorkflowKey,
    savedWorkflowStates,
    originalWorkflow,
    nodeTypes,
  } = get();
  const nextSavedStates = { ...savedWorkflowStates };
  if (currentWorkflowKey) {
    delete nextSavedStates[currentWorkflowKey];
    usePinnedWidgetStore
      .getState()
      .clearPinnedWidgetForKey(currentWorkflowKey);
  } else {
    usePinnedWidgetStore.getState().clearCurrentPin();
  }

  if (!originalWorkflow) {
    useSeedStore.getState().setSeedModes({});
    useSeedStore.getState().setSeedLastValues({});
    set({
      savedWorkflowStates: nextSavedStates,
    });
    return;
  }

  const seedModes = deriveSeedModes(originalWorkflow, nodeTypes);

  const restoredWorkflow = structuredClone(originalWorkflow);
  useSeedStore.getState().setSeedModes(seedModes);
  useSeedStore.getState().setSeedLastValues({});
  useWorkflowErrorsStore.getState().setError(null);
  set({
    savedWorkflowStates: nextSavedStates,
    ...(() => {
      const nextLayout = buildLayoutForWorkflow(
        restoredWorkflow,
        layoutRecordFromPointerRecord(
          get().hiddenItems,
          get().pointerByHierarchicalKey,
        ),
      );
      const reconciled = reconcilePointerRegistry(nextLayout, {}, {});
      const restoredWorkflowWithHierarchicalKeys =
        annotateWorkflowWithHierarchicalKeys(
          restoredWorkflow,
          reconciled.layoutToStable,
        );
      return {
        workflow: restoredWorkflowWithHierarchicalKeys,
        mobileLayout: nextLayout,
        itemKeyByPointer: reconciled.layoutToStable,
        pointerByHierarchicalKey: reconciled.stableToLayout,
      };
    })(),
    runCount: 1,
    infiniteLoop: false,
    // As in loadWorkflow: only reset the armed-but-not-run guard when no
    // loop remains armed.
    infiniteLoopAwaitingRun: get().infiniteLoopSessionId
      ? get().infiniteLoopAwaitingRun
      : false,
    isStopping: false,
    workflowLoadedAt: Date.now(),
  });
};

const ensureHierarchicalKeysAndRepair: WorkflowState["ensureHierarchicalKeysAndRepair"] =
  () => {
    const {
      workflow,
      originalWorkflow,
      itemKeyByPointer,
      pointerByHierarchicalKey,
      mobileLayout,
      hiddenItems,
      collapsedItems,
    } = get();
    if (!workflow) return false;
    if (!hasMissingHierarchicalKeys(workflow) && !hasLayoutGroupKeyMismatch(workflow, mobileLayout)) return false;

    const workflowWithKeys = canonicalizeWorkflowHierarchicalKeys(
      workflow,
      itemKeyByPointer,
    );
    const nextLayout = buildLayoutForWorkflow(
      workflowWithKeys,
      layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
    );
    const reconciled = reconcilePointerRegistry(
      nextLayout,
      itemKeyByPointer,
      pointerByHierarchicalKey,
    );
    const nextWorkflow = annotateWorkflowWithHierarchicalKeys(
      workflowWithKeys,
      reconciled.layoutToStable,
    );
    const nextOriginalWorkflow = originalWorkflow
      ? annotateWorkflowWithHierarchicalKeys(
          originalWorkflow,
          reconciled.layoutToStable,
        )
      : originalWorkflow;
    const nextHiddenItems = normalizePointerBooleanRecord(
      hiddenItems,
      reconciled.layoutToStable,
      reconciled.stableToLayout,
    );
    const nextCollapsedItems = normalizePointerCollapsedRecord(
      collapsedItems,
      reconciled.layoutToStable,
      reconciled.stableToLayout,
    );

    // If, for any reason, a second pass still reports missing keys or layout mismatch, do not reload-loop.
    if (hasMissingHierarchicalKeys(nextWorkflow)) return false;
    if (hasLayoutGroupKeyMismatch(nextWorkflow, nextLayout)) return false;

    carryExecuted(originalWorkflow, nextOriginalWorkflow);
    set({
      workflow: nextWorkflow,
      originalWorkflow: nextOriginalWorkflow,
      mobileLayout:
        mobileLayout === nextLayout ? mobileLayout : nextLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
      hiddenItems: nextHiddenItems,
      collapsedItems: nextCollapsedItems,
    });
    return true;
  };

// updates PrimitiveNode widget values after a generation completes, based on that node's control_after_generate mode

  return { commitRepositionLayout, switchToSession, closeSession, openEmptySession, repointSavedWorkflow, resolveCloseForNewWorkflow, cancelCloseForNewWorkflow, loadWorkflow, unloadWorkflow, setSavedWorkflow, setNodeTypes, addInputComboOption, saveCurrentWorkflowState, setSearchQuery, setSearchOpen, requestAddNodeModal, clearAddNodeModalRequest, clearEditContainerLabelRequest, prepareRepositionScrollTarget, toggleConnectionButtonsVisible, updateWorkflowDuration, clearWorkflowCache, ensureHierarchicalKeysAndRepair };
}
