/**
 * A node inside a subgraph whose DynamicCombo selector is fed from a subgraph
 * input has no child widgets in stock (dynamicWidgets ownsChildren), so its
 * saved array and name map hold none: the subgraph node owns them.
 *
 * While a workflow is open the node has its usual slots, filled with defaults,
 * so every slot index means what it does elsewhere; the save takes them out
 * again. A file that does hold them is left as it is.
 */
import type { NodeTypeDefinition, NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { DYNAMIC_COMBO_V3 } from '@/utils/workflowInputs/comboValues';
import { upperTypeName } from '@/utils/workflowInputs/typeName';
import { walkWidgetSlots } from '@/utils/workflowInputs/widgetSlotWalk';

export type FedGroupNode = WorkflowNode & { absent_group_slots?: string[] };

function fedSelectors(node: WorkflowNode, typeDef: NodeTypeDefinition): string[] {
  const inputs = node.inputs ?? [];
  return inputs.filter((input) => {
    const spec = typeDef.input?.required?.[input.name] ?? typeDef.input?.optional?.[input.name];
    return input.link != null && spec && upperTypeName(spec[0]) === DYNAMIC_COMBO_V3
      && !inputs.some((child) => child.link != null && child.name.startsWith(`${input.name}.`));
  }).map((input) => input.name);
}

const isChild = (name: string, groups: string[]) => groups.some((group) => name.startsWith(`${group}.`));

/** The marked groups whose selector is still fed, so stock has no children for them. */
export function fedGroups(node: WorkflowNode): string[] {
  const absent = (node as FedGroupNode).absent_group_slots;
  if (!absent) return [];
  return absent.filter((group) => (node.inputs ?? []).some((input) => input.name === group && input.link != null)
    && !(node.inputs ?? []).some((input) => input.link != null && input.name.startsWith(`${group}.`)));
}

/** Whether stock would draw no widget of this name on the node. */
export function isAbsentGroupChild(node: WorkflowNode, name: string): boolean {
  return isChild(name, fedGroups(node));
}

/** Walk the node's slots, reading `values` as an array that has none for the children. */
function walkWithout(
  node: WorkflowNode,
  typeDef: NodeTypeDefinition,
  groups: string[],
  values: unknown[],
  named: Record<string, unknown> | undefined,
) {
  let next = 0;
  const slots = walkWidgetSlots(typeDef, node, (entry) => {
    if (isChild(entry.name, groups)) return { value: entry.fallback };
    const at = next < values.length ? values[next] : entry.fallback;
    next += 1;
    return { value: named && entry.name in named ? named[entry.name] : at };
  });
  return { slots, own: slots.filter((slot) => !isChild(slot.name, groups)) };
}

/** The node with its children's slots filled in, or null when the file holds them. */
export function fillFedGroupSlots(
  node: WorkflowNode,
  typeDef: NodeTypeDefinition,
  named: Record<string, unknown> | undefined,
): FedGroupNode | null {
  if ((node as FedGroupNode).absent_group_slots || !Array.isArray(node.widgets_values)) return null;
  const groups = fedSelectors(node, typeDef);
  if (!groups.length || (named && Object.keys(named).some((name) => isChild(name, groups)))) return null;
  const { slots, own } = walkWithout(node, typeDef, groups, node.widgets_values, named);
  // With no map to say so, only an array too short for them lacks them.
  if (slots.length === own.length || (!named && node.widgets_values.length > own.length)) return null;
  return { ...node, widgets_values: slots.map((slot) => slot.value), absent_group_slots: groups };
}

/** The names and values stock saves for a filled node. */
export function emptyFedGroupSlots(node: FedGroupNode, typeDef: NodeTypeDefinition) {
  // A selector no longer fed has its children back, so they are saved.
  const fed = fedSelectors(node, typeDef);
  const groups = node.absent_group_slots!.filter((group) => fed.includes(group));
  const values = node.widgets_values as unknown[];
  const slots = walkWidgetSlots(typeDef, node, (_entry, index) => ({ value: values[index] }))
    .filter((slot) => !isChild(slot.name, groups));
  const bare: FedGroupNode = { ...node, widgets_values: slots.map((slot) => slot.value) };
  delete bare.absent_group_slots;
  return { node: bare, names: slots.map((slot) => slot.name), values: bare.widgets_values as unknown[] };
}

/** Fill every such node of a copy in stock's layout that is going to be read again. */
export function fillFedGroups(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  let touched = false;
  const fill = (nodes: WorkflowNode[]) => {
    let changed = false;
    const next = nodes.map((node) => {
      const typeDef = nodeTypes?.[node.type];
      const named = (node as { widgets_values_named?: Record<string, unknown> }).widgets_values_named;
      const filled = typeDef?.input ? fillFedGroupSlots(node, typeDef, named) : null;
      changed ||= filled !== null;
      return filled ?? node;
    });
    touched ||= changed;
    return changed ? next : nodes;
  };
  const nodes = fill(workflow.nodes);
  const subgraphs = workflow.definitions?.subgraphs?.map((definition) => {
    const inner = definition.nodes ?? [];
    const next = fill(inner);
    return next === inner ? definition : { ...definition, nodes: next };
  });
  return touched ? { ...workflow, nodes, definitions: subgraphs ? { ...workflow.definitions, subgraphs } : workflow.definitions } : workflow;
}
