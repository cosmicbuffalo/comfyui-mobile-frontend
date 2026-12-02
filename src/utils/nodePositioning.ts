import type { Workflow, WorkflowGroup } from '@/api/types';
import { findSubgraph, scopeNodes } from '@/utils/canonicalWorkflowOps';

export function getPositionNearNode(
  workflow: Workflow,
  nearNodeId: number,
  xOffset = 250
): [number, number] | null {
  const node = workflow.nodes.find((item) => item.id === nearNodeId);
  if (!node) return null;
  return [node.pos[0] + xOffset, node.pos[1]];
}

/** @deprecated Use `getBottomPlacementForScope(workflow, { subgraphId: null })`. */
export function getBottomPlacement(workflow: Workflow): [number, number] {
  return getBottomPlacementForScope(workflow, { subgraphId: null });
}

export function getBottomPlacementForScope(
  workflow: Workflow,
  scope: { subgraphId: string | null }
): [number, number] {
  const scopedNodes =
    scopeNodes(workflow, scope.subgraphId);

  if (scopedNodes.length > 0) {
    const maxBottom = Math.max(
      ...scopedNodes.map((node) => node.pos[1] + (node.size?.[1] ?? 100))
    );
    const minX = scope.subgraphId == null
      ? 0
      : Math.min(...scopedNodes.map((node) => node.pos[0]));
    return [minX, maxBottom + 80];
  }

  if (scope.subgraphId != null) {
    const scopedGroups = findSubgraph(workflow, scope.subgraphId)?.groups ?? [];
    if (scopedGroups.length > 0) {
      const maxBottom = Math.max(
        ...scopedGroups.map((group) => group.bounding[1] + group.bounding[3])
      );
      const minX = Math.min(...scopedGroups.map((group) => group.bounding[0]));
      return [minX, maxBottom + 80];
    }
  }

  return [0, 0];
}

export function clampPositionToGroup(
  position: [number, number],
  group: WorkflowGroup,
  nodeSize: [number, number],
  padding = 24
): [number, number] {
  const [groupX, groupY, groupWidth, groupHeight] = group.bounding;
  const [nodeWidth, nodeHeight] = nodeSize;
  const minX = groupX + padding;
  const minY = groupY + 48;
  const maxX = Math.max(minX, groupX + groupWidth - nodeWidth - padding);
  const maxY = Math.max(minY, groupY + groupHeight - nodeHeight - padding);

  return [
    Math.min(Math.max(position[0], minX), maxX),
    Math.min(Math.max(position[1], minY), maxY)
  ];
}

export interface PositionedNode {
  id: number;
  pos: [number, number];
  size: [number, number];
}

export interface GroupPlacementNode {
  id: number;
  size: [number, number];
  pos?: [number, number];
}

export function expandGroupToFitNodes(
  group: WorkflowGroup,
  nodes: PositionedNode[],
  options?: { padding?: number; minWidth?: number; minHeight?: number }
): WorkflowGroup {
  if (nodes.length === 0) return group;
  const padding = options?.padding ?? 24;
  const minWidth = options?.minWidth ?? 160;
  const minHeight = options?.minHeight ?? 120;
  const [groupX, groupY, groupWidth, groupHeight] = group.bounding;

  let minNodeX = Number.POSITIVE_INFINITY;
  let minNodeY = Number.POSITIVE_INFINITY;
  let maxNodeRight = Number.NEGATIVE_INFINITY;
  let maxNodeBottom = Number.NEGATIVE_INFINITY;

  for (const node of nodes) {
    minNodeX = Math.min(minNodeX, node.pos[0]);
    minNodeY = Math.min(minNodeY, node.pos[1]);
    maxNodeRight = Math.max(maxNodeRight, node.pos[0] + node.size[0]);
    maxNodeBottom = Math.max(maxNodeBottom, node.pos[1] + node.size[1]);
  }

  const requiredLeft = minNodeX - padding;
  const requiredTop = minNodeY - 48;
  const requiredRight = maxNodeRight + padding;
  const requiredBottom = maxNodeBottom + padding;

  const nextX = Math.min(groupX, requiredLeft);
  const nextY = Math.min(groupY, requiredTop);
  const nextRight = Math.max(groupX + groupWidth, requiredRight);
  const nextBottom = Math.max(groupY + groupHeight, requiredBottom);
  const nextWidth = Math.max(minWidth, nextRight - nextX);
  const nextHeight = Math.max(minHeight, nextBottom - nextY);
  const nextBounding: [number, number, number, number] = [
    nextX,
    nextY,
    nextWidth,
    nextHeight
  ];

  const unchanged = group.bounding.every((value, index) => value === nextBounding[index]);
  if (unchanged) return group;
  return {
    ...group,
    bounding: nextBounding
  };
}
