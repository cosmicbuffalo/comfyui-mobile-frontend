/**
 * A promoted DynamicCombo or Autogrow group: stock binds the group to the
 * subgraph node, which then owns `owner.child` inputs holding their own links
 * and values (dynamicWidgets.bindPromotedDynamicInput).
 *
 * While a workflow is open the children sit after the boundary's slots, so a
 * slot index still is a boundary index, and their values sit in
 * `host_group_values` by name, so `widgets_values` still holds one value per
 * boundary widget. `joinHostGroups` puts both back in stock's layout on the way
 * out; `splitHostGroupValues` is its inverse, run by the load's normalization.
 */
import type { Workflow, WorkflowInput, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { namedValuesRestoreEnabled } from '@/utils/stockSettings';
import { createChildInput, type HostGroupLayout } from '@/utils/hostGroupLayout';

export const HOST_GROUP_VALUES = 'host_group_values';

/**
 * A group child has no place in `widgets_values`, so its widget is addressed by
 * the input it belongs to, above any index that array can reach.
 */
export const HOST_CHILD_INDEX = 1_000_000;

/** The node with a child's value written, or null when the index is not a child's. */
export function writeHostChildValue(node: WorkflowNode, widgetIndex: number, value: unknown): WorkflowNode | null {
  const input = widgetIndex < HOST_CHILD_INDEX ? undefined : node.inputs[widgetIndex - HOST_CHILD_INDEX];
  if (!input) return null;
  return { ...node, [HOST_GROUP_VALUES]: { ...(node as HostGroupNode).host_group_values, [input.name]: value } } as WorkflowNode;
}

export type HostGroupNode = WorkflowNode & { host_group_values?: Record<string, unknown> };

/** A node in the expanded graph whose groups' children stock does not send. */
export type SuppressedGroupNode = WorkflowNode & { unowned_groups?: string[]; fed_inputs?: string[] };

/** The boundary input a host input is a child of, by name. */
export function groupOwnerName(name: string, definition: WorkflowSubgraphDefinition): string | undefined {
  const boundary = definition.inputs ?? [];
  if (boundary.some((input) => input.name === name)) return undefined;
  return boundary.find((input) => name.startsWith(`${input.name}.`))?.name;
}

/** The child inputs a host keeps: those whose boundary input still feeds something. */
export function hostGroupChildren(inputs: WorkflowInput[], definition: WorkflowSubgraphDefinition): WorkflowInput[] {
  return inputs.filter((input) => {
    const owner = groupOwnerName(input.name, definition);
    if (owner === undefined) return false;
    const slot = definition.inputs!.findIndex((entry) => entry.name === owner);
    return (definition.links ?? []).some((link) => link.origin_id === -10 && link.origin_slot === slot);
  });
}

/** Boundary names whose group this host owns children of. */
export function ownedGroups(node: WorkflowNode, definition: WorkflowSubgraphDefinition): Set<string> {
  return new Set((node.inputs ?? []).flatMap((input) => groupOwnerName(input.name, definition) ?? []));
}

/** Whether any instance of a definition owns children of this boundary input. */
export function isOwnedGroup(workflow: Workflow, definition: WorkflowSubgraphDefinition, boundarySlot: number): boolean {
  const name = definition.inputs?.[boundarySlot]?.name;
  if (name === undefined) return false;
  return [workflow.nodes, ...(workflow.definitions?.subgraphs ?? []).map((entry) => entry.nodes ?? [])]
    .some((nodes) => nodes.some((node) => node.type === definition.id && ownedGroups(node, definition).has(name)));
}

/** Whether a node in a definition holds a group some instance owns children of. */
export function feedsOwnedGroup(workflow: Workflow, definitionId: string, nodeId: number): boolean {
  const definition = workflow.definitions?.subgraphs?.find((entry) => entry.id === definitionId);
  return Boolean(definition?.links?.some((link) =>
    link.origin_id === -10 && link.target_id === nodeId && isOwnedGroup(workflow, definition, link.origin_slot)));
}

/**
 * Lift the children's values out of a host as saved, whose `widgets_values`
 * follows its widget inputs in order, and give it every child stock would.
 * Without definitions to derive them from, only an array that matches the
 * listed inputs can be read; any other is left for when they arrive.
 */
export function splitHostGroupValues(
  node: WorkflowNode,
  savedInputs: WorkflowInput[],
  definition: WorkflowSubgraphDefinition,
  layout: HostGroupLayout | null,
): { node: WorkflowNode; children: WorkflowInput[] } {
  const listed = hostGroupChildren(savedInputs, definition);
  const split = (node as HostGroupNode).host_group_values;
  if (split) {
    const names = new Set(listed.map((input) => input.name));
    const kept = Object.fromEntries(Object.entries(split).filter(([name]) => names.has(name)));
    const same = Object.keys(kept).length === Object.keys(split).length;
    return { node: same ? node : { ...node, [HOST_GROUP_VALUES]: kept } as WorkflowNode, children: listed };
  }

  if (layout) {
    const derived = layout.children.map((child) => listed.find((input) => input.name === child.name) ?? createChildInput(child));
    const others = listed.filter((input) => !layout.owners.has(groupOwnerName(input.name, definition)!));
    const childValues = Object.fromEntries(layout.children.flatMap((child) =>
      child.value === undefined ? [] : [[child.name, child.value]]));
    return {
      node: {
        ...node,
        ...(Array.isArray(node.widgets_values) ? { widgets_values: layout.own } : {}),
        [HOST_GROUP_VALUES]: childValues,
      } as WorkflowNode,
      children: [...derived, ...others],
    };
  }

  const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
  const widgetInputs = savedInputs.filter((input) => input.widget);
  if (!listed.length || values.length > widgetInputs.length) return { node, children: listed };
  const names = new Set(listed.map((input) => input.name));
  const named = namedValuesRestoreEnabled()
    ? (node as unknown as { widgets_values_named?: Record<string, unknown> }).widgets_values_named
    : undefined;
  const childValues: Record<string, unknown> = {};
  const childSlots = new Set<number>();
  widgetInputs.forEach((input, index) => {
    if (!names.has(input.name)) return;
    childSlots.add(index);
    const value = named && input.name in named ? named[input.name] : values[index];
    if (value !== undefined) childValues[input.name] = value;
  });
  return {
    node: {
      ...node,
      ...(Array.isArray(node.widgets_values) ? { widgets_values: values.filter((_value, index) => !childSlots.has(index)) } : {}),
      [HOST_GROUP_VALUES]: childValues,
    } as WorkflowNode,
    children: listed,
  };
}

/** Stock's input order: each boundary slot, then the children it owns. */
function joinHost(node: HostGroupNode, definition: WorkflowSubgraphDefinition) {
  const boundaryCount = definition.inputs?.length ?? 0;
  const boundary = node.inputs.slice(0, boundaryCount);
  const children = node.inputs.slice(boundaryCount);
  const inputs = boundary.flatMap((input) => [input, ...children.filter((child) => child.name.startsWith(`${input.name}.`))]);
  inputs.push(...children.filter((child) => !inputs.includes(child)));

  const own = Array.isArray(node.widgets_values) ? [...node.widgets_values] : [];
  let next = 0;
  const held: unknown[] = inputs.filter((input) => input.widget).map((input) =>
    (children.includes(input) ? node.host_group_values![input.name] : own[next++]));
  held.push(...own.slice(next));
  // Stock reads a null as a value, and keeps the interior's only past the end.
  while (held.length && held[held.length - 1] === undefined) held.pop();
  const values = held.map((value) => value ?? null);

  const joined = { ...node, inputs, widgets_values: values } as HostGroupNode;
  delete joined.host_group_values;
  return { node: joined, slots: node.inputs.map((input) => inputs.indexOf(input)) };
}

/** Put every host's children back where stock saves them, links included. */
export function joinHostGroups(workflow: Workflow): { workflow: Workflow; joined: Set<WorkflowNode> } {
  const definitions = new Map((workflow.definitions?.subgraphs ?? []).map((definition) => [definition.id, definition]));
  const joined = new Set<WorkflowNode>();
  const join = (nodes: WorkflowNode[]) => {
    const slots = new Map<number, number[]>();
    const next = nodes.map((node: HostGroupNode) => {
      const definition = definitions.get(node.type);
      if (!definition || !node.host_group_values) return node;
      const result = joinHost(node, definition);
      slots.set(node.id, result.slots);
      joined.add(result.node);
      return result.node;
    });
    return { nodes: slots.size ? next : nodes, slots };
  };

  const root = join(workflow.nodes);
  const subgraphs = workflow.definitions?.subgraphs?.map((definition) => {
    const inner = join(definition.nodes ?? []);
    if (!inner.slots.size) return definition;
    return {
      ...definition,
      nodes: inner.nodes,
      links: (definition.links ?? []).map((link) => {
        const slot = inner.slots.get(link.target_id)?.[link.target_slot];
        return slot === undefined || slot === link.target_slot ? link : { ...link, target_slot: slot };
      }),
    };
  });
  if (!joined.size) return { workflow, joined };
  const links = (workflow.links ?? []).map((link) => {
    const slot = root.slots.get(link[3])?.[link[4]];
    if (slot === undefined || slot === link[4]) return link;
    const next = [...link] as typeof link;
    next[4] = slot;
    return next;
  });
  return { workflow: { ...workflow, nodes: root.nodes, links, ...(subgraphs ? { definitions: { ...workflow.definitions, subgraphs } } : {}) }, joined };
}

export const hasHostGroupInputs = (workflow: Workflow): boolean => {
  const definitions = new Map((workflow.definitions?.subgraphs ?? []).map((definition) => [definition.id, definition]));
  return [workflow.nodes, ...(workflow.definitions?.subgraphs ?? []).map((definition) => definition.nodes ?? [])]
    .some((nodes) => nodes.some((node) => {
      const definition = definitions.get(node.type);
      return definition && hostGroupChildren(node.inputs ?? [], definition).length > 0;
    }));
};
