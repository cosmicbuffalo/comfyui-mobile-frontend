import { t } from '@/i18n';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { getWidgetIndexForInput } from '@/hooks/useWorkflow';
import type { WorkflowState } from '@/hooks/useWorkflow/state';
import { resolveScopeForHierarchicalKey } from '@/utils/canonicalWorkflowOps';
import { resolveLoadImagePreview } from '@/utils/loadImagePreview';
import { formatImageWidgetValue, type ImageRef } from '@/utils/maskEditor/clipspace';

export interface MaskEditorContext {
  workflow: Workflow;
  nodeTypes: NodeTypes;
  node: WorkflowNode;
  itemKey: string;
}

export interface MaskEditorResult {
  /** The saved image used to continue undo history on the next opening. */
  ref: ImageRef;
}

type WriteActions = Pick<WorkflowState, 'updateNodeWidget'>;

export interface MaskEditorAdapter {
  key: string;
  matches: (node: WorkflowNode) => boolean;
  label: (t: (key: string) => string) => string;
  /** Null hides the editor. The primary ref also identifies its history. */
  resolveSource: (context: MaskEditorContext) => ImageRef | null;
  writeResult: (result: MaskEditorResult, context: MaskEditorContext, actions: WriteActions) => void;
}

const adapters = new Map<string, MaskEditorAdapter>();

/** Returns a disposer for temporary registrations (including test adapters). */
export function registerMaskEditorAdapter(adapter: MaskEditorAdapter): () => void {
  if (adapters.has(adapter.key)) throw new Error(`Mask editor adapter already registered: ${adapter.key}`);
  adapters.set(adapter.key, adapter);
  return () => { if (adapters.get(adapter.key) === adapter) adapters.delete(adapter.key); };
}

export function getMaskEditorAdapter(key: string): MaskEditorAdapter {
  const adapter = adapters.get(key);
  if (!adapter) throw new Error(`Unknown mask editor adapter: ${key}`);
  return adapter;
}

export function findMaskEditorAdapter(node: WorkflowNode): MaskEditorAdapter | undefined {
  return [...adapters.values()].find((adapter) => adapter.matches(node));
}

/** Resolve afresh at save time: ids can repeat inside subgraphs. */
export function maskEditorContext(workflow: Workflow | null, nodeTypes: NodeTypes | null, itemKey: string, nodeId: number): MaskEditorContext {
  if (!workflow || !nodeTypes) throw new Error('Mask editor workflow is unavailable.');
  const node = resolveScopeForHierarchicalKey(workflow, itemKey).nodes.find((node) => node.id === nodeId);
  if (!node) throw new Error('Mask editor node is unavailable.');
  return { workflow, nodeTypes, node, itemKey };
}

registerMaskEditorAdapter({
  key: 'load-image',
  matches: (node) => /LoadImage/i.test(node.type),
  label: (t) => t('Edit mask'),
  resolveSource: ({ workflow, nodeTypes, node }) => resolveLoadImagePreview(workflow, nodeTypes, node),
  writeResult: ({ ref }, { workflow, nodeTypes, node, itemKey }, { updateNodeWidget }) => {
    const index = getWidgetIndexForInput(workflow, nodeTypes, node, 'image');
    if (index == null) throw new Error(t('This node has no image widget to update.'));
    updateNodeWidget(itemKey, index, formatImageWidgetValue(ref), 'image');
  },
});
