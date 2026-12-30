import type { NodeTypes, Workflow } from '@/api/types';
import { findSubgraph } from '@/utils/canonicalWorkflowOps';
import { hostGroupLayout } from '@/utils/hostGroupLayout';
import { HOST_CHILD_INDEX, ownedGroups, type HostGroupNode } from '@/utils/hostGroups';
import { getPlaceholderValueIndexForBoundarySlot, getSubgraphDefinitionsMap } from '@/utils/widgetDefinitions';
import { DYNAMIC_COMBO_V3 } from '@/utils/workflowInputs/comboValues';
import { upperTypeName } from '@/utils/workflowInputs/typeName';

/** Switching a host selector would require rebuilding its children and their links. */
export function lockedGroupIndices(node: HostGroupNode, workflow: Workflow, nodeTypes: NodeTypes | null) {
  const definition = findSubgraph(workflow, node.type);
  if (!definition) return;
  const definitions = getSubgraphDefinitionsMap(workflow);
  const layout = nodeTypes && node.host_group_values
    ? hostGroupLayout(node, definition, nodeTypes, definitions)
    : null;
  const owned = ownedGroups(node, definition);
  const locked = new Set<number>();
  (definition.inputs ?? []).forEach((input, slot) => {
    const name = String(input.name);
    if (!owned.has(name) && !layout?.owners.has(name) && upperTypeName(input.type) !== DYNAMIC_COMBO_V3) return;
    const index = getPlaceholderValueIndexForBoundarySlot(node, definition, slot, nodeTypes, definitions);
    if (index !== null) locked.add(index);
  });
  node.inputs.forEach((input, slot) => {
    const child = layout?.children.find((entry) => entry.name === input.name);
    if (upperTypeName(child?.spec[0] ?? input.type) === DYNAMIC_COMBO_V3) locked.add(HOST_CHILD_INDEX + slot);
  });
  return locked;
}

export function lockOwnedGroups<T extends { widgetIndex: number; disabled?: boolean }>(
  widgets: T[],
  node: HostGroupNode,
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
): T[] {
  const locked = lockedGroupIndices(node, workflow, nodeTypes);
  if (!locked?.size) return widgets;
  return widgets.map((widget) => locked.has(widget.widgetIndex) ? { ...widget, disabled: true } : widget);
}
