// Which node types might carry a desktop panel. Kept free of the runtime so
// the app can decide whether to load the extension host at all.

import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { NATIVE_NODE_TYPES } from './nativeNodeTypes.generated';
import { isUnhandledNodeType } from '@/utils/missingNodes';
import { collectAllWorkflowNodes } from '@/utils/workflowNodes';

export function packOfModule(pythonModule: string | undefined): string | null {
  if (!pythonModule) return null;
  const parts = pythonModule.split('.');
  return parts[0] === 'custom_nodes' && parts[1] ? parts[1] : null;
}

export function workflowNodeTypes(workflow: Workflow): Set<string> {
  const types = new Set<string>();
  for (const node of workflow.nodes ?? []) types.add(node.type);
  for (const subgraph of workflow.definitions?.subgraphs ?? []) for (const node of subgraph.nodes ?? []) types.add(node.type);
  return types;
}

/**
 * Server-resolved pack (its /extensions/ key) per node type, from
 * /mobile/api/node-packs. `null` means the type has no frontend scripts.
 */
export type NodePackMap = Record<string, string | null>;

/**
 * The pack whose scripts belong to a node type: the server's answer when it
 * has one, else the folder `python_module` names. That name can be wrong (a
 * pack re-exporting ComfyUI's mappings claims every earlier node) and may
 * differ from the web key (a pyproject name), hence the server's map.
 */
export function packOfType(type: string, nodeTypes: NodeTypes, packMap?: NodePackMap): string | null {
  if (packMap && type in packMap) return packMap[type];
  return packOfModule(nodeTypes[type]?.python_module);
}

/**
 * Whether this app has no panel of its own for the node: a custom node's, or
 * one with no server definition that some pack's scripts may register
 * client-side (its pack comes from the server's map only).
 */
export function candidateTest(workflow: Workflow, nodeTypes: NodeTypes): (node: WorkflowNode) => boolean {
  const subgraphIds = new Set((workflow.definitions?.subgraphs ?? []).map((sg) => sg.id));
  return (node) => !!node?.type && !subgraphIds.has(node.type)
    && (isUnhandledNodeType(node, nodeTypes) || (!NATIVE_NODE_TYPES.has(node.type) && !!packOfModule(nodeTypes[node.type]?.python_module)));
}

export function candidateTypes(workflow: Workflow, nodeTypes: NodeTypes): string[] {
  const isCandidate = candidateTest(workflow, nodeTypes);
  return [...new Set(collectAllWorkflowNodes(workflow).filter(isCandidate).map((node) => node.type))];
}

/** Custom-node packs owning a type in the workflow that this app has no panel of its own for. */
export function candidatePacks(workflow: Workflow, nodeTypes: NodeTypes, packMap?: NodePackMap): Set<string> {
  const packs = new Set<string>();
  for (const type of candidateTypes(workflow, nodeTypes)) {
    const pack = packOfType(type, nodeTypes, packMap);
    if (pack) packs.add(pack);
  }
  return packs;
}
