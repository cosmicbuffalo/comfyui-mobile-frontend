import { upperTypeName } from '@/utils/workflowInputs/typeName';
import type { WorkflowNode, NodeTypeDefinition } from '@/api/types';
import { DYNAMIC_COMBO_V3, getDynamicComboSubInputs, hasFormatWidgets, orderedInputNames, type DynamicComboSubInput } from './comboValues';
import { buildDefaultWidgetValues, getDefaultWidgetValue, getDynamicComboConnectionInputs, isUnsavedWidgetType, isViewportWidgetType, isWidgetBackedInput, isConnectionSocketInput } from './defaultInputs';
import { getNodePropertyWidgetIndexMap, getWidgetValue, isRecord, valueControlSlotCount } from './widgetSlots';
import { isDynamicGroup, groupRowCount, groupLimits, groupFields, getDynamicGroupSubInputs, type GroupRow, type DynamicGroupEdit } from './dynamicGroups';
import { isAutogrow, autogrowInputs, editAutogrow, type AutogrowEdit } from './autogrow';

// ComfyUI's built-in data types, which no frontend renders as a widget.
const CORE_SOCKET_TYPES = new Set([
  'MODEL', 'CLIP', 'VAE', 'CONDITIONING', 'LATENT', 'IMAGE', 'MASK', 'AUDIO', 'VIDEO',
  'CONTROL_NET', 'CLIP_VISION', 'CLIP_VISION_OUTPUT', 'STYLE_MODEL', 'GLIGEN', 'UPSCALE_MODEL',
  'SIGMAS', 'SAMPLER', 'GUIDER', 'NOISE', 'TAESD', 'LATENT_UPSCALE_MODEL', 'AUDIO_ENCODER',
  'AUDIO_ENCODER_OUTPUT', 'MESH', 'VOXEL', 'HOOKS', 'TIMESTEPS_RANGE',
]);

export function occupiesWidgetSlot(
  node: WorkflowNode,
  name: string,
  typeOrOptions: string | unknown[],
  inputOptions?: Record<string, unknown>
): boolean {
  if (isAutogrow(typeOrOptions)) return false;
  const inputEntry = node.inputs.find((i) => i.name === name);
  if (inputOptions?.forceInput === true || inputOptions?.defaultInput === true) return false;
  // Stock never saves these, so they hold no position in widgets_values.
  if (isUnsavedWidgetType(typeOrOptions)) return false;
  if (inputEntry?.widget) return true;
  // A viewport mobile created as a plain socket has no saved slot.
  if (isViewportWidgetType(typeOrOptions)) return inputEntry === undefined;
  if (isWidgetBackedInput(typeOrOptions, inputOptions)) return true;
  // Saved workflows omit socketless/legacy custom widgets from node.inputs.
  // Preserve that concrete workflow evidence even when object_info lacks a
  // modern `socketless` or `widgetType` declaration. A core data socket is
  // never a widget: missing, it is just newer than the saved node.
  return inputEntry === undefined && !CORE_SOCKET_TYPES.has(upperTypeName(typeOrOptions));
}

export interface ActiveNodeInputDefinition extends DynamicComboSubInput {
  widgetIndex: number | null;
  inputIndex: number;
  connected: boolean;
  value: unknown;
}

/**
 * Flatten the currently active input schema in widgets_values order. Dynamic
 * children retain their fully-qualified names so two branches may safely reuse
 * a bare child name and nested DynamicCombos can be addressed unambiguously.
 */

export function getActiveNodeInputDefinitions(
  typeDef: NodeTypeDefinition,
  node: WorkflowNode,
  widgetIndexMap?: Record<string, number> | null,
): ActiveNodeInputDefinition[] {
  const required = typeDef.input?.required ?? {};
  const optional = typeDef.input?.optional ?? {};
  const order = orderedInputNames(typeDef);
  const propertyMap = getNodePropertyWidgetIndexMap(node);
  const definitions: ActiveNodeInputDefinition[] = [];
  let cursor = 0;

  const process = (
    name: string,
    qualifiedName: string,
    inputDef: [string | unknown[], Record<string, unknown>?],
    groupField = false,
  ) => {
    const [typeOrOptions, inputOptions] = inputDef;
    const inputIndex = node.inputs.findIndex((entry) => entry.name === qualifiedName);
    const inputEntry = inputIndex >= 0 ? node.inputs[inputIndex] : undefined;
    const hasWidgetSlot = occupiesWidgetSlot(node, qualifiedName, typeOrOptions, inputOptions);
    const mappedIndex = widgetIndexMap?.[qualifiedName]
      ?? propertyMap?.[qualifiedName]
      ?? (qualifiedName === name ? widgetIndexMap?.[name] ?? propertyMap?.[name] : undefined);
    const widgetIndex = hasWidgetSlot ? mappedIndex ?? cursor : null;
    const storedValue = widgetIndex === null
      ? undefined
      : getWidgetValue(node, qualifiedName, widgetIndex);
    const value = storedValue ?? (groupField ? getDefaultWidgetValue(typeOrOptions, inputOptions) : undefined);

    definitions.push({
      name,
      qualifiedName,
      inputDef,
      widgetIndex,
      inputIndex,
      connected: inputEntry?.link != null,
      value,
    });

    if (isAutogrow(typeOrOptions)) {
      for (const child of autogrowInputs(inputOptions, qualifiedName, node)) process(child.name, child.qualifiedName, child.inputDef);
      return;
    }
    if (!hasWidgetSlot) return;
    const ownWidgetIndex = widgetIndex ?? cursor;
    cursor = Math.max(cursor + 1, ownWidgetIndex + 1);
    if (isDynamicGroup(typeOrOptions)) {
      for (const sub of getDynamicGroupSubInputs(inputOptions, qualifiedName, savedGroupRowCount(node, qualifiedName, ownWidgetIndex, inputOptions))) {
        process(sub.name, sub.qualifiedName, sub.inputDef, true);
      }
      return;
    }
    const controlSlots = valueControlSlotCount(node, name, typeOrOptions, inputOptions, ownWidgetIndex + 1);
    if (controlSlots) cursor = Math.max(cursor, ownWidgetIndex + 1 + controlSlots);
    if (
      !hasFormatWidgets(inputOptions) &&
      (typeof typeOrOptions !== 'string' || typeOrOptions.toUpperCase() !== DYNAMIC_COMBO_V3)
    ) return;

    const selected = value ?? getDefaultWidgetValue(typeOrOptions, inputOptions);
    for (const sub of getDynamicComboSubInputs(
      typeOrOptions,
      inputOptions,
      selected,
      qualifiedName,
    )) {
      process(sub.name, sub.qualifiedName, sub.inputDef);
    }
  };

  for (const name of order) {
    const inputDef = required[name] ?? optional[name];
    if (inputDef) process(name, name, inputDef);
  }
  return definitions;
}

/** Index just past the slots this option's sub-inputs occupy on `node`. */

function advancePastSubInputs(
  node: WorkflowNode,
  subInputs: DynamicComboSubInput[],
  startIndex: number
): number {
  let index = startIndex;
  for (const sub of subInputs) {
    const [subType, subOpts] = sub.inputDef;
    if (!occupiesWidgetSlot(node, sub.qualifiedName, subType, subOpts)) continue;
    const ownIndex = index;
    index += 1;
    index += valueControlSlotCount(node, sub.name, subType, subOpts, index);
    if (String(subType).toUpperCase() === DYNAMIC_COMBO_V3) {
      // Nested DynamicCombo (e.g. SaveVideo.codec/h264/encoding): its own
      // sub-inputs sit inline, so recurse using the value actually stored.
      const selected = getWidgetValue(node, sub.qualifiedName, ownIndex);
      index = advancePastSubInputs(
        node,
        getDynamicComboSubInputs(subType, subOpts, selected, sub.qualifiedName),
        index
      );
    } else if (isDynamicGroup(subType)) {
      // A DynamicGroup's rows follow its count slot inline, like a nested combo's branch.
      const count = savedGroupRowCount(node, sub.qualifiedName, ownIndex, subOpts);
      index = advancePastSubInputs(node, getDynamicGroupSubInputs(subOpts, sub.qualifiedName, count), index);
    }
  }
  return index;
}

function savedGroupRowCount(node: WorkflowNode, name: string, index: number, options?: Record<string, unknown>) {
  const count = groupRowCount(getWidgetValue(node, name, index), options);
  const savedValueCount = Array.isArray(node.widgets_values) ? node.widgets_values.length : Object.keys(node.widgets_values ?? {}).length;
  if (count > Math.max(groupLimits(options).max, savedValueCount)) {
    throw new RangeError(`Invalid saved row count for DynamicGroup '${name}'`);
  }
  return count;
}

/** Saved row spans include socketless fields and auxiliary control widgets. */
export function getGroupRowLayouts(node: WorkflowNode, name: string, index: number, options?: Record<string, unknown>) {
  const count = savedGroupRowCount(node, name, index, options);
  let cursor = index + 1;
  return Array.from({ length: count }, (_, row) => {
    const start = cursor;
    const fields = Object.entries(groupFields(options)).map(([field, inputDef]) => {
      const sub = { name: field, qualifiedName: `${name}.${row}.${field}`, inputDef };
      const widgetIndex = occupiesWidgetSlot(node, sub.qualifiedName, ...inputDef) ? cursor : null;
      cursor = advancePastSubInputs(node, [sub], cursor);
      return { field, widgetIndex };
    });
    return { start, end: cursor, fields };
  });
}

export function readGroupRows(node: WorkflowNode, name: string, index: number, options?: Record<string, unknown>): GroupRow[] {
  return getGroupRowLayouts(node, name, index, options).map((row, rowIndex) => Object.fromEntries(
    row.fields.map(({ field, widgetIndex }) => [field,
      getWidgetValue(node, `${name}.${rowIndex}.${field}`, widgetIndex ?? undefined),
    ]),
  ));
}

/**
 * Switching a COMFY_DYNAMICCOMBO_V3 to a different option swaps which
 * conditional sub-inputs exist, so the slots the old option occupied have to be
 * replaced by defaults for the new one. Writing only the combo value leaves the
 * previous option's values in place: every later widget reads one slot off, and
 * the queued prompt silently carries the wrong values (a stale width arriving
 * as a scale multiplier, a scale_method resolved from a leftover integer).
 *
 * Returns the rebuilt widgets_values, or null when nothing needs to change.
 */

export function rebuildDynamicComboWidgetValues(
  node: WorkflowNode,
  inputName: string,
  inputDef: [string | unknown[], Record<string, unknown>?],
  comboIndex: number,
  nextValue: unknown,
  remembered?: RemovedValues,
): unknown[] | null {
  const [typeOrOptions, inputOptions] = inputDef;
  if (upperTypeName(typeOrOptions) !== DYNAMIC_COMBO_V3) return null;
  if (!Array.isArray(node.widgets_values)) return null;
  if (comboIndex < 0 || comboIndex >= node.widgets_values.length) return null;

  const previousValue = node.widgets_values[comboIndex];
  if (String(previousValue) === String(nextValue)) return null;

  const oldSubInputs = getDynamicComboSubInputs(typeOrOptions, inputOptions, previousValue, inputName);
  const newSubInputs = getDynamicComboSubInputs(typeOrOptions, inputOptions, nextValue, inputName);
  // Unknown selection on either side: leave the values alone rather than guess.
  if (oldSubInputs.length === 0 && newSubInputs.length === 0) return null;

  const spanStart = comboIndex + 1;
  const spanEnd = advancePastSubInputs(node, oldSubInputs, spanStart);

  if (remembered) remembered[removedValuesKey(inputName, previousValue)] = node.widgets_values.slice(spanStart, spanEnd);
  // The replacement values are for a fresh selection, so no sockets are
  // materialized and buildDefaultWidgetValues' slot rules apply directly.
  const replacement = remembered?.[removedValuesKey(inputName, nextValue)] ?? buildDefaultWidgetValues({
    input: {
      required: Object.fromEntries(newSubInputs.map((s) => [s.qualifiedName, s.inputDef])),
    },
    input_order: { required: newSubInputs.map((s) => s.qualifiedName) },
  });

  const next = [...node.widgets_values];
  next.splice(spanStart, spanEnd - spanStart, ...replacement);
  next[comboIndex] = nextValue;
  return next;
}

/**
 * VHS recreates a format's widgets from their defaults whenever `format`
 * changes, and drops the sockets the old format's widgets had. Its values are
 * keyed by name, so clearing the old names is the whole rebuild.
 */
function rebuildFormatWidgetNode(
  node: WorkflowNode,
  inputName: string,
  inputOptions: Record<string, unknown> | undefined,
  nextValue: unknown,
): DynamicComboNodeRebuild | null {
  if (!isRecord(node.widgets_values)) return null;
  const previousValue = node.widgets_values[inputName];
  if (String(previousValue) === String(nextValue)) return null;
  const oldNames = new Set(getDynamicComboSubInputs('', inputOptions, previousValue).map((sub) => sub.name));
  const values: Record<string, unknown> = { ...node.widgets_values, [inputName]: nextValue };
  for (const name of oldNames) delete values[name];
  const removedLinkIds: number[] = [];
  const inputs = node.inputs.filter((input) => {
    if (!oldNames.has(input.name)) return true;
    if (input.link != null) removedLinkIds.push(input.link);
    return false;
  });
  return { node: { ...node, inputs, widgets_values: values }, removedLinkIds };
}

export interface DynamicComboNodeRebuild {
  node: WorkflowNode;
  removedLinkIds: number[];
}

/**
 * Stock's dynamicComboWidget remembers, per option, the values its widgets held
 * when that option was switched away, and puts them back when it is chosen
 * again. The memory lives as long as the node does and is never saved; a symbol
 * key follows the node through its copies and is dropped by JSON.
 */
const REMOVED_VALUES = Symbol('removedDynamicComboValues');
type RemovedValues = Record<string, unknown[]>;
type NodeWithRemovedValues = WorkflowNode & { [REMOVED_VALUES]?: RemovedValues };

const removedValuesKey = (inputName: string, option: unknown) => `${inputName}\u0000${String(option)}`;

/** Keep one unconnected socket ready, without allocating the whole template. */
export function growAutogrowNode(node: WorkflowNode, typeDef: NodeTypeDefinition | undefined): WorkflowNode {
  if (!typeDef) return node;
  let next = node;
  for (const group of getActiveNodeInputDefinitions(typeDef, node).filter(d => isAutogrow(d.inputDef[0]))) {
    const children = autogrowInputs(group.inputDef[1], group.qualifiedName, next);
    if (children.some(child => next.inputs.find(input => input.name === child.qualifiedName)?.link == null)) continue;
    next = editAutogrow(next, group.qualifiedName, group.inputDef[1], { add: true })?.node ?? next;
  }
  return next;
}

/**
 * Reconcile a DynamicCombo's conditional sockets alongside its widget span.
 * Shared sockets keep their links; sockets exclusive to the old option are
 * removed and reported so the workflow's link table/source outputs can be
 * cleaned by the owning scope.
 */

export function rebuildDynamicComboNode(
  node: WorkflowNode,
  typeDef: NodeTypeDefinition,
  inputName: string,
  inputDef: [string | unknown[], Record<string, unknown>?],
  comboIndex: number,
  nextValue: unknown,
): DynamicComboNodeRebuild | null {
  if (isAutogrow(inputDef[0])) return editAutogrow(node, inputName, inputDef[1], nextValue as AutogrowEdit);
  if (isDynamicGroup(inputDef[0])) return rebuildDynamicGroupNode(node, typeDef, inputName, inputDef[1], comboIndex, nextValue);
  if (hasFormatWidgets(inputDef[1])) return rebuildFormatWidgetNode(node, inputName, inputDef[1], nextValue);
  const remembered: RemovedValues = { ...(node as NodeWithRemovedValues)[REMOVED_VALUES] };
  const rebuiltValues = rebuildDynamicComboWidgetValues(
    node,
    inputName,
    inputDef,
    comboIndex,
    nextValue,
    remembered,
  );
  if (!rebuiltValues) return null;

  const prefix = `${inputName}.`;
  const oldDescendantNames = new Set(
    getActiveNodeInputDefinitions(typeDef, node)
      .map((definition) => definition.qualifiedName)
      .filter((name) => name.startsWith(prefix)),
  );
  for (const input of node.inputs) {
    if (input.name.startsWith(prefix)) oldDescendantNames.add(input.name);
  }
  const newSockets = getDynamicComboConnectionInputs(inputName, inputDef, nextValue);
  // A surviving group keeps its materialized sockets, not just the first
  // socket emitted by the default schema. This also preserves named gaps.
  const nextNode = { ...node, widgets_values: rebuiltValues };
  for (const group of getActiveNodeInputDefinitions(typeDef, nextNode).filter(d => isAutogrow(d.inputDef[0]))) {
    if (!group.qualifiedName.startsWith(prefix)) continue;
    const children = autogrowInputs(group.inputDef[1], group.qualifiedName, node);
    if (!children.length) continue;
    const names = new Set(autogrowInputs(group.inputDef[1], group.qualifiedName).map(child => child.qualifiedName));
    for (let i = newSockets.length - 1; i >= 0; i--) if (names.has(newSockets[i].name)) newSockets.splice(i, 1);
    for (const child of children) newSockets.push({ name: child.qualifiedName, type: String(child.inputDef[0]) });
  }
  const newSocketByName = new Map(newSockets.map((input) => [input.name, input]));
  const removedLinkIds: number[] = [];

  const provisionalInputs = node.inputs.flatMap((input) => {
    if (!oldDescendantNames.has(input.name)) return [input];
    const replacement = newSocketByName.get(input.name);
    if (replacement) {
      const withReplacementSchema = (link: number | null) => {
        const next = { ...input, type: replacement.type, link };
        if (replacement.widget) next.widget = { ...replacement.widget };
        else delete next.widget;
        return next;
      };
      const oldTypes = String(input.type).toUpperCase().split(',').map((type) => type.trim());
      const newTypes = replacement.type.toUpperCase().split(',').map((type) => type.trim());
      const compatible = oldTypes.includes('*') || newTypes.includes('*') ||
        oldTypes.some((type) => newTypes.includes(type));
      if (compatible) return [withReplacementSchema(input.link)];
      // A same-named socket is not necessarily the same contract across
      // options. Keeping an IMAGE link after the branch changes that socket to
      // MODEL leaves an invalid graph that only fails at queue time.
      if (input.link != null) removedLinkIds.push(input.link);
      return [withReplacementSchema(null)];
    }
    if (input.link != null) removedLinkIds.push(input.link);
    return [];
  });
  for (const socket of newSockets) {
    if (!provisionalInputs.some((input) => input.name === socket.name)) {
      provisionalInputs.push({ ...socket, link: null });
    }
  }

  // Any per-node widget-index metadata was recorded against the old slot
  // layout and is stale by construction once the branch swaps slots. Strip it
  // before the active-definition walk below, which would otherwise honor it.
  let properties = node.properties;
  if (properties && '__lm_widget_ids' in properties) {
    const rest = { ...properties };
    delete rest.__lm_widget_ids;
    properties = rest;
  }

  const provisionalNode: WorkflowNode = {
    ...node,
    widgets_values: rebuiltValues,
    inputs: provisionalInputs,
    properties,
  };
  const rebuilt: NodeWithRemovedValues = {
    ...provisionalNode,
    inputs: sortInputsBySchema(typeDef, provisionalNode, node),
    [REMOVED_VALUES]: remembered,
  };
  return { node: rebuilt, removedLinkIds };
}

/** Active schema order first; inputs outside the schema keep their previous relative order. */
function sortInputsBySchema(typeDef: NodeTypeDefinition, next: WorkflowNode, previous: WorkflowNode) {
  const activeOrder = getActiveNodeInputDefinitions(typeDef, next)
    .map((definition) => definition.qualifiedName);
  const orderByName = new Map(activeOrder.map((name, index) => [name, index]));
  const originalOrder = new Map(previous.inputs.map((input, index) => [input.name, index]));
  return [...next.inputs].sort((left, right) => {
    const leftOrder = orderByName.get(left.name);
    const rightOrder = orderByName.get(right.name);
    if (leftOrder !== undefined && rightOrder !== undefined) return leftOrder - rightOrder;
    if (leftOrder !== undefined) return -1;
    if (rightOrder !== undefined) return 1;
    return (originalOrder.get(left.name) ?? Number.MAX_SAFE_INTEGER) -
      (originalOrder.get(right.name) ?? Number.MAX_SAFE_INTEGER);
  });
}

function rebuildDynamicGroupNode(node: WorkflowNode, typeDef: NodeTypeDefinition, name: string, options: Record<string, unknown> | undefined, index: number, value: unknown): DynamicComboNodeRebuild | null {
  if (!value || typeof value !== 'object' || !('rows' in value) || !Array.isArray(value.rows)) return null;
  const { rows, order } = value as DynamicGroupEdit;
  const oldLayouts = getGroupRowLayouts(node, name, index, options);
  const { min, max } = groupLimits(options);
  // Existing over-limit rows can be edited or removed, but never increased.
  if (rows.length < min || rows.length > Math.max(max, oldLayouts.length)) return null;
  const fields = groupFields(options);
  const nextValues = Array.isArray(node.widgets_values) ? [...node.widgets_values] : { ...node.widgets_values };
  if (Array.isArray(nextValues)) {
    const replacement = rows.flatMap((row, rowIndex) => {
      const old = oldLayouts[order[rowIndex]];
      if (!old) {
        const values = buildDefaultWidgetValues({ input: { required: fields } });
        const fresh = { ...node, inputs: [], widgets_values: [1, ...values] };
        for (const { field, widgetIndex } of getGroupRowLayouts(fresh, name, 0, options)[0].fields) {
          if (widgetIndex !== null) values[widgetIndex - 1] = row[field];
        }
        return values;
      }
      const values = nextValues.slice(old.start, old.end);
      for (const { field, widgetIndex } of old.fields) {
        if (widgetIndex !== null) values[widgetIndex - old.start] = row[field];
      }
      return values;
    });
    nextValues.splice(index, (oldLayouts.at(-1)?.end ?? index + 1) - index, rows.length, ...replacement);
  } else {
    for (const key of Object.keys(nextValues)) if (key.startsWith(`${name}.`)) delete nextValues[key];
    nextValues[name] = rows.length;
    rows.forEach((row, rowIndex) => {
      const oldPrefix = `${name}.${order[rowIndex]}.`;
      for (const [key, savedValue] of Object.entries(node.widgets_values ?? {})) {
        if (key.startsWith(oldPrefix)) nextValues[`${name}.${rowIndex}.${key.slice(oldPrefix.length)}`] = savedValue;
      }
      Object.entries(row).forEach(([field, fieldValue]) => { nextValues[`${name}.${rowIndex}.${field}`] = fieldValue; });
    });
  }
  const removedLinkIds: number[] = [];
  const prefix = `${name}.`;
  const kept = node.inputs.filter(input => !input.name.startsWith(prefix) && input.name !== name);
  rows.forEach((_, row) => {
    for (const [field, definition] of Object.entries(fields)) {
      const oldName = `${name}.${order[row]}.${field}`;
      const old = node.inputs.find(input => input.name === oldName);
      if (!isConnectionSocketInput(...definition)) continue;
      const fieldName = `${name}.${row}.${field}`;
      const input = { ...old, name: fieldName, type: String(definition[0]), link: old?.link ?? null };
      if (isWidgetBackedInput(...definition)) input.widget = { name: fieldName };
      else delete input.widget;
      kept.push(input);
    }
  });
  for (const input of node.inputs) if (input.link != null && !kept.some(next => next.link === input.link)) removedLinkIds.push(input.link);
  const properties = { ...node.properties };
  delete properties.__lm_widget_ids;
  const next = { ...node, properties, inputs: kept, widgets_values: nextValues };
  return { node: { ...next, inputs: sortInputsBySchema(typeDef, next, node) }, removedLinkIds };
}
