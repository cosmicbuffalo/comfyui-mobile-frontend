import type { NodeTypes, Workflow, WorkflowInput, WorkflowNode } from '@/api/types';
import { collectSubgraphInstances } from '@/utils/boundarySlotLabels';
import { getLinkId, getLinkOriginId, getLinkOriginSlot, getLinkTargetId, getLinkTargetSlot, getLinkType, SUBGRAPH_INPUT_NODE_ID } from '@/utils/canonicalWorkflowOps';
import { isInertMode, resolvePromotedInlineValue } from '@/utils/expandWorkflowSubgraphs';
import { PASS_THROUGH_VIRTUAL_NODES } from '@/utils/setGetNodes';
import {
  getInputWidgetDefinitions,
  getPlaceholderValueIndexForBoundarySlot,
  getSubgraphDefinitionsMap,
  getWidgetDefinitions,
} from '@/utils/widgetDefinitions';
import { findBypassInputSlot } from '@/utils/workflowInputs/promptInputs';
import { getWidgetValue } from '@/utils/workflowInputs/widgetSlots';
import type { ScopedNode } from '@/utils/workflowNodes';

export interface FileWidget {
  node: WorkflowNode;
  name: string;
  widgetIndex: number;
  value: unknown;
  active: boolean;
  // Set only when no instance reads this slot. Its old file may no longer exist.
  replacement?: string;
}

/** Follow a file widget out through each instance, including links into its host. */
export function fileWidgetSources(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  target: ScopedNode,
  name: string,
  widgetIndex: number,
): FileWidget[] {
  const definitions = getSubgraphDefinitionsMap(workflow);
  const found: FileWidget[] = [];
  const visiting = new Set<WorkflowNode>();

  // Stock skips inactive hosts at the root but opens every nested host
  // when expanding a live root instance.
  const activeScopes = new Set<string>();
  function expand(type: string) {
    const definition = definitions.get(type);
    if (!definition || activeScopes.has(type)) return;
    activeScopes.add(type);
    for (const node of definition.nodes ?? []) expand(node.type);
  }
  if (definitions.size) {
    for (const node of workflow.nodes) if (!isInertMode(node.mode)) expand(node.type);
  }

  function visit(
    node: WorkflowNode,
    scope: string | null,
    name: string,
    index: number,
    input?: WorkflowInput,
    active = true,
  ): FileWidget | undefined {
    if (visiting.has(node)) return;
    visiting.add(node);
    const value = input ? resolvePromotedInlineValue(node, input, index) : getWidgetValue(node, name, index);
    const slot = input ?? node.inputs?.find(entry => (entry.widget?.name ?? entry.name) === name);
    // Expansion reads the definition's link table even when a saved input
    // has lost its link id.
    const inputIndex = slot ? node.inputs?.indexOf(slot) : -1;
    const linkId = scope && inputIndex >= 0
      ? definitions.get(scope)?.links?.find(link => link.target_id === node.id && link.target_slot === inputIndex)?.id
      : slot?.link;
    // A PrimitiveNode writes to its target in any mode.
    const nestedHost = input !== undefined && scope != null;
    const live = active && (scope == null || activeScopes.has(scope))
      && (!isInertMode(node.mode) || node.type === 'PrimitiveNode' || nestedHost);
    const widget: FileWidget = { node, name, widgetIndex: index, value, active: live };
    widget.replacement = follow(scope, linkId, widget);
    found.push(widget);
    visiting.delete(node);
    return widget;
  }

  // The types of the inputs a run feeds from this output, through reroutes,
  // bypassed nodes and subgraph hosts, as the prompt builder resolves them.
  // An input it cannot settle counts as read.
  function readers(scope: string | null, id: number, slot: number, seen = new Set<string>()): string[] {
    const key = `${scope}:${id}:${slot}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const graph = scope == null ? workflow : definitions.get(scope);
    return (graph?.links ?? []).flatMap(link => {
      if (getLinkOriginId(link) !== id || getLinkOriginSlot(link) !== slot) return [];
      const reader = graph!.nodes.find(node => node.id === getLinkTargetId(link));
      const into = getLinkTargetSlot(link);
      const type = String(reader?.inputs?.[into]?.type ?? getLinkType(link));
      if (!reader) return [type, '*'];
      const nested = definitions.get(reader.type);
      const open = nested && scope != null; // stock opens a nested host in any mode
      if (reader.mode === 2 && !open) return [];
      if (reader.mode === 4 && !open) {
        return (reader.outputs ?? []).flatMap((output, index) =>
          readers(scope, reader.id, index, seen).filter(target =>
            findBypassInputSlot(reader, index, String(output.type), target) === into));
      }
      if (PASS_THROUGH_VIRTUAL_NODES.has(reader.type)) return readers(scope, reader.id, into, seen);
      if (nested) {
        const boundary = nested.inputs?.findIndex(input => input.name === reader.inputs?.[into]?.name) ?? -1;
        if (boundary < 0) return [type, '*'];
        const inner = readers(nested.id, SUBGRAPH_INPUT_NODE_ID, boundary, seen);
        return inner.length ? [...inner, type] : [];
      }
      return [type];
    });
  }

  // `reaches` is false once a muted node cuts the link: the target then runs its
  // own value, and what lies upstream is only visited. `direct` is false past a
  // reroute, which a PrimitiveNode's value does not cross.
  function follow(
    scope: string | null,
    linkId: number | null | undefined,
    target: FileWidget,
    reaches = true,
    direct = true,
  ): string | undefined {
    if (linkId == null) return;
    const definition = scope == null ? undefined : definitions.get(scope);
    const graph = definition ?? workflow;
    const link = graph.links?.find(entry => getLinkId(entry) === linkId);
    if (!link) return;
    const id = getLinkOriginId(link);
    const slot = getLinkOriginSlot(link);
    if (definition && id === SUBGRAPH_INPUT_NODE_ID) {
      const boundary = definition.inputs?.[slot];
      if (!boundary?.name) return;
      const instances = collectSubgraphInstances(workflow, definition.id);
      if (!instances.length) return;
      let covered = true;
      let activeFallback = false;
      let replacement = '';
      for (const { node, parentSubgraphId } of instances) {
        const index = getPlaceholderValueIndexForBoundarySlot(node, definition, slot, nodeTypes, definitions);
        if (index == null) return;
        const input = node.inputs?.find(entry => entry.name === boundary.name)
          ?? { name: boundary.name, type: boundary.type ?? '', link: null };
        const host = visit(node, parentSubgraphId, input.name, index, input, target.active && reaches);
        if (host?.replacement !== undefined) continue;
        // A null pad falls through at every level, just as it does in expansion.
        if (host?.value == null) {
          covered = false;
          activeFallback ||= !!host?.active;
        } else if (typeof host.value === 'string') replacement ||= host.value;
      }
      if (!reaches) return;
      if (!covered) target.active = activeFallback;
      return covered ? replacement : undefined;
    }

    const source = graph.nodes.find(node => node.id === id);
    if (!source || visiting.has(source)) return;
    // A PrimitiveNode writes to its target in any mode.
    if (source.mode === 2 && source.type !== 'PrimitiveNode') reaches = false;
    const nested = definitions.get(source.type);
    if (nested || PASS_THROUGH_VIRTUAL_NODES.has(source.type)) {
      visiting.add(source);
      const result = nested
        ? follow(nested.id, nested.outputs?.[slot]?.linkIds?.[0], target, reaches, direct)
        : follow(scope, source.inputs?.[slot]?.link, target, reaches, false);
      visiting.delete(source);
      return result;
    }

    if (source.type === 'PrimitiveNode') {
      const applied = reaches && direct;
      const read = (target.active && applied) || readers(scope, id, slot).length > 0;
      const primitive = visit(source, scope, 'value', 0, undefined, read);
      return applied && typeof primitive?.value === 'string' ? primitive.value : undefined;
    }
    const widgets = [...getWidgetDefinitions(nodeTypes, source), ...getInputWidgetDefinitions(nodeTypes, source)]
      .filter(entry => entry.type === 'STRING' || entry.type === 'COMBO');
    const widget = widgets.find(entry => entry.name === source.outputs?.[slot]?.name)
      ?? widgets.find(entry => entry.name === 'value') ?? (widgets.length === 1 ? widgets[0] : undefined);
    if (!widget) return;
    const name = widget.inputName ?? widget.name;
    const read = (target.active && reaches) || readers(scope, id, slot).length > 0;
    visit(source, scope, name, widget.widgetIndex, undefined, read);
    // A connected backend node replaces the target widget at execution. The
    // target keeps its own value for when it is disconnected.
    if (reaches && !isInertMode(source.mode)) target.active = false;
  }

  visit(target.node, target.subgraphId, name, widgetIndex);
  return found;
}
