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
  /** A run loads this value as the file, so the file must exist. */
  active: boolean;
  /** Something else reads the value, or it may not be a file name at all. */
  kept: boolean;
  /** Changing the value changes what the loader gets. */
  feeds: boolean;
}

/** What a value's surroundings make of it; see FileWidget. */
type Use = Pick<FileWidget, 'active' | 'kept' | 'feeds'>;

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
  // A host can be entered by an output and left by its own setting, so the
  // widgets being visited and the outputs being followed are tracked apart.
  const visiting = new Set<string>();
  // The hosts entered by an output, innermost last. Each is left by its own inputs.
  const entered: { type: string; node: WorkflowNode; scope: string | null }[] = [];
  // Copies of one subgraph share their nodes, so the way in is part of the key.
  const key = (scope: string | null, node: WorkflowNode, part: string) =>
    `${entered.map(host => `${host.scope}:${host.node.id}`).join('/')}|${scope}:${node.id}:${part}`;
  const hostRuns = (node: WorkflowNode, scope: string | null) =>
    scope == null ? !isInertMode(node.mode) : activeScopes.has(scope);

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

  // `supplied`: a run takes the value from upstream instead of this widget.
  // `own`: with no supply, the widget's value counts. A linked host's does not.
  function visit(
    node: WorkflowNode,
    scope: string | null,
    name: string,
    index: number,
    use: Use,
    input?: WorkflowInput,
    direct = true,
  ): { value: unknown; live: boolean; supplied: boolean; own: boolean } | undefined {
    const visit = key(scope, node, `widget ${index}`);
    if (visiting.has(visit)) return;
    visiting.add(visit);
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
    const runs = (scope == null || activeScopes.has(scope))
      && (!isInertMode(node.mode) || node.type === 'PrimitiveNode' || nestedHost);
    const own = input === undefined || linkId == null;
    const target = { active: use.active && runs };
    const live = target.active;
    // Nothing passes through a host that does not run.
    const supplied = follow(scope, linkId, target, use.feeds && (runs || input === undefined), direct);
    found.push({
      node, name, widgetIndex: index, value, feeds: use.feeds,
      active: target.active && !supplied && own,
      kept: use.kept && (runs || input === undefined) && own,
    });
    visiting.delete(visit);
    return { value, live, supplied, own };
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

  // Visits every value upstream, and answers whether a run takes the target's
  // value from there. `reaches` is false once a muted node cuts the link: the
  // target then runs its own value. `direct` is false past a reroute or a
  // bypassed node, which a PrimitiveNode's value does not cross.
  function follow(
    scope: string | null,
    linkId: number | null | undefined,
    target: { active: boolean },
    reaches = true,
    direct = true,
    targetType?: string,
  ): boolean {
    if (linkId == null) return false;
    const definition = scope == null ? undefined : definitions.get(scope);
    const graph = definition ?? workflow;
    const link = graph.links?.find(entry => getLinkId(entry) === linkId);
    if (!link) return false;
    const id = getLinkOriginId(link);
    const slot = getLinkOriginSlot(link);
    if (definition && id === SUBGRAPH_INPUT_NODE_ID) {
      const boundary = definition.inputs?.[slot];
      if (!boundary?.name) return false;
      const from = entered.at(-1)?.type === definition.id ? entered.pop() : undefined;
      const instances = from ? [{ node: from.node, parentSubgraphId: from.scope }]
        : collectSubgraphInstances(workflow, definition.id);
      let covered = instances.length > 0;
      let activeFallback = false;
      const read = readers(definition.id, id, slot).length > 0;
      for (const { node, parentSubgraphId } of instances) {
        const index = getPlaceholderValueIndexForBoundarySlot(node, definition, slot, nodeTypes, definitions);
        const input = node.inputs?.find(entry => entry.name === boundary.name)
          ?? { name: boundary.name, type: boundary.type ?? '', link: null };
        if (index == null) {
          // A plain socket holds no value, but can still be linked.
          const runs = hostRuns(node, parentSubgraphId);
          const supplied = follow(parentSubgraphId, input.link, { active: target.active && runs }, reaches && runs, direct);
          if (!supplied && runs) {
            covered = false;
            activeFallback ||= target.active;
          }
          continue;
        }
        const host = visit(node, parentSubgraphId, input.name, index,
          { active: target.active && reaches, kept: read, feeds: reaches }, input, direct);
        // A null pad falls through at every level, just as it does in expansion.
        if (host?.supplied || (host?.own && host.value != null)) continue;
        // A copy that does not run needs no fallback.
        if (!hostRuns(node, parentSubgraphId)) continue;
        covered = false;
        activeFallback ||= !!host?.live;
      }
      if (from) entered.push(from);
      if (!reaches) return false;
      if (!covered && instances.length) target.active = activeFallback;
      return covered;
    }

    const source = graph.nodes.find(node => node.id === id);
    if (!source) return false;
    const output = key(scope, source, `output ${slot}`);
    if (visiting.has(output)) return false;
    const nested = definitions.get(source.type);
    // A broken file can hold a subgraph inside itself.
    if (nested && entered.some(host => host.node === source)) return false;
    // Stock opens a nested host in any mode. A PrimitiveNode writes to its
    // target in any mode.
    const inert = isInertMode(source.mode) && source.type !== 'PrimitiveNode' && !(nested && scope != null);
    let supplied = false;
    if (inert && source.mode === 4) {
      const type = targetType
        ?? String(graph.nodes.find(node => node.id === getLinkTargetId(link))?.inputs?.[getLinkTargetSlot(link)]?.type ?? getLinkType(link));
      const through = findBypassInputSlot(source, slot, String(source.outputs?.[slot]?.type), type);
      if (through !== null) {
        visiting.add(output);
        supplied = follow(scope, source.inputs?.[through]?.link, target, reaches, false);
        visiting.delete(output);
      }
    }
    // What an inert node holds is hidden all the same.
    const feeds = reaches && !inert;
    if (nested || PASS_THROUGH_VIRTUAL_NODES.has(source.type)) {
      if (inert && !nested) {
        if (source.mode === 2) follow(scope, source.inputs?.[slot]?.link, target, false, false);
        return supplied;
      }
      visiting.add(output);
      if (nested) entered.push({ type: nested.id, node: source, scope });
      const result = nested
        ? follow(nested.id, nested.outputs?.[slot]?.linkIds?.[0], target, feeds, direct)
        : follow(scope, source.inputs?.[slot]?.link, target, feeds, false, targetType
          ?? graph.nodes.find(node => node.id === getLinkTargetId(link))?.inputs?.[getLinkTargetSlot(link)]?.type);
      if (nested) entered.pop();
      visiting.delete(output);
      return supplied || result;
    }

    const read = readers(scope, id, slot).length > 0;
    if (source.type === 'PrimitiveNode') {
      const applied = reaches && direct;
      const primitive = visit(source, scope, 'value', 0, { active: target.active && applied, kept: read, feeds: applied });
      return applied && typeof primitive?.value === 'string';
    }
    const widgets = [...getWidgetDefinitions(nodeTypes, source), ...getInputWidgetDefinitions(nodeTypes, source)]
      .filter(entry => entry.type === 'STRING' || entry.type === 'COMBO');
    const named = widgets.find(entry => entry.name === source.outputs?.[slot]?.name)
      ?? widgets.find(entry => entry.name === 'value');
    // A node's only setting may be the file it passes on, or what it finds one by.
    const widget = named ?? (widgets.length === 1 ? widgets[0] : undefined);
    if (widget) {
      visit(source, scope, widget.inputName ?? widget.name, widget.widgetIndex,
        { active: target.active && feeds && !!named, kept: !named || (read && !inert), feeds });
    }
    // A connected backend node replaces the target widget at execution. The
    // target keeps its own value for when it is disconnected.
    return supplied || feeds;
  }

  visit(target.node, target.subgraphId, name, widgetIndex, { active: true, kept: false, feeds: true });
  return found;
}
