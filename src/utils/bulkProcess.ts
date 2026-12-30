import type { AssetSource } from '@/api/client';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { scopeNodes } from '@/utils/canonicalWorkflowOps';
import { getWidgetIndexForInput } from '@/utils/seedUtils';
import { fileWidgetSources } from '@/utils/fileWidgetSources';
import { restoreSchemaWidgetInputs } from '@/utils/restoreSchemaWidgetInputs';
import { syncWiredNumberValues } from '@/utils/wiredNumbers';
import { restoreWidgetValues } from '@/utils/restoreWidgetValues';

// A LoadImage node together with the scope it lives in (null = root, otherwise
// the owning subgraph definition id), so we can locate it again inside a clone.
export interface LoadImageTarget {
  node: WorkflowNode;
  subgraphId: string | null;
}

export function isLoadImageType(type: string): boolean {
  return /load[\s_-]*image/i.test(type);
}

export function targetKey(target: LoadImageTarget): string {
  return `${target.subgraphId ?? 'root'}:${target.node.id}`;
}

// FileItem.id is "${source}/${relativePath}"; split off the source prefix.
export function sourceFromId(id: string): AssetSource {
  if (id.startsWith('input/')) return 'input';
  if (id.startsWith('temp/')) return 'temp';
  return 'output';
}

/**
 * Clone `workflow` and set the chosen LoadImage node's image widget to
 * `imageValue`, leaving everything else (seeds included) untouched. Returns null
 * if the node or its image widget can't be resolved.
 */
export function cloneWithImage(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  target: LoadImageTarget,
  imageValue: string,
): Workflow | null {
  // A file's saved values are restored before the image goes into one.
  const clone = structuredClone(restoreSchemaWidgetInputs(restoreWidgetValues(workflow, nodeTypes), nodeTypes));
  const node = scopeNodes(clone, target.subgraphId).find(n => n.id === target.node.id);
  if (!node) return null;

  const widgetIndex = getWidgetIndexForInput(clone, nodeTypes, node, 'image');
  if (widgetIndex == null) return null;

  // The picker names one loader in a definition, so the choice applies to
  // every instance, including those that fall back to the interior widget.
  for (const slot of fileWidgetSources(clone, nodeTypes, { ...target, node }, 'image', widgetIndex)) {
    // Hiding paths also visits values that never reach this loader.
    if (!slot.feeds) continue;
    const values = slot.node.widgets_values ?? [];
    if (Array.isArray(values)) values[slot.widgetIndex] = imageValue;
    else values[slot.name] = imageValue;
    slot.node.widgets_values = values;
  }
  return syncWiredNumberValues(clone, nodeTypes, node => node.type === 'PrimitiveNode');
}
