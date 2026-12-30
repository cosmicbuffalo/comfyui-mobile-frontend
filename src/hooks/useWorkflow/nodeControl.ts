import { lockedGroupIndices } from '@/utils/lockOwnedGroups';
import { applyNodeSlotEdit } from '@/utils/nodeSlotEdit';
import { replaceNodesOfType } from '@/utils/nodeReplacement';
import { noteNodeAdded } from '@/domHost/bridge';
import { widgetOrderPending } from '@/domHost/orderPending';
import {
  type GroupParentRef,
  type ItemRef,
    makeLocationPointer,
  parseLocationPointer,
  collectScopedMembership,
  scopedNodeKey,
  findItemInLayout,
          removeGroupFromLayoutByKey,
} from "@/utils/mobileLayout";
import type {
  Workflow,
      WorkflowLink,
  WorkflowNode,
  WorkflowSubgraphLink,
} from "@/api/types";
import { withBranchConnectionEdits } from '@/utils/branchNode';
import {
  annotateWorkflowWithHierarchicalKeys,
    buildSubgraphParentMap,
    clearNodeUiStateForTargets,
  collectBypassContainerTargetNodesFromLayout,
  collectBypassGroupTargetNodes,
  collectBypassSubgraphTargetNodes,
  collectDescendantSubgraphs,
  collectGroupHierarchicalKeys,
  collectNodeHierarchicalKeys,
    findSubgraphHierarchicalKey,
  getParentSubgraphIdFromContainer,
  getSubgraphChildMap,
      layoutRecordFromPointerRecord,
              reconcilePointerRegistry,
  resolveContainerIdentityFromHierarchicalKey,
  resolveNodeIdentityFromHierarchicalKey,
  type HierarchicalKey,
} from "@/utils/workflowHierarchy";
import {
  buildLayoutForWorkflow,
    removeNodesFromWorkflow,
  updateNodeWidgetValues,
  updateNodeWidgetsValues,
} from "./layoutOps";
import { findScopeTrailForSubgraph } from "@/utils/subgraphInstanceNavigation";
import { flashJumpTarget, revealJumpTarget } from "@/utils/workflowJumpDom";
import { scrollToJumpTarget } from "@/utils/jumpScroll";
import { cardBodyKey } from "@/utils/cardBodies";
import { holdConnectionHighlight } from "@/utils/connectionFlash";
import { groupKeyScopeId } from "@/utils/workflowJumpTargets";
import { dissolveSubgraph } from "@/utils/dissolveSubgraph";
import { findConnectedNode } from "@/utils/nodeOrdering";
import { resizeKjDynamicInputs } from "@/utils/kjDynamicInputs";
import { followRgthreeModeChanges, rgthreeSubgraphInteriorModes, setRgthreeModes } from "@/utils/rgthreeModes";
import {
            getActiveNodeInputDefinitions,
  rebuildDynamicComboNode,
} from "@/utils/workflowInputs";
import {
    resolveScopeForHierarchicalKey,
  resolveNodeByHierarchicalKey,
    getLinkId,
      getLinkTargetId,
  getLinkTargetSlot,
        } from "@/utils/canonicalWorkflowOps";
import { relayFamiliesMatch, getSetGetName, isGetNode, isSetNode } from "@/utils/setGetNodes";
import { resolveWorkflowColor, themeColors } from "@/theme/colors";
import { stripNodeWidgetIndexMap } from "./helpers";
import { t } from "@/i18n";
import { usePinnedWidgetStore } from "@/hooks/usePinnedWidget";
import { useParameterSectionFoldsStore } from "@/hooks/useParameterSectionFolds";
import { useConnectionSectionFoldsStore } from "@/hooks/useConnectionSectionFolds";
import { useConnectionOverflowStore } from "@/hooks/useConnectionOverflow";
import { parseConnectionButtonDomId } from "@/utils/connectionFlash";
import {
  useWorkflowErrorsStore,
} from "@/hooks/useWorkflowErrors";
import { demoteOrphanedBoundarySlots } from "@/utils/pruneOrphanedBoundarySlots";
import { applyPrimitiveToGraph } from "@/utils/primitiveWriteThrough";
import { resetChangedModels } from "@/utils/load3dState";
import type { WorkflowGet, WorkflowSet, WorkflowState } from "./state";
import {
  buildPowerPuterOutputSlots,
  toPowerPuterOutputsValue,
} from '@/utils/powerPuter';

// The workflow with every node in a container set to `mode`, or null when
// nothing changed. Shared by the bypass toggle and the rgthree Fast
// Groups cards, which need mode 2 (mute) as well as 4 and must switch
// several groups in one step for their toggle restriction.
function withContainerMode(
  workflow: Workflow,
  pointerByHierarchicalKey: WorkflowState["pointerByHierarchicalKey"],
  itemKey: HierarchicalKey,
  mode: number,
  // rgthree Fast Groups set modes through changeModeOfNodes, which also
  // writes every node inside a contained subgraph's definition.
  intoSubgraphs = false,
): Workflow | null {
  const resolved = resolveContainerIdentityFromHierarchicalKey(
    workflow,
    itemKey,
    pointerByHierarchicalKey,
  );
  if (!resolved) return null;
  if (resolved.type === "group") {
    // Only nodes living in the group's own scope get a new mode. A
    // contained subgraph is bypassed through its placeholder — expansion
    // pushes that mode onto the inner nodes at queue time — so writing
    // mode into the definition would drag every other instance of a
    // shared subgraph along with it.
    const containerScopeId = resolved.subgraphId ?? null;
    const targetNodes = collectBypassGroupTargetNodes(
      workflow,
      resolved.groupId,
      resolved.subgraphId,
      { includeDescendantGroups: true },
    ).filter((target) => (target.subgraphId ?? null) === containerScopeId);
    if (targetNodes.length === 0) return null;
    if (intoSubgraphs) {
      targetNodes.push(...rgthreeSubgraphInteriorModes(workflow, containerScopeId, targetNodes.map((target) => ({ nodeId: target.nodeId, mode }))));
    }
    const rootTargetIds = new Set<number>(
      targetNodes
        .filter((target) => target.subgraphId == null)
        .map((target) => target.nodeId),
    );
    const subgraphTargetsById = new Map<string, Set<number>>();
    for (const target of targetNodes) {
      if (target.subgraphId == null) continue;
      const targetSet = subgraphTargetsById.get(target.subgraphId) ?? new Set<number>();
      targetSet.add(target.nodeId);
      subgraphTargetsById.set(target.subgraphId, targetSet);
    }
    const nextRootNodes = (workflow.nodes ?? []).map((node) =>
      rootTargetIds.has(node.id) ? { ...node, mode } : node,
    );
    const rootChanged = nextRootNodes.some(
      (node, index) => node !== (workflow.nodes ?? [])[index],
    );

    const subgraphs = workflow.definitions?.subgraphs ?? [];
    const nextSubgraphs = subgraphs.map((sg) => {
      const targetIds = subgraphTargetsById.get(sg.id);
      if (!targetIds || targetIds.size === 0) return sg;
      const nextNodes = (sg.nodes ?? []).map((node) =>
        targetIds.has(node.id) ? { ...node, mode } : node,
      );
      const changed = nextNodes.some((n, i) => n !== (sg.nodes ?? [])[i]);
      return changed ? { ...sg, nodes: nextNodes } : sg;
    });
    const subgraphsChanged = nextSubgraphs.some((sg, i) => sg !== subgraphs[i]);
    if (!rootChanged && !subgraphsChanged) return null;
    return {
      ...workflow,
      ...(rootChanged ? { nodes: nextRootNodes } : {}),
      ...(subgraphsChanged
        ? {
            definitions: {
              ...(workflow.definitions ?? {}),
              subgraphs: nextSubgraphs,
            },
          }
        : {}),
    };
  }
  if (resolved.type !== "subgraph") return null;
  const targetNodes = collectBypassSubgraphTargetNodes(
    workflow,
    resolved.subgraphId,
  );
  if (targetNodes.length === 0) return null;
  const targetIdsBySubgraph = new Map<string, Set<number>>();
  for (const target of targetNodes) {
    if (!target.subgraphId) continue;
    const targetSet = targetIdsBySubgraph.get(target.subgraphId) ?? new Set<number>();
    targetSet.add(target.nodeId);
    targetIdsBySubgraph.set(target.subgraphId, targetSet);
  }
  // In canonical model, subgraph inner nodes are in definitions.subgraphs[i].nodes
  const subgraphs = workflow.definitions?.subgraphs ?? [];
  const nextSubgraphs = subgraphs.map((sg) => {
    const targetIds = targetIdsBySubgraph.get(sg.id);
    if (!targetIds || targetIds.size === 0) return sg;
    const nextNodes = (sg.nodes ?? []).map((node) =>
      targetIds.has(node.id) ? { ...node, mode } : node
    );
    const changed = nextNodes.some((n, i) => n !== (sg.nodes ?? [])[i]);
    return changed ? { ...sg, nodes: nextNodes } : sg;
  });
  const subgraphsChanged = nextSubgraphs.some((sg, i) => sg !== subgraphs[i]);
  if (!subgraphsChanged) return null;
  // Also bypass/unbypass the placeholder node in workflow.nodes
  const nextNodes = workflow.nodes.map((node) =>
    node.type === resolved.subgraphId ? { ...node, mode } : node
  );
  const nodesChanged = nextNodes.some((n, i) => n !== workflow.nodes[i]);

  return {
    ...workflow,
    ...(nodesChanged ? { nodes: nextNodes } : {}),
    definitions: {
      ...(workflow.definitions ?? {}),
      subgraphs: nextSubgraphs,
    },
  };
}

/**
 * Node / container / visibility control actions for the useWorkflow store:
 * widget and title updates, bypassing, hidden/collapsed toggling,
 * connection highlighting, node reveal, and container deletion/renaming.
 * Extracted verbatim from the useWorkflow store body (mirrors
 * `./metadataNormalization`); the bodies are unchanged, only the scope moves.
 */
export function createNodeControlActions(rawSet: WorkflowSet, get: WorkflowGet) {
  const set = withBranchConnectionEdits(rawSet);

      const setConnectionHighlightMode: WorkflowState["setConnectionHighlightMode"] =
        (itemKey, mode) => {
          set((state) => {
            const canonicalHierarchicalKey =
              state.itemKeyByPointer[itemKey] ?? itemKey;
            if (mode === "off") {
              const nextModes = { ...state.connectionHighlightModes };
              delete nextModes[canonicalHierarchicalKey];
              return { connectionHighlightModes: nextModes };
            }
            return {
              connectionHighlightModes: { [canonicalHierarchicalKey]: mode },
            };
          });
        };
      const setItemHidden: WorkflowState["setItemHidden"] = (
        itemKey,
        hidden,
      ) => {
        if (!itemKey) return;
        set((state) => {
          const canonicalHierarchicalKey =
            state.itemKeyByPointer[itemKey] ?? itemKey;
          const pointerKey = state.pointerByHierarchicalKey[canonicalHierarchicalKey];
          const next = { ...state.hiddenItems };
          if (hidden) {
            next[canonicalHierarchicalKey] = true;
          } else {
            delete next[itemKey];
            delete next[canonicalHierarchicalKey];
            if (pointerKey) delete next[pointerKey];
          }
          return { hiddenItems: next };
        });
      };
      const revealNodeWithParents: WorkflowState["revealNodeWithParents"] = (
        itemKey,
      ) => {
        const { workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;
        const identity = resolveNodeIdentityFromHierarchicalKey(
          workflow,
          itemKey,
          pointerByHierarchicalKey,
        );
        if (!identity) return;

        const subgraphs = workflow.definitions?.subgraphs ?? [];
        const targetSubgraphId = identity.subgraphId ?? null;

        // Under the canonical model, root nodes are in workflow.nodes and inner nodes in sg.nodes.
        const subgraphById = new Map(subgraphs.map((sg) => [sg.id, sg]));
        const scopedNodes = targetSubgraphId
          ? (subgraphById.get(targetSubgraphId)?.nodes ?? [])
          : workflow.nodes;
        const node = scopedNodes.find((entry) => entry.id === identity.nodeId);
        if (!node) return;

        const parentMap = buildSubgraphParentMap(subgraphs);
        const rootNodes = workflow.nodes;
        const collectParentIds = () => {
          const parents = new Set<number>();
          const stack = [node.id];
          if (targetSubgraphId !== null) {
            const subgraph = subgraphById.get(targetSubgraphId);
            const incoming = new Map<number, number[]>();
            subgraph?.links?.forEach((link) => {
              const list = incoming.get(link.target_id) ?? [];
              list.push(link.origin_id);
              incoming.set(link.target_id, list);
            });
            while (stack.length > 0) {
              const current = stack.pop();
              if (current === undefined) continue;
              const parentList = incoming.get(current) ?? [];
              parentList.forEach((parentId) => {
                if (parents.has(parentId)) return;
                parents.add(parentId);
                stack.push(parentId);
              });
            }
            return parents;
          }
          while (stack.length > 0) {
            const current = stack.pop();
            if (current === undefined) continue;
            const currentNode = workflow.nodes.find(
              (entry) => entry.id === current,
            );
            if (!currentNode) continue;
            currentNode.inputs?.forEach((input, index) => {
              if (input.link === null) return;
              const connected = findConnectedNode(workflow, current, index);
              if (!connected) return;
              const parentId = connected.node.id;
              if (parents.has(parentId)) return;
              parents.add(parentId);
              stack.push(parentId);
            });
          }
          return parents;
        };
        const parentIds = collectParentIds();
        const parentSubgraphId = targetSubgraphId;

        set((state) => {
          const nextHiddenItems = { ...state.hiddenItems };
          for (const itemKey of collectNodeHierarchicalKeys(
            workflow,
            state.itemKeyByPointer,
            identity.nodeId,
            targetSubgraphId,
          )) {
            delete nextHiddenItems[itemKey];
          }
          parentIds.forEach((parentId) => {
            for (const itemKey of collectNodeHierarchicalKeys(
              workflow,
              state.itemKeyByPointer,
              parentId,
              parentSubgraphId,
            )) {
              delete nextHiddenItems[itemKey];
            }
          });
          const nextCollapsedItems = { ...state.collapsedItems };

          const revealGroup = (
            groupId: number | null | undefined,
            subgraphId: string | null = null,
          ) => {
            if (groupId === null || groupId === undefined) return;
            for (const key of collectGroupHierarchicalKeys(
              state.mobileLayout,
              groupId,
              subgraphId,
            )) {
              delete nextHiddenItems[key];
              delete nextCollapsedItems[key];
            }
          };

          // Reveal the WHOLE chain of groups a node sits in — its innermost group
          // plus every ancestor group it's nested under — so a node buried in a
          // folded group within a folded group is fully exposed, not just one level.
          const layoutMembership = collectScopedMembership(state.mobileLayout);
          const revealGroupChainForNode = (
            nodeId: number,
            subgraphId: string | null,
          ) => {
            const startKey = layoutMembership.get(scopedNodeKey(nodeId, subgraphId))?.groupKey;
            const seen = new Set<string>();
            let currentKey: string | null | undefined = startKey;
            while (currentKey && !seen.has(currentKey)) {
              seen.add(currentKey);
              const parsed = parseLocationPointer(currentKey);
              if (parsed?.type === "group") {
                revealGroup(parsed.groupId, parsed.subgraphId);
              }
              const parent = state.mobileLayout.groupParents?.[currentKey];
              currentKey = parent?.scope === "group" ? parent.groupKey : null;
            }
          };

          const expandSubgraph = (subgraphId: string | null | undefined) => {
            if (!subgraphId) return;
            const key = findSubgraphHierarchicalKey(workflow, subgraphId);
            if (!key) return;
            delete nextCollapsedItems[key];
            delete nextHiddenItems[key];
          };

          if (targetSubgraphId === null) {
            // Root-scope node: reveal its full group chain and those of its parents.
            revealGroupChainForNode(node.id, null);
            parentIds.forEach((parentId) => {
              revealGroupChainForNode(parentId, null);
            });
          } else {
            // Inner subgraph node: expand the subgraph section, reveal its group,
            // and also reveal the root group containing the placeholder node for this subgraph.
            expandSubgraph(targetSubgraphId);
            const subgraph = subgraphById.get(targetSubgraphId);
            if (subgraph) {
              revealGroupChainForNode(node.id, targetSubgraphId);
            }

            // Under the canonical model: find the placeholder node in root scope
            // to reveal its parent group chain.
            const placeholderNode = rootNodes.find((n) => n.type === targetSubgraphId);
            if (placeholderNode) {
              revealGroupChainForNode(placeholderNode.id, null);
            }

            if (subgraph) {
              parentIds.forEach((parentId) => {
                revealGroupChainForNode(parentId, targetSubgraphId);
              });
            }

            const stack = [targetSubgraphId];
            const visited = new Set<string>();
            while (stack.length > 0) {
              const current = stack.pop();
              if (!current || visited.has(current)) continue;
              visited.add(current);
              const parents = parentMap.get(current) ?? [];
              for (const parent of parents) {
                expandSubgraph(parent.parentId);
                const parentDef = subgraphById.get(parent.parentId);
                if (parentDef) {
                  revealGroupChainForNode(parent.nodeId, parent.parentId);
                }
                if (!visited.has(parent.parentId)) {
                  stack.push(parent.parentId);
                }
              }
            }
          }

          return {
            hiddenItems: nextHiddenItems,
            collapsedItems: nextCollapsedItems,
          };
        });
      };
      const updateNodeWidget: WorkflowState["updateNodeWidget"] = (
        itemKey,
        widgetIndex,
        value,
        widgetName,
      ) => {
        const { workflow, nodeTypes } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node || (nodeTypes && widgetOrderPending(workflow, nodeTypes, node, itemKey))) return;

        if (lockedGroupIndices(node, workflow, nodeTypes)?.has(widgetIndex)) return;

        // Resolve nested DynamicCombo children by their fully-qualified name.
        // Bare-name lookup is intentionally limited to top-level inputs so two
        // active branches can safely reuse a child name.
        const typeDef = nodeTypes?.[node.type];
        const activeInputs = typeDef ? getActiveNodeInputDefinitions(typeDef, node) : [];
        const activeInput = activeInputs.find(
          (definition) => definition.qualifiedName === widgetName,
        ) ?? activeInputs.find(
          (definition) => definition.widgetIndex === widgetIndex,
        );
        const inputDef = activeInput?.inputDef ?? (widgetName && typeDef
          ? typeDef.input?.required?.[widgetName] ?? typeDef.input?.optional?.[widgetName]
          : undefined);
        const resolvedInputName = activeInput?.qualifiedName ?? widgetName;
        const rebuilt = (inputDef && typeDef && resolvedInputName
          ? rebuildDynamicComboNode(
              node,
              typeDef,
              resolvedInputName,
              inputDef,
              widgetIndex,
              value,
            )
          : null) ?? (typeDef && resolvedInputName
          ? resizeKjDynamicInputs(
              updateNodeWidgetValues(node, widgetIndex, value, widgetName, { workflow, nodeTypes }),
              typeDef,
              resolvedInputName,
              value,
            )
          : null);

        let nextLinks: Array<WorkflowLink | WorkflowSubgraphLink> = scope.links;
        let nextNodes: WorkflowNode[];
        if (rebuilt) {
          const removedLinkIds = new Set(rebuilt.removedLinkIds);
          const newSlotByLinkId = new Map<number, number>();
          rebuilt.node.inputs.forEach((input, index) => {
            if (input.link != null) newSlotByLinkId.set(input.link, index);
          });
          nextLinks = scope.links
            .filter((link) => !removedLinkIds.has(getLinkId(link)))
            .map((link) => {
              if (getLinkTargetId(link) !== node.id) return link;
              const targetSlot = newSlotByLinkId.get(getLinkId(link));
              if (targetSlot === undefined || targetSlot === getLinkTargetSlot(link)) return link;
              if (Array.isArray(link)) {
                const nextLink: WorkflowLink = [...link];
                nextLink[4] = targetSlot;
                return nextLink;
              }
              return { ...link, target_slot: targetSlot };
            });
          nextNodes = scope.nodes.map((candidate) => {
            let nextNode = candidate.id === node.id ? rebuilt.node : candidate;
            if (removedLinkIds.size > 0) {
              const outputs = (nextNode.outputs ?? []).map((output) => {
                const links = output.links?.filter((linkId) => !removedLinkIds.has(linkId)) ?? null;
                return links === output.links
                  ? output
                  : { ...output, links: links && links.length > 0 ? links : null };
              });
              nextNode = { ...nextNode, outputs };
            }
            return nextNode;
          });
        } else {
          nextNodes = scope.nodes.map((candidate) =>
            candidate.id === node.id
              ? updateNodeWidgetValues(candidate, widgetIndex, value, widgetName, { workflow, nodeTypes })
              : candidate,
          );
        }
        let nextWorkflow = scope.applyPatch(workflow, {
          nodes: nextNodes,
          ...(rebuilt
            ? {
                links: scope.subgraphId == null
                  ? (nextLinks as WorkflowLink[])
                  : (nextLinks as WorkflowSubgraphLink[]),
              }
            : {}),
        });
        if (rebuilt && scope.subgraphId == null) {
          // Workflow-level widget-index maps (Lora Manager metadata) recorded
          // the pre-rebuild slot layout; a stale entry would override the
          // schema walk and shift every submitted value. Node ids are only
          // unambiguous at root scope, so inner rebuilds leave the maps alone.
          nextWorkflow = stripNodeWidgetIndexMap(nextWorkflow, node.id);
        }
        // Stock's value-widget callback runs PrimitiveNode.applyToGraph.
        if (widgetIndex === 0) nextWorkflow = applyPrimitiveToGraph(nextWorkflow, scope.subgraphId, node.id, nodeTypes);
        nextWorkflow = resetChangedModels(workflow, nextWorkflow, get().originalWorkflow);
        set({ workflow: followRgthreeModeChanges(workflow, nextWorkflow) });
        useWorkflowErrorsStore.getState().clearNodeError(node.id, node.itemKey);
        if (rebuilt && typeDef && scope.subgraphId == null) {
          // A branch switch renumbers the slots after the combo, so any pin on
          // this node must follow its input to the new index — or disappear
          // with the retired branch. Without this, the by-index pin would
          // silently edit whichever widget now occupies the old slot.
          const rebuiltDefinitions = getActiveNodeInputDefinitions(typeDef, rebuilt.node);
          usePinnedWidgetStore.getState().reconcilePinsForNode(
            node.id,
            get().currentWorkflowKey,
            (pin) => {
              const target = pin.inputName ?? pin.widgetName;
              const definition = rebuiltDefinitions.find(
                (candidate) => candidate.qualifiedName === target || candidate.name === target,
              );
              return definition?.widgetIndex ?? null;
            },
          );
        }
      };
      const renameSetGetNode: WorkflowState["renameSetGetNode"] = (itemKey, newName) => {
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const target = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!target) return;
        const oldName = getSetGetName(target);
        const trimmed = newName.trim();
        if (!trimmed || trimmed === oldName) return;
        // Renaming a SetNode also renames every GetNode in this scope that was
        // reading the old name, so the name-matched link isn't broken.
        const syncGets = isSetNode(target) && Boolean(oldName);
        const nextNodes = scope.nodes.map((n) => {
          if (n.id === target.id) return updateNodeWidgetValues(n, 0, trimmed, "value");
          if (syncGets && isGetNode(n) && relayFamiliesMatch(target, n) && getSetGetName(n) === oldName) {
            return updateNodeWidgetValues(n, 0, trimmed, "value");
          }
          return n;
        });
        set({ workflow: scope.applyPatch(workflow, { nodes: nextNodes }) });
      };
      const updateNodeWidgets: WorkflowState["updateNodeWidgets"] = (
        itemKey,
        updates,
      ) => {
        const { workflow, nodeTypes } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node || (nodeTypes && widgetOrderPending(workflow, nodeTypes, node, itemKey))) return;
        const locked = lockedGroupIndices(node, workflow, nodeTypes);
        if (locked?.size) {
          updates = Object.fromEntries(Object.entries(updates).filter(([index]) => !locked.has(Number(index))));
          if (!Object.keys(updates).length) return;
        }
        const nextNodes = scope.nodes.map((n) =>
          n.id === node.id ? updateNodeWidgetsValues(n, updates) : n,
        );
        const patched = scope.applyPatch(workflow, { nodes: nextNodes });
        const nextWorkflow = 0 in updates
          ? applyPrimitiveToGraph(patched, scope.subgraphId, node.id, get().nodeTypes)
          : patched;
        set({ workflow: followRgthreeModeChanges(workflow, resetChangedModels(workflow, nextWorkflow, get().originalWorkflow)) });
        useWorkflowErrorsStore.getState().clearNodeError(node.id, node.itemKey);
      };
      // One undo step for a node control's edit: its widget values plus the
      // node.properties it removes or writes.
      const applyNodeEdit: WorkflowState["applyNodeEdit"] = (
        itemKey,
        widgetUpdates,
        removeProperties = [],
        setProperties = {},
        serializedWidgets,
      ) => {
        if (!serializedWidgets && Object.keys(widgetUpdates).length === 0 && removeProperties.length === 0 && Object.keys(setProperties).length === 0) return;
        const { workflow, nodeTypes } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node || (nodeTypes && widgetOrderPending(workflow, nodeTypes, node, itemKey))) return;
        const nextNodes = scope.nodes.map((n) => {
          if (n.id !== node.id) return n;
          const updated = serializedWidgets ? { ...n, widgets_values: serializedWidgets } : updateNodeWidgetsValues(n, widgetUpdates);
          if (!removeProperties.some((key) => key in (n.properties ?? {})) && Object.keys(setProperties).length === 0) return updated;
          const properties = { ...(n.properties ?? {}), ...setProperties };
          for (const key of removeProperties) delete properties[key];
          return { ...updated, properties };
        });
        const patch = { nodes: nextNodes };
        const nextWorkflow = resetChangedModels(workflow, scope.applyPatch(workflow, patch), get().originalWorkflow);
        set({ workflow: followRgthreeModeChanges(workflow, nextWorkflow) });
        useWorkflowErrorsStore.getState().clearNodeError(node.id, node.itemKey);
      };
      /**
       * Slot changes a desktop extension made through its panel (addInput,
       * removeOutput, ...): the node's new slot lists, with links carried to
       * the slots' new indices and dropped with removed slots.
       */
      const editNodeSlots: WorkflowState["editNodeSlots"] = (itemKey, inputs, outputs, disconnect = []) => {
        if (!inputs && !outputs && !disconnect.length) return;
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node) return;
        set({ workflow: applyNodeSlotEdit(workflow, scope, node.id, inputs, outputs, disconnect) });
      };
      /**
       * Stock's Replace on a swap group: every node of a missing type swapped
       * for the server's registered replacement. Returns how many were
       * replaced and how many could not be.
       */
      const replaceMissingNodeType: WorkflowState["replaceMissingNodeType"] = (oldType, replacement) => {
        const { workflow, nodeTypes } = get();
        if (!workflow || !nodeTypes) return { replaced: 0, failed: 0 };
        const result = replaceNodesOfType(workflow, oldType, replacement, nodeTypes);
        // A desktop extension builds a replacement as it builds a node the app added.
        for (const { node, subgraphId } of result.added) noteNodeAdded(makeLocationPointer({ type: 'node', nodeId: node.id, subgraphId }), node);
        if (result.replaced) set({ workflow: result.workflow });
        return { replaced: result.replaced, failed: result.failed };
      };
      /**
       * Rewrite a Power Puter's output list.
       *
       * Unlike every other widget edit, this one changes the node's shape: the
       * outputs widget IS the node's output slots, so the widget value, the
       * `outputs` array and the link table all have to move together. Upstream
       * does the same three things in `setOutputs()` plus its chip menu
       * (`disconnectOutput` before `removeOutput`); leaving a link behind that
       * points at a slot index which no longer exists corrupts the graph.
       *
       * Retyping a slot deliberately keeps its links -- upstream only warns
       * ("you should check for compatibility") rather than disconnecting,
       * because `*` -> concrete and concrete -> `*` are both legitimate.
       */
      const setPowerPuterOutputs: WorkflowState["setPowerPuterOutputs"] = (
        itemKey,
        widgetIndex,
        outputs,
      ) => {
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node) return;
        if (outputs.length === 0) return;

        const nextOutputs = buildPowerPuterOutputSlots(node.outputs ?? [], outputs);

        // Links carried by slots that no longer exist must go, along with the
        // `link` pointer on whatever input was consuming them.
        const droppedLinkIds = new Set<number>();
        (node.outputs ?? []).slice(outputs.length).forEach((output) => {
          output.links?.forEach((linkId) => droppedLinkIds.add(linkId));
        });

        const nextLinks = droppedLinkIds.size === 0
          ? scope.links
          : scope.links.filter((link) => !droppedLinkIds.has(getLinkId(link)));

        const nextNodes = scope.nodes.map((n) => {
          if (n.id === node.id) {
            return updateNodeWidgetValues(
              { ...n, outputs: nextOutputs },
              widgetIndex,
              toPowerPuterOutputsValue(outputs),
              'outputs',
            );
          }
          if (droppedLinkIds.size === 0) return n;
          const hasDroppedInput = n.inputs?.some(
            (input) => input.link != null && droppedLinkIds.has(input.link),
          );
          if (!hasDroppedInput) return n;
          return {
            ...n,
            inputs: n.inputs.map((input) =>
              input.link != null && droppedLinkIds.has(input.link)
                ? { ...input, link: null }
                : input,
            ),
          };
        });

        set({
          workflow: scope.applyPatch(workflow, {
            nodes: nextNodes,
            links: nextLinks as typeof scope.links,
          }),
        });
        useWorkflowErrorsStore.getState().clearNodeError(node.id, node.itemKey);
      };
      const updateSubgraphInnerNodeWidget: WorkflowState["updateSubgraphInnerNodeWidget"] = (
        subgraphId,
        innerNodeId,
        innerWidgetIndex,
        value,
        widgetName,
      ) => {
        updateNodeWidget(
          makeLocationPointer({ type: 'node', nodeId: innerNodeId, subgraphId }),
          innerWidgetIndex,
          value,
          widgetName,
        );
      };
      const updateNodeProperties: WorkflowState["updateNodeProperties"] = (
        itemKey,
        properties,
      ) => {
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node) return;
        const nextNodes = scope.nodes.map((n) => {
          if (n.id !== node.id) return n;
          return {
            ...n,
            properties: {
              ...(n.properties ?? {}),
              ...properties,
            },
          };
        });
        const nextWorkflow = scope.applyPatch(workflow, { nodes: nextNodes });
        set({ workflow: nextWorkflow });
      };
      const updateNodeTitle: WorkflowState["updateNodeTitle"] = (
        itemKey,
        title,
      ) => {
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node) return;
        const normalized = title?.trim() ?? "";
        const nextNodes = scope.nodes.map((n) => {
          if (n.id !== node.id) return n;
          const nextProps = { ...(n.properties ?? {}) } as Record<
            string,
            unknown
          >;
          const nextNode = {
            ...n,
            properties: nextProps,
          } as WorkflowNode & { title?: string };
          // node.title is the canonical label. Older builds also mirrored it into
          // properties.title, which nothing reads and which leaked into the bottom
          // "Note" display — scrub that key and keep the label only on node.title.
          delete nextProps.title;
          if (normalized) {
            nextNode.title = normalized;
          } else {
            delete nextNode.title;
          }
          return nextNode as WorkflowNode;
        });
        const nextWorkflow = scope.applyPatch(workflow, { nodes: nextNodes });
        set({ workflow: nextWorkflow });
      };
      const convertImageOutputNode: WorkflowState["convertImageOutputNode"] = (
        itemKey,
        target,
      ) => {
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node) return;
        if (node.type !== 'PreviewImage' && node.type !== 'SaveImage') return;
        if (node.type === target) return;
        const nextNodes = scope.nodes.map((n) => {
          if (n.id !== node.id) return n;
          const next: WorkflowNode = {
            ...n,
            type: target,
            properties: { ...(n.properties ?? {}) },
          };
          // Keep %NodeName.widget% text-replacement tokens working: the S&R
          // name follows the type change when it was the default (a custom
          // S&R name is the user's own token — leave it alone).
          if (next.properties["Node name for S&R"] === n.type) {
            next.properties["Node name for S&R"] = target;
          }
          if (target === 'SaveImage') {
            // SaveImage has a single string widget (filename_prefix). Restore
            // a prefix stashed by an earlier convert-to-Preview, else default
            // to "ComfyUI" — matches the built-in node's default.
            const stashed = next.properties["mobile.filenamePrefix"];
            next.widgets_values = [
              typeof stashed === 'string' && stashed ? stashed : 'ComfyUI',
            ];
            delete next.properties["mobile.filenamePrefix"];
          } else {
            // PreviewImage takes no widgets; drop the filename_prefix so the
            // queued prompt doesn't carry stray values the node won't accept,
            // but stash a custom prefix so converting back doesn't lose it.
            const prefix = Array.isArray(n.widgets_values) ? n.widgets_values[0] : undefined;
            if (typeof prefix === 'string' && prefix && prefix !== 'ComfyUI') {
              next.properties["mobile.filenamePrefix"] = prefix;
            }
            delete next.widgets_values;
          }
          return next;
        });
        const nextWorkflow = scope.applyPatch(workflow, { nodes: nextNodes });
        set({ workflow: nextWorkflow });
      };
      const toggleBypass: WorkflowState["toggleBypass"] = (itemKey) => {
        const { workflow } = get();
        if (!workflow) return;
        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const node = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!node) return;
        const currentMode = node.mode || 0;
        const newMode = currentMode === 4 ? 0 : 4;
        const nextNodes = scope.nodes.map((n) => {
          if (n.id !== node.id) return n;
          return { ...n, mode: newMode };
        });
        const nextWorkflow = scope.applyPatch(workflow, { nodes: nextNodes });
        set({ workflow: followRgthreeModeChanges(workflow, nextWorkflow) });

        // A bypassed node is excluded from the queued prompt, so it can never be
        // the cause of a real error — clear any stale validation error it carries
        // (e.g. a load-time "missing image option") so it doesn't keep flagging.
        // Validation re-runs on load / queue, so un-bypassing resurfaces it if the
        // value is still invalid.
        if (newMode === 4) {
          const errorsStore = useWorkflowErrorsStore.getState();
          const bypassErrors =
            (node.itemKey ? errorsStore.nodeErrorsByItemKey[node.itemKey] : undefined)
            ?? errorsStore.nodeErrors[String(node.id)];
          if (bypassErrors?.length) {
            errorsStore.clearNodeError(node.id, node.itemKey);
            const remaining = Object.values(
              useWorkflowErrorsStore.getState().nodeErrors,
            ).flat();
            if (remaining.length === 0) {
              errorsStore.setError(null);
            } else if (remaining.every((e) => e.type === "workflow_load")) {
              errorsStore.setError(
                remaining.length === 1
                  ? t("Workflow load error: {count} input references missing options.", { count: remaining.length })
                  : t("Workflow load error: {count} inputs reference missing options.", { count: remaining.length }),
                "workflow-load",
              );
            }
          }
        }
      };
      /** The key a card's body is built under (utils/cardBodies), for a jump aimed at it. */
      const bodyKeyOf = (itemKey: string) =>
        cardBodyKey(get().workflowLoadedAt, get().itemKeyByPointer[itemKey] ?? itemKey);
      const scrollToNode: WorkflowState["scrollToNode"] = (
        itemKey,
        label,
        flashConnectionDomId,
      ) => {
        const { hiddenItems, workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;
        const identity = resolveNodeIdentityFromHierarchicalKey(
          workflow,
          itemKey,
          pointerByHierarchicalKey,
        );
        if (!identity) return;
        const nodeId = identity.nodeId;
        const isNodeHidden = Boolean(hiddenItems[itemKey]);
        if (isNodeHidden) {
          get().setItemHidden(itemKey, false);
        }
        if (document.body.dataset.textareaFocus === "true") {
          return;
        }
        // Travel to the item's own scope. Like revealing ancestors, this is not
        // a choice a caller should have to make: scrolling to something in a
        // subgraph you are not standing in is the same request, and the callers
        // that did not do it simply scrolled to a card that was never going to
        // render. Skipped when already in that scope, so an instance of a
        // shared type is never swapped for a different one.
        const currentTop = get().scopeStack[get().scopeStack.length - 1];
        const currentScopeId = currentTop?.type === "subgraph" ? currentTop.id : null;
        const targetScopeId = identity.subgraphId ?? null;
        if (currentScopeId !== targetScopeId) {
          const trail = findScopeTrailForSubgraph(workflow, targetScopeId);
          // `attemptScroll` below already retries until the card exists, so the
          // re-render this triggers needs no wait of its own.
          if (trail) set({ scopeStack: trail });
        }
        // Ancestors are revealed here rather than by each caller. There is no
        // case for scrolling to something still buried inside a collapsed group
        // — it is the same request either way — and leaving it to the callers
        // meant the ones that forgot (a connection made in the connection
        // editor, a node added from the add modal, an image assigned from the
        // picker) scrolled to a card that never appeared.
        get().revealNodeWithParents(itemKey);
        get().setItemCollapsed(itemKey, false);
        // A connection button about to be flashed on this card has to be drawn:
        // unfold its section, and if it sits among the rows folded into "N more
        // connections", reveal that one row. Both are store updates made here,
        // before the first measurement, so the settle wait below aligns to the
        // card with the row already in it rather than one that grows after.
        const flashSlot = flashConnectionDomId
          ? parseConnectionButtonDomId(flashConnectionDomId)
          : null;
        if (flashSlot && flashSlot.nodeId === nodeId) {
          useConnectionSectionFoldsStore.getState().expand(itemKey);
          useConnectionOverflowStore
            .getState()
            .reveal(itemKey, flashSlot.direction, flashSlot.slotIndex);
        }
        const highlight = () => {
          const nodeEl =
            document.getElementById(`node-card-${nodeId}`) ??
            document.getElementById(`node-${nodeId}`);
          if (!nodeEl) return;
          document
            .querySelectorAll(".highlight-pulse")
            .forEach((el) => el.classList.remove("highlight-pulse", "highlight-hold"));
          // A connection jump lights the card's outline and the button's
          // ring as one arrival: they start in the same instant and are
          // released together — after five seconds, on any tap, or once the
          // button scrolls away. A plain jump to a node keeps the short pulse.
          const connectionEl = flashConnectionDomId
            ? document.getElementById(flashConnectionDomId)
            : null;
          if (connectionEl) {
            holdConnectionHighlight(connectionEl, [
              { element: nodeEl, classNames: ["highlight-pulse", "highlight-hold"] },
            ]);
          } else {
            nodeEl.classList.add("highlight-pulse");
            setTimeout(() => nodeEl.classList.remove("highlight-pulse"), 1200);
          }
          if ("vibrate" in navigator) navigator.vibrate(10);
          // Lets whoever sent us here (the bookmark bar) flash its own
          // control in the same instant, instead of on the click that
          // started a scroll which only lands a few hundred ms later.
          window.dispatchEvent(
            new CustomEvent("workflow-node-highlighted", {
              detail: { nodeId, itemKey },
            }),
          );

          if (label) {
            window.dispatchEvent(
              new CustomEvent("node-show-label", {
                detail: { nodeId, label },
              }),
            );
          }
        };

        // The shared jump waits for the card to be drawn (the scope switch and
        // the ancestors opening above land on later renders), aligns its scroll
        // anchor once the list holds still, and re-measures and corrects as the
        // destination's sections unfold and the cards on the way are laid out.
        scrollToJumpTarget({
          bodyKey: bodyKeyOf(itemKey),
          resolve: () => {
            const anchor =
              document.getElementById(`node-anchor-${nodeId}`) ??
              document.getElementById(`node-${nodeId}`);
            const nodeEl =
              document.getElementById(`node-card-${nodeId}`) ??
              document.getElementById(`node-${nodeId}`);
            if (anchor && nodeEl && nodeEl.getBoundingClientRect().height > 0) {
              return { element: anchor, exact: true };
            }
            // Drawn but not laid out: a card skipping layout away from the
            // viewport, or one inside a group still opening. Its slot has a
            // size even then, so head for that while the card catches up.
            const slot = document.querySelector(`[data-reposition-item="node-${nodeId}"]`);
            if (slot && slot.getBoundingClientRect().height > 0) {
              return { element: slot, exact: false };
            }
            return null;
          },
          onArrive: highlight,
        });
      };

      /**
       * Go to anything in the workflow.
       *
       * The whole sequence lives here — travel to the target's scope, reveal it
       * and its ancestors, wait for it to render, scroll, flash — so a jump
       * behaves the same wherever it was started from. Callers used to supply
       * their own halves of this and disagreed on every one of them: five
       * different waits, three different flashes, and scope travel in two of
       * the seven places that needed it.
       *
       * Every kind scrolls through the same jump (utils/jumpScroll), which
       * waits for the target to be drawn and corrects as the list settles. A
       * node card is handed to `scrollToNode`, which aligns the card's scroll
       * anchor; the other kinds have no anchor and align their own element.
       */
      const jumpToWorkflowItem: WorkflowState["jumpToWorkflowItem"] = (
        target,
        options,
      ) => {
        if (target.kind === "node") {
          get().scrollToNode(target.itemKey, options?.label, options?.alsoFlashDomId);
          return;
        }
        if (target.kind === "boundarySlot") {
          // Lives in the scope already on screen, by construction: it is part of
          // that subgraph's own connections section.
          revealJumpTarget({ kind: "connection", domId: target.domId });
          return;
        }

        if (target.kind === "widget") {
          // The card has to be reached before its row can be: travel to the
          // scope, reveal the ancestors, un-collapse the card, and open its
          // parameters section — a row inside a folded section is not rendered
          // at all, so without that there would be nothing to find.
          const widgetState = get();
          const widgetWorkflow = widgetState.workflow;
          if (!widgetWorkflow) return;
          const widgetIdentity = resolveNodeIdentityFromHierarchicalKey(
            widgetWorkflow,
            target.itemKey,
            widgetState.pointerByHierarchicalKey,
          );
          const currentWidgetFrame = get().scopeStack[get().scopeStack.length - 1];
          const currentWidgetScopeId =
            currentWidgetFrame?.type === "subgraph" ? currentWidgetFrame.id : null;
          const targetWidgetScopeId = widgetIdentity?.subgraphId ?? null;
          if (widgetIdentity && currentWidgetScopeId !== targetWidgetScopeId) {
            const trail = findScopeTrailForSubgraph(widgetWorkflow, targetWidgetScopeId);
            if (trail) set({ scopeStack: trail });
          }
          get().revealNodeWithParents(target.itemKey);
          get().setItemHidden(target.itemKey, false);
          get().setItemCollapsed(target.itemKey, false);
          useParameterSectionFoldsStore.getState().expand(target.itemKey);
          revealJumpTarget(
            { kind: "widgetRow", domId: target.domId },
            options?.align,
            // When the row is never drawn — a widget promoted to a subgraph
            // boundary lives on the placeholder, and the specialised control
            // rows (seed pairs, grouped stacks) carry no row id — the card is
            // the honest landing.
            { standIn: { kind: "node", nodeId: target.nodeId }, bodyKey: bodyKeyOf(target.itemKey) },
          );
          return;
        }

        const { workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;

        if (target.kind === "group") {
          // A group has no `revealNodeWithParents` of its own, so its ancestors
          // are opened here: a group nested in a collapsed group renders
          // nothing to scroll to, and retrying would never find it.
          const { mobileLayout, itemKeyByPointer } = get();
          const scopeId = groupKeyScopeId(target.groupKey);
          const currentFrame = get().scopeStack[get().scopeStack.length - 1];
          const currentId = currentFrame?.type === "subgraph" ? currentFrame.id : null;
          if (currentId !== scopeId) {
            const trail = findScopeTrailForSubgraph(workflow, scopeId);
            if (trail) set({ scopeStack: trail });
          }
          let ancestor: string | null = target.groupKey;
          const seen = new Set<string>();
          while (ancestor && !seen.has(ancestor)) {
            seen.add(ancestor);
            const key = itemKeyByPointer[ancestor] ?? ancestor;
            get().setItemHidden(key, false);
            get().setItemCollapsed(key, false);
            const parent: GroupParentRef | undefined =
              mobileLayout.groupParents?.[ancestor];
            ancestor = parent?.scope === "group" ? parent.groupKey : null;
          }
          revealJumpTarget({ kind: "group", groupKey: target.groupKey }, options?.align);
          return;
        }

        const identity = resolveNodeIdentityFromHierarchicalKey(
          workflow,
          target.itemKey,
          pointerByHierarchicalKey,
        );
        if (!identity) return;
        const currentTop = get().scopeStack[get().scopeStack.length - 1];
        const currentScopeId = currentTop?.type === "subgraph" ? currentTop.id : null;
        if (currentScopeId !== (identity.subgraphId ?? null)) {
          const trail = findScopeTrailForSubgraph(workflow, identity.subgraphId ?? null);
          if (trail) set({ scopeStack: trail });
        }
        get().revealNodeWithParents(target.itemKey);
        get().setItemHidden(target.itemKey, false);
        get().setItemCollapsed(target.itemKey, false);
        revealJumpTarget({ kind: "container", nodeId: identity.nodeId }, options?.align, { bodyKey: bodyKeyOf(target.itemKey) });
        if (options?.alsoFlashDomId) {
          const extra = document.getElementById(options.alsoFlashDomId);
          if (extra) flashJumpTarget(extra);
        }
      };

      const showAllHiddenNodes: WorkflowState["showAllHiddenNodes"] = () => {
        set({ hiddenItems: {} });
      };
      const setItemCollapsed: WorkflowState["setItemCollapsed"] = (
        itemKey,
        collapsed,
      ) => {
        set((state) => {
          const canonicalHierarchicalKey =
            state.itemKeyByPointer[itemKey] ?? itemKey;
          const pointerKey = state.pointerByHierarchicalKey[canonicalHierarchicalKey];
          const nextCollapsed = { ...state.collapsedItems };
          if (collapsed) {
            nextCollapsed[canonicalHierarchicalKey] = true;
          } else {
            delete nextCollapsed[itemKey];
            delete nextCollapsed[canonicalHierarchicalKey];
            if (pointerKey) delete nextCollapsed[pointerKey];
          }
          return { collapsedItems: nextCollapsed };
        });
      };
      const bypassAllInContainer: WorkflowState["bypassAllInContainer"] = (
        itemKey,
        bypass,
      ) => {
        const { workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;
        const nextWorkflow = withContainerMode(
          workflow,
          pointerByHierarchicalKey,
          itemKey,
          bypass ? 4 : 0,
        );
        if (nextWorkflow) set({ workflow: followRgthreeModeChanges(workflow, nextWorkflow) });
      };
      const setContainerModes: WorkflowState["setContainerModes"] = (changes) => {
        const { workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;
        let nextWorkflow = workflow;
        for (const { itemKey, mode } of changes) {
          nextWorkflow =
            withContainerMode(nextWorkflow, pointerByHierarchicalKey, itemKey, mode, true)
            ?? nextWorkflow;
        }
        if (nextWorkflow !== workflow) set({ workflow: followRgthreeModeChanges(workflow, nextWorkflow) });
      };
      const setNodeModes: WorkflowState["setNodeModes"] = (controllerKey, changes, controllerWidgets, controllerProperties) => {
        const { workflow } = get();
        if (!workflow) return;
        const controllerScope = resolveScopeForHierarchicalKey(workflow, controllerKey).subgraphId ?? null;
        const byScope = new Map<string | null, Array<{ nodeId: number; mode: number }>>();
        for (const { nodeId, mode, subgraphId } of changes) {
          const scopeId = subgraphId === undefined ? controllerScope : subgraphId;
          byScope.set(scopeId, [...(byScope.get(scopeId) ?? []), { nodeId, mode }]);
        }
        let nextWorkflow = workflow;
        for (const [scopeId, scopeChanges] of byScope) {
          nextWorkflow = setRgthreeModes(nextWorkflow, scopeId, scopeChanges);
        }
        if ((controllerWidgets && Object.keys(controllerWidgets).length > 0) || controllerProperties) {
          const scope = resolveScopeForHierarchicalKey(nextWorkflow, controllerKey);
          const controller = resolveNodeByHierarchicalKey(scope.nodes, controllerKey);
          if (controller) {
            nextWorkflow = scope.applyPatch(nextWorkflow, {
              nodes: scope.nodes.map((n) => {
                if (n.id !== controller.id) return n;
                const updated = controllerWidgets ? updateNodeWidgetsValues(n, controllerWidgets) : n;
                return controllerProperties ? { ...updated, properties: { ...updated.properties, ...controllerProperties } } : updated;
              }),
            });
          }
        }
        if (nextWorkflow !== workflow) set({ workflow: nextWorkflow });
      };
      const deleteContainer: WorkflowState["deleteContainer"] = (
        itemKey,
        options,
      ) => {
        const {
          workflow,
          itemKeyByPointer,
          pointerByHierarchicalKey,
        } = get();
        if (!workflow) return;
        const resolved = resolveContainerIdentityFromHierarchicalKey(
          workflow,
          itemKey,
          pointerByHierarchicalKey,
        );
        if (!resolved) return;
        if (resolved.type === "group") {
          const {
            hiddenItems,
            connectionHighlightModes,
            mobileLayout,
            collapsedItems,
          } = get();
          const groupId = resolved.groupId;
          const subgraphId = resolved.subgraphId ?? null;
          const groupHierarchicalKeys = collectGroupHierarchicalKeys(
            mobileLayout,
            groupId,
            subgraphId,
          );
          const keysToRemoveSet = new Set<string>(groupHierarchicalKeys);
          keysToRemoveSet.add(resolved.itemKey);
          const keysToRemove =
            keysToRemoveSet.size > 0
              ? [...keysToRemoveSet]
              : [resolved.itemKey];
          const deleteNodes = options?.deleteNodes ?? false;
          const targetNodes = deleteNodes
            ? collectBypassContainerTargetNodesFromLayout(
                workflow,
                mobileLayout,
                itemKey,
                // Removing a placeholder is enough to orphan and prune its
                // definition. If another instance still reaches that shared
                // definition, its inner nodes must remain untouched.
                { descendIntoSubgraphs: false },
              )
            : [];

          let nextWorkflow: Workflow = workflow;
          if (subgraphId) {
            const subgraphs = workflow.definitions?.subgraphs ?? [];
            const nextSubgraphs = subgraphs.map((subgraph) => {
              if (subgraph.id !== subgraphId) return subgraph;
              return {
                ...subgraph,
                groups: (subgraph.groups ?? []).filter(
                  (group) => group.id !== groupId,
                ),
              };
            });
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
              groups: (workflow.groups ?? []).filter(
                (group) => group.id !== groupId,
              ),
            };
          }

          if (targetNodes.length > 0) {
            nextWorkflow = removeNodesFromWorkflow(nextWorkflow, targetNodes);
            // Remove orphaned subgraph definitions, preserving nested descendants
            // that are still reachable from retained root placeholders.
            const nextSubgraphDefsAll = nextWorkflow.definitions?.subgraphs ?? [];
            const definedSubgraphIds = new Set(nextSubgraphDefsAll.map((sg) => sg.id));
            const rootPlaceholderIds = (nextWorkflow.nodes ?? [])
              .map((node) => node.type)
              .filter((type): type is string => definedSubgraphIds.has(type));
            const reachableSubgraphIds = collectDescendantSubgraphs(
              rootPlaceholderIds,
              getSubgraphChildMap(nextWorkflow),
            );
            const nextSubgraphDefs = nextSubgraphDefsAll.filter((sg) =>
              reachableSubgraphIds.has(sg.id),
            );
            if (
              nextSubgraphDefs.length !==
              nextSubgraphDefsAll.length
            ) {
              nextWorkflow = {
                ...nextWorkflow,
                definitions: {
                  ...(nextWorkflow.definitions ?? {}),
                  subgraphs: nextSubgraphDefs,
                },
              };
            }
          }
          // Deleting a group's nodes inside a subgraph can orphan boundary
          // slots whose interior links those nodes carried; the slots stay,
          // demoted, instance values carried by name.
          if (targetNodes.length > 0 && subgraphId) {
            nextWorkflow = demoteOrphanedBoundarySlots(
              workflow,
              nextWorkflow,
              get().nodeTypes,
              subgraphId,
            );
          }

          const uiCleanup = clearNodeUiStateForTargets(
            workflow,
            itemKeyByPointer,
            hiddenItems,
            connectionHighlightModes,
            targetNodes,
          );
          const nextHiddenItems = uiCleanup.hiddenItems;
          const nextHighlightModes = uiCleanup.connectionHighlightModes;

          const nextMobileLayout = deleteNodes
            ? buildLayoutForWorkflow(
                nextWorkflow,
                layoutRecordFromPointerRecord(nextHiddenItems, pointerByHierarchicalKey),
              )
            : (() => {
                let patched = mobileLayout;
                for (const groupKey of keysToRemove) {
                  patched = removeGroupFromLayoutByKey(
                    patched,
                    groupKey,
                  );
                }
                return patched;
              })();

          const nextCollapsedItems = { ...collapsedItems };
          for (const groupKey of keysToRemove) {
            delete nextCollapsedItems[groupKey];
            delete nextHiddenItems[groupKey];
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
            hiddenItems: nextHiddenItems,
            connectionHighlightModes: nextHighlightModes,
            mobileLayout: nextMobileLayout,
            itemKeyByPointer: reconciled.layoutToStable,
            pointerByHierarchicalKey: reconciled.stableToLayout,
            collapsedItems: nextCollapsedItems,
          });
          return;
        }
        if (resolved.type !== "subgraph") return;

        const {
          hiddenItems,
          connectionHighlightModes,
          mobileLayout,
          collapsedItems,
        } = get();

        const deleteNodes = options?.deleteNodes ?? false;
        const subgraphId = resolved.subgraphId;
        const subgraphDefs = workflow.definitions?.subgraphs ?? [];
        const targetSubgraph = subgraphDefs.find((sg) => sg.id === subgraphId);
        if (!targetSubgraph) return;

        // Definition-level operation: "delete subgraph and nodes" removes the
        // definition and EVERY placeholder instance of it; dissolve promotes
        // inner content once per instance (dissolveSubgraph handles N:1).
        // Parent-scope resolution goes through the layout's single subgraph
        // item per definition — fine today because subgraph containers only
        // exist at root; instance-scoped parents would need ItemRef.nodeId.
        const subgraphRef: ItemRef = { type: "subgraph", id: subgraphId };
        const location = findItemInLayout(mobileLayout, subgraphRef);
        const parentSubgraphId = location
          ? getParentSubgraphIdFromContainer(location.containerId, mobileLayout)
          : null;

        if (deleteNodes) {
          const subgraphChildMap = getSubgraphChildMap(workflow);
          const removedSubgraphIds = collectDescendantSubgraphs(
            [subgraphId],
            subgraphChildMap,
          );
          const targetNodes = collectBypassSubgraphTargetNodes(
            workflow,
            subgraphId,
          );
          const uiCleanup = clearNodeUiStateForTargets(
            workflow,
            itemKeyByPointer,
            hiddenItems,
            connectionHighlightModes,
            targetNodes,
          );
          const nextHiddenItems = uiCleanup.hiddenItems;
          const nextHighlightModes = uiCleanup.connectionHighlightModes;

          const nextSubgraphs = subgraphDefs.filter(
            (sg) => !removedSubgraphIds.has(sg.id),
          );

          let nextWorkflow = removeNodesFromWorkflow(workflow, targetNodes);
          nextWorkflow = {
            ...nextWorkflow,
            definitions: {
              ...(nextWorkflow.definitions ?? {}),
              subgraphs: nextSubgraphs,
            },
          };

          const nextLayout = buildLayoutForWorkflow(
            nextWorkflow,
            layoutRecordFromPointerRecord(nextHiddenItems, pointerByHierarchicalKey),
          );
          const reconciled = reconcilePointerRegistry(
            nextLayout,
            itemKeyByPointer,
            pointerByHierarchicalKey,
          );
          const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
            nextWorkflow,
            reconciled.layoutToStable,
          );
          const nextCollapsedItems = { ...collapsedItems };
          const nextHiddenSubgraphs = { ...nextHiddenItems };
          const removedSubgraphHierarchicalKeys = new Set(
            subgraphDefs
              .filter((sg) => removedSubgraphIds.has(sg.id))
              .map((sg) => sg.itemKey)
              .filter((key): key is string => typeof key === "string"),
          );
          for (const removedHierarchicalKey of removedSubgraphHierarchicalKeys) {
            delete nextCollapsedItems[removedHierarchicalKey];
            delete nextHiddenSubgraphs[removedHierarchicalKey];
          }

          set({
            workflow: nextWorkflowWithHierarchicalKeys,
            hiddenItems: nextHiddenSubgraphs,
            connectionHighlightModes: nextHighlightModes,
            mobileLayout: nextLayout,
            itemKeyByPointer: reconciled.layoutToStable,
            pointerByHierarchicalKey: reconciled.stableToLayout,
            collapsedItems: nextCollapsedItems,
          });
          return;
        }

        // Delete container only: dissolve the placeholder — promote inner
        // nodes/links/groups into the parent scope with fresh IDs, bridge the
        // boundary connections, and bake promoted widget values into the
        // promoted nodes.
        const dissolved = dissolveSubgraph(
          workflow,
          subgraphId,
          parentSubgraphId,
          get().nodeTypes,
        );
        if (!dissolved) return;
        const idMap = dissolved.groupIdMap;
        const nextWorkflow = dissolved.workflow;

        const nextLayout = buildLayoutForWorkflow(
          nextWorkflow,
          layoutRecordFromPointerRecord(
            hiddenItems,
            pointerByHierarchicalKey,
          ),
        );
        const reconciled = reconcilePointerRegistry(
          nextLayout,
          itemKeyByPointer,
          pointerByHierarchicalKey,
        );
        const nextCollapsedItems = { ...collapsedItems };
        const nextHiddenSubgraphs = { ...hiddenItems };
        const deletedSubgraphHierarchicalKey =
          targetSubgraph.itemKey ?? findSubgraphHierarchicalKey(workflow, subgraphId);
        if (deletedSubgraphHierarchicalKey) {
          delete nextCollapsedItems[deletedSubgraphHierarchicalKey];
          delete nextHiddenSubgraphs[deletedSubgraphHierarchicalKey];
        }

        // Remap any persisted group state that referenced promoted group ids from the deleted subgraph scope.
        const remapGroupState = (
          state: Record<string, boolean>,
        ): Record<string, boolean> => {
          const nextState: Record<string, boolean> = {};
          for (const [itemKey, value] of Object.entries(state)) {
            if (!value) continue;
            const identity = resolveContainerIdentityFromHierarchicalKey(
              workflow,
              itemKey,
              pointerByHierarchicalKey,
            );
            if (identity?.type === "group" && identity.subgraphId === subgraphId) {
              const mappedId = idMap.get(identity.groupId);
              if (mappedId == null) continue;
              const mappedKeys = collectGroupHierarchicalKeys(
                nextLayout,
                mappedId,
                parentSubgraphId,
              );
              for (const mappedKey of mappedKeys) {
                nextState[mappedKey] = true;
              }
              continue;
            }
            nextState[itemKey] = true;
          }
          return nextState;
        };

        const nextWorkflowWithHierarchicalKeys = annotateWorkflowWithHierarchicalKeys(
          nextWorkflow,
          reconciled.layoutToStable,
        );
        set(() => ({
          workflow: nextWorkflowWithHierarchicalKeys,
          mobileLayout: nextLayout,
          itemKeyByPointer: reconciled.layoutToStable,
          pointerByHierarchicalKey: reconciled.stableToLayout,
          collapsedItems: remapGroupState(nextCollapsedItems),
          hiddenItems: nextHiddenSubgraphs,
        }));
      };
      const updateContainerTitle: WorkflowState["updateContainerTitle"] = (
        itemKey,
        title,
      ) => {
        const { workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;
        const resolved = resolveContainerIdentityFromHierarchicalKey(
          workflow,
          itemKey,
          pointerByHierarchicalKey,
        );
        if (!resolved) return;
        const nextTitle = title.trim();
        if (resolved.type === "group") {
          const { groupId, subgraphId } = resolved;
          if (subgraphId) {
            const subgraphs = workflow.definitions?.subgraphs ?? [];
            const nextSubgraphs = subgraphs.map((subgraph) => {
              if (subgraph.id !== subgraphId) return subgraph;
              const groups = subgraph.groups ?? [];
              const nextGroups = groups.map((group) =>
                group.id === groupId ? { ...group, title: nextTitle } : group,
              );
              return { ...subgraph, groups: nextGroups };
            });
            useWorkflowErrorsStore.getState().setError(null);
            const nextWorkflow = {
              ...workflow,
              definitions: {
                ...(workflow.definitions ?? {}),
                subgraphs: nextSubgraphs,
              },
            };
            set({
              workflow: nextWorkflow,
            });
            return;
          }
          const nextGroups = (workflow.groups ?? []).map((group) =>
            group.id === groupId ? { ...group, title: nextTitle } : group,
          );
          const nextWorkflow = { ...workflow, groups: nextGroups };
          set({
            workflow: nextWorkflow,
          });
          return;
        }
        if (resolved.type === "subgraph") {
          const subgraphId = resolved.subgraphId;
          const subgraphs = workflow.definitions?.subgraphs ?? [];
          const nextSubgraphs = subgraphs.map((subgraph) =>
            subgraph.id === subgraphId
              ? { ...subgraph, name: nextTitle }
              : subgraph,
          );
          const nextWorkflow = {
            ...workflow,
            definitions: {
              ...(workflow.definitions ?? {}),
              subgraphs: nextSubgraphs,
            },
          };
          set({
            workflow: nextWorkflow,
          });
        }
      };
      const updateWorkflowItemColor: WorkflowState["updateWorkflowItemColor"] = (
        itemKey,
        color,
      ) => {
        const { workflow, pointerByHierarchicalKey } = get();
        if (!workflow) return;
        const resolved = resolveContainerIdentityFromHierarchicalKey(
          workflow,
          itemKey,
          pointerByHierarchicalKey,
        );
        const nextColor = resolveWorkflowColor(color.trim());
        if (!nextColor) return;

        if (resolved) {
          if (resolved.type === "group") {
            const { groupId, subgraphId } = resolved;
            if (subgraphId) {
              const subgraphs = workflow.definitions?.subgraphs ?? [];
              const nextSubgraphs = subgraphs.map((subgraph) => {
                if (subgraph.id !== subgraphId) return subgraph;
                const groups = subgraph.groups ?? [];
                const nextGroups = groups.map((group) =>
                  group.id === groupId ? { ...group, color: nextColor } : group,
                );
                return { ...subgraph, groups: nextGroups };
              });
              const nextWorkflow = {
                ...workflow,
                definitions: {
                  ...(workflow.definitions ?? {}),
                  subgraphs: nextSubgraphs,
                },
              };
              set({
                workflow: nextWorkflow,
              });
              return;
            }

            const nextGroups = (workflow.groups ?? []).map((group) =>
              group.id === groupId ? { ...group, color: nextColor } : group,
            );
            const nextWorkflow = { ...workflow, groups: nextGroups };
            set({
              workflow: nextWorkflow,
            });
            return;
          }

          if (resolved.type === "subgraph") {
            const noColorValue = resolveWorkflowColor("nocolor");
            const nextSubgraphColor =
              nextColor === noColorValue ? themeColors.brand.blue500 : nextColor;
            const nextSubgraphs = (workflow.definitions?.subgraphs ?? []).map(
              (subgraph) => {
                if (subgraph.id !== resolved.subgraphId) return subgraph;
                return {
                  ...subgraph,
                  state: {
                    ...(subgraph.state ?? {}),
                    color: nextSubgraphColor,
                  },
                };
              },
            );
            const nextWorkflow = {
              ...workflow,
              definitions: {
                ...(workflow.definitions ?? {}),
                subgraphs: nextSubgraphs,
              },
            };
            set({
              workflow: nextWorkflow,
            });
            return;
          }
        }

        const scope = resolveScopeForHierarchicalKey(workflow, itemKey);
        const targetNode = resolveNodeByHierarchicalKey(scope.nodes, itemKey);
        if (!targetNode) return;
        const nextNodes = scope.nodes.map((n) => {
          if (n.id !== targetNode.id) return n;
          return { ...n, color: nextColor, bgcolor: nextColor };
        });
        const nextWorkflow = scope.applyPatch(workflow, { nodes: nextNodes });
        set({
          workflow: nextWorkflow,
        });
      };

  return {
    setConnectionHighlightMode,
    setItemHidden,
    revealNodeWithParents,
    updateNodeWidget,
    renameSetGetNode,
    updateNodeWidgets,
    applyNodeEdit,
    editNodeSlots,
    replaceMissingNodeType,
    setPowerPuterOutputs,
    updateSubgraphInnerNodeWidget,
    updateNodeProperties,
    updateNodeTitle,
    convertImageOutputNode,
    toggleBypass,
    scrollToNode,
    jumpToWorkflowItem,
    showAllHiddenNodes,
    setItemCollapsed,
    bypassAllInContainer,
    setContainerModes,
    setNodeModes,
    deleteContainer,
    updateContainerTitle,
    updateWorkflowItemColor,
  };
}
