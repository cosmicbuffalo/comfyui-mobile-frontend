import type {
  NodeTypes,
  Workflow,
  WorkflowNode,
  WorkflowSubgraphDefinition,
  WorkflowSubgraphLink,
} from '@/api/types';
import { SUBGRAPH_INPUT_NODE_ID } from '@/utils/canonicalWorkflowOps';
import { newBoundarySlotId } from '@/utils/subgraphBoundaryNames';
import { getSubgraphBoundaryWidgetSlots } from '@/utils/widgetDefinitions';
import { isWidgetBackedInput } from '@/utils/workflowInputs/defaultInputs';
import { isUninstalledNodeType } from '@/utils/missingNodes';

/**
 * Retire `properties.proxyWidgets` by turning it into real boundary inputs.
 *
 * `proxyWidgets` is the OLD way a placeholder said which widgets it draws: a
 * list of `[innerNodeId, widgetName]` pairs, with `widgets_values` serialized
 * in that order. Stock treats it as legacy — `proxyWidgetMigration.ts` converts
 * each entry into a boundary input via `subgraph.addInput` (for an entry naming
 * a PrimitiveNode, one input that takes over the primitive's links), quarantines
 * what it cannot resolve, and deletes the property. Its current model is that a
 * boundary input whose interior link lands on a widget-backed inner input IS
 * the promoted widget, and `widgets_values` is indexed by boundary order.
 *
 * Deliberately NOT reordering the boundary to match the old widget order: the
 * order becomes the boundary's, exactly as it does in stock. Reordering would
 * renumber the slot indices every parent link addresses, which is the failure
 * this whole area is prone to, and it would diverge from stock again.
 */

export interface ProxyWidgetMigrationReport {
  /** Entries that found a boundary input already promoting them. */
  linked: number;
  /** Entries that needed a boundary input created for them. */
  created: number;
  /** Entries written to `proxyWidgetErrorQuarantine` instead. */
  quarantined: number;
  /** Placeholders left on the legacy list: an entry needs node types to classify. */
  skipped: number;
}

type ProxyTuple = [string, string] | [string, string, string];

type QuarantineReason =
  | 'missingSourceNode'
  | 'missingSourceWidget'
  | 'missingSubgraphInput'
  | 'ambiguousSubgraphInput'
  | 'unlinkedSourceWidget'
  | 'primitiveBypassFailed';

interface QuarantineEntry {
  originalEntry: ProxyTuple;
  reason: QuarantineReason;
  hostValue?: unknown;
  attemptedAtVersion: 1;
}

const QUARANTINE_PROPERTY = 'proxyWidgetErrorQuarantine';

function isProxyTuple(entry: unknown): entry is ProxyTuple {
  return Array.isArray(entry)
    && (entry.length === 2 || entry.length === 3)
    && entry.every((part) => typeof part === 'string');
}

/**
 * Stock's `parseProxyWidgets` (parseNodePropertyArray): a JSON string is
 * parsed first, and a list with any entry that is not a 2- or 3-string tuple
 * is ignored whole — the migration then leaves the property alone.
 */
function parseProxyWidgets(raw: unknown): ProxyTuple[] {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed) && parsed.every(isProxyTuple) ? parsed : [];
}

function proxyTuples(node: WorkflowNode): ProxyTuple[] {
  return parseProxyWidgets((node.properties as Record<string, unknown> | undefined)?.proxyWidgets);
}

function readQuarantine(node: WorkflowNode): QuarantineEntry[] {
  const raw = (node.properties as Record<string, unknown> | undefined)?.[QUARANTINE_PROPERTY];
  return Array.isArray(raw) ? (raw as QuarantineEntry[]) : [];
}

/** Every link id in the file — interior ids share the root's allocator. */
function nextLinkId(workflow: Workflow): number {
  let max = workflow.last_link_id ?? 0;
  for (const link of workflow.links ?? []) max = Math.max(max, link[0]);
  for (const definition of workflow.definitions?.subgraphs ?? []) {
    for (const link of definition.links ?? []) max = Math.max(max, link.id);
  }
  return max + 1;
}

/** LiteGraph's nextUniqueName. */
function uniqueBoundaryName(taken: Set<string>, wanted: string): string {
  if (!taken.has(wanted)) return wanted;
  for (let suffix = 1; ; suffix += 1) {
    const candidate = `${wanted}_${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function findWidgetSlot(node: WorkflowNode, widgetName: string): number {
  return (node.inputs ?? []).findIndex(
    (input) => input.name === widgetName || input.widget?.name === widgetName,
  );
}

/**
 * The boundary input already promoting this inner widget, if there is one
 * (stock's findHostInputForPromotion).
 *
 * Matched by where the interior link LANDS, not by name: a boundary slot can be
 * renamed, and two inner nodes can own widgets of the same name.
 */
function findPromotingSlot(
  definition: WorkflowSubgraphDefinition,
  innerNodeId: number,
  widgetName: string,
): number | null {
  const inner = (definition.nodes ?? []).find((node) => node.id === innerNodeId);
  if (!inner) return null;
  const inputIndex = findWidgetSlot(inner, widgetName);
  if (inputIndex < 0) return null;
  const link = (definition.links ?? []).find(
    (candidate) => candidate.origin_id === SUBGRAPH_INPUT_NODE_ID
      && candidate.target_id === innerNodeId
      && candidate.target_slot === inputIndex,
  );
  return link && boundaryInputHasWidget(definition, link.origin_slot) ? link.origin_slot : null;
}

function boundaryInputHasWidget(definition: WorkflowSubgraphDefinition, slot: number): boolean {
  return getSubgraphBoundaryWidgetSlots(definition).some((entry) => entry.boundarySlot === slot);
}

const PRIMITIVE_NODE_TYPE = 'PrimitiveNode';
// LiteGraph's registered title for the class; a node without its own title has it.
const PRIMITIVE_CLASS_TITLE = 'Primitive';
const PROXY_BYPASS_MARKER = 'proxyBypassedToSubgraphInput';
// Stock's getPromotableWidgets adds this virtual preview widget to these types.
const CANVAS_IMAGE_PREVIEW_WIDGET = '$$canvas-image-preview';
const CANVAS_IMAGE_PREVIEW_NODE_TYPES = new Set(['KSampler', 'KSamplerAdvanced', 'PreviewImage', 'SaveImage', 'GLSLShader']);
const LEGACY_PREFIX = /^\s*(\d+)\s*:\s*(.+)$/;

function findInner(definition: WorkflowSubgraphDefinition, rawNodeId: string): WorkflowNode | undefined {
  const id = Number(rawNodeId);
  if (rawNodeId.trim() === '' || !Number.isFinite(id)) return undefined;
  return (definition.nodes ?? []).find((candidate) => candidate.id === id);
}

/**
 * What stock finds behind an inner widget name. Stock rebuilds a node's inputs
 * from its definition on configure (litegraphService merges the saved inputs
 * in by name), so a widget input a file never saved still has a slot.
 * `unknown` means that cannot be decided without the node's definition.
 */
type SourceWidget =
  | { kind: 'slot'; index: number }
  | { kind: 'schemaSlot'; type: string }
  | { kind: 'widgetWithoutSlot' }
  | { kind: 'preview' }
  | { kind: 'missing' }
  | { kind: 'unknown' };

function schemaInputs(nodeTypes: NodeTypes, type: string): Array<[string, unknown[]]> | null {
  const definition = nodeTypes[type];
  if (!definition) return null;
  const entries: Array<[string, unknown[]]> = [];
  for (const group of ['required', 'optional'] as const) {
    const specs = (definition.input?.[group] ?? {}) as Record<string, unknown[]>;
    const order = definition.input_order?.[group] ?? Object.keys(specs);
    for (const name of order) if (specs[name]) entries.push([name, specs[name]]);
  }
  return entries;
}

function resolveSourceWidget(node: WorkflowNode, widgetName: string, nodeTypes: NodeTypes | null): SourceWidget {
  if (widgetName === CANVAS_IMAGE_PREVIEW_WIDGET && CANVAS_IMAGE_PREVIEW_NODE_TYPES.has(node.type)) return { kind: 'preview' };
  const saved = findWidgetSlot(node, widgetName);
  if (saved >= 0) return { kind: 'slot', index: saved };
  const specs = nodeTypes ? schemaInputs(nodeTypes, node.type) : null;
  if (!specs) return { kind: 'unknown' };
  const spec = specs.find(([name]) => name === widgetName)?.[1];
  if (spec) {
    const [type, options] = spec as [string | unknown[], Record<string, unknown> | undefined];
    if (!isWidgetBackedInput(type, options)) return { kind: 'missing' };
    return options?.socketless === true
      ? { kind: 'widgetWithoutSlot' }
      : { kind: 'schemaSlot', type: Array.isArray(type) ? 'COMBO' : String(type) };
  }
  const hasControl = specs.some(([name, spec]) => {
    const options = spec[1] as Record<string, unknown> | undefined;
    return options?.control_after_generate
      || (spec[0] === 'INT' && (name === 'seed' || name === 'noise_seed'));
  });
  return widgetName === 'control_after_generate' && hasControl ? { kind: 'widgetWithoutSlot' } : { kind: 'missing' };
}

function hasSourceWidget(node: WorkflowNode, widgetName: string, nodeTypes: NodeTypes | null): boolean {
  if (node.type === PRIMITIVE_NODE_TYPE) return widgetName === 'value';
  const kind = resolveSourceWidget(node, widgetName, nodeTypes).kind;
  return kind !== 'missing' && kind !== 'unknown';
}

/**
 * Stock's normalizeLegacyProxyWidgetEntry: a name that does not resolve as
 * written loses its `<nodeId>: ` prefixes.
 */
function normalizeWidgetName(
  definition: WorkflowSubgraphDefinition,
  rawNodeId: string,
  widgetName: string,
  nodeTypes: NodeTypes | null,
): string {
  const inner = findInner(definition, rawNodeId);
  if (inner && hasSourceWidget(inner, widgetName, nodeTypes)) return widgetName;
  let remaining = widgetName;
  for (let match = LEGACY_PREFIX.exec(remaining); match; match = LEGACY_PREFIX.exec(remaining)) {
    remaining = match[2];
  }
  return remaining;
}

type Plan =
  | { kind: 'alreadyLinked'; inputName: string }
  | { kind: 'createSubgraphInput'; innerNodeId: number; widgetName: string }
  | { kind: 'primitiveBypass'; primitive: WorkflowNode; widgetName: string }
  | { kind: 'previewExposure' }
  | { kind: 'quarantine'; reason: QuarantineReason }
  | { kind: 'unknown' };

interface PendingEntry {
  originalEntry: ProxyTuple;
  sourceNodeId: string;
  widgetName: string;
  hostValue: unknown;
  isHole: boolean;
  plan: Plan;
}

/** Stock's classify. */
function classify(
  definition: WorkflowSubgraphDefinition,
  sourceNodeId: string,
  widgetName: string,
  cohort: Array<{ sourceNodeId: string }>,
  nodeTypes: NodeTypes | null,
  subgraphIds: Set<string>,
): Plan {
  const inner = findInner(definition, sourceNodeId);
  // A node whose type is not installed has no widgets on desktop.
  if (inner && !subgraphIds.has(inner.type) && isUninstalledNodeType(inner, nodeTypes)) {
    return { kind: 'quarantine', reason: 'missingSourceWidget' };
  }
  if (inner && inner.type !== PRIMITIVE_NODE_TYPE) {
    const linked = findPromotingSlot(definition, inner.id, widgetName);
    if (linked !== null) return { kind: 'alreadyLinked', inputName: definition.inputs![linked].name ?? '' };
  }
  if (!inner) return { kind: 'quarantine', reason: 'missingSourceNode' };

  if (inner.type === PRIMITIVE_NODE_TYPE) {
    const marker = (inner.properties as Record<string, unknown> | undefined)?.[PROXY_BYPASS_MARKER];
    if (typeof marker === 'string' && (definition.inputs ?? []).some((input) => input.name === marker)) {
      return { kind: 'alreadyLinked', inputName: marker };
    }
    const hasTargets = (definition.links ?? []).some((link) => link.origin_id === inner.id && link.origin_slot === 0);
    const duplicated = cohort.filter((entry) => findInner(definition, entry.sourceNodeId) === inner).length >= 2;
    return hasTargets || duplicated
      ? { kind: 'primitiveBypass', primitive: inner, widgetName }
      : { kind: 'quarantine', reason: 'unlinkedSourceWidget' };
  }

  const source = resolveSourceWidget(inner, widgetName, nodeTypes);
  switch (source.kind) {
    case 'unknown': return { kind: 'unknown' };
    case 'missing': return { kind: 'quarantine', reason: 'missingSourceWidget' };
    case 'preview': return { kind: 'previewExposure' };
    default: return { kind: 'createSubgraphInput', innerNodeId: inner.id, widgetName };
  }
}

interface PrimitiveBypassPlan {
  primitive: WorkflowNode;
  widgetName: string;
  type: string;
  targets: Array<{ nodeId: number; slot: number }>;
}

/**
 * The checks stock's `repairPrimitive` makes before it mutates: every entry of
 * the cohort must name the same widget, and each link out of the primitive's
 * first output must land on an existing slot of a compatible type.
 */
function planPrimitiveBypass(
  definition: WorkflowSubgraphDefinition,
  cohort: PendingEntry[],
): PrimitiveBypassPlan | null {
  const first = cohort[0]?.plan;
  if (first?.kind !== 'primitiveBypass') return null;
  if (cohort.some((entry) => entry.plan.kind !== 'primitiveBypass'
    || entry.plan.primitive !== first.primitive
    || entry.plan.widgetName !== first.widgetName)) {
    return null;
  }
  const { primitive, widgetName } = first;
  const output = primitive.outputs?.[0];
  const targets: PrimitiveBypassPlan['targets'] = [];
  for (const link of definition.links ?? []) {
    if (link.origin_id !== primitive.id || link.origin_slot !== 0) continue;
    targets.push({ nodeId: link.target_id, slot: link.target_slot });
  }
  if (targets.length === 0 || !output) return null;
  const type = String(output.type ?? '*');
  for (const target of targets) {
    const slot = (definition.nodes ?? []).find((node) => node.id === target.nodeId)?.inputs?.[target.slot];
    if (!slot) return null;
    const targetType = String(slot.type ?? '*');
    if (targetType !== type && targetType !== '*' && type !== '*') return null;
  }
  return { primitive, widgetName, type, targets };
}

/**
 * Stock's `repairPrimitive`: a boundary input named after the primitive takes
 * over every link it fed, and the primitive is marked so later instances find
 * the input instead of creating another.
 */
function bypassPrimitive(
  definition: WorkflowSubgraphDefinition,
  plan: PrimitiveBypassPlan,
  firstLinkId: number,
): { slot: number; linkCount: number } {
  const { primitive, targets, type } = plan;
  const title = primitive.title || PRIMITIVE_CLASS_TITLE;
  const baseName = title !== PRIMITIVE_NODE_TYPE ? title : plan.widgetName;
  const inputs = definition.inputs ?? [];
  const name = uniqueBoundaryName(new Set(inputs.map((slot) => slot.name ?? '')), baseName);
  const slotIndex = inputs.length;
  const newLinks = targets.map((target, index) => ({
    id: firstLinkId + index,
    origin_id: SUBGRAPH_INPUT_NODE_ID,
    origin_slot: slotIndex,
    target_id: target.nodeId,
    target_slot: target.slot,
    type,
  } as WorkflowSubgraphLink));
  definition.inputs = [
    ...inputs,
    { id: newBoundarySlotId(inputs.map((slot) => slot.id ?? '')), name, type, linkIds: newLinks.map((link) => link.id) },
  ];
  definition.links = [
    ...(definition.links ?? []).filter((link) => link.origin_id !== primitive.id),
    ...newLinks,
  ];
  // Mutated in place, as promoteToBoundary does: the pass holds these objects.
  const linkFor = new Map(newLinks.map((link) => [`${link.target_id}:${link.target_slot}`, link.id]));
  primitive.outputs = (primitive.outputs ?? []).map((output) => ({ ...output, links: output.links ? [] : output.links }));
  primitive.properties = { ...(primitive.properties ?? {}), [PROXY_BYPASS_MARKER]: name };
  for (const node of definition.nodes ?? []) {
    if (!targets.some((target) => target.nodeId === node.id)) continue;
    node.inputs = (node.inputs ?? []).map((input, index) => {
      const linkId = linkFor.get(`${node.id}:${index}`);
      return linkId === undefined ? input : { ...input, link: linkId };
    });
  }
  return { slot: slotIndex, linkCount: newLinks.length };
}

/**
 * Stock's repairCreateSubgraphInput: a boundary input for an inner widget,
 * wired through. `SubgraphInput.connect` replaces whatever link the inner
 * input already had.
 */
function promoteToBoundary(
  definition: WorkflowSubgraphDefinition,
  innerNodeId: number,
  widgetName: string,
  linkId: number,
  nodeTypes: NodeTypes | null,
): number | null {
  const inner = (definition.nodes ?? []).find((node) => node.id === innerNodeId);
  if (!inner) return null;
  const source = resolveSourceWidget(inner, widgetName, nodeTypes);
  if (source.kind === 'schemaSlot') {
    // The definition's socket the file never saved; it is saved as the next
    // input rather than at its definition index.
    inner.inputs = [...(inner.inputs ?? []), { name: widgetName, type: source.type, widget: { name: widgetName }, link: null }];
  }
  const inputIndex = source.kind === 'slot' ? source.index : source.kind === 'schemaSlot' ? inner.inputs.length - 1 : -1;
  // A widget with no input slot behind it (a value control) cannot be wired.
  if (inputIndex < 0) return null;

  const inputs = definition.inputs ?? [];
  const taken = new Set(inputs.map((slot) => slot.name ?? ''));
  const slotIndex = inputs.length;
  const replaced = inner.inputs[inputIndex].link;
  definition.inputs = [
    ...inputs.map((slot) => (replaced != null && slot.linkIds?.includes(replaced)
      ? { ...slot, linkIds: slot.linkIds.filter((id) => id !== replaced) }
      : slot)),
    {
      // Stock's schema wants a UUID here; a blank id is a validation problem on
      // every slot after it, which the parity suite refuses.
      id: newBoundarySlotId(inputs.map((slot) => slot.id ?? '')),
      name: uniqueBoundaryName(taken, widgetName),
      type: String(inner.inputs[inputIndex].type ?? '*'),
      linkIds: [linkId],
      // repairCreateSubgraphInput copies the inner slot's label onto the input
      // it creates; inputs that already exist keep their own.
      ...(inner.inputs[inputIndex].label !== undefined ? { label: inner.inputs[inputIndex].label } : {}),
    },
  ];
  if (replaced != null) {
    for (const node of definition.nodes ?? []) {
      node.outputs = (node.outputs ?? []).map((output) => (output.links?.includes(replaced)
        ? { ...output, links: output.links.filter((id) => id !== replaced) }
        : output));
    }
  }
  definition.links = [
    ...(definition.links ?? []).filter((link) => replaced == null || link.id !== replaced),
    {
      id: linkId,
      origin_id: SUBGRAPH_INPUT_NODE_ID,
      origin_slot: slotIndex,
      target_id: innerNodeId,
      target_slot: inputIndex,
      type: String(inner.inputs[inputIndex].type ?? '*'),
    } as WorkflowSubgraphLink,
  ];
  inner.inputs = inner.inputs.map((input, index) => (
    index === inputIndex ? { ...input, link: linkId } : input
  ));
  return slotIndex;
}

/** Stock's pickHostValue: only a missing index is a hole; a saved null is a value. */
function pickHostValue(values: unknown[] | undefined, index: number): { value: unknown; isHole: boolean } {
  if (!values || index >= values.length || !Object.hasOwn(values, index)) return { value: undefined, isHole: true };
  return { value: values[index], isHole: false };
}

function sameTuple(a: ProxyTuple, b: ProxyTuple): boolean {
  return a.length === b.length && a.every((part, index) => part === b[index]);
}

/**
 * Migrate every placeholder in the workflow, and report what happened — stock's
 * flushProxyWidgetMigration, which LGraph.configure runs for each SubgraphNode
 * in document order after every node has been configured.
 *
 * Each entry stands on its own. One that resolves becomes (or finds) a boundary
 * input and carries its value there; one that does not is written to
 * `properties.proxyWidgetErrorQuarantine` with its reason and the value it
 * held, and a `-1` (boundary) entry's value is still applied to the input of
 * that name. `proxyWidgets` is deleted either way.
 */
export function migrateProxyWidgets(
  workflow: Workflow,
  nodeTypes: NodeTypes | null = null,
): { workflow: Workflow; report: ProxyWidgetMigrationReport } {
  const report: ProxyWidgetMigrationReport = { linked: 0, created: 0, quarantined: 0, skipped: 0 };
  const definitions = workflow.definitions?.subgraphs ?? [];
  if (definitions.length === 0) return { workflow, report };

  const carriers = [
    ...(workflow.nodes ?? []),
    ...definitions.flatMap((definition) => definition.nodes ?? []),
  ].filter((node) => proxyTuples(node).length > 0 && definitions.some((definition) => definition.id === node.type));
  if (carriers.length === 0) return { workflow, report };

  // One mutable copy for the whole pass: boundary inputs added for one instance
  // have to be visible to the next.
  const next = structuredClone(workflow) as Workflow;
  const nextDefinitions = next.definitions!.subgraphs!;
  const byId = new Map(nextDefinitions.map((definition) => [definition.id, definition]));
  const subgraphIds = new Set(byId.keys());
  let linkId = nextLinkId(next);

  // Every instance applies its widgets_values positionally at configure time,
  // before any flush has changed a definition.
  const initialWidgetSlots = new Map(nextDefinitions.map((definition) => [
    definition.id,
    getSubgraphBoundaryWidgetSlots(definition).map(({ boundarySlot }) => boundarySlot),
  ]));

  /** Value each boundary slot holds, per migrated placeholder. */
  const valuesFor = new Map<WorkflowNode, Map<number, unknown>>();

  const allNodes = [
    ...(next.nodes ?? []),
    ...nextDefinitions.flatMap((definition) => definition.nodes ?? []),
  ];
  for (const node of allNodes) {
    const tuples = proxyTuples(node);
    const definition = byId.get(node.type);
    if (tuples.length === 0 || !definition) continue;
    const raw = Array.isArray(node.widgets_values) ? node.widgets_values : undefined;

    // SubgraphNode._applyPromotedWidgetValues: positional over the widget-backed
    // inputs, a quarantined `-1` value winning for its input name.
    const slotValues = new Map<number, unknown>();
    const quarantinedByName = new Map<string, unknown>();
    for (const entry of [...readQuarantine(node)].reverse()) {
      const [sourceNodeId, name] = Array.isArray(entry?.originalEntry) ? entry.originalEntry : [];
      if (sourceNodeId === '-1' && entry.hostValue !== undefined) quarantinedByName.set(String(name), entry.hostValue);
    }
    (initialWidgetSlots.get(definition.id) ?? []).forEach((boundarySlot, valueIndex) => {
      const name = definition.inputs?.[boundarySlot]?.name ?? '';
      const value = quarantinedByName.has(name) ? quarantinedByName.get(name) : raw?.[valueIndex];
      if (value !== undefined) slotValues.set(boundarySlot, value);
    });

    const normalized = tuples.map(([sourceNodeId, widgetName]) => ({
      sourceNodeId,
      widgetName: normalizeWidgetName(definition, sourceNodeId, widgetName, nodeTypes),
    }));
    const pending: PendingEntry[] = tuples.map((originalEntry, index) => {
      const { value, isHole } = pickHostValue(raw, index);
      const { sourceNodeId, widgetName } = normalized[index];
      return {
        originalEntry, sourceNodeId, widgetName, hostValue: value, isHole,
        plan: classify(definition, sourceNodeId, widgetName, normalized, nodeTypes, subgraphIds),
      };
    });
    // Without the inner node's definition an entry with no saved slot could go
    // either way. One that holds no value is dropped; one that does keeps the
    // placeholder on its legacy list, so the value is not lost, until a pass
    // that has the node types runs (the load does).
    if (pending.some((entry) => entry.plan.kind === 'unknown' && !entry.isHole && entry.hostValue != null)) {
      report.skipped += 1;
      continue;
    }

    const quarantine: QuarantineEntry[] = [];
    const quarantineFor = (entry: PendingEntry, reason: QuarantineReason) => {
      quarantine.push({
        originalEntry: entry.originalEntry,
        reason,
        attemptedAtVersion: 1,
        ...(!entry.isHole && entry.hostValue !== undefined ? { hostValue: entry.hostValue } : {}),
      });
    };
    const applyValue = (slot: number, entry: PendingEntry) => {
      if (!entry.isHole) slotValues.set(slot, entry.hostValue);
    };
    const cohorts = new Map<WorkflowNode, PendingEntry[]>();

    for (const entry of pending) {
      const { plan } = entry;
      switch (plan.kind) {
        case 'primitiveBypass':
          cohorts.set(plan.primitive, [...(cohorts.get(plan.primitive) ?? []), entry]);
          break;
        case 'alreadyLinked': {
          const matches = (definition.inputs ?? []).flatMap((input, slot) => (input.name === plan.inputName ? [slot] : []));
          if (matches.length === 0) quarantineFor(entry, 'missingSubgraphInput');
          else if (matches.length > 1) quarantineFor(entry, 'ambiguousSubgraphInput');
          else if (!boundaryInputHasWidget(definition, matches[0])) quarantineFor(entry, 'missingSubgraphInput');
          else {
            applyValue(matches[0], entry);
            report.linked += 1;
          }
          break;
        }
        case 'createSubgraphInput': {
          const slot = promoteToBoundary(definition, plan.innerNodeId, plan.widgetName, linkId, nodeTypes);
          if (slot === null) {
            quarantineFor(entry, 'missingSubgraphInput');
            break;
          }
          linkId += 1;
          applyValue(slot, entry);
          report.created += 1;
          break;
        }
        case 'previewExposure':
          // Preview exposures are not modelled; see the results of the
          // load-parity pass (stock's auto-expose covers the same set).
          break;
        case 'quarantine':
          quarantineFor(entry, plan.reason);
          break;
        case 'unknown':
          break;
      }
    }

    for (const cohort of cohorts.values()) {
      const plan = planPrimitiveBypass(definition, cohort);
      if (!plan) {
        for (const entry of cohort) quarantineFor(entry, 'primitiveBypassFailed');
        continue;
      }
      const { slot, linkCount } = bypassPrimitive(definition, plan, linkId);
      linkId += linkCount;
      report.created += 1;
      const withValue = cohort.find((entry) => !entry.isHole);
      if (withValue) applyValue(slot, withValue);
      else if (plan.widgetName === 'value' && Array.isArray(plan.primitive.widgets_values)
        && plan.primitive.widgets_values[0] !== undefined) {
        slotValues.set(slot, plan.primitive.widgets_values[0]);
      }
    }

    const properties = { ...(node.properties ?? {}) } as Record<string, unknown>;
    if (quarantine.length > 0) {
      // appendQuarantine: a boundary entry's value still reaches its input.
      for (const entry of quarantine) {
        if (entry.originalEntry[0] !== '-1' || entry.hostValue === undefined) continue;
        const slot = (definition.inputs ?? []).findIndex((input) => input.name === entry.originalEntry[1]);
        if (slot >= 0 && boundaryInputHasWidget(definition, slot)) slotValues.set(slot, entry.hostValue);
      }
      const merged = [...readQuarantine(node)];
      for (const candidate of quarantine) {
        if (!merged.some((existing) => isProxyTuple(existing?.originalEntry)
          && sameTuple(existing.originalEntry, candidate.originalEntry))) {
          merged.push(candidate);
        }
      }
      properties[QUARANTINE_PROPERTY] = merged;
      report.quarantined += quarantine.length;
    }
    delete properties.proxyWidgets;
    node.properties = properties;
    valuesFor.set(node, slotValues);
  }

  // Only now that every boundary input exists is the widget order final, so the
  // values are laid out against it in a second pass.
  for (const [node, slotValues] of valuesFor) {
    const definition = byId.get(node.type)!;
    const values: unknown[] = getSubgraphBoundaryWidgetSlots(definition)
      .map(({ boundarySlot }) => slotValues.get(boundarySlot));
    // A trailing run of holes is dropped: an index past the end of the array
    // leaves the inner widget's own value standing, as it does in stock.
    while (values.length > 0 && values[values.length - 1] === undefined) values.pop();
    node.widgets_values = values.map((value) => (value === undefined ? null : value));
  }

  next.last_link_id = Math.max(next.last_link_id ?? 0, linkId - 1);
  return { workflow: next, report };
}
