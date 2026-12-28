/**
 * Stock's saved widget values: `widgets_values` by position and
 * `widgets_values_named` by widget name (LGraphNode.serialize/configure,
 * ComfyUI_frontend 1.61.21).
 *
 * This app keeps only the positional array while a workflow is open. A node
 * that still carries the named map is one whose definition has not been seen:
 * `restoreWidgetValues` folds the map into the array once it is, and
 * `writeNamedWidgetValues` regenerates it from the array on the way out.
 */
import { emptyFedGroupSlots, fillFedGroups, fillFedGroupSlots, type FedGroupNode } from '@/utils/fedGroupSlots';
import type { NodeTypeDefinition, NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { namedValuesRestoreEnabled } from '@/utils/stockSettings';
import { normalizeSubgraphPlaceholders } from '@/utils/normalizeSubgraphPlaceholders';
import { restoreSchemaWidgetInputs } from '@/utils/restoreSchemaWidgetInputs';
import { hasHostGroupInputs, joinHostGroups } from '@/utils/hostGroups';
import { readInnerSeedValue } from '@/utils/instanceWidgetValues';
import { getInputWidgetDefinitions, getSubgraphBoundaryWidgetSlots, getSubgraphDefinitionsMap, getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { isGetNode, isSetNode } from '@/utils/setGetNodes';
import { coerceRestoredWidgetValue } from '@/utils/workflowInputs/coerceRestoredWidgetValue';
import { walkWidgetSlots, type WidgetSlot } from '@/utils/workflowInputs/widgetSlotWalk';
import { getNodeWidgetIndexMap, isRecord } from '@/utils/workflowInputs/widgetSlots';
import { learnedWidgetOrderMap } from '@/utils/workflowInputs/widgetOrders';

const NAMED = 'widgets_values_named';
const PRIMITIVE_NAMES = ['value', 'control_after_generate', 'control_filter_list'];

type Values = unknown[] | Record<string, unknown> | undefined;
type Named = Record<string, unknown>;

const namedMap = (node: WorkflowNode): Named | undefined => {
  const named = (node as unknown as Named)[NAMED];
  return isRecord(named) ? named : undefined;
};

function withoutMap(node: WorkflowNode): WorkflowNode {
  if (!(NAMED in node)) return node;
  const rest = { ...node } as WorkflowNode & Named;
  delete rest[NAMED];
  return rest;
}

/** A pack's scripts can add or move widgets the schema does not show. */
const isPackNode = (typeDef: NodeTypeDefinition) => Boolean(typeDef.python_module?.startsWith('custom_nodes'));

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether the map's entries, in its own order, are exactly the positional values. */
function agrees(values: Values, named: Named): boolean {
  return Array.isArray(values) && sameValue(Object.values(named), values);
}

function primitiveNames(node: WorkflowNode, named: Named): string[] {
  const keys = Object.keys(named).filter((key) => !PRIMITIVE_NAMES.includes(key));
  // Stock may name the value after the widget the node feeds.
  return 'value' in named || keys.length !== 1 ? PRIMITIVE_NAMES : [keys[0], ...PRIMITIVE_NAMES.slice(1)];
}

function isFrontendNode(node: WorkflowNode) {
  return node.type === 'PrimitiveNode' || node.type === 'Note' || node.type === 'MarkdownNote';
}

/** Restore one node that is not a subgraph instance. */
function restoreNode(node: WorkflowNode, typeDef: NodeTypeDefinition | undefined, workflow: Workflow): WorkflowNode {
  const useNamed = namedValuesRestoreEnabled();
  const named = useNamed ? namedMap(node) : undefined;
  const values = node.widgets_values as Values;
  const finish = (next: Values) => {
    const stripped = withoutMap(node);
    return next === undefined || sameValue(next, values) ? stripped : { ...stripped, widgets_values: next as unknown[] };
  };

  if (isFrontendNode(node)) {
    const next = Array.isArray(values) ? [...values] : [];
    if (node.type === 'PrimitiveNode') {
      const type = String(node.outputs?.[0]?.type ?? '').toUpperCase();
      if (named) primitiveNames(node, named).forEach((name, index) => { if (name in named) next[index] = named[name]; });
      if (next.length) next[0] = coerceRestoredWidgetValue(type, undefined, next[0]);
    } else if (named) {
      const text = 'text' in named ? named.text : named.markdown;
      if (text !== undefined) next[0] = text;
    }
    return finish(values === undefined && next.length === 0 ? undefined : next);
  }
  // Not installed: stock writes the saved node back as it was.
  if (!typeDef?.input) return node;

  const filled = fillFedGroupSlots(node, typeDef, named);
  if (filled) return withoutMap(filled);

  if (values && !Array.isArray(values)) {
    const next: Named = { ...values, ...named };
    for (const slot of walkWidgetSlots(typeDef, node, (entry) => (entry.kind === 'extra' && !(entry.name in next) ? null : { value: next[entry.name] ?? entry.fallback }))) {
      if (slot.name in next) next[slot.name] = coerceRestoredWidgetValue(slot.type, slot.options, next[slot.name]);
    }
    return finish(next);
  }

  const positional = values ?? [];
  const order = getNodeWidgetIndexMap(workflow, node);
  if (order) {
    const next = [...positional];
    const types = new Map(walkWidgetSlots(typeDef, node, (entry) => (entry.kind === 'extra' && !(entry.name in order) ? null : { value: positional[order[entry.name]] ?? entry.fallback })).map((slot) => [slot.name, slot]));
    for (const [name, index] of Object.entries(order)) {
      if (named && name in named) next[index] = named[name];
      if (index < next.length) next[index] = coerceRestoredWidgetValue(types.get(name)?.type, types.get(name)?.options, next[index]);
    }
    return finish(next);
  }

  const pack = isPackNode(typeDef);
  if (named) {
    const slots = walkWidgetSlots(typeDef, node, (entry) => {
      if (entry.name in named) return { value: named[entry.name] };
      // A file saved where the rebuilt control took the bare name.
      if (entry.replaces && entry.replaces in named) return { value: named[entry.replaces] };
      // Stock leaves a widget the map does not name as it was created. A slot a
      // pack or an upload button may not have at all is not invented.
      if (entry.kind === 'extra' || (entry.kind === 'seedControl' && pack)) return null;
      return { value: entry.fallback };
    });
    const keys = Object.keys(named);
    // Already saved in these names' order: keep what else the array holds.
    const aligned = agrees(positional, named) && slots.length <= keys.length && slots.every((slot, index) => slot.name === keys[index]);
    const known = new Set(slots.map((slot) => slot.name));
    if (aligned) {
      const next = [...positional];
      slots.forEach((slot, index) => { next[index] = coerceRestoredWidgetValue(slot.type, slot.options, next[index]); });
      return finish(next);
    }
    // A pack's scripts may save its widgets in another order than its schema,
    // and no map is written for it, so an array of the map's length keeps the
    // map's order; only one the map has outgrown is laid out by the schema.
    if (slots.length && (!pack || (keys.length !== positional.length && keys.every((key) => known.has(key))))) {
      return finish(slots.map((slot) => coerceRestoredWidgetValue(slot.type, slot.options, slot.value)));
    }
    if (keys.length === positional.length) {
      const byName = new Map(slots.map((slot) => [slot.name, slot]));
      return finish(keys.map((key) => coerceRestoredWidgetValue(byName.get(key)?.type, byName.get(key)?.options, named[key])));
    }
  }

  if (pack && !positional.some((value) => typeof value === 'string')) return finish(values);
  const next = pack ? [...positional] : withControls(typeDef, node, positional);
  const slots = walkWidgetSlots(typeDef, node, readPositional(next));
  // With a pack node only a layout that accounts for every value says which is which.
  if (pack && slots.length !== positional.length) return finish(values);
  slots.forEach((slot, index) => {
    if (index < next.length) next[index] = coerceRestoredWidgetValue(slot.type, slot.options, next[index]);
  });
  return finish(values === undefined ? undefined : next);
}

/**
 * Stock reads a core node strictly by position: in a save that lacks the
 * control after a seed, the next value lands there. It names no mode, so the
 * seed stays put, which is what `fixed` says to the rest of this app.
 */
function withControls(typeDef: NodeTypeDefinition, node: WorkflowNode, positional: unknown[]): unknown[] {
  const next = [...positional];
  const read = readPositional(next);
  walkWidgetSlots(typeDef, node, (entry, index) => {
    if (entry.kind === 'seedControl' && index < next.length && next[index] !== null && typeof next[index] !== 'string') next[index] = 'fixed';
    return read(entry, index);
  });
  return next;
}

/** Walk a saved array in place: what is at each position decides branches and optional slots. */
function readPositional(positional: unknown[]) {
  return (entry: Omit<WidgetSlot, 'value'>, index: number) => {
    const inRange = index < positional.length;
    const value = inRange ? positional[index] : entry.fallback;
    // Optional widgets are taken only where the array shows them: a control or
    // button a saved node lacks has the next widget's value in its place.
    if (entry.kind === 'extra' && !(inRange && (value === null || typeof value === typeof entry.fallback))) return null;
    if (entry.kind === 'button' && !(inRange && value === entry.fallback)) return null;
    if ((entry.kind === 'seedControl' || entry.kind === 'control') && inRange && value !== null && typeof value !== 'string') return null;
    return { value };
  };
}

interface HostSlots { names: string[]; boundarySlots: number[] }

/** The names a subgraph instance's values are held by, in their positions. */
function hostSlots(node: WorkflowNode, definition: WorkflowSubgraphDefinition, nodeTypes: NodeTypes, definitions: Map<string, WorkflowSubgraphDefinition>): HostSlots | null {
  const inputs = definition.inputs ?? [];
  const proxies = (node.properties as Named | undefined)?.proxyWidgets;
  if (Array.isArray(proxies) && proxies.length) {
    if (!proxies.every((entry) => Array.isArray(entry) && String(entry[0]) === '-1')) return null;
    const names = proxies.map((entry) => String((entry as unknown[])[1]));
    return { names, boundarySlots: names.map((name) => inputs.findIndex((input) => input.name === name)) };
  }
  const boundarySlots = getSubgraphBoundaryWidgetSlots(definition, nodeTypes, definitions).map((slot) => slot.boundarySlot);
  return { names: boundarySlots.map((slot) => String(inputs[slot]?.name)), boundarySlots };
}

function restoreHost(node: WorkflowNode, definition: WorkflowSubgraphDefinition, nodeTypes: NodeTypes, definitions: Map<string, WorkflowSubgraphDefinition>): WorkflowNode {
  const named = namedValuesRestoreEnabled() ? namedMap(node) : undefined;
  const values = node.widgets_values as Values;
  if (values && !Array.isArray(values)) return withoutMap(node);
  const layout = hostSlots(node, definition, nodeTypes, definitions);
  if (!layout) return withoutMap(node);
  // A boundary input the map names, linked inside to something this app cannot
  // see a widget behind (its node is missing), leaves no way to place the
  // others. One linked to nothing has no host widget, so stock skips its entry.
  const unplaced = named && Object.keys(named).some((name) => {
    if (layout.names.includes(name)) return false;
    const slot = definition.inputs?.findIndex((input) => input.name === name) ?? -1;
    return slot >= 0 && (definition.links ?? []).some((link) => link.origin_id === -10 && link.origin_slot === slot);
  });
  if (unplaced) return withoutMap(node);
  const coerce = (value: unknown, index: number) =>
    coerceRestoredWidgetValue(definition.inputs?.[layout.boundarySlots[index]]?.type, undefined, value);

  let next: unknown[];
  if (named) {
    next = layout.names.map((name, index) => name in named ? coerce(named[name], index) : undefined);
    // An unnamed value stays the interior's: absent at the end, filled before one.
    while (next.length && next[next.length - 1] === undefined) next.pop();
    next = next.map((value, index) => value !== undefined
      ? value
      : readInnerSeedValue(definition, layout.boundarySlots[index], nodeTypes) ?? null);
  } else {
    next = (values ?? []).map(coerce);
  }
  const stripped = withoutMap(node);
  return sameValue(next, values ?? []) ? stripped : { ...stripped, widgets_values: next };
}

/** Apply `change` to every node, keeping identity where nothing changed. */
function mapNodes(workflow: Workflow, change: (node: WorkflowNode, scope: string) => WorkflowNode): Workflow {
  let touched = false;
  const apply = (nodes: WorkflowNode[], scope: string) => {
    let changed = false;
    const next = nodes.map((node) => {
      const result = change(node, scope);
      changed ||= result !== node;
      return result;
    });
    touched ||= changed;
    return changed ? next : nodes;
  };
  const nodes = apply(workflow.nodes, '');
  const subgraphs = workflow.definitions?.subgraphs?.map((definition) => {
    const inner = apply(definition.nodes ?? [], definition.id);
    return inner === definition.nodes || !definition.nodes ? definition : { ...definition, nodes: inner };
  });
  if (!touched) return workflow;
  return { ...workflow, nodes, ...(subgraphs ? { definitions: { ...workflow.definitions, subgraphs } } : {}) };
}

const allNodes = (workflow: Workflow) =>
  [...workflow.nodes, ...(workflow.definitions?.subgraphs?.flatMap((definition) => definition.nodes ?? []) ?? [])];

/** A node too malformed to lay out keeps what it has; the load goes on. */
function unlessItThrows(node: WorkflowNode, change: () => WorkflowNode): WorkflowNode {
  try {
    return change();
  } catch (error) {
    console.error(`Could not restore the widget values of node ${node.id} (${node.type}):`, error);
    return node;
  }
}

/**
 * Turn a workflow's saved values into the ones stock would show: by name where
 * it has a map (and the user restores by name), with numeric and toggle strings
 * converted to their widget's type. Run before anything reads or writes the
 * positional array of a file. Idempotent.
 *
 * `loaded` is the same workflow as it was opened: a node edited since then
 * keeps its array, and its map is stale.
 */
export function restoreWidgetValues(input: Workflow, nodeTypes: NodeTypes | null, loaded?: Workflow | null): Workflow {
  let workflow = input;
  if (loaded && loaded !== input) {
    const saved = new Map<string, unknown>();
    mapNodes(loaded, (node, scope) => { saved.set(`${scope}:${node.id}`, node.widgets_values); return node; });
    workflow = mapNodes(workflow, (node, scope) =>
      namedMap(node) && !sameValue(node.widgets_values, saved.get(`${scope}:${node.id}`)) ? withoutMap(node) : node);
  }
  if (!namedValuesRestoreEnabled()) workflow = mapNodes(workflow, (node) => nodeTypes?.[node.type] ? withoutMap(node) : node);

  const definitionIds = new Set(workflow.definitions?.subgraphs?.map((definition) => definition.id));
  // A subgraph instance's array follows its definition's boundary, so it is
  // re-seated first, as the load does, before names are matched to positions.
  if (nodeTypes && (hasHostGroupInputs(workflow) || allNodes(workflow).some((node) => definitionIds.has(node.type)
    && (namedMap(node) || (Array.isArray(node.widgets_values) && node.widgets_values.some((value) => typeof value === 'string')))))) {
    workflow = normalizeSubgraphPlaceholders(restoreSchemaWidgetInputs(workflow, nodeTypes), nodeTypes);
  }

  workflow = mapNodes(workflow, (node) => definitionIds.has(node.type) ? node
    : unlessItThrows(node, () => restoreNode(node, nodeTypes?.[node.type], workflow)));
  if (!nodeTypes || !definitionIds.size) return workflow;
  // Interiors first: an instance's unnamed value comes from the node it feeds.
  const definitions = getSubgraphDefinitionsMap(workflow);
  return mapNodes(workflow, (node) => {
    const definition = definitions.get(node.type);
    return definition ? unlessItThrows(node, () => restoreHost(node, definition, nodeTypes, definitions)) : node;
  });
}

/**
 * Names by position for a node's values, or null when they cannot be known;
 * `also` are entries for stranded controls, which take their replacement's
 * value so that either stock release reads the setting back.
 */
function valueNames(node: WorkflowNode, typeDef: NodeTypeDefinition, positional: unknown[]): { names: (string | null)[]; also: [string, unknown][] } | null {
  const learned = learnedWidgetOrderMap(node);
  if (learned) {
    const names: (string | null)[] = positional.map(() => null);
    for (const [name, index] of Object.entries(learned)) if (index < names.length) names[index] = name;
    return names.every((name) => name !== null) ? { names, also: [] } : null;
  }
  if (isPackNode(typeDef)) return null;
  const slots = walkWidgetSlots(typeDef, node, readPositional(positional));
  if (slots.length < positional.length) return null;
  const also = slots.flatMap((slot, index): [string, unknown][] =>
    slot.replaces && index < positional.length ? [[slot.replaces, savedValue(positional[index])]] : []);
  return { names: slots.map((slot) => slot.name), also };
}

/** Stock writes each value as JSON, and an unset one as null. */
const savedValue = (value: unknown) => value === undefined ? null : structuredClone(value);

function withMap(node: WorkflowNode, names: (string | null)[], values: unknown[], also: [string, unknown][] = []): WorkflowNode {
  // The array says what the map does, or a reload would move a value.
  const replaced = new Map(also);
  const next = values.map((value, index) => names[index] && replaced.has(names[index]) ? replaced.get(names[index]) : value);
  const entries = next.flatMap((value, index) => names[index] ? [[names[index], savedValue(value)]] : []);
  if (!entries.length) return withoutMap(node);
  return {
    ...node,
    ...(sameValue(next, values) ? {} : { widgets_values: next }),
    [NAMED]: Object.fromEntries([...entries, ...also]),
  } as WorkflowNode;
}

/** Whether this app can change the values of a node it has no definition for. */
function editableWithoutDefinition(node: WorkflowNode, nodeTypes: NodeTypes | null, workflow: Workflow) {
  return isSetNode(node) || isGetNode(node)
    || getWidgetDefinitions(nodeTypes, node, workflow).length > 0
    || getInputWidgetDefinitions(nodeTypes, node).length > 0;
}

/**
 * Write every node's `widgets_values_named` from its current values, as stock's
 * serialize does. A map that cannot be rebuilt is removed, never carried stale.
 */
export function writeNamedWidgetValues(input: Workflow, nodeTypes: NodeTypes | null): Workflow {
  const { workflow, joined } = joinHostGroups(input);
  const definitions = getSubgraphDefinitionsMap(workflow);
  return mapNodes(workflow, (node) => {
    const values = node.widgets_values as Values;
    const definition = definitions.get(node.type);
    const typeDef = nodeTypes?.[node.type];
    if (!definition && !isFrontendNode(node) && !typeDef?.input) {
      // Untouched since it was read, so still stock's own.
      const named = namedMap(node);
      return !named || agrees(values, named) || (nodeTypes && !editableWithoutDefinition(node, nodeTypes, workflow))
        ? node : withoutMap(node);
    }
    if (!Array.isArray(values)) return withoutMap(node);
    if (joined.has(node)) {
      const names = node.inputs.filter((entry) => entry.widget).map((entry) => entry.name);
      return withMap(node, names.map((name, index) => values[index] == null ? null : name), values);
    }
    if (definition) {
      const layout = nodeTypes ? hostSlots(node, definition, nodeTypes, definitions) : null;
      // A value past the last named slot belongs to one that cannot be seen.
      if (!layout || values.length > layout.names.length) return withoutMap(node);
      // An instance holds no value for a null: it shows the interior's.
      return withMap(node, layout.names.map((name, index) => values[index] == null ? null : name), values);
    }
    // Filled again here when this copy has been written once already.
    const fed = typeDef && ((node as FedGroupNode).absent_group_slots ? node as FedGroupNode : fillFedGroupSlots(node, typeDef, namedMap(node)));
    if (fed) {
      const stock = emptyFedGroupSlots(fed, typeDef);
      return withMap(stock.node, stock.names, stock.values);
    }
    if (node.type === 'PrimitiveNode') return withMap(node, PRIMITIVE_NAMES, values);
    if (isFrontendNode(node)) return withMap(node, ['text'], values);
    return unlessItThrows(withoutMap(node), () => {
      const known = valueNames(node, typeDef!, values);
      return known ? withMap(node, known.names, values, known.also) : withoutMap(node);
    });
  });
}

/** For a written copy that becomes the open workflow again: the array is the truth. */
export function stripNamedWidgetValues(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  const definitions = getSubgraphDefinitionsMap(workflow);
  const stripped = mapNodes(fillFedGroups(workflow, nodeTypes), (node) =>
    definitions.has(node.type) || isFrontendNode(node) || nodeTypes?.[node.type]?.input ? withoutMap(node) : node);
  // The written copy holds a host's group children in stock's layout.
  return hasHostGroupInputs(stripped) ? normalizeSubgraphPlaceholders(stripped, nodeTypes) : stripped;
}
