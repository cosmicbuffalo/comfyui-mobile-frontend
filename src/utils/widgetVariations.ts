import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { findSubgraph } from '@/utils/canonicalWorkflowOps';
import { lockedGroupIndices } from '@/utils/lockOwnedGroups';
import { HOST_CHILD_INDEX } from '@/utils/hostGroups';
import {
  getInputWidgetDefinitions,
  getSubgraphBoundaryWidgetSlots,
  getSubgraphDefinitionsMap,
  getWidgetDefinitions,
} from '@/utils/widgetDefinitions';
import { updateNodeWidgetValues } from '@/hooks/useWorkflow/layoutOps';
import { applyPrimitiveToGraph } from '@/utils/primitiveWriteThrough';
import { insertPickerFor } from '@/utils/wildcardWidgets';
import type { ProxyWidgetRoute } from '@/utils/widgetDefinitions';
import { upperTypeName } from '@/utils/workflowInputs/typeName';
import { DYNAMIC_COMBO_V3, getActiveNodeInputDefinitions, getComboOptions, isComboType, isMultiSelectCombo } from '@/utils/workflowInputs';

/**
 * Which widget a variation run varies, located the same way bulk-process
 * locates its LoadImage node: by id plus the scope that owns it (null = root,
 * otherwise the subgraph definition the node lives in). A node id alone is not
 * unique — a root node and an inner node routinely share one.
 */
export interface WidgetVariationTarget {
  nodeId: number;
  subgraphId: string | null;
  widgetIndex: number;
  /** Names the value on a node that keeps its values by name. */
  widgetName?: string;
  /** Set for a placeholder row whose value lives on an inner node. */
  proxy?: ProxyWidgetRoute;
}

/** A target plus the chosen values, one enqueued run each. */
export interface WidgetVariationSpec extends WidgetVariationTarget {
  /** Display name of the varied widget, used to label each queued run. */
  widgetName: string;
  values: unknown[];
}

/**
 * The values a widget can be varied over, or [] if it can't be.
 *
 * Only plain combos qualify. A DynamicCombo is excluded because changing its
 * value RESTRUCTURES the node — `rebuildDynamicComboNode` adds and removes
 * input slots and rewires links — so writing a bare `widgets_values[i]` for it
 * would produce a prompt whose inputs no longer match its widgets. A
 * multi-select combo is excluded because its value is a list, not one option.
 */
export function variationOptionsFor(
  type: string,
  options: Record<string, unknown> | unknown[] | undefined,
): unknown[] {
  if (upperTypeName(type) === DYNAMIC_COMBO_V3) return [];
  const inputOptions = options && !Array.isArray(options) ? options : undefined;
  if (inputOptions?.__dynamicCombo || isMultiSelectCombo(inputOptions)) return [];
  // Nothing to sweep where the value is not sent, or the list only types into another box.
  if (inputOptions?.__hostGroupChildUnsent || insertPickerFor(options)) return [];
  const typeOrOptions = Array.isArray(options) ? options : type;
  if (!isComboType(typeOrOptions)) return [];
  // Duplicates would silently queue the same run twice; ComfyUI itself does not
  // guarantee a unique list (two model folders can hold the same filename).
  const seen = new Set<string>();
  return getComboOptions(typeOrOptions, inputOptions).filter((value) => {
    const key = formatVariationValue(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** How one option reads in the picker and in a queued run's label. */
export function formatVariationValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Whether the node has a widget at this index. A saved array can stop short of
 * one (a subgraph node often ships none at all), so its length does not say.
 */
function hasWidgetAt(workflow: Workflow, node: WorkflowNode, index: number, nodeTypes: NodeTypes | null): boolean {
  if (index < 0) return false;
  if (index >= HOST_CHILD_INDEX) return Boolean(node.inputs[index - HOST_CHILD_INDEX]);
  if (node.widgets_values && !Array.isArray(node.widgets_values)) return true;
  if (index < (node.widgets_values?.length ?? 0)) return true;
  const definition = findSubgraph(workflow, node.type);
  if (definition) return index < getSubgraphBoundaryWidgetSlots(definition, nodeTypes, getSubgraphDefinitionsMap(workflow)).length;
  return [...getWidgetDefinitions(nodeTypes, node), ...getInputWidgetDefinitions(nodeTypes, node)]
    .some((widget) => widget.widgetIndex === index);
}

/**
 * Clone `workflow` with the target widget set to `value` and everything else —
 * seeds included — left exactly as it is. The write is the card's own, so it
 * lands wherever an edit would. Returns null when the node can't be resolved,
 * so the caller can skip that run rather than queue a workflow that silently
 * kept the old value.
 */
export function applyWidgetVariation(
  workflow: Workflow,
  target: WidgetVariationTarget,
  value: unknown,
  nodeTypes: NodeTypes | null = null,
): Workflow | null {
  const clone = structuredClone(workflow);
  const { subgraphId, nodeId, widgetIndex, widgetName } = target.proxy
    ? { subgraphId: target.proxy.subgraphId, nodeId: target.proxy.innerNodeId,
        widgetIndex: target.proxy.innerWidgetIndex, widgetName: target.proxy.innerWidgetName }
    : target;
  const nodes = subgraphId == null
    ? clone.nodes
    : clone.definitions?.subgraphs?.find((sg) => sg.id === subgraphId)?.nodes;
  const at = nodes?.findIndex((n) => n.id === nodeId) ?? -1;
  if (!nodes || at < 0 || !hasWidgetAt(clone, nodes[at]!, widgetIndex, nodeTypes)) return null;

  const node = nodes[at]!;
  if (lockedGroupIndices(node, clone, nodeTypes)?.has(widgetIndex)) return null;
  const typeDef = nodeTypes?.[node.type];
  if (typeDef && getActiveNodeInputDefinitions(typeDef, node).some((entry) =>
    upperTypeName(entry.inputDef[0]) === DYNAMIC_COMBO_V3 &&
    (entry.widgetIndex === widgetIndex || entry.qualifiedName === widgetName))) return null;

  nodes[at] = updateNodeWidgetValues(node, widgetIndex, value, widgetName, { workflow, nodeTypes });
  // As an edit does: a primitive's value is its targets' value.
  return widgetIndex === 0 ? applyPrimitiveToGraph(clone, subgraphId, nodeId, nodeTypes) : clone;
}
