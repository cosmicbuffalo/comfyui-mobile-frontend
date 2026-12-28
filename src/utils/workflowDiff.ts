import type {
  NodeTypes,
  Workflow,
  WorkflowNode,
  WorkflowSubgraphDefinition,
} from '@/api/types';
import { getInstanceNumber } from '@/utils/canonicalWorkflowOps';
import { expandWorkflowSubgraphs, isInertMode } from '@/utils/expandWorkflowSubgraphs';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { restoreSchemaWidgetInputs } from '@/utils/restoreSchemaWidgetInputs';
import { validateForUse } from '@/utils/workflowValidator';
import { restoreWidgetValues } from '@/utils/restoreWidgetValues';
import { BOUNDARY_VALUE_NODE } from '@/utils/boundaryLinkTypes';
import { interpolateInstanceLabel } from '@/utils/subgraphInstanceLabels';
import { getNodeWidgetIndexMap } from '@/utils/workflowInputs';
import { getPlaceholderValueIndexForBoundarySlot, getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { isSeedInputName, mentionsSeed } from '@/utils/seedUtils';
import { resolveSeedWidgetIndices } from '@/hooks/useWorkflow/seedExpansion';

// A queue item's prompt-preview / diff is computed once at enqueue time
// (see useWorkflow.queueWorkflow) and stored keyed by prompt_id in the queue
// store. The display (QueueCard) renders straight from this structure, so it
// never needs to reference the persisted/original workflow at view time.

export type DiffSegmentType = 'equal' | 'added' | 'removed';

export interface DiffSegment {
  type: DiffSegmentType;
  text: string;
}

/** A prompt field — always shown in full, with inline diff. A node may have several. */
export interface QueuePromptEntry {
  nodeId: string;
  /** The widget the text is in. Absent on diffs from before version 3. */
  field?: string;
  label: string;
  order: number;
  segments: DiffSegment[];
  changed: boolean;
}

/** A single changed widget field that is not a prompt (old -> new). */
export interface QueueFieldChange {
  field: string;
  before: string;
  after: string;
  /** Word diff of a long text value, which reads badly as old -> new. */
  segments?: DiffSegment[];
}

/** A non-prompt node with one or more changed widget fields. */
export interface QueueNodeChange {
  nodeId: string;
  label: string;
  order: number;
  changes: QueueFieldChange[];
}

/** A seed a run actually executed with, read off the built prompt. */
export interface QueueSeedEntry {
  /** Execution id of the node that ran with this seed ("50:7" inside a subgraph). */
  nodeId: string;
  label: string;
  /** Input name the seed was supplied under ("seed", "noise_seed", ...). */
  field: string;
  value: number;
}

export interface QueueWorkflowDiff {
  /** Every prompt node in the workflow (sorted by label), with inline diff. */
  prompts: QueuePromptEntry[];
  /** Non-prompt nodes that changed vs the base (ordered by node order). */
  nodeChanges: QueueNodeChange[];
  /** The seeds this run executed with. Recorded from the built prompt rather
   *  than diffed out of the workflow: a frontend-generated seed often never
   *  reaches widgets_values at all (subgraph-promoted and special-value seeds
   *  are applied as ephemeral overrides at queue time), and seeds on nodes
   *  inside a subgraph definition are invisible to the node-level diff, which
   *  only walks the top-level nodes. Absent on items enqueued before this
   *  shipped, or from another device. */
  seeds?: QueueSeedEntry[];
  /** WORKFLOW_DIFF_VERSION when computed; absent on diffs from before it. */
  version?: number;
}

// Bump when the diff logic changes what an existing run should show, and
// teach migrateWorkflowDiff to rebuild the older shape.
export const WORKFLOW_DIFF_VERSION = 3;

// Tokenize into whitespace runs, words, and punctuation runs (lossless join).
// Words keep internal apostrophes/hyphens/underscores ("don't", "well-known")
// but trailing punctuation ("cat,") is split off so only the punctuation diffs.
// Chinese and Japanese are written without spaces, so each of their
// characters is a token: a run of them taken as one word would turn a
// two-character edit into the whole sentence replaced.
const UNSPACED = '\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}';
const WORD_CHAR = `(?:(?![${UNSPACED}])[\\p{L}\\p{N}])`;
const TOKEN_RE = new RegExp(
  `\\s+|[${UNSPACED}]|${WORD_CHAR}+(?:['’\\-_]${WORD_CHAR}+)*|[^\\s\\p{L}\\p{N}]+`,
  'gu',
);

function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

type Push = (type: DiffSegmentType, text: string) => void;

// Myers' O(ND) diff in linear space: find the middle snake, split there and
// recurse. Memory stays O(N+M) and the time grows with the number of edits,
// so a small change to a very long prompt is still cheap.
function diffTokens(a: string[], b: string[], push: Push): void {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) suffix++;

  push('equal', a.slice(0, prefix).join(''));
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0) push('added', midB.join(''));
  else if (midB.length === 0) push('removed', midA.join(''));
  else {
    const split = middleSnake(midA, midB);
    if (split) {
      diffTokens(midA.slice(0, split[0]), midB.slice(0, split[1]), push);
      diffTokens(midA.slice(split[0]), midB.slice(split[1]), push);
    } else {
      push('removed', midA.join(''));
      push('added', midB.join(''));
    }
  }
  push('equal', a.slice(a.length - suffix).join(''));
}

/**
 * A split point on the shortest edit path between `a` and `b`, or null when
 * they share no token at all.
 */
function middleSnake(a: string[], b: string[]): [number, number] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.ceil((n + m) / 2);
  const offset = maxD;
  const size = 2 * maxD + 2;
  const forward = new Int32Array(size).fill(-1);
  const backward = new Int32Array(size).fill(-1);
  forward[offset + 1] = 0;
  backward[offset + 1] = 0;
  const delta = n - m;
  // With an odd delta the paths meet on a forward step, otherwise a backward one.
  const meetForward = delta % 2 !== 0;
  let fStart = 0, fEnd = 0, bStart = 0, bEnd = 0;

  for (let d = 0; d < maxD; d++) {
    for (let k = -d + fStart; k <= d - fEnd; k += 2) {
      const i = offset + k;
      let x = k === -d || (k !== d && forward[i - 1] < forward[i + 1]) ? forward[i + 1] : forward[i - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      forward[i] = x;
      if (x > n) fEnd += 2;
      else if (y > m) fStart += 2;
      else if (meetForward) {
        const j = offset + delta - k;
        if (j >= 0 && j < size && backward[j] !== -1 && x >= n - backward[j]) return [x, y];
      }
    }
    for (let k = -d + bStart; k <= d - bEnd; k += 2) {
      const i = offset + k;
      let x = k === -d || (k !== d && backward[i - 1] < backward[i + 1]) ? backward[i + 1] : backward[i - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[n - x - 1] === b[m - y - 1]) { x++; y++; }
      backward[i] = x;
      if (x > n) bEnd += 2;
      else if (y > m) bStart += 2;
      else if (!meetForward) {
        const j = offset + delta - k;
        if (j >= 0 && j < size && forward[j] !== -1) {
          const fx = forward[j];
          if (fx >= n - x) return [fx, fx - (j - offset)];
        }
      }
    }
  }
  return null;
}

/**
 * Word-level diff that preserves whitespace so equal+added segments
 * reconstruct the full current text exactly.
 */
export function wordDiff(before: string, after: string): DiffSegment[] {
  if (before === after) {
    return after ? [{ type: 'equal', text: after }] : [];
  }

  const out: DiffSegment[] = [];
  diffTokens(tokenize(before), tokenize(after), (type, text) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last.type === type) last.text += text;
    else out.push({ type, text });
  });
  return mergeShortEqualities(out);
}

type DiffRun = { equal: string } | { removed: string; added: string };

// diff-match-patch's semantic cleanup: fold an unchanged stretch into the edits
// around it when it is no longer than the edits on either side, so a rewritten
// phrase reads as one removal and one addition instead of alternating word by
// word around the spaces it shares.
function mergeShortEqualities(segments: DiffSegment[]): DiffSegment[] {
  const runs: DiffRun[] = [];
  for (const segment of segments) {
    const last = runs[runs.length - 1];
    if (segment.type === 'equal') runs.push({ equal: segment.text });
    else if (last && !('equal' in last)) last[segment.type] += segment.text;
    else runs.push({ removed: '', added: '', [segment.type]: segment.text } as DiffRun);
  }
  const editSize = (run: DiffRun) => ('equal' in run ? -1 : Math.max(run.removed.length, run.added.length));
  for (let i = 1; i < runs.length - 1; i++) {
    const [prev, run, next] = [runs[i - 1], runs[i], runs[i + 1]];
    if (!('equal' in run) || 'equal' in prev || 'equal' in next) continue;
    if (run.equal.length > editSize(prev) || run.equal.length > editSize(next)) continue;
    runs.splice(i - 1, 3, {
      removed: prev.removed + run.equal + next.removed,
      added: prev.added + run.equal + next.added,
    });
    // The merged edit is larger, so the equality before it may fold now too.
    i = Math.max(0, i - 3);
  }
  return runs.flatMap((run): DiffSegment[] => {
    if ('equal' in run) return [{ type: 'equal', text: run.equal }];
    const edits: DiffSegment[] = [];
    if (run.removed) edits.push({ type: 'removed', text: run.removed });
    if (run.added) edits.push({ type: 'added', text: run.added });
    return edits;
  });
}

type SubgraphDefinitions = Map<string, WorkflowSubgraphDefinition>;

function subgraphDefinitions(workflow: Workflow | null | undefined): SubgraphDefinitions {
  return new Map(
    (workflow?.definitions?.subgraphs ?? []).map((sg) => [String(sg.id), sg]),
  );
}

function nodeLabel(node: WorkflowNode, definitions?: SubgraphDefinitions): string {
  const title = typeof node.title === 'string' ? node.title.trim() : '';
  if (title) return title;
  // A subgraph placeholder's `type` is its definition's UUID, which names
  // nothing to a reader. Fall back to the instance name the workflow panel
  // shows on the card — {n} token resolved against this instance's number,
  // the same way NodeCard builds it.
  const name = definitions?.get(String(node.type))?.name?.trim();
  if (name) return interpolateInstanceLabel(name, getInstanceNumber(node)) || name;
  if (node.type) return node.type;
  return `Node ${node.id}`;
}

interface NamedWidget {
  name: string;
  value: unknown;
  /** Where the value sits in widgets_values: an index, or a key when it is an object. */
  slot: number | string;
}

/** Map a node's widgets_values array to named widgets (best effort). */
function getNamedWidgets(
  workflow: Workflow,
  node: WorkflowNode,
  definitions: SubgraphDefinitions,
  nodeTypes: NodeTypes | null,
): NamedWidget[] {
  const values = node.widgets_values;
  if (values && !Array.isArray(values) && typeof values === 'object') {
    return Object.entries(values as Record<string, unknown>).map(([name, value]) => ({ name, value, slot: name }));
  }
  if (!Array.isArray(values)) return [];

  // A subgraph placeholder's values are its promoted boundary inputs.
  const definition = definitions.get(String(node.type));
  if (definition) {
    const named: NamedWidget[] = [];
    (definition.inputs ?? []).forEach((input, boundarySlot) => {
      const index = getPlaceholderValueIndexForBoundarySlot(node, definition, boundarySlot, nodeTypes, definitions);
      if (input.name && index !== null && index < values.length) named.push({ name: input.name, value: values[index], slot: index });
    });
    if (named.length > 0) return named;
  }

  const indexMap = getNodeWidgetIndexMap(workflow, node);
  if (indexMap) {
    const named: NamedWidget[] = [];
    for (const [name, index] of Object.entries(indexMap)) {
      if (index >= 0 && index < values.length) named.push({ name, value: values[index], slot: index });
    }
    if (named.length > 0) return named;
  }
  // With no saved map the schema still names the widgets, as the prompt builder does.
  const byIndex = new Map(getWidgetDefinitions(nodeTypes, node).map((def) => [def.widgetIndex, def.name]));
  return values.map((value, index) => ({ name: byIndex.get(index) ?? `widget ${index}`, value, slot: index }));
}

interface PreviewNode {
  /** The execution id the Run sends it under: "4" at the root, "50:7" inside a subgraph instance. */
  key: string;
  /** The expanded node, carrying the values the Run sends. */
  node: WorkflowNode;
  /** The node as saved (in the root or a definition), which names its widgets. */
  origin: WorkflowNode;
  order: number;
}

function originNode(workflow: Workflow, definitions: SubgraphDefinitions, key: string): WorkflowNode | undefined {
  let nodes: WorkflowNode[] = workflow.nodes ?? [];
  let found: WorkflowNode | undefined;
  for (const segment of key.split(':')) {
    found = nodes.find((candidate) => String(candidate.id) === segment);
    if (!found) return undefined;
    nodes = definitions.get(String(found.type))?.nodes ?? [];
  }
  return found;
}

/**
 * The nodes a Run sends, found the way the prompt builder finds them: subgraph
 * placeholders are expanded per instance, so a definition nothing places and
 * everything inside a bypassed or muted placeholder or node is absent, and an
 * inner widget fed from the boundary holds the value that reaches it.
 */
function previewNodes(workflow: Workflow | null | undefined, nodeTypes: NodeTypes | null): PreviewNode[] {
  if (!workflow) return [];
  // The same preparation the prompt builder runs before it expands.
  const rootOnly = () => (workflow.nodes ?? [])
    .filter((node) => !isInertMode(node.mode))
    .map((node, index) => ({ key: String(node.id), node, origin: node, order: typeof node.order === 'number' ? node.order : index }));
  let expanded: Workflow;
  let promptKeyMap: Map<number, string>;
  try {
    const prepared = nodeTypes ? validateForUse(restoreSchemaWidgetInputs(restoreWidgetValues(workflow, nodeTypes), nodeTypes), nodeTypes) : workflow;
    ({ workflow: expanded, promptKeyMap } = expandWorkflowSubgraphs(prepared, nodeTypes));
  } catch {
    // A queue card also previews workflows this client never loaded; one that
    // cannot be expanded still shows its root prompts.
    return rootOnly();
  }
  const definitions = subgraphDefinitions(workflow);
  const out: PreviewNode[] = [];
  expanded.nodes.forEach((node, index) => {
    if (isInertMode(node.mode) || node.type === BOUNDARY_VALUE_NODE) return;
    const key = promptKeyMap.get(node.id) ?? String(node.id);
    const origin = originNode(workflow, definitions, key);
    if (!origin) return;
    out.push({ key, node, origin, order: typeof origin.order === 'number' ? origin.order : index });
  });
  return out;
}

const promptCache = new WeakMap<Workflow, Map<string, Record<string, unknown>> | null>();

function isLinkOperand(value: unknown): boolean {
  return Array.isArray(value) && value.length === 2 && typeof value[1] === 'number'
    && (typeof value[0] === 'string' || typeof value[0] === 'number');
}

/** The literal (non-link) inputs the prompt builder sends per subgraph-scoped node, or null when it cannot build. */
function sentLiterals(workflow: Workflow, nodeTypes: NodeTypes | null): Map<string, Record<string, unknown>> | null {
  if (!nodeTypes) return null;
  if (promptCache.has(workflow)) return promptCache.get(workflow) ?? null;
  let result: Map<string, Record<string, unknown>> | null = null;
  try {
    const prompt = buildPromptFromWorkflow(workflow, nodeTypes, { keepFilenameTokens: true }) as Record<string, { inputs?: Record<string, unknown> }>;
    result = new Map();
    for (const [key, entry] of Object.entries(prompt)) {
      if (!key.includes(':') || !entry?.inputs) continue;
      const literals: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(entry.inputs)) {
        if (!isLinkOperand(value)) literals[name] = value;
      }
      result.set(key, literals);
    }
  } catch {
    result = null;
  }
  promptCache.set(workflow, result);
  return result;
}

/** A previewed node's widgets, named as saved and holding the values the Run sends. */
function previewWidgets(
  workflow: Workflow,
  preview: PreviewNode,
  definitions: SubgraphDefinitions,
  nodeTypes: NodeTypes | null,
): NamedWidget[] {
  const named = getNamedWidgets(workflow, preview.origin, definitions, nodeTypes);
  const values = preview.node.widgets_values as unknown;
  if (!preview.key.includes(':') || !values || typeof values !== 'object') return named;
  const literals = sentLiterals(workflow, nodeTypes)?.get(preview.key);
  if (literals) {
    // The builder decides which inputs go as literals (a live link carries no
    // value) and names widgets the expansion added to a sparse array. The
    // value shown is the saved one: the builder's has filename tokens resolved.
    const out: NamedWidget[] = [];
    const seen = new Set<string>();
    for (const widget of named) {
      if (!(widget.name in literals)) continue;
      seen.add(widget.name);
      const saved = (values as Record<string | number, unknown>)[widget.slot];
      out.push({ ...widget, value: saved === undefined ? literals[widget.name] : saved });
    }
    for (const [name, value] of Object.entries(literals)) {
      if (!seen.has(name)) out.push({ name, value, slot: name });
    }
    return out;
  }
  return named.map((widget) => {
    const value = (values as Record<string | number, unknown>)[widget.slot];
    return value === undefined ? widget : { ...widget, value };
  });
}

// Prompt widget names: the common ones, numbered variants ("prompt_2"), and
// any "..._prompt" / "..._text" ("negative_prompt", "system_prompt").
const PROMPT_FIELD_RE = /^(text|prompt|wildcard_text|positive|negative|text_g|text_l)(_\d+)?$|_(prompt|text)$/i;
const PROMPT_TYPE_RE = /clip.*text.*encode|text.*encode|prompt/i;

/** The widgets of a node that hold prompt text, in widget order. */
function getPromptFields(named: NamedWidget[], node: WorkflowNode): string[] {
  const byName = named.filter((w) => PROMPT_FIELD_RE.test(w.name) && typeof w.value === 'string');
  if (byName.length > 0) return byName.map((w) => w.name);
  // A prompt node whose widget has no telling name: its first text widget.
  if (PROMPT_TYPE_RE.test(node.type)) {
    const firstString = named.find((w) => typeof w.value === 'string');
    if (firstString) return [firstString.name];
  }
  return [];
}

// Text this long reads better as a word diff than as old -> new.
const LONG_TEXT_CHARS = 40;

function isLongText(value: unknown): boolean {
  return typeof value === 'string' && value.length >= LONG_TEXT_CHARS && /\s/.test(value);
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Diff the whole `current` workflow against `base`. Prompt (text) nodes are
 * always returned in full with an inline word-diff; every other node that has
 * a changed widget value is returned as an old->new field change.
 *
 * When `base` is null (e.g. a queue item with no recorded base — loaded from an
 * output, or enqueued on another device), prompts come back with all-equal
 * segments (full text, no highlights) and there are no node changes.
 */
export function computeQueueWorkflowDiff(
  base: Workflow | null,
  current: Workflow,
  nodeTypes: NodeTypes | null = null,
): QueueWorkflowDiff {
  const definitions = subgraphDefinitions(current);
  const baseDefinitions = subgraphDefinitions(base);
  const baseNodes = new Map(previewNodes(base, nodeTypes).map((entry) => [entry.key, entry]));

  const prompts: QueuePromptEntry[] = [];
  const promptNodeLabels = new Map<QueuePromptEntry, string>();
  const nodeChanges: QueueNodeChange[] = [];

  previewNodes(current, nodeTypes).forEach((preview) => {
    const { key: entryId, origin: node, order } = preview;
    const scoped = entryId.includes(':');
    const named = previewWidgets(current, preview, definitions, nodeTypes);
    const basePreview = baseNodes.get(entryId);
    const baseNode = basePreview?.origin;
    const baseNamed = basePreview && base ? previewWidgets(base, basePreview, baseDefinitions, nodeTypes) : [];

    const promptFields = getPromptFields(named, node);
    const label = (scoped ? resolveExecutionLabel(entryId, current) : null) ?? nodeLabel(node, definitions);
    for (const field of promptFields) {
      const text = named.find((w) => w.name === field)?.value as string;
      const baseValue = baseNamed.find((w) => w.name === field)?.value;
      // With no recorded base, show the full prompt without highlights.
      const segments = base
        ? wordDiff(typeof baseValue === 'string' ? baseValue : '', text)
        : text
          ? [{ type: 'equal' as const, text }]
          : [];
      const entry: QueuePromptEntry = {
        nodeId: entryId,
        field,
        label: promptFields.length > 1 ? `${label} · ${field}` : label,
        order,
        segments,
        changed: segments.some((s) => s.type !== 'equal'),
      };
      prompts.push(entry);
      promptNodeLabels.set(entry, label);
    }

    // Report the other changed widget fields (skip nodes absent in base). A
    // subgraph node carries its sampler settings next to its prompt.
    if (!baseNode) return;
    const baseByName = new Map(baseNamed.map((w) => [w.name, w.value]));
    const changes: QueueFieldChange[] = [];
    for (const w of named) {
      if (promptFields.includes(w.name) || !baseByName.has(w.name)) continue;
      // Seeds inside a subgraph are reported from the prompt under their execution id.
      if (scoped && isSeedInputName(w.name)) continue;
      const baseValue = baseByName.get(w.name);
      const after = stringifyValue(w.value);
      const before = stringifyValue(baseValue);
      if (before === after) continue;
      changes.push(isLongText(w.value) || isLongText(baseValue)
        ? { field: w.name, before, after, segments: wordDiff(before, after) }
        : { field: w.name, before, after });
    }
    if (changes.length > 0) {
      nodeChanges.push({
        nodeId: entryId,
        label,
        order,
        changes,
      });
    }
  });

  // By node, then in widget order within a node (the sort is stable).
  prompts.sort((a, b) => promptNodeLabels.get(a)!.localeCompare(promptNodeLabels.get(b)!) || a.order - b.order);
  nodeChanges.sort((a, b) => a.order - b.order);
  return { version: WORKFLOW_DIFF_VERSION, prompts, nodeChanges };
}

// Before version 3 a node had at most one prompt, its first widget with one
// of these exact names, and the entry did not say which widget that was.
const V2_PROMPT_FIELD_RE = /^(text|prompt|wildcard_text|positive|negative|text_g|text_l)$/i;

function v2PromptField(named: NamedWidget[], node: WorkflowNode): string | undefined {
  const byName = named.find((w) => V2_PROMPT_FIELD_RE.test(w.name) && typeof w.value === 'string');
  if (byName) return byName.name;
  return PROMPT_TYPE_RE.test(node.type) ? named.find((w) => typeof w.value === 'string')?.name : undefined;
}

/**
 * Re-diff a run recorded before the current WORKFLOW_DIFF_VERSION. Its queued
 * workflow is the "after" side, and the old diff's before values rebuild the
 * base it was measured against. Version 1 named a subgraph node's values
 * `widget N`, so a promoted prompt came out as one whole-text field change;
 * versions 1 and 2 diffed only a node's first prompt and showed every other
 * long text change as old -> new.
 */
export function migrateWorkflowDiff(
  diff: QueueWorkflowDiff,
  workflow: Workflow,
  nodeTypes: NodeTypes | null,
): QueueWorkflowDiff {
  const base = structuredClone(workflow);
  const definitions = subgraphDefinitions(base);
  // Older versions only ever named root nodes.
  const nodes = new Map((base.nodes ?? []).map((node) => [String(node.id), node]));
  const restore = (node: WorkflowNode, slot: number | string | undefined, value: string) => {
    const values = node.widgets_values as unknown[] | Record<string, unknown> | undefined;
    if (values && slot !== undefined) (values as Record<string | number, unknown>)[slot] = value;
  };

  for (const prompt of diff.prompts) {
    const node = nodes.get(prompt.nodeId);
    if (!node || !prompt.changed) continue;
    const named = getNamedWidgets(base, node, definitions, nodeTypes);
    const field = prompt.field ?? v2PromptField(named, node);
    const before = prompt.segments.filter((s) => s.type !== 'added').map((s) => s.text).join('');
    restore(node, named.find((w) => w.name === field)?.slot, before);
  }
  for (const nodeChange of diff.nodeChanges) {
    const node = nodes.get(nodeChange.nodeId);
    if (!node) continue;
    // The slot each field names: `widget N` is version 1's name for an
    // unnamed value, and a name the current naming lacks is version 1's
    // reading of a subgraph node. Restoring the stringified value is enough:
    // the diff compares values stringified.
    const isObject = node.widgets_values && !Array.isArray(node.widgets_values);
    const named = getNamedWidgets(base, node, definitions, nodeTypes);
    const indexMap = getNodeWidgetIndexMap(base, node);
    for (const change of nodeChange.changes) {
      const generic = /^widget (\d+)$/.exec(change.field);
      const slot = isObject
        ? change.field
        : generic
          ? Number(generic[1])
          : named.find((w) => w.name === change.field)?.slot ?? indexMap?.[change.field];
      restore(node, slot, change.before);
    }
  }

  const migrated = computeQueueWorkflowDiff(base, workflow, nodeTypes);
  if (diff.seeds) migrated.seeds = diff.seeds;
  return migrated;
}

/** Widget indices on a node whose value is a (randomizable) seed. */
function seedWidgetIndices(
  workflow: Workflow,
  node: WorkflowNode,
  nodeTypes: NodeTypes | null,
): Set<number> {
  const indices = new Set<number>();
  const indexMap = getNodeWidgetIndexMap(workflow, node);
  if (indexMap) {
    for (const [name, index] of Object.entries(indexMap)) {
      if (mentionsSeed(name)) indices.add(index);
    }
  }
  if (nodeTypes) {
    for (const index of resolveSeedWidgetIndices(workflow, nodeTypes, node)) indices.add(index);
  }
  return indices;
}

/**
 * Signature of every node's widget values with seed widgets blanked out. Used
 * to decide whether an "intentional" (non-seed) change happened between two
 * enqueues. Deliberately ignores layout/links/titles — only the widget values
 * the diff preview actually reports.
 */
function nonSeedWidgetSignature(workflow: Workflow, nodeTypes: NodeTypes | null): string {
  const literals = sentLiterals(workflow, nodeTypes);
  return JSON.stringify(
    previewNodes(workflow, nodeTypes).map(({ key, node, origin }) => {
      let values = node.widgets_values;
      const seeds = seedWidgetIndices(workflow, origin, nodeTypes);
      const sent = literals?.get(key);
      if (sent) {
        const seedNames = new Set<string>();
        const definitions = subgraphDefinitions(workflow);
        for (const widget of getNamedWidgets(workflow, origin, definitions, nodeTypes)) {
          if (typeof widget.slot === 'number' && seeds.has(widget.slot)) seedNames.add(widget.name);
        }
        const shown = previewWidgets(workflow, { key, node, origin } as PreviewNode, definitions, nodeTypes);
        const blanked = Object.fromEntries(shown.map(({ name, value }) => [name, seedNames.has(name) || mentionsSeed(name) ? null : value]));
        return [key, node.type, blanked];
      }
      if (Array.isArray(values) && seeds.size > 0) values = values.map((v, i) => (seeds.has(i) ? null : v));
      return [key, node.type, values];
    }),
  );
}

/** True when two workflows differ in any widget value other than a seed. */
export function nonSeedWidgetsDiffer(
  a: Workflow,
  b: Workflow,
  nodeTypes: NodeTypes | null = null,
): boolean {
  return nonSeedWidgetSignature(a, nodeTypes) !== nonSeedWidgetSignature(b, nodeTypes);
}

/**
 * Pick the base to diff a freshly-enqueued workflow against, implementing the
 * "same intentional diff until you make a non-seed change" rule:
 *
 *  - If a non-seed widget changed since the last enqueue, advance the base to
 *    that last-enqueued snapshot (so the new item shows only the new delta).
 *  - Otherwise keep the existing base (falling back to the original/persisted
 *    workflow on the very first enqueue). Seed-only changes between enqueues do
 *    NOT advance the base, so repeated enqueues keep showing the same
 *    intentional diff (each against the original snapshot) while still showing
 *    their own per-run seed difference.
 *
 * Returns the base to diff against and the base to persist for next time.
 */
export function selectDiffBase(
  current: Workflow,
  lastEnqueued: Workflow | null,
  diffBase: Workflow | null,
  original: Workflow | null,
  nodeTypes: NodeTypes | null = null,
): { base: Workflow | null; nextDiffBase: Workflow | null } {
  if (lastEnqueued && nonSeedWidgetsDiffer(current, lastEnqueued, nodeTypes)) {
    return { base: lastEnqueued, nextDiffBase: lastEnqueued };
  }
  return { base: diffBase ?? original ?? null, nextDiffBase: diffBase };
}

/**
 * Resolve an execution id to a human label using the canonical workflow.
 * "814:1852" is node 1852 inside the subgraph placed at node 814, so it reads
 * "<placeholder title> / <inner title>" — two samplers inside the same subgraph
 * type would otherwise be indistinguishable.
 */
function resolveExecutionLabel(
  key: string,
  workflow: Workflow | null | undefined,
): string | null {
  if (!workflow) return null;
  const definitions = subgraphDefinitions(workflow);
  let nodes: WorkflowNode[] = workflow.nodes ?? [];
  const parts: string[] = [];
  for (const segment of key.split(':')) {
    const node = nodes.find((candidate) => String(candidate.id) === segment);
    if (!node) break;
    parts.push(nodeLabel(node, definitions));
    nodes = definitions.get(String(node.type))?.nodes ?? [];
  }
  return parts.length > 0 ? parts.join(' / ') : null;
}

/**
 * The seeds a run actually executes with, read off the API prompt — the one
 * place every seed is already resolved (control_after_generate rolls,
 * special-value resolution, subgraph-promoted overrides, and nodes that live
 * inside a subgraph definition).
 *
 * Works on a prompt we just built and on one read back from the queue/history,
 * so a run that predates the recording still gets its seeds. `workflow` is the
 * canonical (unexpanded) workflow, used only for labels.
 */
export function collectQueueSeeds(
  prompt: Record<string, unknown>,
  workflow?: Workflow | null,
): QueueSeedEntry[] {
  const seeds: QueueSeedEntry[] = [];
  for (const [key, entry] of Object.entries(prompt)) {
    if (!entry || typeof entry !== 'object') continue;
    const { inputs, class_type: classType } = entry as {
      inputs?: unknown;
      class_type?: unknown;
    };
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) continue;
    const label =
      resolveExecutionLabel(key, workflow)
      ?? (typeof classType === 'string' && classType ? classType : `Node ${key}`);
    for (const [field, value] of Object.entries(inputs as Record<string, unknown>)) {
      // A link is an array ([sourceId, slot]); only a literal number is a seed
      // this run owns.
      if (!isSeedInputName(field)) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      seeds.push({ nodeId: key, label, field, value });
    }
  }
  return seeds;
}

/**
 * Drop widget changes that the seeds list already reports. A randomized seed on
 * a top-level node lands in widgets_values, so without this it shows up twice:
 * once as an "old -> new" change the user never made, and once as the seed the
 * run used.
 */
export function withoutSeedFieldChanges(
  nodeChanges: QueueNodeChange[],
  seeds: QueueSeedEntry[],
): QueueNodeChange[] {
  if (seeds.length === 0) return nodeChanges;
  // Keyed by the ROOT node id: a seed executed inside a subgraph reports
  // under its execution id ("30:3"), but the widget its write-back changed
  // sits on the placeholder ("30") — the only node the workflow diff walks.
  const reported = new Set(
    seeds.map((s) => `${s.nodeId.split(':')[0]}\u0000${s.value}`),
  );
  const out: QueueNodeChange[] = [];
  for (const node of nodeChanges) {
    // Match on the field name too: a deliberate edit to a NAMED non-seed
    // widget that happens to collide with the node's seed value must survive.
    // A fallback "widget N" label means the input name is unknown, so the
    // value match keeps the last word there.
    const changes = node.changes.filter(
      (change) =>
        !(isSeedInputName(change.field) || /^widget \d+$/.test(change.field)) ||
        !reported.has(`${node.nodeId}\u0000${change.after}`),
    );
    if (changes.length > 0) out.push({ ...node, changes });
  }
  return out;
}
