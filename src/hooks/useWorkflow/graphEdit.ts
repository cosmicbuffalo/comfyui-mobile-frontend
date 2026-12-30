import type { NewNodeState } from '@/domHost/frontendNodes';
import { createNodeIdAllocator } from "@/utils/idAllocation";
import { primitiveCanFeed, resetDisconnectedPrimitive, updatePrimitiveConnection, syncWiredNumberValues } from '@/utils/wiredNumbers';
import {feedsOwnedGroup} from "@/utils/hostGroups";
import type {NodeTypes, Workflow, WorkflowGroup, WorkflowInput, WorkflowLink, WorkflowNode, WorkflowSubgraphLink} from "@/api/types";
import { matchTypeTemplate } from '@/utils/matchType';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { withBranchConnectionEdits } from '@/utils/branchNode';
import {runUndoTransaction} from "@/utils/undoTransaction";
import {closeAnyRowMenu} from "@/hooks/useRowMenuStore";
import {useConnectionSectionFoldsStore} from "@/hooks/useConnectionSectionFolds";
import {useParameterSectionFoldsStore} from "@/hooks/useParameterSectionFolds";
import {useWorkflowClipboardStore, type WorkflowClipboardPayload} from "@/hooks/useWorkflowClipboard";
import {applyClipboardPaste, type PasteResult, buildGroupClipboardPayload, buildNodeClipboardPayload, buildMultiNodeClipboardPayload, collectGroupMoveSelection, placeGroupsIntoGroup, placePastedNodesIntoGroup} from "@/utils/workflowClipboard";
import {isComboType, buildDefaultConnectionInputs, buildDefaultWidgetValues} from "@/utils/workflowInputs";
import { nativeNewNode } from "@/utils/workflowInputs/nativeNewNode";
import { withoutHiddenFileOptions } from "@/utils/hiddenFileOptions";
import { useShowHiddenStore } from "@/hooks/useShowHidden";
import {growAutogrowNode} from '@/utils/workflowInputs/dynamicComboRebuild';
import { growSwitchSockets } from "@/utils/dynamicSwitchSockets";
import {collectMoveIntoSubgraphTargets, subgraphTypesAddableIn} from "@/utils/moveIntoSubgraphTargets";
import {nodeTypeStripsSeedControl} from "@/utils/seedUtils";
import {areTypesCompatible, commonSlotType, isGroupControllerType} from "@/utils/connectionUtils";
import {type ItemRef, type MobileLayout, type ContainerId, makeLocationPointer, parseLocationPointer, collectScopedMembership, scopedNodeKey, findItemInLayout, findTopmostMatchingItemInLayout, moveItemInLayout, removeNodeFromLayout, addNodeToLayout, placeLayoutItemAfter, placeLayoutItemBefore} from "@/utils/mobileLayout";
import {clampPositionToGroup, getBottomPlacement, getBottomPlacementForScope, getPositionNearNode} from "@/utils/nodePositioning";
import { resolveCurrentScope, resolveScopeForHierarchicalKey, resolveNodeByHierarchicalKey, getLinkId, getLinkOriginId, getLinkOriginSlot, getLinkTargetId, getLinkTargetSlot, getLinkType, makeScopeLink, updateNodeInScope, findSubgraph, scopeGroups, scopeNodes } from "@/utils/canonicalWorkflowOps";
import {collapseSetGetNodes as collapseSetGetNodesPure} from "@/utils/collapseSetGetNodes";
import {duplicateWorkflowNode} from "@/utils/duplicateNode";
import {type ContainerIdentity, type HierarchicalKey, annotateWorkflowWithHierarchicalKeys, buildScopeStackForSubgraphTrail, collectBypassGroupTargetNodes, collectNodeHierarchicalKeys, collectNodeStateKeys, layoutRecordFromPointerRecord, normalizeMobileLayoutGroupKeys, reconcilePointerRegistry, resolveContainerIdentityFromHierarchicalKey, resolveNodeIdentityFromHierarchicalKey} from "@/utils/workflowHierarchy";
import {findScopeTrailForPlaceholder} from "@/utils/subgraphInstanceNavigation";
import {createSubgraphFromSelection} from "@/utils/createSubgraphFromSelection";
import {moveNodesIntoSubgraph} from "@/utils/moveIntoSubgraph";
import {autoPromoteMovedWidgets} from "@/utils/autoPromoteMovedWidgets";
import {harvestSiblingInstanceValues} from "@/utils/harvestSiblingInstanceValues";
import {popNodeOutOfSubgraph} from "@/utils/popNodeOutOfSubgraph";
import {normalizeSubgraphPlaceholders} from "@/utils/normalizeSubgraphPlaceholders";
import {boundaryWidgetNames, reconcileInstanceWidgetValues} from "@/utils/instanceWidgetValues";
import {demoteOrphanedBoundarySlots} from "@/utils/pruneOrphanedBoundarySlots";
import {applyPrimitiveToGraph} from "@/utils/primitiveWriteThrough";
import {themeColors} from "@/theme/colors";
import {computeTidyWorkflowGeometry} from "@/utils/tidyLayout";
import {buildLayoutForWorkflow} from "./layoutOps";
import {noteNodeAdded} from "@/domHost/bridge";
import type {WorkflowGet, WorkflowSet, WorkflowState} from "./state";

let editContainerLabelRequestId = 0;

// Comfy.SaveImageExtraOutput gives every other node type a `Node name for S&R`
// property in onNodeCreated; these keep their filename_prefix replacement instead.
const STOCK_SAVE_NODE_TYPES = new Set([
  'SaveImage', 'SaveImageAdvanced', 'SaveSVGNode', 'SaveVideo', 'SaveAnimatedWEBP', 'SaveWEBM', 'SaveAudio',
  'SaveAudioMP3', 'SaveAudioOpus', 'SaveAudioAdvanced', 'SaveGLB', 'Save3DAdvanced', 'SaveGaussianSplat',
  'SavePointCloud', 'SaveAnimatedPNG', 'CLIPSave', 'VAESave', 'ModelSave', 'LoraSave', 'SaveLatent',
]);

export function createGraphEditActions(rawSet: WorkflowSet, get: WorkflowGet) {
  const set = withBranchConnectionEdits(rawSet);

const deleteNode: WorkflowState["deleteNode"] = (
  itemKey,
  reconnect,
) => {
  const {
    workflow,
    nodeTypes,
    hiddenItems,
    connectionHighlightModes,
    mobileLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  } = get();
  if (!workflow) return;

  const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
  const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
  if (!node) return;
  const nodeId = node.id;
  const subgraphId = scope.subgraphId;

  const currentLinks = scope.links;

  const linksToRemove = new Set<number>();
  const incomingLinks = currentLinks.filter((link) => {
    const isIncoming = getLinkTargetId(link) === nodeId;
    if (isIncoming) linksToRemove.add(getLinkId(link));
    return isIncoming;
  });
  const outgoingLinks = currentLinks.filter((link) => {
    const isOutgoing = getLinkOriginId(link) === nodeId;
    if (isOutgoing) linksToRemove.add(getLinkId(link));
    return isOutgoing;
  });

  const bridgeInputLinks = new Map<string, number>();
  const bridgeOutputLinks = new Map<string, number[]>();
  const bridgeLinks: (import('@/api/types').WorkflowLink | import('@/api/types').WorkflowSubgraphLink)[] = [];

  if (reconnect) {
    for (const outLink of outgoingLinks) {
      const outTargetNodeId = getLinkTargetId(outLink);
      const outTargetSlot = getLinkTargetSlot(outLink);
      const outType = getLinkType(outLink);
      const sourceLink = incomingLinks.find((inLink) =>
        areTypesCompatible(getLinkType(inLink), outType),
      );
      if (!sourceLink) continue;

      const inSourceNodeId = getLinkOriginId(sourceLink);
      const inSourceSlot = getLinkOriginSlot(sourceLink);
      const bridgeId = scope.linkIds.mint();
      const bridgeLink = makeScopeLink(
        bridgeId,
        inSourceNodeId,
        inSourceSlot,
        outTargetNodeId,
        outTargetSlot,
        outType,
        subgraphId,
      );
      bridgeLinks.push(bridgeLink);

      const targetKey = `${outTargetNodeId}:${outTargetSlot}`;
      bridgeInputLinks.set(targetKey, bridgeId);

      const sourceKey = `${inSourceNodeId}:${inSourceSlot}`;
      const existing = bridgeOutputLinks.get(sourceKey) ?? [];
      existing.push(bridgeId);
      bridgeOutputLinks.set(sourceKey, existing);
    }
  }

  const newLinks = [
    ...currentLinks.filter((link) => !linksToRemove.has(getLinkId(link))),
    ...bridgeLinks,
  ];

  const newNodes = scope.nodes
    .filter((n) => n.id !== nodeId)
    .map((n) => {
      const nextInputs = n.inputs.map((input, index) => {
        const key = `${n.id}:${index}`;
        const bridgeInputLinkId = bridgeInputLinks.get(key);
        if (bridgeInputLinkId != null) {
          return { ...input, link: bridgeInputLinkId };
        }
        if (input.link != null && linksToRemove.has(input.link)) {
          return { ...input, link: null };
        }
        return input;
      });

      const nextOutputs = n.outputs.map((output, index) => {
        const existingLinks = output.links ?? [];
        const retainedLinks = existingLinks.filter(
          (linkId) => !linksToRemove.has(linkId),
        );
        const sourceKey = `${n.id}:${index}`;
        const appendedLinks = bridgeOutputLinks.get(sourceKey) ?? [];
        const mergedLinks = [...retainedLinks, ...appendedLinks];
        return {
          ...output,
          links: mergedLinks.length > 0 ? mergedLinks : null,
        };
      });

      const next = { ...n, inputs: nextInputs, outputs: nextOutputs };
      // A Primitive that was not connected to the deleted node keeps its value.
      const lostLink = n.outputs.some(output => output.links?.some(linkId => linksToRemove.has(linkId)));
      return lostLink ? resetDisconnectedPrimitive(next) : next;
    });

  // Clean up UI state
  const nextHiddenNodes = { ...hiddenItems };
  const nodeHierarchicalKeys = collectNodeHierarchicalKeys(
    workflow,
    itemKeyByPointer,
    nodeId,
    subgraphId,
  );
  for (const itemKey of nodeHierarchicalKeys) {
    delete nextHiddenNodes[itemKey];
  }
  for (const legacyPointer of collectNodeStateKeys(
    workflow,
    nodeId,
    subgraphId,
  )) {
    delete nextHiddenNodes[legacyPointer];
  }

  const nextHighlightModes = { ...connectionHighlightModes };
  for (const itemKey of nodeHierarchicalKeys) {
    delete nextHighlightModes[itemKey];
  }

  // Clean up mobile layout
  const nextMobileLayout = removeNodeFromLayout(
    mobileLayout,
    nodeId,
    subgraphId,
  );
  const reconciled = reconcilePointerRegistry(
    nextMobileLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  const patchedWorkflow = scope.applyPatch(workflow, {
    nodes: newNodes,
    links: scope.subgraphId == null
      ? (newLinks as WorkflowLink[])
      : (newLinks as WorkflowSubgraphLink[]),
    last_link_id: scope.linkIds.last,
  });
  // A delete inside a subgraph can orphan the boundary slot whose interior
  // link the node carried; the slot stays, demoted, values carried by name.
  const prunedWorkflow = subgraphId == null
    ? patchedWorkflow
    : demoteOrphanedBoundarySlots(workflow, patchedWorkflow, nodeTypes, subgraphId);
  const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    prunedWorkflow,
    reconciled.layoutToStable,
  );

  set({
    workflow: nextWorkflowWithHierarchicalKeys,
    hiddenItems: nextHiddenNodes,
    connectionHighlightModes: nextHighlightModes,
    mobileLayout: nextMobileLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });
};

const collapseSetGetNodes: WorkflowState["collapseSetGetNodes"] = () => {
  const {
    workflow,
    mobileLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
    hiddenItems,
    connectionHighlightModes,
  } = get();
  if (!workflow) return;

  const { workflow: collapsed, removed } = collapseSetGetNodesPure(workflow);
  if (removed.length === 0) return;

  // Prune each removed relay from the layout and any per-node UI state,
  // mirroring deleteNode's cleanup so nothing dangles to a gone node.
  let nextMobileLayout = mobileLayout;
  const nextHiddenNodes = { ...hiddenItems };
  const nextHighlightModes = { ...connectionHighlightModes };
  for (const { nodeId, subgraphId } of removed) {
    for (const itemKey of collectNodeHierarchicalKeys(
      workflow,
      itemKeyByPointer,
      nodeId,
      subgraphId,
    )) {
      delete nextHiddenNodes[itemKey];
      delete nextHighlightModes[itemKey];
    }
    nextMobileLayout = removeNodeFromLayout(nextMobileLayout, nodeId, subgraphId);
  }

  const reconciled = reconcilePointerRegistry(
    nextMobileLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  const annotated = annotateWorkflowWithHierarchicalKeys(
    collapsed,
    reconciled.layoutToStable,
  );

  set({
    workflow: annotated,
    hiddenItems: nextHiddenNodes,
    connectionHighlightModes: nextHighlightModes,
    mobileLayout: nextMobileLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });
};

const connectNodes: WorkflowState["connectNodes"] = (
  srcHierarchicalKey,
  srcSlot,
  tgtHierarchicalKey,
  tgtSlot,
  type,
) => {
  const { workflow, nodeTypes } = get();
  if (!workflow) return;
  // Both endpoints must live in the source key's scope.
  const scope = resolveScopeForHierarchicalKey(workflow, srcHierarchicalKey);

  const srcNode = resolveNodeByHierarchicalKey(scope.nodes, srcHierarchicalKey);
  const tgtNode = resolveNodeByHierarchicalKey(scope.nodes, tgtHierarchicalKey);
  if (!srcNode || !tgtNode || isGroupControllerType(tgtNode.inputs[tgtSlot]?.type)) return;
  if (srcNode.type === 'PrimitiveNode' && !(primitiveCanFeed(tgtNode.inputs[tgtSlot])
    && areTypesCompatible(srcNode.outputs[srcSlot]?.type, tgtNode.inputs[tgtSlot].type))) return;
  const targetDef = nodeTypes?.[tgtNode.type];
  const matchInput = targetDef && getActiveNodeInputDefinitions(targetDef, tgtNode).find(field => field.inputIndex === tgtSlot);
  if (matchInput && matchTypeTemplate(matchInput.inputDef) && !areTypesCompatible(srcNode.outputs[srcSlot]?.type, tgtNode.inputs[tgtSlot]?.type)) return;
  const srcNodeId = srcNode.id;
  const tgtNodeId = tgtNode.id;
  const inputType = tgtNode.inputs[tgtSlot]?.type;
  const outputType = srcNode.outputs[srcSlot]?.type;
  const linkType = (inputType && outputType && commonSlotType(inputType, outputType))
    || inputType || outputType || type;

  let newLinks = [...scope.links];

  // If target input already has a link, remove it first
  const existingLinkId = tgtNode.inputs[tgtSlot]?.link;
  if (existingLinkId != null) {
    newLinks = newLinks.filter((l) => getLinkId(l) !== existingLinkId);
  }

  const newLinkId = scope.linkIds.mint();
  const newLink = makeScopeLink(newLinkId, srcNodeId, srcSlot, tgtNodeId, tgtSlot, linkType, scope.subgraphId);
  newLinks.push(newLink);

  const newNodes = scope.nodes.map((n) => {
    if (n.id === tgtNodeId) {
      const newInputs = [...n.inputs];
      newInputs[tgtSlot] = { ...newInputs[tgtSlot], link: newLinkId };
      return growSwitchSockets(growAutogrowNode({ ...n, inputs: newInputs }, nodeTypes?.[n.type]), tgtSlot, linkType);
    }
    if (n.id === srcNodeId) {
      const newOutputs = [...n.outputs];
      const existingLinks = newOutputs[srcSlot]?.links ?? [];
      const cleanedLinks = existingLinks.filter(
        (id) => id !== existingLinkId,
      );
      const withNewLink = [...cleanedLinks, newLinkId];
      newOutputs[srcSlot] = {
        ...newOutputs[srcSlot],
        links: withNewLink,
      };
      return { ...n, outputs: newOutputs };
    }
    if (existingLinkId != null && n.id !== srcNodeId) {
      const hadLink = n.outputs.some((o) =>
        o.links?.includes(existingLinkId),
      );
      if (hadLink) {
        const newOutputs = n.outputs.map((o) => {
          if (o.links?.includes(existingLinkId)) {
            const filtered = o.links.filter(
              (id) => id !== existingLinkId,
            );
            return {
              ...o,
              links: filtered.length > 0 ? filtered : null,
            };
          }
          return o;
        });
        return resetDisconnectedPrimitive({ ...n, outputs: newOutputs });
      }
    }
    return n;
  });

  let nextWorkflow = scope.applyPatch(workflow, {
    nodes: newNodes,
    links: newLinks.map(link => {
      if (getLinkTargetId(link) !== tgtNodeId) return link;
      const slot = newNodes.find(node => node.id === tgtNodeId)!.inputs.findIndex(input => input.link === getLinkId(link));
      if (slot < 0 || slot === getLinkTargetSlot(link)) return link;
      if (Array.isArray(link)) { const updated: WorkflowLink = [...link]; updated[4] = slot; return updated; }
      return { ...link, target_slot: slot };
    }) as typeof scope.links,
    last_link_id: scope.linkIds.last,
  });
  const updatedSource = newNodes.find(n => n.id === srcNodeId)!;
  const taken = srcSlot === 0 ? updatePrimitiveConnection(srcNode, updatedSource, nextWorkflow, nodeTypes) : updatedSource;
  if (!taken) return;
  if (taken !== updatedSource) nextWorkflow = scope.applyPatch(nextWorkflow, {
    nodes: newNodes.map(n => n.id === srcNodeId ? taken : n),
  });
  nextWorkflow = syncWiredNumberValues(nextWorkflow, nodeTypes, node => node.type !== 'PrimitiveNode');
  // PrimitiveNode.onConnectOutput copies its value after merging the new config.
  if (srcSlot === 0 && srcNode.outputs[0]?.links?.length) {
    nextWorkflow = applyPrimitiveToGraph(nextWorkflow, scope.subgraphId, srcNodeId, nodeTypes);
  }
  set({
    // Replacing an input's existing link can displace a boundary link and
    // orphan its slot — same demotion as delete/disconnect.
    workflow: scope.subgraphId == null
      ? nextWorkflow
      : demoteOrphanedBoundarySlots(workflow, nextWorkflow, nodeTypes, scope.subgraphId),
  });
};

const disconnectInput: WorkflowState["disconnectInput"] = (
  itemKey,
  inputIndex,
) => {
  const { workflow, nodeTypes } = get();
  if (!workflow) return;
  const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
  const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
  if (!node) return;
  const nodeId = node.id;

  const linkId = node.inputs[inputIndex]?.link;
  if (linkId == null) return;

  const newLinks = scope.links.filter((l) => getLinkId(l) !== linkId);
  const newNodes = scope.nodes.map((n) => {
    if (n.id === nodeId) {
      const newInputs = [...n.inputs];
      newInputs[inputIndex] = { ...newInputs[inputIndex], link: null };
      return { ...n, inputs: newInputs };
    }
    // Clean up source node's output links
    const hadLink = n.outputs.some((o) => o.links?.includes(linkId));
    if (hadLink) {
      const newOutputs = n.outputs.map((o) => {
        if (o.links?.includes(linkId)) {
          const filtered = o.links.filter((id) => id !== linkId);
          return { ...o, links: filtered.length > 0 ? filtered : null };
        }
        return o;
      });
      return resetDisconnectedPrimitive({ ...n, outputs: newOutputs });
    }
    return n;
  });

  let nextWorkflow = scope.applyPatch(workflow, {
    nodes: newNodes,
    links: scope.subgraphId == null
      ? (newLinks as WorkflowLink[])
      : (newLinks as WorkflowSubgraphLink[]),
  });
  const removed = scope.links.find(link => getLinkId(link) === linkId);
  const source = removed && newNodes.find(n => n.id === getLinkOriginId(removed));
  const output = source?.outputs[0];
  if (source?.type === 'PrimitiveNode' && (output?.type === 'INT' || output?.type === 'FLOAT') && (output.links?.length ?? 0) > 1) {
    nextWorkflow = syncWiredNumberValues(nextWorkflow, nodeTypes, node => node === source);
    nextWorkflow = applyPrimitiveToGraph(nextWorkflow, scope.subgraphId, source.id, nodeTypes);
  }
  set({
    // Disconnecting a boundary link (origin -10) can orphan its slot the same
    // way a delete does; same demotion, same by-name value carry.
    workflow: scope.subgraphId == null
      ? nextWorkflow
      : demoteOrphanedBoundarySlots(workflow, nextWorkflow, nodeTypes, scope.subgraphId),
  });
};

/** What a new node of a type the server defines starts with. */
function newNodeFromDefinition(nodeType: string, typeDef: NodeTypes[string]): NewNodeState {
  // Build inputs from type definition
  const inputs: WorkflowInput[] = [];
  // Include connection inputs from the active default DynamicCombo branch
  // as well as top-level sockets. Explicit socketless/forceInput flags are
  // handled by the shared schema classifier.
  inputs.push(
    ...buildDefaultConnectionInputs(typeDef).map((input) => ({
      ...input,
      link: null,
    })),
  );

  // Build outputs from type definition
  const outputs = (typeDef.output ?? []).map((type, i) => ({
    name: typeDef.output_name?.[i] ?? type,
    type: typeDef.output_matchtypes?.[i] ? '*' : type,
    links: null as number[] | null,
    slot_index: i,
  }));

  // Build default widget values in slot order, including the sub-inputs a
  // DynamicCombo's default option contributes and any schema-declared
  // control_after_generate slot that follows an INT seed.
  // Stock is given its file dropdowns without hidden files while Show hidden
  // is off, so a new node there starts on the first file that is not hidden.
  const defaultsDef = useShowHiddenStore.getState().showHidden ? typeDef : withoutHiddenFileOptions(typeDef);
  const { widgets_values: widgetsValues, properties: nativeProperties } = nativeNewNode(nodeType, typeDef, buildDefaultWidgetValues(defaultsDef, {
    emitSeedControl: !nodeTypeStripsSeedControl(nodeType),
  }));

  return {
    size: [200, 100],
    flags: {},
    inputs,
    outputs,
    properties: STOCK_SAVE_NODE_TYPES.has(nodeType) ? {} : { 'Node name for S&R': nodeType, ...nativeProperties },
    widgets_values: widgetsValues,
    // Stock's node constructor: "Mark API Nodes yellow by default"
    // (LGraphCanvas.node_colors.yellow).
    ...(typeDef.api_node ? { color: '#432', bgcolor: '#653' } : {}),
  };
}

const addNode: WorkflowState["addNode"] = (nodeType, options) => {
  const { workflow, nodeTypes, mobileLayout } = get();
  if (!workflow || !nodeTypes) return null;

  const typeDef = nodeTypes[nodeType];
  const newNodeState = typeDef ? undefined : options?.newNodeState;
  const built = newNodeState ?? (typeDef && newNodeFromDefinition(nodeType, typeDef));
  if (!built) return null;

  const newId = createNodeIdAllocator(workflow).mint();

  // Resolve the canonical scope where this node belongs.
  // If inSubgraphId is specified explicitly, use that subgraph's node list;
  // otherwise use the root node list.
  const targetSgId = options?.inSubgraphId ?? null;
  const targetSg = targetSgId
    ? findSubgraph(workflow, targetSgId)
    : null;
  if (targetSgId && !targetSg) return null; // Unknown subgraph ID
  const scopedNodes: WorkflowNode[] = targetSg ? (targetSg.nodes ?? []) : workflow.nodes;

  // Build a scoped workflow view for position helpers that search workflow.nodes.
  const positionWorkflow = targetSg
    ? { ...workflow, nodes: scopedNodes }
    : workflow;

  const nearIdentity = options?.nearNodeHierarchicalKey
    ? resolveNodeIdentityFromHierarchicalKey(
        positionWorkflow,
        options.nearNodeHierarchicalKey,
        get().pointerByHierarchicalKey,
      )
    : null;

  // Connection pickers place a new node beside the node whose slot it will
  // feed (or consume). Keep that node in its immediate group too. The layout
  // records the actual mobile grouping, including nested groups, whereas the
  // canvas bounds are only a fallback for imported workflows.
  //
  // Resolved against the FULL workflow: the positioning view above swaps the
  // root node list for the subgraph's, so it reads an inner node as a root one
  // (subgraphId null) and the scope check below would never pass in a subgraph.
  const nearScopedIdentity = options?.nearNodeHierarchicalKey
    ? resolveNodeIdentityFromHierarchicalKey(
        workflow,
        options.nearNodeHierarchicalKey,
        get().pointerByHierarchicalKey,
      )
    : null;
  let inGroupId = options?.inGroupId;
  if (inGroupId == null && nearScopedIdentity?.subgraphId === targetSgId) {
    const groupKey = collectScopedMembership(mobileLayout).get(
      scopedNodeKey(nearScopedIdentity.nodeId, targetSgId),
    )?.groupKey;
    const groupPointer = groupKey ? parseLocationPointer(groupKey) : null;
    if (groupPointer?.type === "group" && groupPointer.subgraphId === targetSgId) {
      inGroupId = groupPointer.groupId;
    }
  }

  // Position near target node or at the bottom of the appropriate scope
  let pos: [number, number] = [0, 0];
  if (nearIdentity) {
    pos = getPositionNearNode(positionWorkflow, nearIdentity.nodeId) ?? pos;
  } else if (scopedNodes.length > 0) {
    const maxBottom = Math.max(
      ...scopedNodes.map((n) => n.pos[1] + (n.size?.[1] ?? 100)),
    );
    const minX = Math.min(...scopedNodes.map((n) => n.pos[0]));
    pos = [minX, maxBottom + 80];
  } else {
    pos = getBottomPlacementForScope(workflow, {
      subgraphId: targetSgId,
    });
  }

  if (inGroupId != null) {
    const groups = targetSg ? (targetSg.groups ?? []) : (workflow.groups ?? []);
    const group = groups.find((g) => g.id === inGroupId);
    if (group) {
      pos = clampPositionToGroup(pos, group, [200, 100]);
    }
  }

  const newNode: WorkflowNode = {
    id: newId,
    type: nodeType,
    pos,
    order: 0,
    mode: 0,
    ...built,
  };

  // Insert the new node into the correct canonical scope.
  let nextWorkflow: Workflow;
  if (targetSg && targetSgId) {
    const updatedSg = { ...targetSg, nodes: [...scopedNodes, newNode] };
    nextWorkflow = {
      ...workflow,
      last_node_id: newId,
      definitions: {
        ...(workflow.definitions ?? {}),
        subgraphs: (workflow.definitions?.subgraphs ?? []).map((sg) =>
          sg.id === targetSgId ? updatedSg : sg,
        ),
      },
    };
  } else {
    nextWorkflow = {
      ...workflow,
      nodes: [...workflow.nodes, newNode],
      last_node_id: newId,
    };
  }

  const nextMobileLayout = addNodeToLayout(mobileLayout, newId, {
    groupId: inGroupId,
    subgraphId: options?.inSubgraphId ?? undefined,
  });
  // A desktop extension builds this node fresh, not from the placeholder size.
  noteNodeAdded(makeLocationPointer({ type: "node", nodeId: newId, subgraphId: targetSgId ?? null }), newNode);
  const { itemKeyByPointer, pointerByHierarchicalKey } = get();
  const reconciled = reconcilePointerRegistry(
    nextMobileLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    nextWorkflow,
    reconciled.layoutToStable,
  );

  set({
    workflow: nextWorkflowWithHierarchicalKeys,
    mobileLayout: nextMobileLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });

  // A freshly added node starts with both sections unfolded.
  const createdPointer = makeLocationPointer({
    type: "node",
    nodeId: newId,
    subgraphId: options?.inSubgraphId ?? null,
  });
  const createdKey = reconciled.layoutToStable[createdPointer];
  if (createdKey) {
    useConnectionSectionFoldsStore.getState().expand(createdKey);
    useParameterSectionFoldsStore.getState().expand(createdKey);
  }

  return newId;
};

const duplicateNode: WorkflowState["duplicateNode"] = (itemKey) => {
  const { workflow, hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  if (!workflow) return null;

  const result = duplicateWorkflowNode(workflow, itemKey);
  if (!result) return null;

  // Rebuild the layout from the new workflow so a duplicated subgraph
  // placeholder is laid out as a subgraph item (not a plain node), then
  // move the copy to sit directly below the original in the list.
  const rebuiltLayout = buildLayoutForWorkflow(
    result.workflow,
    layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
  );
  const nextLayout = placeLayoutItemAfter(
    rebuiltLayout,
    result.newNodeId,
    result.originalNodeId,
  );
  const reconciled = reconcilePointerRegistry(
    nextLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    result.workflow,
    reconciled.layoutToStable,
  );

  set({
    workflow: nextWorkflowWithHierarchicalKeys,
    mobileLayout: nextLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });

  return result.newNodeId;
};

const pasteClipboard: WorkflowState["pasteClipboard"] = (belowNodeKey) => {
  const { workflow, scopeStack } = get();
  if (!workflow) return null;
  const payload = useWorkflowClipboardStore.getState().payload;
  if (!payload) return null;
  const currentFrame = scopeStack[scopeStack.length - 1];
  const targetSubgraphId = currentFrame?.type === "subgraph" ? currentFrame.id : null;

  const result = applyClipboardPaste(workflow, payload, targetSubgraphId);
  if (!result) return null;
  return commitPaste(result, belowNodeKey);
};

/**
 * A fresh instance of a subgraph type, pasted like a copy of one would be: the
 * paste numbers it among its type's instances and places it at the bottom of
 * the scope on screen.
 */
const addSubgraphInstance: WorkflowState["addSubgraphInstance"] = (subgraphId) => {
  const { workflow, scopeStack, nodeTypes } = get();
  if (!workflow) return null;
  const currentFrame = scopeStack[scopeStack.length - 1];
  const targetSubgraphId = currentFrame?.type === "subgraph" ? currentFrame.id : null;
  if (!subgraphTypesAddableIn(workflow, targetSubgraphId).includes(subgraphId)) return null;
  const definition = findSubgraph(workflow, subgraphId);
  if (!definition) return null;

  const placeholder: WorkflowNode = {
    id: 0,
    type: subgraphId,
    pos: [0, 0],
    size: [240, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: (definition.inputs ?? []).map((slot, index) => ({
      name: slot.name ?? `input_${index}`,
      type: String(slot.type ?? "*"),
      link: null,
    })),
    outputs: (definition.outputs ?? []).map((slot, index) => ({
      name: slot.name ?? `output_${index}`,
      type: String(slot.type ?? "*"),
      links: null,
    })),
    properties: {},
    widgets_values: [],
  };
  const result = applyClipboardPaste(
    workflow,
    { nodes: [placeholder], links: [], subgraphs: [structuredClone(definition)], group: null, summary: "subgraph" },
    targetSubgraphId,
  );
  if (!result) return null;
  // Built from the boundary, so its widget-backed inputs still need seating on
  // the definition, as a loaded workflow's placeholders get.
  commitPaste({ ...result, workflow: normalizeSubgraphPlaceholders(result.workflow, nodeTypes) });
  return result.newNodeIds[0] ?? null;
};

function commitPaste(result: PasteResult, belowNodeKey?: HierarchicalKey | null): number[] {
  const { hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  let nextLayout = buildLayoutForWorkflow(
    result.workflow,
    layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
  );
  // Place the pasted nodes directly below the anchor (in order) when
  // pasting "below" a specific node.
  if (belowNodeKey) {
    const anchor = resolveNodeIdentityFromHierarchicalKey(
      result.workflow,
      belowNodeKey,
      pointerByHierarchicalKey,
    );
    if (anchor) {
      let anchorId = anchor.nodeId;
      for (const newId of result.newNodeIds) {
        nextLayout = placeLayoutItemAfter(nextLayout, newId, anchorId);
        anchorId = newId;
      }
    }
  }

  const reconciled = reconcilePointerRegistry(
    nextLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  set({
    workflow: annotateWorkflowWithHierarchicalKeys(result.workflow, reconciled.layoutToStable),
    mobileLayout: nextLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });
  return result.newNodeIds;
}

function buildContainerPayload(
  workflow: Workflow,
  identity: ContainerIdentity,
): WorkflowClipboardPayload | null {
  let payload: WorkflowClipboardPayload | null = null;
  if (identity.type === "group") {
    const groups =
      scopeGroups(workflow, identity.subgraphId);
    const group = groups.find((g) => g.id === identity.groupId);
    if (!group) return null;
    // Direct members in the group's own scope (placeholder nodes ride along;
    // their definitions are gathered by buildGroupClipboardPayload).
    const memberNodeIds = collectBypassGroupTargetNodes(
      workflow,
      identity.groupId,
      identity.subgraphId,
    )
      .filter((t) => t.subgraphId === identity.subgraphId)
      .map((t) => t.nodeId);
    payload = buildGroupClipboardPayload(workflow, group, identity.subgraphId, memberNodeIds);
  } else {
    // Copy the subgraph by copying its placeholder node (+ its definition).
    // Root-only, first-placeholder-of-type: dead for subgraphs in the current
    // UI (placeholders render as NodeCards and copy via buildNodeClipboardPayload
    // with their own key). If a subgraph container ever gets a Copy action,
    // this must resolve the specific instance by node id, not by type.
    const placeholder = (workflow.nodes ?? []).find((n) => n.type === identity.subgraphId);
    if (placeholder?.itemKey) {
      payload = buildNodeClipboardPayload(workflow, placeholder.itemKey);
    }
  }
  return payload;
}

const copyContainer: WorkflowState["copyContainer"] = (itemKey) => {
  const { workflow, pointerByHierarchicalKey } = get();
  if (!workflow) return;
  const identity = resolveContainerIdentityFromHierarchicalKey(
    workflow,
    itemKey,
    pointerByHierarchicalKey,
  );
  if (!identity) return;
  const payload = buildContainerPayload(workflow, identity);
  if (payload) useWorkflowClipboardStore.getState().setPayload(payload);
};

const duplicateContainer: WorkflowState["duplicateContainer"] = (itemKey) => {
  const { workflow, hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  if (!workflow) return null;
  const identity = resolveContainerIdentityFromHierarchicalKey(
    workflow,
    itemKey,
    pointerByHierarchicalKey,
  );
  // Subgraph instances duplicate through duplicateNode; this operation exists
  // for actual group containers.
  if (!identity || identity.type !== "group") return null;
  const payload = buildContainerPayload(workflow, identity);
  if (!payload) return null;
  const result = applyClipboardPaste(workflow, payload, identity.subgraphId);
  if (!result) return null;

  const nextLayout = buildLayoutForWorkflow(
    result.workflow,
    layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
  );
  const reconciled = reconcilePointerRegistry(
    nextLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  set({
    workflow: annotateWorkflowWithHierarchicalKeys(result.workflow, reconciled.layoutToStable),
    mobileLayout: nextLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });
  return result.newNodeIds;
};

const pasteIntoContainer: WorkflowState["pasteIntoContainer"] = (itemKey) => {
  const { workflow, hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  if (!workflow) return null;
  const payload = useWorkflowClipboardStore.getState().payload;
  if (!payload) return null;
  const identity = resolveContainerIdentityFromHierarchicalKey(
    workflow,
    itemKey,
    pointerByHierarchicalKey,
  );
  if (!identity) return null;

  // Subgraph container → paste into its inner scope (identity.subgraphId is
  // the subgraph's own id). Group container → paste into the group's own
  // scope, then pull the nodes into the group below.
  const result = applyClipboardPaste(workflow, payload, identity.subgraphId);
  if (!result) return null;
  let nextWorkflow = result.workflow;
  if (identity.type === "group") {
    nextWorkflow = placePastedNodesIntoGroup(
      nextWorkflow,
      identity.groupId,
      identity.subgraphId,
      result.newNodeIds,
    );
    // A payload carrying its own group had that box recreated by
    // applyClipboardPaste, but every pasted node just moved into the TARGET
    // group — so the recreated box is left behind empty. "Paste here" means
    // "into this group", not "make me a second group", so drop it.
    if (result.newGroupId != null) {
      const orphanGroupId = result.newGroupId;
      const dropOrphan = (groups: WorkflowGroup[] | undefined) =>
        (groups ?? []).filter((group) => group.id !== orphanGroupId);
      nextWorkflow = identity.subgraphId
        ? {
            ...nextWorkflow,
            definitions: {
              ...(nextWorkflow.definitions ?? {}),
              subgraphs: (nextWorkflow.definitions?.subgraphs ?? []).map((subgraph) =>
                subgraph.id === identity.subgraphId
                  ? { ...subgraph, groups: dropOrphan(subgraph.groups) }
                  : subgraph,
              ),
            },
          }
        : { ...nextWorkflow, groups: dropOrphan(nextWorkflow.groups) };
    }
  }

  const nextLayout = buildLayoutForWorkflow(
    nextWorkflow,
    layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
  );
  const reconciled = reconcilePointerRegistry(
    nextLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  set({
    workflow: annotateWorkflowWithHierarchicalKeys(nextWorkflow, reconciled.layoutToStable),
    mobileLayout: nextLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });
  return result.newNodeIds;
};

const addGroupNearNode: WorkflowState["addGroupNearNode"] = (
  nearNodeHierarchicalKey,
  scopeSubgraphId,
) => {
  const { workflow, mobileLayout, itemKeyByPointer, pointerByHierarchicalKey } =
    get();
  if (!workflow) return null;

  const nearIdentity = nearNodeHierarchicalKey
    ? resolveNodeIdentityFromHierarchicalKey(
        workflow,
        nearNodeHierarchicalKey,
        pointerByHierarchicalKey,
      )
    : null;
  // Scope by the near node when given, else the explicit scope (the
  // bottom-of-list add button passes the current subgraph), else root.
  const targetSubgraphId = nearIdentity?.subgraphId ?? scopeSubgraphId ?? null;
  const subgraphDefs = workflow.definitions?.subgraphs ?? [];
  const targetSubgraph = targetSubgraphId
    ? subgraphDefs.find((subgraph) => subgraph.id === targetSubgraphId)
    : null;
  const groupsInScope = targetSubgraphId
    ? (targetSubgraph?.groups ?? [])
    : (workflow.groups ?? []);
  const maxGroupId = groupsInScope.reduce(
    (maxId, group) => Math.max(maxId, group.id),
    0,
  );
  const newGroupId = maxGroupId + 1;
  const newGroupHierarchicalKey = makeLocationPointer({
    type: "group",
    groupId: newGroupId,
    subgraphId: targetSubgraphId,
  });

  const nearNode = nearIdentity
    ? (() => {
        if (nearIdentity.subgraphId == null) {
          return workflow.nodes.find((n) => n.id === nearIdentity.nodeId) ?? null;
        }
        const sg = subgraphDefs.find((s) => s.id === nearIdentity.subgraphId);
        return (sg?.nodes ?? []).find((n) => n.id === nearIdentity.nodeId) ?? null;
      })()
    : null;
  const basePos = nearNode
    ? [nearNode.pos[0] - 20, nearNode.pos[1] - 24]
    : (() => {
        if (targetSubgraphId != null && targetSubgraph) {
          return getBottomPlacementForScope(workflow, {
            subgraphId: targetSubgraph.id,
          });
        }
        return getBottomPlacement(workflow);
      })();

  const newGroup: WorkflowGroup = {
    id: newGroupId,
    itemKey: newGroupHierarchicalKey,
    title: "",
    bounding: [Math.round(basePos[0]), Math.round(basePos[1]), 320, 160],
    color: themeColors.brand.blue400,
    font_size: 24,
    flags: {},
  };

  let nextWorkflow: Workflow;
  if (targetSubgraphId) {
    const nextSubgraphs = subgraphDefs.map((subgraph) =>
      subgraph.id === targetSubgraphId
        ? { ...subgraph, groups: [...(subgraph.groups ?? []), newGroup] }
        : subgraph,
    );
    nextWorkflow = {
      ...workflow,
      definitions: {
        ...(workflow.definitions ?? {}),
        subgraphs: nextSubgraphs,
      },
    };
  } else {
    nextWorkflow = {
      ...workflow,
      groups: [...(workflow.groups ?? []), newGroup],
    };
  }

  const getContainerItems = (
    layout: MobileLayout,
    containerId: ContainerId,
  ): ItemRef[] => {
    if (containerId.scope === "root") return layout.root;
    if (containerId.scope === "group") {
      return layout.groups[containerId.groupKey] ?? [];
    }
    return layout.subgraphs[containerId.subgraphId] ?? [];
  };
  const setContainerItems = (
    layout: MobileLayout,
    containerId: ContainerId,
    items: ItemRef[],
  ): MobileLayout => {
    if (containerId.scope === "root") return { ...layout, root: items };
    if (containerId.scope === "group") {
      return {
        ...layout,
        groups: { ...layout.groups, [containerId.groupKey]: items },
      };
    }
    return {
      ...layout,
      subgraphs: { ...layout.subgraphs, [containerId.subgraphId]: items },
    };
  };

  let nextMobileLayout: MobileLayout = {
    ...mobileLayout,
    root: [...mobileLayout.root],
    groups: { ...mobileLayout.groups, [newGroupHierarchicalKey]: [] },
    groupParents: { ...(mobileLayout.groupParents ?? {}) },
    subgraphs: { ...mobileLayout.subgraphs },
    hiddenBlocks: { ...mobileLayout.hiddenBlocks },
  };

  const newGroupRef: ItemRef = {
    type: "group",
    id: newGroupId,
    subgraphId: targetSubgraphId,
    itemKey: newGroupHierarchicalKey,
  };

  let targetContainer: ContainerId = targetSubgraphId
    ? { scope: "subgraph", subgraphId: targetSubgraphId }
    : { scope: "root" };
  let insertionIndex: number | null = null;
  if (nearNode) {
    const nearNodeLocation = findItemInLayout(nextMobileLayout, {
      type: "node",
      id: nearNode.id,
    });
    if (nearNodeLocation) {
      targetContainer = nearNodeLocation.containerId;
      insertionIndex = nearNodeLocation.index + 1;
    }
  }

  const targetItems = [...getContainerItems(nextMobileLayout, targetContainer)];
  const clampedIndex =
    insertionIndex == null
      ? targetItems.length
      : Math.max(0, Math.min(insertionIndex, targetItems.length));
  targetItems.splice(clampedIndex, 0, newGroupRef);
  nextMobileLayout = setContainerItems(
    nextMobileLayout,
    targetContainer,
    targetItems,
  );

  if (targetContainer.scope === "root") {
    nextMobileLayout.groupParents![newGroupHierarchicalKey] = { scope: "root" };
  } else if (targetContainer.scope === "subgraph") {
    nextMobileLayout.groupParents![newGroupHierarchicalKey] = {
      scope: "subgraph",
      subgraphId: targetContainer.subgraphId,
    };
  } else {
    nextMobileLayout.groupParents![newGroupHierarchicalKey] = {
      scope: "group",
      groupKey: targetContainer.groupKey,
    };
  }

  const reconciled = reconcilePointerRegistry(
    nextMobileLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    nextWorkflow,
    reconciled.layoutToStable,
  );

  set({
    workflow: nextWorkflowWithHierarchicalKeys,
    mobileLayout: nextMobileLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
    editContainerLabelRequest: {
      id: ++editContainerLabelRequestId,
      itemKey: newGroupHierarchicalKey,
      initialValue: "",
    },
  });

  return newGroupHierarchicalKey;
};

// Resolve the current scope's subgraph id from the scope stack (null at root).

const currentScopeSubgraphId = (): string | null => {
  const frame = get().scopeStack[get().scopeStack.length - 1];
  return frame?.type === "subgraph" ? frame.id : null;
};

const copySelectedItems: WorkflowState["copySelectedItems"] = (itemKeys) => {
  const { workflow } = get();
  if (!workflow) return;
  const subgraphId = currentScopeSubgraphId();
  // Gather the selected nodes (and subgraph placeholders, which resolve as
  // nodes) in the current scope. Group keys don't contribute nodes here —
  // selecting a group already auto-selects its member nodes.
  const nodeIds: number[] = [];
  for (const key of itemKeys) {
    const identity = resolveNodeIdentityFromHierarchicalKey(workflow, key);
    if (identity && identity.subgraphId === subgraphId) {
      nodeIds.push(identity.nodeId);
    }
  }
  const payload = buildMultiNodeClipboardPayload(workflow, subgraphId, nodeIds);
  if (payload) useWorkflowClipboardStore.getState().setPayload(payload);
};

const deleteSelectedItems: WorkflowState["deleteSelectedItems"] = (itemKeys) => {
  const { workflow } = get();
  if (!workflow) return;
  // Partition up front (resolution is against the current workflow; item
  // keys stay valid across the per-item deletes below since they're stable).
  const groupKeys: HierarchicalKey[] = [];
  const nodeKeys: HierarchicalKey[] = [];
  for (const key of itemKeys) {
    if (resolveNodeIdentityFromHierarchicalKey(workflow, key)) {
      nodeKeys.push(key);
      continue;
    }
    const container = resolveContainerIdentityFromHierarchicalKey(workflow, key);
    if (container?.type === "group") groupKeys.push(key);
    // A selected subgraph is its placeholder node (handled by nodeKeys);
    // subgraph containers aren't selectable on their own here.
  }
  // Remove group boxes first (deleteNodes:false keeps their nodes), then
  // delete the selected nodes. Reuse the single-item actions so all the
  // link/layout cleanup they already do applies. reconnect:false — a bulk
  // delete removes nodes outright rather than bridging links.
  //
  // Wrapped so the whole burst is ONE undo step: each per-item action
  // commits its own set(), and the undo subscription snapshots each one.
  // Undoing a 12-node delete would otherwise take 12 presses, and with
  // MAX_STEPS at 10 the first items could never be restored at all.
  runUndoTransaction(() => {
    for (const key of groupKeys) get().deleteContainer(key, { deleteNodes: false });
    for (const key of nodeKeys) get().deleteNode(key, false);
  });
};


/**
 * Wrap the selection in a new subgraph.
 *
 * The boundary comes from the selection's existing wiring rather than from the
 * user: whatever the selected nodes were connected to is what the new subgraph
 * exposes. `createSubgraphFromSelection` owns that decision and the graph
 * surgery; this resolves the selection to node and group ids in the current
 * scope, and rebuilds what the panel needs after the shape changes.
 */

/**
 * Reconcile instance widgets_values for every definition whose widget-backed
 * boundary changed between `before` and `after` — the same by-name carry each
 * boundaryEdit action ends with, applied after structural moves (into a
 * subgraph, out of one) that can add or drop boundary slots on more than one
 * definition at once. Values are matched by name against the pre-move order,
 * so a placeholder carrying a proxyWidgets list keeps every surviving value.
 */
const reconcileChangedBoundaries = (
  before: Workflow,
  after: Workflow,
  nodeTypes: NodeTypes | null,
): Workflow => {
  const previousByDef = new Map(
    (before.definitions?.subgraphs ?? []).map((sg) => [sg.id, boundaryWidgetNames(sg, nodeTypes, before)]),
  );
  let next = after;
  for (const sg of after.definitions?.subgraphs ?? []) {
    const previous = previousByDef.get(sg.id) ?? [];
    const current = boundaryWidgetNames(sg, nodeTypes, after);
    const unchanged =
      previous.length === current.length &&
      previous.every((name, index) => name === current[index]);
    if (unchanged) continue;
    next = reconcileInstanceWidgetValues(next, sg.id, nodeTypes, previous);
  }
  return next;
};

/**
 * Move the selection into a subgraph sitting in the same scope.
 *
 * The graph surgery is `moveNodesIntoSubgraph`; this resolves keys to ids,
 * refuses a cross-scope selection, and rebuilds the panel's view of a shape
 * that has changed on both sides of the boundary.
 */
const moveItemsIntoSubgraph: WorkflowState["moveItemsIntoSubgraph"] = (
  itemKeys,
  placeholderItemKey,
) => {
  const { workflow, hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  if (!workflow) return null;
  const subgraphId = currentScopeSubgraphId();

  const placeholder = resolveNodeIdentityFromHierarchicalKey(workflow, placeholderItemKey);
  if (!placeholder || (placeholder.subgraphId ?? null) !== subgraphId) return null;

  // The picker already declines a destination that would nest a subgraph inside
  // itself; refuse it here too, so no other caller can build a definition cycle
  // that expansion then leaves in the prompt as an unexpandable node.
  const legalDestinations = collectMoveIntoSubgraphTargets(workflow, get().scopeStack, itemKeys);
  if (!legalDestinations.some((candidate) => candidate.id === placeholder.nodeId)) return null;

  const nodeIds = new Set<number>();
  const selectedGroupIds: number[] = [];
  for (const key of itemKeys) {
    const identity = resolveNodeIdentityFromHierarchicalKey(workflow, key);
    if (identity && (identity.subgraphId ?? null) === subgraphId) {
      nodeIds.add(identity.nodeId);
      continue;
    }
    const container = resolveContainerIdentityFromHierarchicalKey(workflow, key);
    if (
      container?.type === "group"
      && (container.subgraphId ?? null) === subgraphId
    ) {
      selectedGroupIds.push(container.groupId);
    }
  }

  const groupMoveSelection = collectGroupMoveSelection(
    workflow,
    subgraphId,
    selectedGroupIds,
  );
  for (const nodeId of groupMoveSelection.nodeIds) nodeIds.add(nodeId);

  let harvestedFrom: number[] = [];
  const moved = moveNodesIntoSubgraph(
    workflow,
    subgraphId,
    placeholder.nodeId,
    [...nodeIds],
    [...groupMoveSelection.groupIds],
  );
  if (!moved) return null;

  runUndoTransaction(() => {
    // Placeholder slot lists are rebuilt from the definition the way load does,
    // so every instance picks up the boundary as it now stands — and every
    // instance's values are then re-seated by name, since the move can add or
    // drop widget-backed boundary slots.
    // A move should not take controls away: widgets the user had set on the
    // moved nodes are promoted onto the placeholder so they stay reachable from
    // where they were. Inside the same transaction, so one undo puts it back.
    const destinationType = workflow.nodes.find((node) => node.id === placeholder.nodeId)?.type ?? "";
    const withPromotions = autoPromoteMovedWidgets(
      moved.workflow,
      destinationType,
      moved.movedInnerNodeIds,
      get().nodeTypes,
    );
    const reconciledBoundaries = reconcileChangedBoundaries(
      workflow,
      normalizeSubgraphPlaceholders(withPromotions.workflow),
      get().nodeTypes,
    );
    // The boundary belongs to the type, so a slot this move retired is retired
    // for every instance — leaving each sibling's feed stranded and its value
    // about to be replaced by the one that moved in. Bring those values inside
    // before that happens; the nodes they came from are only reported, since
    // deleting one is the caller's call.
    const harvest = harvestSiblingInstanceValues(
      workflow,
      reconciledBoundaries,
      destinationType,
      placeholder.nodeId,
      [...nodeIds],
      get().nodeTypes,
      moved.movedNodeIdMap,
    );
    harvestedFrom = harvest.removable;
    const normalized = harvest.workflow;
    const nextLayout = buildLayoutForWorkflow(
      normalized,
      layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
    );
    const reconciled = reconcilePointerRegistry(
      nextLayout,
      itemKeyByPointer,
      pointerByHierarchicalKey,
    );
    set({
      workflow: annotateWorkflowWithHierarchicalKeys(normalized, reconciled.layoutToStable),
      mobileLayout: nextLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
    });
  });

  return {
    removedInputs: moved.removedInputs,
    removedOutputs: moved.removedOutputs,
    addedInputs: moved.addedInputs,
    addedOutputs: moved.addedOutputs,
    // Sibling instances whose value has been brought inside and which are now
    // feeding nothing. Offered to the caller to confirm removing; a node still
    // feeding something else never appears here.
    harvestedFrom,
  };
};

/**
 * Remove root nodes whose value has already been carried into a subgraph.
 *
 * Offered after a move that retired a boundary slot: each of these fed one
 * instance through that slot and nothing else, so the value now lives on the
 * placeholder and the node itself has no remaining purpose. Deliberately NOT
 * automatic — a node is a thing the user put there, and the move already
 * changed enough on its own.
 *
 * Refuses anything still feeding something. The caller is handed only safe
 * candidates, but this is the operation that actually deletes, so it checks
 * again rather than trusting the list it was given.
 */
const removeHarvestedNodes: WorkflowState["removeHarvestedNodes"] = (nodeIds) => {
  const { workflow, hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  if (!workflow || nodeIds.length === 0) return 0;

  const links = workflow.links ?? [];
  const doomed = new Set(
    nodeIds.filter((id) => (workflow.nodes ?? []).some((candidate) => candidate.id === id)),
  );
  let shrinking = true;
  while (shrinking) {
    shrinking = false;
    for (const id of [...doomed]) {
      if (!links.some((link) => link[1] === id && !doomed.has(link[3]))) continue;
      doomed.delete(id);
      shrinking = true;
    }
  }
  if (doomed.size === 0) return 0;

  const survivingLinks = links.filter((link) => !doomed.has(link[1]) && !doomed.has(link[3]));
  // Slot caches name link ids, so the nodes that FED the removed ones are left
  // citing links that no longer exist — an output reading as connected to
  // nothing. Rebuild them from the link table rather than trusting what the
  // nodes carried in.
  const next: Workflow = {
    ...workflow,
    nodes: (workflow.nodes ?? [])
      .filter((node) => !doomed.has(node.id))
      .map((node) => ({
        ...node,
        inputs: (node.inputs ?? []).map((input, index) => ({
          ...input,
          link: survivingLinks.find(
            (link) => link[3] === node.id && link[4] === index,
          )?.[0] ?? null,
        })),
        outputs: (node.outputs ?? []).map((output, index) => {
          const found = survivingLinks
            .filter((link) => link[1] === node.id && link[2] === index)
            .map((link) => link[0]);
          return {
            ...output,
            links: found.length > 0 ? found : Array.isArray(output.links) ? [] : null,
          };
        }),
      })),
    links: survivingLinks,
  };

  runUndoTransaction(() => {
    const nextLayout = buildLayoutForWorkflow(
      next,
      layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
    );
    const reconciled = reconcilePointerRegistry(
      nextLayout,
      itemKeyByPointer,
      pointerByHierarchicalKey,
    );
    set({
      workflow: annotateWorkflowWithHierarchicalKeys(next, reconciled.layoutToStable),
      mobileLayout: nextLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
    });
  });
  return doomed.size;
};

const popNodeOutToRoot: WorkflowState["popNodeOutToRoot"] = (itemKey) => {
  const {
    workflow,
    hiddenItems,
    connectionHighlightModes,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  } = get();
  if (!workflow) return null;
  const identity = resolveNodeIdentityFromHierarchicalKey(workflow, itemKey);
  if (!identity?.subgraphId) return null;
  // The host's group children could not follow the node out.
  if (feedsOwnedGroup(workflow, identity.subgraphId, identity.nodeId)) return null;

  const popped = popNodeOutOfSubgraph(workflow, identity.subgraphId, identity.nodeId);
  if (!popped) return null;
  // Popping out can add boundary slots to every definition the node climbed
  // through; re-seat each instance's values by name against the boundary as
  // it stood before.
  const poppedWorkflow = reconcileChangedBoundaries(
    workflow,
    popped.workflow,
    get().nodeTypes,
  );

  const nextHiddenItems = { ...hiddenItems };
  const nextHighlightModes = { ...connectionHighlightModes };
  delete nextHiddenItems[itemKey];
  delete nextHighlightModes[itemKey];
  const nextLayout = buildLayoutForWorkflow(
    poppedWorkflow,
    layoutRecordFromPointerRecord(nextHiddenItems, pointerByHierarchicalKey),
  );
  const reconciled = reconcilePointerRegistry(
    nextLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );
  const annotated = annotateWorkflowWithHierarchicalKeys(
    poppedWorkflow,
    reconciled.layoutToStable,
  );

  set({
    workflow: annotated,
    scopeStack: [{ type: "root" }],
    hiddenItems: nextHiddenItems,
    connectionHighlightModes: nextHighlightModes,
    mobileLayout: nextLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
  });

  const firstRootNode = annotated.nodes.find((node) => node.id === popped.rootNodeIds[0]);
  if (firstRootNode?.itemKey) {
    const rootItemKey = firstRootNode.itemKey;
    setTimeout(() => get().scrollToNode(rootItemKey), 50);
  }
  return { kind: popped.kind, rootNodeIds: popped.rootNodeIds };
};

const createSubgraphFromItems: WorkflowState["createSubgraphFromItems"] = (
  itemKeys,
  name,
) => {
  const { workflow, hiddenItems, itemKeyByPointer, pointerByHierarchicalKey } = get();
  if (!workflow) return null;
  const subgraphId = currentScopeSubgraphId();

  const nodeIds: number[] = [];
  const groupIds: number[] = [];
  for (const key of itemKeys) {
    const container = resolveContainerIdentityFromHierarchicalKey(
      workflow,
      key,
      pointerByHierarchicalKey,
    );
    if (container?.type === "group") {
      if ((container.subgraphId ?? null) === subgraphId) groupIds.push(container.groupId);
      continue;
    }
    const identity = resolveNodeIdentityFromHierarchicalKey(workflow, key);
    // Only this scope: a selection cannot span scopes, and a stray key from
    // another one would silently pull a node out of a subgraph it belongs to.
    if (identity && (identity.subgraphId ?? null) === subgraphId) nodeIds.push(identity.nodeId);
  }

  const created = createSubgraphFromSelection(
    workflow,
    subgraphId,
    { nodeIds, groupIds },
    name,
  );
  if (!created) return null;

  let result: ReturnType<WorkflowState["createSubgraphFromItems"]> = null;
  runUndoTransaction(() => {
    const nextLayout = buildLayoutForWorkflow(
      created.workflow,
      layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
    );
    const reconciled = reconcilePointerRegistry(
      nextLayout,
      itemKeyByPointer,
      pointerByHierarchicalKey,
    );
    const annotated = annotateWorkflowWithHierarchicalKeys(
      created.workflow,
      reconciled.layoutToStable,
    );
    set({
      workflow: annotated,
      mobileLayout: nextLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
    });
    const placeholder = (subgraphId
      ? findSubgraph(annotated, subgraphId)?.nodes
      : annotated.nodes
    )?.find((node) => node.id === created.placeholderNodeId);
    result = {
      subgraphId: created.subgraphId,
      placeholderItemKey: placeholder?.itemKey ?? null,
      inputCount: created.inputCount,
      outputCount: created.outputCount,
    };
  });
  return result;
};

const createGroupFromItems: WorkflowState["createGroupFromItems"] = (itemKeys) => {
  const {
    workflow,
    hiddenItems,
    itemKeyByPointer,
    mobileLayout,
    pointerByHierarchicalKey,
    nodeTypes,
  } = get();
  if (!workflow) return;
  const subgraphId = currentScopeSubgraphId();
  const subgraphDefs = workflow.definitions?.subgraphs ?? [];
  const nodesInScope = scopeNodes(workflow, subgraphId);

  // Selected GROUPS move into the new group as intact units — their members
  // travel with them instead of being pulled out into the new group directly
  // (which left the old group behind as an empty shell).
  const selectedGroupIds: number[] = [];
  for (const key of itemKeys) {
    const container = resolveContainerIdentityFromHierarchicalKey(
      workflow,
      key,
      get().pointerByHierarchicalKey,
    );
    if (!container || container.type !== "group") continue;
    if ((container.subgraphId ?? null) !== subgraphId) continue;
    if (selectedGroupIds.includes(container.groupId)) continue;
    selectedGroupIds.push(container.groupId);
  }
  const groupMoveSelection = collectGroupMoveSelection(
    workflow,
    subgraphId,
    selectedGroupIds,
  );

  // Selected loose nodes in this scope (subgraph placeholders included) —
  // minus nodes that already travel with a selected group.
  const idSet = new Set<number>();
  for (const key of itemKeys) {
    const identity = resolveNodeIdentityFromHierarchicalKey(workflow, key);
    if (identity && identity.subgraphId === subgraphId) idSet.add(identity.nodeId);
  }
  const memberIds = nodesInScope
    .filter((n) => idSet.has(n.id) && !groupMoveSelection.nodeIds.has(n.id))
    .map((n) => n.id);
  if (memberIds.length === 0 && selectedGroupIds.length === 0) return;

  // Capture the selected item's current rendered position before staging moves
  // any graph geometry. This is where the replacement group belongs in the
  // mobile hierarchy, including when the first selected item is nested.
  const selectionStart = findTopmostMatchingItemInLayout(
    mobileLayout,
    subgraphId == null
      ? { scope: "root" }
      : { scope: "subgraph", subgraphId },
    (item) => {
      if (item.type === "node") return idSet.has(item.id);
      if (item.type === "subgraph") {
        const placeholderNodeId = item.nodeId
          ?? nodesInScope.find((node) => node.type === item.id)?.id;
        return placeholderNodeId != null && idSet.has(placeholderNodeId);
      }
      if (item.type === "group") return selectedGroupIds.includes(item.id);
      return (mobileLayout.hiddenBlocks[item.blockId] ?? []).some((nodeId) =>
        idSet.has(nodeId),
      );
    },
  );

  // Create the group in a FRESH empty area at the bottom of the scope, then
  // RELOCATE exactly the selected nodes into it. Drawing the group's box
  // around the nodes in place would let the geometric membership pass
  // (computeNodeGroupsFor) also claim any UNSELECTED node whose center sits
  // inside that rect. Moving only the selected nodes into a clean area makes
  // membership exact — nothing else can be captured.
  const groupsInScope =
    subgraphId == null
      ? workflow.groups ?? []
      : subgraphDefs.find((sg) => sg.id === subgraphId)?.groups ?? [];
  const newGroupId = groupsInScope.reduce((m, g) => Math.max(m, g.id), 0) + 1;
  const newGroupHierarchicalKey = makeLocationPointer({
    type: "group",
    groupId: newGroupId,
    subgraphId,
  });
  const basePos = getBottomPlacementForScope(workflow, { subgraphId });
  const newGroup: WorkflowGroup = {
    id: newGroupId,
    itemKey: newGroupHierarchicalKey,
    title: "",
    bounding: [Math.round(basePos[0]), Math.round(basePos[1]), 320, 160],
    color: themeColors.brand.blue400,
    font_size: 24,
    flags: {},
  };

  const workflowWithGroup: Workflow =
    subgraphId == null
      ? { ...workflow, groups: [...(workflow.groups ?? []), newGroup] }
      : {
          ...workflow,
          definitions: {
            ...(workflow.definitions ?? {}),
            subgraphs: subgraphDefs.map((sg) =>
              sg.id === subgraphId
                ? { ...sg, groups: [...(sg.groups ?? []), newGroup] }
                : sg,
            ),
          },
        };

  // Reposition the selected loose nodes into the new (empty) group and grow
  // its box to fit them, then relocate selected groups below them as intact
  // units (rect + members together, relative geometry preserved).
  let nextWorkflow = placePastedNodesIntoGroup(
    workflowWithGroup,
    newGroupId,
    subgraphId,
    memberIds,
  );
  nextWorkflow = placeGroupsIntoGroup(
    nextWorkflow,
    newGroupId,
    subgraphId,
    selectedGroupIds,
  );

  // Rebuild the layout; with the group sitting in a clean area containing
  // only the relocated nodes, geometry assigns exactly them as members.
  const rebuiltLayout = buildLayoutForWorkflow(
    nextWorkflow,
    layoutRecordFromPointerRecord(hiddenItems, pointerByHierarchicalKey),
  );
  let normalizedLayout = normalizeMobileLayoutGroupKeys(rebuiltLayout);
  if (selectionStart) {
    const newGroupRef: ItemRef = {
      type: "group",
      id: newGroupId,
      subgraphId,
      itemKey: newGroupHierarchicalKey,
    };
    const stagedLocation = findItemInLayout(normalizedLayout, newGroupRef);
    if (stagedLocation) {
      normalizedLayout = moveItemInLayout(
        normalizedLayout,
        newGroupRef,
        stagedLocation.containerId,
        stagedLocation.index,
        selectionStart.containerId,
        selectionStart.index,
      );
    }
  }
  const reconciled = reconcilePointerRegistry(
    normalizedLayout,
    itemKeyByPointer,
    pointerByHierarchicalKey,
  );

  // Group assembly uses a temporary empty area so geometric membership cannot
  // accidentally capture unselected nodes. Do not persist those staging
  // coordinates: a normal reposition commit immediately recalculates the whole
  // graph from this mobile hierarchy. Run that same pass here so creation is
  // already geometry-stable and does not need a move-away/move-back repair.
  const workflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    nextWorkflow,
    reconciled.layoutToStable,
  );
  const tidiedWorkflow = computeTidyWorkflowGeometry(
    workflowWithHierarchicalKeys,
    normalizedLayout,
    nodeTypes,
  );
  const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
    tidiedWorkflow,
    reconciled.layoutToStable,
  );

  set({
    workflow: nextWorkflowWithHierarchicalKeys,
    mobileLayout: normalizedLayout,
    itemKeyByPointer: reconciled.layoutToStable,
    pointerByHierarchicalKey: reconciled.stableToLayout,
    editContainerLabelRequest: {
      id: ++editContainerLabelRequestId,
      itemKey: newGroupHierarchicalKey,
      initialValue: "",
    },
  });
};

const addNodeAndConnect: WorkflowState["addNodeAndConnect"] = (
  nodeType,
  targetHierarchicalKey,
  targetInputIndex,
  sourceOutputIndex,
) => {
  const { workflow, nodeTypes, pointerByHierarchicalKey } = get();
  if (!workflow || !nodeTypes) return null;
  const targetIdentity = resolveNodeIdentityFromHierarchicalKey(
    workflow,
    targetHierarchicalKey,
    pointerByHierarchicalKey,
  );
  if (!targetIdentity) return null;
  const targetNodeId = targetIdentity.nodeId;

  // Resolve the target in its own scope — the key may point inside a subgraph.
  const targetScopeNodes =
    scopeNodes(workflow, targetIdentity.subgraphId);
  const targetNode = targetScopeNodes.find((n) => n.id === targetNodeId);
  if (!targetNode) return null;

  const targetInput = targetNode.inputs[targetInputIndex];
  if (!targetInput || isGroupControllerType(targetInput.type)) return null;

  const typeDef = nodeTypes[nodeType];
  if (!typeDef) return null;

  // The output slot the caller picked (the connection picker's add-node sheet
  // lets the user choose), as long as it fits; otherwise the first that does.
  const inputType = targetInput.type.toUpperCase();
  const outputs = typeDef.output ?? [];
  // A MatchType output takes its type from what it is wired to, so until
  // then it fits any input. This is the rule the picker lists these nodes by
  // (connectionUtils) and addNode builds the slot with ('*'); comparing the
  // raw COMFY_MATCHTYPE_V3 token instead refused every node the picker
  // offered for it.
  const outputType = (index: number) =>
    typeDef.output_matchtypes?.[index] ? "*" : String(outputs[index]);
  const outputIndex =
    sourceOutputIndex != null &&
    sourceOutputIndex >= 0 &&
    sourceOutputIndex < outputs.length &&
    areTypesCompatible(outputType(sourceOutputIndex), inputType)
      ? sourceOutputIndex
      : outputs.findIndex((_, index) =>
          areTypesCompatible(outputType(index), inputType),
        );
  if (outputIndex < 0) return null;

  const newId = get().addNode(nodeType, {
    nearNodeHierarchicalKey: targetHierarchicalKey,
    inSubgraphId: targetIdentity.subgraphId ?? undefined,
  });
  if (newId === null) return null;
  const newPointer = makeLocationPointer({
    type: "node",
    nodeId: newId,
    subgraphId: targetIdentity.subgraphId,
  });
  const newHierarchicalKey = get().itemKeyByPointer[newPointer];
  if (!newHierarchicalKey) return null;

  get().connectNodes(
    newHierarchicalKey,
    outputIndex,
    targetHierarchicalKey,
    targetInputIndex,
    targetInput.type,
  );
  return newId;
};

// Map a widget value type to the ComfyUI core primitive node that outputs
// it. Only these scalar types can be popped out.

const PRIMITIVE_NODE_TYPE_BY_VALUE_TYPE: Record<string, string> = {
  STRING: "PrimitiveString",
  INT: "PrimitiveInt",
  FLOAT: "PrimitiveFloat",
  BOOLEAN: "PrimitiveBoolean",
};

/**
 * Rename one widget's label, the way the desktop frontend does: the override
 * lives on the node's input slot as `label`, so it survives a round trip and
 * shows up there too.
 *
 * A widget with no serialized slot gets one first — stock's own rename has a
 * documented gap for exactly that case (a socketless widget has nowhere to put
 * the label), and materializing the slot closes it. Passing a blank label
 * clears the override and returns the widget to its plain name.
 */
const setWidgetLabel: WorkflowState["setWidgetLabel"] = (
  targetHierarchicalKey,
  inputName,
  label,
) => {
  const { workflow, pointerByHierarchicalKey } = get();
  if (!workflow) return false;
  const identity = resolveNodeIdentityFromHierarchicalKey(
    workflow,
    targetHierarchicalKey,
    pointerByHierarchicalKey,
  );
  if (!identity) return false;
  const scope = resolveScopeForHierarchicalKey(workflow, targetHierarchicalKey);
  const node = scope.nodes.find((candidate) => candidate.id === identity.nodeId);
  if (!node) return false;

  const trimmed = label.trim();
  const slot = node.inputs.findIndex(
    (input) => input.widget?.name === inputName || input.name === inputName,
  );

  const nextInputs = slot >= 0
    ? node.inputs.map((input, index) => {
        if (index !== slot) return input;
        if (!trimmed) {
          const rest = { ...input };
          delete rest.label;
          return rest;
        }
        return { ...input, label: trimmed };
      })
    : trimmed
      ? [
          ...node.inputs,
          {
            name: inputName,
            type: "*",
            widget: { name: inputName },
            link: null,
            label: trimmed,
          } as WorkflowInput,
        ]
      : node.inputs;

  if (nextInputs === node.inputs) return false;
  set({
    workflow: updateNodeInScope(workflow, scope, identity.nodeId, (candidate: WorkflowNode) => ({
      ...candidate,
      inputs: nextInputs,
    })),
  });
  return true;
};

const ensureWidgetInputSlot: WorkflowState["ensureWidgetInputSlot"] = (
  targetHierarchicalKey,
  inputName,
  inputType,
) => {
  const { workflow, pointerByHierarchicalKey } = get();
  if (!workflow) return null;
  const identity = resolveNodeIdentityFromHierarchicalKey(
    workflow,
    targetHierarchicalKey,
    pointerByHierarchicalKey,
  );
  if (!identity) return null;
  const node = scopeNodes(workflow, identity.subgraphId).find((n) => n.id === identity.nodeId);
  if (!node) return null;
  const existing = node.inputs.findIndex((inp) => inp.name === inputName);
  if (existing >= 0) return existing;

  const newInput: WorkflowInput = {
    name: inputName,
    type: inputType,
    widget: { name: inputName },
    link: null,
  };
  const addInput = (n: WorkflowNode): WorkflowNode =>
    n.id === identity.nodeId ? { ...n, inputs: [...n.inputs, newInput] } : n;
  const nextWorkflow =
    identity.subgraphId == null
      ? { ...workflow, nodes: workflow.nodes.map(addInput) }
      : {
          ...workflow,
          definitions: {
            ...(workflow.definitions ?? {}),
            subgraphs: (workflow.definitions?.subgraphs ?? []).map((sg) =>
              sg.id === identity.subgraphId
                ? { ...sg, nodes: (sg.nodes ?? []).map(addInput) }
                : sg,
            ),
          },
        };
  const newIndex = node.inputs.length;
  set({ workflow: nextWorkflow });
  return newIndex;
};

// Wrapped in an undo transaction: slot materialization, addNode, title,
// value seed, and connect each commit their own set(), and recording them
// as separate undo steps let Undo restore half-materialized states (a
// dangling primitive that saving then persisted).

const popWidgetToPrimitive: WorkflowState["popWidgetToPrimitive"] = (
  targetHierarchicalKey,
  inputName,
  widgetValue,
  options,
) => runUndoTransaction(() => {
  const { workflow, nodeTypes, pointerByHierarchicalKey } = get();
  if (!workflow || !nodeTypes) return null;
  const targetIdentity = resolveNodeIdentityFromHierarchicalKey(
    workflow,
    targetHierarchicalKey,
    pointerByHierarchicalKey,
  );
  if (!targetIdentity) return null;
  const targetScopeNodes =
    scopeNodes(workflow, targetIdentity.subgraphId);
  const targetNode = targetScopeNodes.find((n) => n.id === targetIdentity.nodeId);
  if (!targetNode) return null;

  // The widget's input slot may not be materialized in node.inputs (an
  // un-converted widget-input — common in older workflows). Resolve the
  // type from the existing slot, else the node type definition.
  let slotIndex = targetNode.inputs.findIndex((inp) => inp.name === inputName);
  let inputType: string | null =
    slotIndex >= 0 ? String(targetNode.inputs[slotIndex].type) : null;
  if (slotIndex < 0) {
    const typeDef = nodeTypes[targetNode.type];
    const def =
      typeDef?.input?.required?.[inputName] ?? typeDef?.input?.optional?.[inputName];
    if (!def) return null;
    const [typeOrOptions] = def;
    const signature = Array.isArray(typeOrOptions)
      ? typeOrOptions.map((entry) => String(entry)).join(",")
      : String(typeOrOptions);
    if (signature.toUpperCase().includes("AUTOCOMPLETE_TEXT")) {
      // Autocomplete-Plus tags its free-text inputs with a custom type;
      // they're STRING widgets (and canPopOutWidget offers them as
      // such), so the pop-out must agree — bailing here made the
      // confirmed dialog silently do nothing.
      inputType = "STRING";
    } else if (isComboType(typeOrOptions)) {
      // Combo — no primitive equivalent. Covers the V3 string-typed forms
      // too, which would otherwise fall through as a literal "COMBO" type
      // and only bail further down when no primitive node matches.
      return null;
    } else {
      inputType = String(typeOrOptions);
    }
  }
  if (!inputType) return null;
  // Same normalization for an already-materialized slot carrying the
  // custom autocomplete type tag.
  if (inputType.toUpperCase().includes("AUTOCOMPLETE_TEXT")) inputType = "STRING";

  const primitiveType = PRIMITIVE_NODE_TYPE_BY_VALUE_TYPE[inputType.toUpperCase()];
  if (!primitiveType || !nodeTypes[primitiveType]) return null;

  // Materialize the input slot if it doesn't exist yet (convert the widget
  // to an input) so the link has somewhere to attach.
  if (slotIndex < 0) {
    const newInput: WorkflowInput = {
      name: inputName,
      type: inputType,
      widget: { name: inputName },
      link: null,
    };
    const addInput = (n: WorkflowNode): WorkflowNode =>
      n.id === targetIdentity.nodeId ? { ...n, inputs: [...n.inputs, newInput] } : n;
    const nextWorkflow =
      targetIdentity.subgraphId == null
        ? { ...workflow, nodes: workflow.nodes.map(addInput) }
        : {
            ...workflow,
            definitions: {
              ...(workflow.definitions ?? {}),
              subgraphs: (workflow.definitions?.subgraphs ?? []).map((sg) =>
                sg.id === targetIdentity.subgraphId
                  ? { ...sg, nodes: (sg.nodes ?? []).map(addInput) }
                  : sg,
              ),
            },
          };
    slotIndex = targetNode.inputs.length;
    set({ workflow: nextWorkflow });
  }

  const newId = get().addNode(primitiveType, {
    nearNodeHierarchicalKey: targetHierarchicalKey,
    inSubgraphId: targetIdentity.subgraphId ?? undefined,
  });
  if (newId === null) return null;
  const newPointer = makeLocationPointer({
    type: "node",
    nodeId: newId,
    subgraphId: targetIdentity.subgraphId,
  });
  const newHierarchicalKey = get().itemKeyByPointer[newPointer];
  if (!newHierarchicalKey) return null;

  // Seed the primitive's value (widget 0) with the popped value, then wire
  // its output (slot 0) into the input the widget was backing.
  if (options?.title?.trim()) {
    get().updateNodeTitle(newHierarchicalKey, options.title);
  }
  get().updateNodeWidget(newHierarchicalKey, 0, widgetValue, "value");
  get().connectNodes(
    newHierarchicalKey,
    0,
    targetHierarchicalKey,
    slotIndex,
    inputType,
  );

  // addNode appends to the bottom of the scope; move the new primitive
  // directly above the node it was popped out of.
  const after = get();
  if (after.workflow) {
    const movedLayout = placeLayoutItemBefore(
      after.mobileLayout,
      newId,
      targetIdentity.nodeId,
    );
    const reconciled = reconcilePointerRegistry(
      movedLayout,
      after.itemKeyByPointer,
      after.pointerByHierarchicalKey,
    );
    set({
      workflow: annotateWorkflowWithHierarchicalKeys(
        after.workflow,
        reconciled.layoutToStable,
      ),
      mobileLayout: movedLayout,
      itemKeyByPointer: reconciled.layoutToStable,
      pointerByHierarchicalKey: reconciled.stableToLayout,
    });
  }
  return newId;
});

const enterSubgraph: WorkflowState["enterSubgraph"] = (placeholderNodeId) => {
  closeAnyRowMenu();
  const { scopeStack, workflow } = get();
  if (!workflow) return;
  const scope = resolveCurrentScope(scopeStack, workflow);
  const placeholderNode = scope.nodes.find((n) => n.id === placeholderNodeId);
  if (!placeholderNode) return;
  const subgraphId = placeholderNode.type;
  const subgraphs = workflow.definitions?.subgraphs ?? [];
  if (!subgraphs.some((sg) => sg.id === subgraphId)) return;
  const top = scopeStack[scopeStack.length - 1];
  if (top?.type === "subgraph" && top.id === subgraphId) return;
  set({ scopeStack: [...scopeStack, { type: "subgraph", id: subgraphId, placeholderNodeId }] });
};

const exitSubgraph: WorkflowState["exitSubgraph"] = () => {
  closeAnyRowMenu();
  const { scopeStack, workflow } = get();
  if (scopeStack.length <= 1) return;
  const top = scopeStack[scopeStack.length - 1];
  set({ scopeStack: scopeStack.slice(0, -1) });

  // Having switched instances while inside, the user's attention is on the
  // instance they switched TO, not the one they came in by — and the scroll
  // memory would put them back at the latter. Land on the former instead.
  if (
    top?.type === "subgraph" &&
    top.enteredPlaceholderNodeId != null &&
    top.enteredPlaceholderNodeId !== top.placeholderNodeId
  ) {
    const parentScope = resolveCurrentScope(scopeStack.slice(0, -1), workflow as Workflow);
    const landing = parentScope.nodes.find((n) => n.id === top.placeholderNodeId);
    if (landing?.itemKey) {
      const itemKey = landing.itemKey;
      // After the scope change has rendered, so the card exists to scroll to.
      setTimeout(() => get().scrollToNode(itemKey), 50);
    }
  }
};

// Switch which instance the current subgraph scope is read through. The nodes
// on screen do not change — they belong to the type — but the boundary's outer
// connections and per-instance labels do.
const setScopeInstance: WorkflowState["setScopeInstance"] = (placeholderNodeId) => {
  closeAnyRowMenu();
  const { scopeStack, workflow } = get();
  if (!workflow) return;
  const top = scopeStack[scopeStack.length - 1];
  if (top?.type !== "subgraph" || top.placeholderNodeId === placeholderNodeId) return;

  // Constrain by type: an unrelated same-numbered node in another scope would
  // otherwise win the search and the type check below would bail the switch.
  const parentTrail = findScopeTrailForPlaceholder(workflow, placeholderNodeId, {
    expectedType: top.id,
  });
  if (!parentTrail) return;
  const parentScope = resolveCurrentScope(parentTrail, workflow);
  const placeholder = parentScope.nodes.find((n) => n.id === placeholderNodeId);
  // Only another instance of the SAME type: anything else would be a different
  // subgraph wearing this scope's nodes.
  if (placeholder?.type !== top.id) return;

  set({
    scopeStack: [
      ...parentTrail,
      {
        type: "subgraph",
        id: top.id,
        placeholderNodeId,
        enteredPlaceholderNodeId: top.enteredPlaceholderNodeId ?? top.placeholderNodeId,
      },
    ],
  });
};

const exitToRoot: WorkflowState["exitToRoot"] = () => {
  closeAnyRowMenu();
  set({ scopeStack: [{ type: "root" }] });
};

const exitToDepth: WorkflowState["exitToDepth"] = (depth) => {
  closeAnyRowMenu();
  const { scopeStack } = get();
  if (scopeStack.length <= depth) return;
  set({ scopeStack: scopeStack.slice(0, depth) });
};

const setScopeTrail: WorkflowState["setScopeTrail"] = (trail) => {
  closeAnyRowMenu();
  const { workflow, scopeStack } = get();
  if (!workflow || trail.length === 0 || trail[0].type !== "root") return;
  // Every frame must still name a live placeholder of its own type: a trail
  // built before an edit could otherwise strand the panel in a scope that no
  // longer exists.
  let nodes = workflow.nodes ?? [];
  for (const frame of trail.slice(1)) {
    if (frame.type !== "subgraph") return;
    const placeholder = nodes.find(
      (n) => n.id === frame.placeholderNodeId && n.type === frame.id,
    );
    const definition = findSubgraph(workflow, frame.id);
    if (!placeholder || !definition) return;
    nodes = definition.nodes ?? [];
  }
  const unchanged =
    scopeStack.length === trail.length &&
    scopeStack.every((frame, index) => {
      const next = trail[index];
      if (frame.type !== next.type) return false;
      if (frame.type === "root") return true;
      const nextFrame = next as { id: string; placeholderNodeId: number };
      // The instance matters, not just the definition: two placeholders of
      // one type share nodes but not outer wiring, so a trail naming the
      // other instance is a real change, not a no-op.
      return (
        frame.id === nextFrame.id &&
        frame.placeholderNodeId === nextFrame.placeholderNodeId
      );
    });
  if (unchanged) return;
  set({ scopeStack: trail });
};

const navigateToSubgraphTrail: WorkflowState["navigateToSubgraphTrail"] = (
  subgraphIds,
) => {
  closeAnyRowMenu();
  const { workflow, scopeStack } = get();
  if (!workflow) return false;
  const nextScopeStack = buildScopeStackForSubgraphTrail(workflow, subgraphIds);
  if (!nextScopeStack) return false;
  const sameTrail =
    scopeStack.length === nextScopeStack.length &&
    scopeStack.every((frame, index) => {
      const nextFrame = nextScopeStack[index];
      if (frame.type !== nextFrame?.type) return false;
      if (frame.type === "root" || nextFrame.type === "root") return true;
      return frame.id === nextFrame.id;
    });
  if (sameTrail) return true;
  set({ scopeStack: nextScopeStack });
  return true;
};

  return { setScopeInstance, setScopeTrail, deleteNode, collapseSetGetNodes, connectNodes, disconnectInput, addNode, duplicateNode, pasteClipboard, addSubgraphInstance, copyContainer, duplicateContainer, pasteIntoContainer, addGroupNearNode, copySelectedItems, deleteSelectedItems, createGroupFromItems, createSubgraphFromItems, moveItemsIntoSubgraph, removeHarvestedNodes, popNodeOutToRoot, addNodeAndConnect, ensureWidgetInputSlot, setWidgetLabel, popWidgetToPrimitive, enterSubgraph, exitSubgraph, exitToRoot, exitToDepth, navigateToSubgraphTrail };
}
