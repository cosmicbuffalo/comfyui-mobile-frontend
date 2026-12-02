import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { isWidgetBackedInput } from './workflowInputs/defaultInputs';

/**
 * Inputs whose widget marker the pack's own desktop script deletes once the node
 * is configured, so desktop neither saves a marker nor promotes the input through
 * a subgraph boundary. Pixaroma's text joins draw their own boxes over text_1..4
 * (`js/text_join/fields.mjs`).
 */
const UNMARKED_BY_PACK_SCRIPT: Record<string, RegExp> = {
  PixaromaTextJoinTwo: /^text_[1-4]$/,
  PixaromaTextJoinThree: /^text_[1-4]$/,
  PixaromaTextJoinFour: /^text_[1-4]$/,
};

/** litegraphService.configure restores schema-owned widget markers on load. */
export function restoreSchemaWidgetInputs(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  if (!nodeTypes) return workflow;
  const restore = (nodes: WorkflowNode[]) => nodes.map(node => {
    const schema = nodeTypes[node.type];
    if (!schema) return node;
    let changed = false;
    const inputs = (node.inputs ?? []).map(input => {
      const definition = schema.input?.required?.[input.name] ?? schema.input?.optional?.[input.name];
      if (!definition || input.widget || definition[1]?.socketless === true || !isWidgetBackedInput(...definition)) return input;
      if (UNMARKED_BY_PACK_SCRIPT[node.type]?.test(input.name)) return input;
      changed = true;
      return { ...input, widget: { name: input.name } };
    });
    return changed ? { ...node, inputs } : node;
  });
  return {
    ...workflow,
    nodes: restore(workflow.nodes),
    ...(workflow.definitions ? { definitions: { ...workflow.definitions, subgraphs: workflow.definitions.subgraphs?.map(definition => ({
      ...definition, nodes: restore(definition.nodes ?? []),
    })) } } : {}),
  };
}
