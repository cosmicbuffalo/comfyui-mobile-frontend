import { createLinkIdAllocator } from '@/utils/idAllocation';
import type { NodeTypes, Workflow, WorkflowInput, WorkflowLink, WorkflowNode } from '@/api/types';
import { getScopedWorkflowView, findSubgraph } from '@/utils/canonicalWorkflowOps';
import { computeNodeGroupsFor } from '@/utils/nodeGroups';

/**
 * Use Everywhere (`cg-use-everywhere`) broadcast resolution.
 *
 * UE nodes are "broadcasters": each of their connected inputs re-publishes its
 * upstream source, and every *unconnected* input elsewhere in the graph is a
 * candidate sink. Matching is by type, then optional title/input/group regexes
 * and group/colour restrictions, then priority.
 *
 * The pack's Python nodes are pure no-ops with no outputs — all of this lives in
 * the desktop frontend's JavaScript, which materialises the virtual links only
 * for the duration of `graphToPrompt` and then removes them again. This module
 * is the mobile equivalent: a pure resolver the connection UI consults, and
 * that the prompt builder turns into links on a throwaway copy of the graph.
 *
 * Port of `cg-use-everywhere/js/use_everywhere_graph_analysis.js → analyse_graph`
 * and `use_everywhere_classes.js → UseEverywhereList`.
 *
 * The same problem shape as the KJNodes Set/Get relays — see `setGetNodes.ts` /
 * `collapseSetGetNodes.ts` for the precedent this follows.
 */

/** A single broadcast published by one slot of one UE controller node. */
interface UeBroadcast {
  controllerId: number;
  /** Index of the controller's input (or output, for `ue_convert`) that publishes this. */
  controllerSlot: number;
  /** The real upstream node feeding the broadcast, already resolved past bypasses. */
  originId: number;
  originSlot: number;
  type: string;
  priority: number;
  titleRegex: UeRegex | null;
  inputRegex: UeRegex | null;
  /** Node ids this broadcast may reach, or null for "anywhere". */
  restrictTo: Set<number> | null;
  stringToCombo: boolean;
  sendToAny: boolean;
  /** Extra name-matching rule applied when one controller broadcasts a type twice. */
  additionalRequirement: ((input: WorkflowInput, node: WorkflowNode) => boolean) | null;
}

interface UeRegex {
  regex: RegExp;
  invert: boolean;
}

/** Where an unconnected input actually gets its data from. */
interface UeResolution {
  /** The real upstream node — what the prompt should reference and the UI should jump to. */
  originId: number;
  originSlot: number;
  type: string;
  /** The UE node that routes it, for labelling ("via Anything Everywhere #134"). */
  controllerId: number;
  controllerSlot: number;
}

export type UeLinkMap = Map<string, UeResolution>;

const SUBGRAPH_OUTPUT_ID = -20;

type SubgraphOutputSlot = NonNullable<NonNullable<NonNullable<Workflow['definitions']>['subgraphs']>[number]['outputs']>[number];

/** Map key for a sink slot. */
export function ueSlotKey(nodeId: number, slotIndex: number): string {
  return `${nodeId}:${slotIndex}`;
}

// ---------------------------------------------------------------------------
// Node classification
// ---------------------------------------------------------------------------

// is_UEnode reads comfyClass, the type a node was loaded as. "Node name for
// S&R" keeps the class a node was created as, which differs after UE rewrites
// a Seed Everywhere into a real PrimitiveInt.
function nodeClass(node: WorkflowNode): string {
  return node.type;
}

/**
 * A no-op broadcast-only UE node ("Anything Everywhere", "Anything Everywhere3",
 * "Anything Everywhere?", "Prompts Everywhere", "Seed Everywhere").
 *
 * These execute to nothing and declare no outputs, so they must be dropped from
 * the prompt. Note this is NOT the same as "can broadcast": UE also converts
 * `Seed Everywhere` into a real `PrimitiveInt` carrying `ue_convert`, and any
 * node can be flagged that way. Such nodes execute normally — see `canBroadcast`.
 */
export function isUseEverywhereNode(node: WorkflowNode): boolean {
  const type = nodeClass(node);
  if (!type) return false;
  return (
    type.startsWith('Anything Everywhere') ||
    type === 'Seed Everywhere' ||
    type === 'Prompts Everywhere'
  );
}

/** Whether this node publishes broadcasts (a UE node, or any node flagged `ue_convert`). */
export function canBroadcast(node: WorkflowNode): boolean {
  return Boolean(node.properties?.ue_convert) || isUseEverywhereNode(node);
}

// ---------------------------------------------------------------------------
// Property access
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a UE setting. Files saved before pack v7.0 keep these directly on
 * `properties` (beach.json does exactly this — `group_restricted` sits at the top
 * level with no `ue_properties` object at all); newer ones nest them under
 * `properties.ue_properties`. Nested wins where both exist.
 */
function ueProp(node: WorkflowNode, key: string): unknown {
  const nested = node.properties?.ue_properties;
  if (isRecord(nested) && nested[key] !== undefined) return nested[key];
  return node.properties?.[key];
}

/**
 * update_ue_properties_onload converts a UE node whose ue_properties carry no
 * 7.0+ version, taking its regexes from the widgets of Anything Everywhere?.
 * version_at_least as the pack writes it compares only the number of dotted
 * parts, so any two-part version counts as 7.0 or later.
 */
function isLegacyUeNode(node: WorkflowNode): boolean {
  if (!isUseEverywhereNode(node)) return false;
  const nested = node.properties?.ue_properties;
  const version = isRecord(nested) ? nested.version : undefined;
  if (!version) return true;
  return String(version) !== '7.0' && String(version).split('.').length < 2;
}

const LEGACY_REGEX_WIDGET: Record<string, number> = { title: 0, input: 1, group: 2 };

/** regex_for reads ue_properties only, which the load conversion fills. */
function regexSource(node: WorkflowNode, key: string): unknown {
  if (isLegacyUeNode(node)) {
    const index = LEGACY_REGEX_WIDGET[key];
    return index === undefined || !Array.isArray(node.widgets_values) ? undefined : node.widgets_values[index];
  }
  const nested = node.properties?.ue_properties;
  return isRecord(nested) ? nested[`${key}_regex`] : undefined;
}

function ueRegex(node: WorkflowNode, key: string): UeRegex | null {
  const source = regexSource(node, key);
  if (typeof source !== 'string' || !source || source === '.*') return null;
  try {
    const invert = isLegacyUeNode(node) ? false : Boolean(ueProp(node, `${key}_regex_invert`));
    return { regex: new RegExp(source), invert };
  } catch {
    // A malformed regex in a saved workflow must not take the whole panel down.
    return null;
  }
}

function hasRegexRestrictions(node: WorkflowNode): boolean {
  return ['title', 'input', 'prompt', 'negative', 'group'].some((key) => {
    const value = regexSource(node, key);
    return typeof value === 'string' && value.length > 0 && value !== '.*';
  });
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** Port of `ue_properties.js → default_priority`. */
function defaultPriority(node: WorkflowNode, duplicateTypeCount: number): number {
  let p = 10;
  const type = nodeClass(node);
  if (type === 'Seed Everywhere' || type === 'Prompts Everywhere') p += 10;
  if (hasRegexRestrictions(node) || duplicateTypeCount > 0) p += 20;
  if (asNumber(ueProp(node, 'group_restricted')) > 0) p += 3;
  if (asNumber(ueProp(node, 'color_restricted')) > 0) p += 6;
  return p;
}

// ---------------------------------------------------------------------------
// Graph helpers
// ---------------------------------------------------------------------------

/** mode 0 is live; 2 (never) and 4 (bypass) are not, unless bypasses count. */
function nodeIsLive(node: WorkflowNode, treatBypassedAsLive: boolean): boolean {
  if (node.mode === 0 || node.mode === undefined) return true;
  if (node.mode === 2 || node.mode === 4) return treatBypassedAsLive;
  return true;
}

function typeTokens(type: unknown): string[] {
  return String(type ?? '')
    .split(',')
    .map((token) => token.trim().toUpperCase())
    .filter(Boolean);
}

/**
 * UE compares slot types with `==` on the raw strings, so this is deliberately
 * an exact match rather than the looser token-overlap used elsewhere in the app.
 * The one widening (8.0+) goes from a single broadcast type to one entry of a
 * comma-separated input type, handled in broadcastMatches. Case and surrounding
 * space are still normalised.
 */
function typesEqual(a: unknown, b: unknown): boolean {
  const left = String(a ?? '').trim().toUpperCase();
  const right = String(b ?? '').trim().toUpperCase();
  if (!left || !right) return false;
  return left === right;
}

function inputLabel(input: WorkflowInput): string {
  return input.label || input.localized_name || input.name;
}

/** Port of `use_everywhere_classes.js → display_name`. */
function displayName(node: WorkflowNode): string {
  if (node.title) return node.title;
  if (node.type) return node.type;
  const sr = node.properties?.['Node name for S&R'];
  if (typeof sr === 'string' && sr) return sr;
  if (node.id === SUBGRAPH_OUTPUT_ID) return 'subgraph output node';
  return '';
}

/**
 * Follow a link upstream past bypassed nodes to the live source that actually
 * supplies the data. Port of `use_everywhere_utilities.js → handle_bypass`:
 * prefer the same-index input when its type matches, else the first input of the
 * matching type. Returns null when a bypassed chain has no live source.
 */
function resolveThroughBypass(
  workflow: Workflow,
  linkId: number,
  type: string,
): { originId: number; originSlot: number } | null {
  const linkById = new Map<number, WorkflowLink>(workflow.links.map((l) => [l[0], l]));
  const seen = new Set<number>();
  let currentLinkId: number = linkId;

  for (;;) {
    const link = linkById.get(currentLinkId);
    if (!link) return null;
    const originId: number = link[1];
    const originSlot: number = link[2];
    const parent = workflow.nodes.find((n) => n.id === originId);
    // An id absent from this scope is a subgraph I/O sentinel (-10/-20) — a
    // legitimate endpoint, so stop here rather than dropping the broadcast.
    if (!parent || parent.mode !== 4) return { originId, originSlot };
    if (seen.has(parent.id)) return null;
    seen.add(parent.id);

    const sameSlot = parent.inputs?.[originSlot];
    const nextLinkId: number | null | undefined =
      sameSlot && typesEqual(sameSlot.type, type)
        ? sameSlot.link
        : parent.inputs?.find((input) => typesEqual(input.type, type))?.link;
    if (nextLinkId == null) return null;
    currentLinkId = nextLinkId;
  }
}

// Nodes whose own JS sets reject_ue_connection: VideoHelperSuite keeps UE off
// the optional vae input it toggles itself (VHS.core.js addVAE*Toggle), and so
// does FeiHou's VideoCombineV2 port of it (video_combine_v2.js).
const VHS_VAE_TOGGLE_NODES = new Set([
  'VHS_LoadVideo',
  'VHS_LoadVideoFFmpeg',
  'VHS_LoadVideoPath',
  'VHS_LoadVideoFFmpegPath',
  'VHS_LoadImagePath',
  'VHS_VideoCombine',
  'VideoCombineV2',
]);

/**
 * Whether a UE broadcast is allowed to land on this input. Port of
 * `use_everywhere_settings.js → is_connectable`: widget-backed inputs are opt-in,
 * plain slots are opt-out, and a node can refuse UE entirely.
 */
function isConnectable(node: WorkflowNode, input: WorkflowInput): boolean {
  if (node.properties?.rejects_ue_links) return false;
  if (VHS_VAE_TOGGLE_NODES.has(node.type) && input.name === 'vae') return false;
  if (input.widget) {
    const allowed = ueProp(node, 'widget_ue_connectable');
    return isRecord(allowed) ? Boolean(allowed[input.name]) : false;
  }
  const blocked = ueProp(node, 'input_ue_unconnectable');
  return isRecord(blocked) ? !blocked[input.name] : true;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface ResolveUeOptions {
  /**
   * Whether bypassed nodes still receive broadcasts. Mirrors the pack's
   * "Connect to bypassed nodes" setting, which defaults to ON — so a bypassed
   * node's inputs read as fed rather than as missing. Broadcasters themselves
   * must always be strictly live; that is not configurable in UE either.
   */
  treatBypassedAsLive?: boolean;
  /**
   * The scope's subgraph output slots. analyse_graph also offers every output
   * slot with no link to the broadcasts, keyed here as node -20.
   */
  subgraphOutputs?: SubgraphOutputSlot[];
}

/**
 * Collect every broadcast published in this scope.
 */
function collectBroadcasts(workflow: Workflow): UeBroadcast[] {
  const broadcasts: UeBroadcast[] = [];
  const groupMembers = computeGroupMembers(workflow);

  // Broadcasters must be strictly live regardless of the bypass setting.
  for (const node of workflow.nodes) {
    if (!canBroadcast(node)) continue;
    if (!nodeIsLive(node, false)) continue;

    const usesOutputs = Boolean(node.properties?.ue_convert);
    const slots: Array<{ index: number; source: { originId: number; originSlot: number } | null; type: string }> = [];

    if (usesOutputs) {
      // A `ue_convert` node re-publishes its own outputs. It is a real node that
      // still executes; only its broadcasting role is added here.
      const notBroadcasting = ueProp(node, 'output_not_broadcasting');
      (node.outputs ?? []).forEach((output, index) => {
        if (isRecord(notBroadcasting) && notBroadcasting[output.name]) return;
        slots.push({
          index,
          source: { originId: node.id, originSlot: index },
          type: String(output.type),
        });
      });
    } else {
      (node.inputs ?? []).forEach((input, index) => {
        if (input.link == null) return;
        const link = workflow.links.find((l) => l[0] === input.link);
        if (!link) return;
        // `||` not `??`: a malformed file can carry an empty type string, and
        // falling back to the slot's own type beats broadcasting "".
        const type = String(link[5] || input.type);
        // get_connection falls back to the bypassed node itself when no live
        // source lies behind it; add_ue then rejects that broadcast, but the
        // slot still counts towards the repeated types.
        slots.push({ index, source: resolveThroughBypass(workflow, input.link, type), type });
      });
    }

    // When one controller broadcasts the same type from two slots, UE
    // disambiguates by input name rather than letting them collide.
    const seenTypes = new Set<string>();
    const duplicateTypes = new Set<string>();
    for (const slot of slots) {
      const key = String(slot.type).toUpperCase();
      if (seenTypes.has(key)) duplicateTypes.add(key);
      seenTypes.add(key);
    }

    const priorityOverride = ueProp(node, 'priority');
    const priority =
      typeof priorityOverride === 'number'
        ? priorityOverride
        : defaultPriority(node, duplicateTypes.size);

    const restrictTo = computeRestriction(node, workflow, groupMembers);
    const applyToUnrepeated = Boolean(ueProp(node, 'apply_to_unrepeated'));

    for (const slot of slots) {
      // validity_errors: the upstream node must be strictly live too.
      if (!slot.source) continue;
      const origin = workflow.nodes.find((candidate) => candidate.id === slot.source!.originId);
      if (origin && !nodeIsLive(origin, false)) continue;
      const possible = usesOutputs ? node.outputs?.[slot.index] : node.inputs[slot.index];
      const sourceName = possible?.label || possible?.name || '';
      broadcasts.push({
        controllerId: node.id,
        controllerSlot: slot.index,
        originId: slot.source.originId,
        originSlot: slot.source.originSlot,
        type: slot.type,
        priority,
        titleRegex: ueRegex(node, 'title'),
        inputRegex: ueRegex(node, 'input'),
        restrictTo,
        stringToCombo: asNumber(ueProp(node, 'string_to_combo')) > 0,
        sendToAny: asNumber(ueProp(node, 'send_to_any')) > 0,
        additionalRequirement: duplicateTypes.has(String(slot.type).toUpperCase()) || applyToUnrepeated
          ? makeRepeatedTypeRule(asNumber(ueProp(node, 'repeated_type_rule')), sourceName)
          : null,
      });
    }
  }

  return broadcasts;
}

/** Port of the `repeated_type_rule` branch in `add_ue_from_node`, which names inputs by label or name. */
function makeRepeatedTypeRule(
  rule: number,
  sourceName: string,
): (input: WorkflowInput, node: WorkflowNode) => boolean {
  const targetName = (input: WorkflowInput) => input.label || input.name;
  switch (rule) {
    case 1: // match start of input name
      return (input) => {
        const target = targetName(input);
        const chars = Math.min(sourceName.length, target.length);
        return target.slice(0, chars) === sourceName.slice(0, chars);
      };
    case 2: // match end of input name
      return (input) => {
        const target = targetName(input);
        const chars = Math.min(sourceName.length, target.length);
        return target.slice(target.length - chars) === sourceName.slice(sourceName.length - chars);
      };
    case 3: // input name matches the target node's title
      return (_input, node) => node.title === sourceName;
    case 4: { // the source input name is a regex the target name must match
      let regex: RegExp | null = null;
      try { regex = new RegExp(sourceName); } catch { /* matches nothing */ }
      return (input) => Boolean(regex?.exec(targetName(input)));
    }
    case 0:
      return (input) => targetName(input) === sourceName;
    default: // no other rule sets a requirement
      return () => true;
  }
}

/**
 * Each group's nodes as LGraphGroup.recomputeInsideNodes finds them: every node
 * whose centre lies inside, so a node in a nested group belongs to both groups.
 */
function computeGroupMembers(workflow: Workflow): Map<number, Set<number>> {
  const members = new Map<number, Set<number>>();
  for (const group of workflow.groups ?? []) {
    members.set(group.id, new Set(computeNodeGroupsFor(workflow.nodes, [group]).keys()));
  }
  return members;
}

/**
 * The set of node ids a controller may broadcast to, or null for unrestricted.
 * Port of `nodes_in_my_group`, `nodes_my_color` and `nodes_in_groups_matching`.
 */
function computeRestriction(
  node: WorkflowNode,
  workflow: Workflow,
  groupMembers: Map<number, Set<number>>,
): Set<number> | null {
  let restrictTo: Set<number> | null = null;

  const groupRestricted = asNumber(ueProp(node, 'group_restricted'));
  if (groupRestricted === 1 || groupRestricted === 2) {
    const inMyGroup = new Set<number>();
    for (const ids of groupMembers.values()) {
      if (ids.has(node.id)) ids.forEach((id) => inMyGroup.add(id));
    }
    restrictTo =
      groupRestricted === 1
        ? inMyGroup
        : new Set(workflow.nodes.filter((n) => !inMyGroup.has(n.id)).map((n) => n.id));
  }

  const colorRestricted = asNumber(ueProp(node, 'color_restricted'));
  if (colorRestricted === 1 || colorRestricted === 2) {
    const wanted = node.color;
    const pool = restrictTo ?? new Set(workflow.nodes.map((n) => n.id));
    const next = new Set<number>();
    for (const candidate of workflow.nodes) {
      if (!pool.has(candidate.id)) continue;
      const same = candidate.color === wanted;
      if (colorRestricted === 1 ? same : !same) next.add(candidate.id);
    }
    restrictTo = next;
  }

  const groupRegex = ueRegex(node, 'group');
  if (groupRegex) {
    const next = new Set<number>();
    for (const group of workflow.groups ?? []) {
      if (groupRegex.regex.test(group.title) === groupRegex.invert) continue;
      for (const id of groupMembers.get(group.id) ?? []) {
        if (!restrictTo || restrictTo.has(id)) next.add(id);
      }
    }
    restrictTo = next;
  }

  return restrictTo;
}

/** Port of `UseEverywhere.matches`. */
function broadcastMatches(
  broadcast: UeBroadcast,
  node: WorkflowNode,
  input: WorkflowInput,
): boolean {
  if (broadcast.originId === node.id) return false;
  if (broadcast.restrictTo && !broadcast.restrictTo.has(node.id)) return false;
  if (broadcast.additionalRequirement && !broadcast.additionalRequirement(input, node)) return false;

  if (broadcast.titleRegex) {
    const label = displayName(node);
    if (broadcast.titleRegex.regex.test(label) === broadcast.titleRegex.invert) return false;
  }

  if (!typesEqual(broadcast.type, input.type)) {
    // Escapes from strict type equality: a STRING may feed a COMBO and (7.8+)
    // anything may feed a wildcard input, both opted into by controller
    // properties; and a type may feed a list of options that includes it.
    const isStringToCombo =
      broadcast.stringToCombo &&
      typeTokens(broadcast.type).includes('STRING') &&
      typeTokens(input.type).includes('COMBO');
    const isSendToAny = broadcast.sendToAny && typeTokens(input.type).includes('*');
    // "Connect if type matches any input option", on by default in UE 8: an
    // INT broadcast feeds a FLOAT,INT input. Mobile can't read the desktop
    // setting, so it follows the default, as with bypassed nodes.
    const isFlexible = String(input.type ?? '').split(',').some((option) => typesEqual(broadcast.type, option));
    if (!isStringToCombo && !isSendToAny && !isFlexible) return false;
  }

  if (broadcast.inputRegex) {
    const label = inputLabel(input);
    if (broadcast.inputRegex.regex.test(label) === broadcast.inputRegex.invert) return false;
  }

  return true;
}

/**
 * Resolve every unconnected input in one scope to the broadcast that feeds it.
 *
 * `workflow` must already be a single-scope view — pass the root workflow, or a
 * `getScopedWorkflowView(workflow, subgraphId)` result. UE matches within a
 * graph, so scopes never see each other's broadcasts.
 *
 * Returns an empty map when the scope has no broadcasters, so callers can treat
 * "no Use Everywhere here" as free.
 */
export function resolveUseEverywhereLinks(
  workflow: Workflow | null | undefined,
  options: ResolveUeOptions = {},
): UeLinkMap {
  const resolved: UeLinkMap = new Map();
  if (!workflow) return resolved;

  const treatBypassedAsLive = options.treatBypassedAsLive ?? true;
  const broadcasts = collectBroadcasts(workflow);
  if (broadcasts.length === 0) return resolved;

  for (const node of workflow.nodes) {
    if (canBroadcast(node) && isUseEverywhereNode(node)) continue;
    if (!nodeIsLive(node, treatBypassedAsLive)) continue;
    if (node.properties?.rejects_ue_links) continue;

    (node.inputs ?? []).forEach((input, index) => {
      if (!input) return;
      if (input.link != null) return;
      if (!isConnectable(node, input)) return;

      const winner = pickBroadcast(broadcasts.filter((broadcast) => broadcastMatches(broadcast, node, input)));
      if (!winner) return;

      resolved.set(ueSlotKey(node.id, index), toResolution(winner));
    });
  }

  const outputNode = { id: SUBGRAPH_OUTPUT_ID, type: '', inputs: [], outputs: [], properties: {} } as unknown as WorkflowNode;
  const linkIds = new Set(workflow.links.map((link) => link[0]));
  (options.subgraphOutputs ?? []).forEach((slot, index) => {
    // clean_slots drops ids with no link before the slot counts as unconnected.
    if ((slot.linkIds ?? []).some((id) => linkIds.has(id))) return;
    const input: WorkflowInput = { name: slot.name ?? '', type: slot.type ?? '', link: null, label: slot.label, localized_name: slot.localized_name };
    const winner = pickBroadcast(broadcasts.filter((broadcast) => broadcastMatches(broadcast, outputNode, input)));
    if (winner) resolved.set(ueSlotKey(SUBGRAPH_OUTPUT_ID, index), toResolution(winner));
  });

  return resolved;
}

function toResolution(winner: UeBroadcast): UeResolution {
  return {
    originId: winner.originId,
    originSlot: winner.originSlot,
    type: winner.type,
    controllerId: winner.controllerId,
    controllerSlot: winner.controllerSlot,
  };
}

/** find_best_match: the highest priority wins; an exact tie connects nothing. */
function pickBroadcast(matches: UeBroadcast[]): UeBroadcast | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const sorted = [...matches].sort((a, b) => b.priority - a.priority);
  return sorted[0].priority === sorted[1].priority ? null : sorted[0];
}

const EMPTY_UE_LINKS: UeLinkMap = new Map();

// Resolution is pure and depends only on the canonical workflow object, which is
// replaced wholesale on every edit — so cache per (workflow, scope) and let the
// UI ask as often as it likes. Dozens of connection buttons share one pass.
const scopedCache = new WeakMap<Workflow, Map<string, UeLinkMap>>();

/**
 * The broadcast map for one scope of the canonical workflow, memoised on the
 * workflow object's identity.
 *
 * Pass the *canonical* workflow (not a scoped view) plus the scope's subgraph id;
 * scoping happens inside so every caller shares one cache entry.
 */
export function getScopedUeLinkMap(
  workflow: Workflow | null | undefined,
  subgraphId: string | null,
  scopedView: Workflow | null | undefined,
): UeLinkMap {
  if (!workflow || !scopedView) return EMPTY_UE_LINKS;
  let byScope = scopedCache.get(workflow);
  if (!byScope) {
    byScope = new Map();
    scopedCache.set(workflow, byScope);
  }
  const key = subgraphId ?? '';
  const cached = byScope.get(key);
  if (cached) return cached;
  const definition = subgraphId == null ? null : findSubgraph(workflow, subgraphId);
  const resolved = scopedView.nodes.some(canBroadcast)
    ? resolveUseEverywhereLinks(definition ? { ...scopedView, groups: definition.groups ?? [] } : scopedView)
    : EMPTY_UE_LINKS;
  byScope.set(key, resolved);
  return resolved;
}

/**
 * UE's queue-time `modify_all_graphs`: in the root and in each subgraph
 * definition, every input a broadcast feeds gets a real link from its source,
 * so the prompt is then built from ordinary links. Each graph is analysed on
 * its own, and a subgraph placeholder is a receiver like any other node, so
 * this has to run before expansion.
 */
export function addUseEverywhereLinks(workflow: Workflow, nodeTypes: NodeTypes | null): Workflow {
  const linkIds = createLinkIdAllocator(workflow);
  // Stock gives every widget an input slot, so a widget a node opts into UE
  // receives broadcasts even when the file never listed it among the inputs.
  // Resolution sees those slots; only the ones a broadcast feeds are kept.
  const withWidgetSlots = (node: WorkflowNode): WorkflowNode => {
    const connectable = ueProp(node, 'widget_ue_connectable');
    const definition = nodeTypes?.[node.type]?.input;
    if (!isRecord(connectable) || !definition) return node;
    const added = Object.keys(connectable).flatMap((name): WorkflowInput[] => {
      const spec = definition.required?.[name] ?? definition.optional?.[name];
      if (!connectable[name] || !spec || (node.inputs ?? []).some((input) => (input.widget?.name ?? input.name) === name)) return [];
      return [{ name, type: Array.isArray(spec[0]) ? 'COMBO' : String(spec[0]), link: null, widget: { name } }];
    });
    return added.length ? { ...node, inputs: [...(node.inputs ?? []), ...added] } : node;
  };
  const wire = (nodes: WorkflowNode[], resolved: UeLinkMap, toOutputs: Array<UeResolution & { id: number; targetId: number; targetSlot: number }> = []) => {
    const added: Array<UeResolution & { id: number; targetId: number; targetSlot: number }> = [...toOutputs];
    const wired = nodes.map((node) => {
      const saved = node.inputs ?? [];
      let inputs = node.inputs;
      withWidgetSlots(node).inputs.forEach((input, slot) => {
        const resolution = resolved.get(ueSlotKey(node.id, slot));
        if (!resolution) return;
        const id = linkIds.mint();
        if (inputs === node.inputs) inputs = [...saved];
        const targetSlot = slot < saved.length ? slot : inputs.length;
        added.push({ ...resolution, id, targetId: node.id, targetSlot });
        inputs[targetSlot] = { ...input, link: id };
      });
      return inputs === node.inputs ? node : { ...node, inputs };
    });
    const withOutputs = wired.map((node) => {
      const outgoing = added.filter((link) => link.originId === node.id);
      if (outgoing.length === 0) return node;
      const outputs = (node.outputs ?? []).map((output, slot) => {
        const ids = outgoing.filter((link) => link.originSlot === slot).map((link) => link.id);
        return ids.length ? { ...output, links: [...(output.links ?? []), ...ids] } : output;
      });
      return { ...node, outputs };
    });
    return { nodes: withOutputs, added };
  };

  const root = workflow.nodes.some(canBroadcast) ? wire(workflow.nodes, resolveUseEverywhereLinks({ ...workflow, nodes: workflow.nodes.map(withWidgetSlots) })) : null;
  let subgraphsChanged = false;
  const subgraphs = (workflow.definitions?.subgraphs ?? []).map((sg) => {
    if (!(sg.nodes ?? []).some(canBroadcast)) return sg;
    const scope = getScopedWorkflowView(workflow, sg.id);
    const resolved = resolveUseEverywhereLinks(
      { ...scope, groups: sg.groups ?? [], nodes: scope.nodes.map(withWidgetSlots) },
      { subgraphOutputs: sg.outputs ?? [] },
    );
    const toOutputs: Array<UeResolution & { id: number; targetId: number; targetSlot: number }> = [];
    (sg.outputs ?? []).forEach((_slot, targetSlot) => {
      const resolution = resolved.get(ueSlotKey(SUBGRAPH_OUTPUT_ID, targetSlot));
      if (resolution) toOutputs.push({ ...resolution, id: linkIds.mint(), targetId: SUBGRAPH_OUTPUT_ID, targetSlot });
    });
    const { nodes, added } = wire(sg.nodes ?? [], resolved, toOutputs);
    if (added.length === 0) return sg;
    subgraphsChanged = true;
    return {
      ...sg,
      nodes,
      ...(toOutputs.length
        ? { outputs: (sg.outputs ?? []).map((slot, index) => {
          const ids = toOutputs.filter((link) => link.targetSlot === index).map((link) => link.id);
          return ids.length ? { ...slot, linkIds: [...(slot.linkIds ?? []), ...ids] } : slot;
        }) }
        : {}),
      links: [
        ...(sg.links ?? []),
        ...added.map((link) => ({
          id: link.id,
          origin_id: link.originId,
          origin_slot: link.originSlot,
          target_id: link.targetId,
          target_slot: link.targetSlot,
          type: link.type,
        })),
      ],
    };
  });
  if (!root?.added.length && !subgraphsChanged) return workflow;

  return {
    ...workflow,
    last_link_id: linkIds.last,
    ...(root?.added.length
      ? {
        nodes: root.nodes,
        links: [
          ...workflow.links,
          ...root.added.map((link): WorkflowLink => [link.id, link.originId, link.originSlot, link.targetId, link.targetSlot, link.type]),
        ],
      }
      : {}),
    ...(subgraphsChanged ? { definitions: { ...workflow.definitions, subgraphs } } : {}),
  };
}

/**
 * The broadcasts available in a scope, deduplicated per (origin slot, controller).
 *
 * Used by the connection picker to offer "connect this to what the broadcast
 * carries" and to label sources that are already arriving over the air.
 */
export interface UeBroadcastOption {
  controllerId: number;
  controllerSlot: number;
  originId: number;
  originSlot: number;
  type: string;
}

/** One input somewhere in the scope that a broadcast currently feeds. */
export interface UeReceiver {
  nodeId: number;
  slotIndex: number;
}

/**
 * Every input fed by one controller slot.
 *
 * An Anything Everywhere node has no outputs of its own, so this is what its
 * outgoing side actually connects to — the list the card's synthesized output
 * button offers for navigation.
 */
export function listUeReceivers(
  ueLinks: UeLinkMap,
  controllerId: number,
  controllerSlot: number,
): UeReceiver[] {
  const receivers: UeReceiver[] = [];
  for (const [key, resolution] of ueLinks) {
    if (resolution.controllerId !== controllerId) continue;
    if (resolution.controllerSlot !== controllerSlot) continue;
    const separator = key.lastIndexOf(':');
    receivers.push({
      nodeId: Number(key.slice(0, separator)),
      slotIndex: Number(key.slice(separator + 1)),
    });
  }
  return receivers;
}

export function listUeBroadcasts(
  workflow: Workflow | null | undefined,
): UeBroadcastOption[] {
  if (!workflow) return [];
  return collectBroadcasts(workflow).map((broadcast) => ({
    controllerId: broadcast.controllerId,
    controllerSlot: broadcast.controllerSlot,
    originId: broadcast.originId,
    originSlot: broadcast.originSlot,
    type: broadcast.type,
  }));
}
