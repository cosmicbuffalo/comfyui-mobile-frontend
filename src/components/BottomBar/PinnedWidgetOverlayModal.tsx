import { useEffect, useMemo } from "react";
import type { Workflow, WorkflowNode } from "@/api/types";
import { useWorkflowStore } from "@/hooks/useWorkflow";
import { usePinnedWidgetStore } from "@/hooks/usePinnedWidget";
import { getWidgetValue } from "@/utils/workflowInputs";
import { getActiveNodeInputDefinitions } from "@/utils/workflowInputs/dynamicComboRebuild";
import type { LinkedWidgetRoute, ProxyWidgetRoute } from "@/utils/widgetDefinitions";
import { WidgetControl } from "../InputControls/WidgetControl";

// Pinned-widget node lookup needs to cover both root nodes (workflow.nodes)
// and subgraph inner nodes (workflow.definitions.subgraphs[*].nodes).
function findPinnedNode(workflow: Workflow | null | undefined, nodeId: number): WorkflowNode | undefined {
  if (!workflow) return undefined;
  const rootMatch = workflow.nodes.find((n) => n.id === nodeId);
  if (rootMatch) return rootMatch;
  for (const sg of workflow.definitions?.subgraphs ?? []) {
    const innerMatch = sg.nodes?.find((n) => n.id === nodeId);
    if (innerMatch) return innerMatch;
  }
  return undefined;
}

function extractProxyRoute(options: unknown): ProxyWidgetRoute | null {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
  const proxy = (options as Record<string, unknown>).__proxy;
  if (!proxy || typeof proxy !== 'object') return null;
  const candidate = proxy as Partial<ProxyWidgetRoute>;
  if (
    typeof candidate.subgraphId === 'string' &&
    typeof candidate.innerNodeId === 'number' &&
    typeof candidate.innerWidgetIndex === 'number'
  ) {
    return candidate as ProxyWidgetRoute;
  }
  return null;
}

function extractLinkedWidgetRoute(options: unknown): LinkedWidgetRoute | null {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
  const linkedSource = (options as Record<string, unknown>).__linkedSource;
  if (!linkedSource || typeof linkedSource !== 'object') return null;
  const candidate = linkedSource as Partial<LinkedWidgetRoute>;
  if (
    (typeof candidate.subgraphId === 'string' || candidate.subgraphId === null) &&
    typeof candidate.nodeId === 'number' &&
    typeof candidate.widgetIndex === 'number'
  ) {
    return candidate as LinkedWidgetRoute;
  }
  return null;
}

function findLinkedWidgetNode(
  workflow: Workflow | null | undefined,
  route: LinkedWidgetRoute,
): WorkflowNode | undefined {
  if (!workflow) return undefined;
  const nodes = route.subgraphId == null
    ? workflow.nodes
    : workflow.definitions?.subgraphs?.find((sg) => sg.id === route.subgraphId)?.nodes;
  return nodes?.find((node) =>
    node.id === route.nodeId ||
    Boolean(route.itemKey && node.itemKey === route.itemKey)
  );
}

export function PinnedWidgetOverlayModal() {
  const workflow = useWorkflowStore((s) => s.workflow);
  const pinnedWidget = usePinnedWidgetStore((s) => s.pinnedWidget);
  const pinOverlayOpen = usePinnedWidgetStore((s) => s.pinOverlayOpen);
  const setPinOverlayOpen = usePinnedWidgetStore((s) => s.setPinOverlayOpen);
  const updateNodeWidget = useWorkflowStore((s) => s.updateNodeWidget);
  const updateSubgraphInnerNodeWidget = useWorkflowStore((s) => s.updateSubgraphInnerNodeWidget);
  const nodeTypes = useWorkflowStore((s) => s.nodeTypes);
  const currentWorkflowKey = useWorkflowStore((s) => s.currentWorkflowKey);
  const reconcilePinsForNode = usePinnedWidgetStore((s) => s.reconcilePinsForNode);

  // Proxy widgets promoted from inner subgraph nodes onto a placeholder card
  // carry a `__proxy` route in their options. Their value lives in the inner
  // node's widgets_values (not the placeholder's), and updates must go
  // through updateSubgraphInnerNodeWidget. Both are captured at pin time.
  const proxyRoute = useMemo(
    () => (pinnedWidget ? extractProxyRoute(pinnedWidget.options) : null),
    [pinnedWidget],
  );
  const linkedWidgetRoute = useMemo(
    () => (pinnedWidget ? extractLinkedWidgetRoute(pinnedWidget.options) : null),
    [pinnedWidget],
  );

  const pinnedNode = useMemo(
    () => {
      if (!pinnedWidget) return undefined;
      if (linkedWidgetRoute) return findLinkedWidgetNode(workflow, linkedWidgetRoute);
      return findPinnedNode(workflow, pinnedWidget.nodeId);
    },
    [linkedWidgetRoute, pinnedWidget, workflow],
  );

  // The stored index goes stale whenever a DynamicCombo branch changes without
  // passing through updateNodeWidget (undo, redo). The input's name is the
  // identity: look its slot up again, and treat a name that is no longer on the
  // active branch as an unpinned widget (null).
  const pinnedIndex = useMemo(() => {
    if (!pinnedWidget) return null;
    if (proxyRoute || linkedWidgetRoute || !pinnedNode) return pinnedWidget.widgetIndex;
    const typeDef = nodeTypes?.[pinnedNode.type];
    if (!typeDef) return pinnedWidget.widgetIndex;
    const definitions = getActiveNodeInputDefinitions(typeDef, pinnedNode);
    const target = pinnedWidget.inputName ?? pinnedWidget.widgetName;
    // A qualified match wins over a bare-name one from another branch.
    const match = definitions.find((d) => d.qualifiedName === target)
      ?? definitions.find((d) => d.name === target);
    if (match) return match.widgetIndex ?? pinnedWidget.widgetIndex;
    // A branch-qualified pin that is gone is unavailable even when the active
    // branch has no inputs at all: its old slot now belongs to another widget.
    // The input name differing from the display name is not enough: a
    // synthesized control keeps a plain input name behind a translated label.
    const qualifiedPin = target.includes('.');
    return qualifiedPin || definitions.some((d) => d.qualifiedName !== d.name)
      ? null
      : pinnedWidget.widgetIndex;
  }, [linkedWidgetRoute, nodeTypes, pinnedNode, pinnedWidget, proxyRoute]);

  useEffect(() => {
    if (!pinnedWidget || pinnedIndex === pinnedWidget.widgetIndex) return;
    reconcilePinsForNode(pinnedWidget.nodeId, currentWorkflowKey, () => pinnedIndex);
  }, [currentWorkflowKey, pinnedIndex, pinnedWidget, reconcilePinsForNode]);

  const pinnedWidgetValue = useMemo(() => {
    if (!pinnedWidget) return undefined;
    if (proxyRoute && workflow) {
      const sg = workflow.definitions?.subgraphs?.find((s) => s.id === proxyRoute.subgraphId);
      const innerNode = sg?.nodes?.find((n) => n.id === proxyRoute.innerNodeId);
      if (innerNode) {
        const values = Array.isArray(innerNode.widgets_values) ? innerNode.widgets_values : [];
        return values[proxyRoute.innerWidgetIndex];
      }
      return undefined;
    }
    if (linkedWidgetRoute && workflow) {
      const sourceNode = findLinkedWidgetNode(workflow, linkedWidgetRoute);
      if (!sourceNode) return undefined;
      return getWidgetValue(
        sourceNode,
        linkedWidgetRoute.widgetName ?? pinnedWidget.widgetName,
        linkedWidgetRoute.widgetIndex,
      ) ?? (
        linkedWidgetRoute.widgetIndex !== 0
          ? getWidgetValue(
              sourceNode,
              linkedWidgetRoute.widgetName ?? pinnedWidget.widgetName,
              0,
            )
          : undefined
      );
    }
    if (!pinnedNode || pinnedIndex === null) return undefined;
    return getWidgetValue(
      pinnedNode,
      pinnedWidget.widgetName,
      pinnedIndex,
    );
  }, [linkedWidgetRoute, pinnedIndex, pinnedWidget, pinnedNode, proxyRoute, workflow]);

  // Escape closes the pinned widget modal. When the image viewer is also open,
  // its own Escape handler bails while this overlay is open, so Escape only
  // closes this modal first (the viewer stays put until a second press).
  useEffect(() => {
    if (!pinOverlayOpen) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPinOverlayOpen(false);
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [pinOverlayOpen, setPinOverlayOpen]);

  if (!pinOverlayOpen || !pinnedWidget || pinnedIndex === null) return null;
  const pinnedNodeHierarchicalKey = pinnedNode?.itemKey ?? null;

  const handleChange = (newValue: unknown) => {
    if (proxyRoute) {
      updateSubgraphInnerNodeWidget(
        proxyRoute.subgraphId,
        proxyRoute.innerNodeId,
        proxyRoute.innerWidgetIndex,
        newValue,
        proxyRoute.innerWidgetName ?? pinnedWidget.inputName ?? pinnedWidget.widgetName,
      );
      return;
    }
    if (linkedWidgetRoute) {
      if (linkedWidgetRoute.subgraphId != null) {
        updateSubgraphInnerNodeWidget(
          linkedWidgetRoute.subgraphId,
          linkedWidgetRoute.nodeId,
          linkedWidgetRoute.widgetIndex,
          newValue,
          linkedWidgetRoute.widgetName ?? pinnedWidget.inputName ?? pinnedWidget.widgetName,
        );
        return;
      }
      const sourceItemKey = linkedWidgetRoute.itemKey ?? pinnedNode?.itemKey;
      if (sourceItemKey) {
        updateNodeWidget(
          sourceItemKey,
          linkedWidgetRoute.widgetIndex,
          newValue,
          linkedWidgetRoute.widgetName ?? pinnedWidget.inputName ?? pinnedWidget.widgetName,
        );
      }
      return;
    }
    if (pinnedNodeHierarchicalKey) {
      updateNodeWidget(
        pinnedNodeHierarchicalKey,
        pinnedIndex,
        newValue,
        pinnedWidget.inputName ?? pinnedWidget.widgetName,
      );
    }
  };

  return (
    <div id="pin-overlay-hidden-anchor" className="hidden">
      <WidgetControl
        name={pinnedWidget.widgetName}
        type={pinnedWidget.widgetType}
        value={pinnedWidgetValue}
        options={pinnedWidget.options}
        onChange={handleChange}
        hideLabel
        compact
        forceModalOpen={true}
        onModalClose={() => setPinOverlayOpen(false)}
      />
    </div>
  );
}
