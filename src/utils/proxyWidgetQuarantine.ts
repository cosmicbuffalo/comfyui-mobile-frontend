import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { mapScopeNodes } from '@/utils/workflowNodes';
import { getPlaceholderValueIndexForBoundarySlot, getSubgraphDefinitionsMap } from '@/utils/widgetDefinitions';

interface QuarantineEntry { originalEntry?: unknown; hostValue?: unknown }

/**
 * Stock's `SubgraphNode._applyPromotedWidgetValues`: a boundary (`-1`) entry
 * its proxy-widget migration quarantined keeps the value the placeholder held,
 * and on every load that `hostValue` wins over `widgets_values` for the
 * boundary input of that name. Run on load, before the dirty baseline, so the
 * placeholder holds the value stock would run.
 */
export function applyQuarantinedHostValues(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  if (!workflow.definitions?.subgraphs?.length) return workflow;
  const definitions = getSubgraphDefinitionsMap(workflow);
  const apply = (node: WorkflowNode): WorkflowNode => {
    const quarantine = (node.properties as Record<string, unknown> | undefined)?.proxyWidgetErrorQuarantine;
    const definition = definitions.get(node.type);
    if (!Array.isArray(quarantine) || !definition) return node;
    let values: unknown[] | null = null;
    // Reversed so the first entry for a name wins, as stock's Map of them does.
    for (const entry of [...quarantine].reverse() as QuarantineEntry[]) {
      const [sourceNodeId, name] = Array.isArray(entry?.originalEntry) ? entry.originalEntry : [];
      if (String(sourceNodeId) !== '-1' || entry.hostValue === undefined) continue;
      const slot = (definition.inputs ?? []).findIndex((input) => input.name === name);
      const index = slot < 0 ? null : getPlaceholderValueIndexForBoundarySlot(node, definition, slot, nodeTypes, definitions);
      if (index === null) continue;
      values ??= Array.isArray(node.widgets_values) ? [...node.widgets_values] : [];
      values[index] = entry.hostValue;
    }
    return values ? { ...node, widgets_values: values } : node;
  };
  return mapScopeNodes(workflow, (nodes) => nodes.map(apply));
}
