import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { ownedGroups } from '@/utils/hostGroups';
import { getPlaceholderValueIndexForBoundarySlot, getSubgraphDefinitionsMap } from '@/utils/widgetDefinitions';

/**
 * Disable a host's group selector while it owns children: switching it would
 * have to rebuild them, which this app cannot do.
 */
export function lockOwnedGroups<T extends { widgetIndex: number; disabled?: boolean }>(
  widgets: T[],
  node: WorkflowNode,
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
): T[] {
  const definitions = getSubgraphDefinitionsMap(workflow);
  const definition = definitions.get(node.type);
  const owned = definition ? ownedGroups(node, definition) : null;
  if (!definition || !owned?.size) return widgets;
  const locked = new Set((definition.inputs ?? []).flatMap((input, slot) =>
    owned.has(String(input.name)) ? getPlaceholderValueIndexForBoundarySlot(node, definition, slot, nodeTypes, definitions) ?? [] : []));
  return widgets.map((widget) => locked.has(widget.widgetIndex) ? { ...widget, disabled: true } : widget);
}
