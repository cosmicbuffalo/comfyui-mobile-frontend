import { writeNamedWidgetValues } from '@/utils/restoreWidgetValues';
import { validateForUse } from '@/utils/workflowValidator';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from "@/api/types";
import {
  createFilePrefixAliases,
  createInputAliases,
  InputFileNotFoundError,
  NotAnInputFileError,
  resolveFilePrefixAliases,
  resolveInputAliases,
} from "@/api/client";
import {
  PROXY_INDEX_OFFSET,
  getInputWidgetDefinitions,
  getWidgetDefinitions,
  resolveSubgraphPlaceholderInputWidgetDefs,
} from "@/utils/widgetDefinitions";
import { findSubgraph, isSubgraphPlaceholder } from "@/utils/canonicalWorkflowOps";
import { fileWidgetSources, type FileWidget } from "@/utils/fileWidgetSources";
import { collectScopedWorkflowNodes, mapScopeNodes } from "@/utils/workflowNodes";
import { annotateInputPath, splitPathAnnotation, type AnnotatedPath } from "@/utils/annotatedPath";

const INPUT_KEYS = ["image", "filename", "file"] as const;
const ALIAS_PREFIX = ".mi-";
const FILE_PREFIX_ALIAS_PREFIX = "mp-";

function isLoadImageType(value: unknown): boolean {
  if (typeof value !== "string" || !/load[\s_-]*image/i.test(value)) return false;
  // LoadImageOutput ("Load Image (from Outputs)") and similarly-named variants
  // read from the OUTPUT folder, not the input folder this alias mechanism
  // manages. Their values reference output-resident files (often carrying a
  // "[output]" annotation that ComfyUI resolves natively), so aliasing them
  // against input/ raises "Input file not found" and blocks the whole queue.
  // Leave them untouched. (Mobile-authored output picks are copied into input/
  // first — see resolveUploadFolder — so they don't reach this node type.)
  if (/output/i.test(value)) return false;
  return true;
}

/** The widgets of a node that name an input file: an image loader's, or a video or audio upload. */
function inputFileKeys(type: string, nodeTypes: NodeTypes): readonly string[] {
  if (isLoadImageType(type)) return INPUT_KEYS;
  const schema = nodeTypes[type]?.input;
  return Object.entries({ ...schema?.required, ...schema?.optional })
    .filter(([, spec]) => {
      const options = Array.isArray(spec) ? spec[1] as Record<string, unknown> | undefined : undefined;
      return (options?.video_upload || options?.audio_upload)
        && (options.image_folder ?? "input") === "input";
    })
    .map(([name]) => name);
}

/**
 * Only input-resident files can be aliased. An `[output]`/`[temp]` value lives
 * in a directory this mechanism does not manage, exactly like LoadImageOutput
 * above, so it is left alone rather than failing the queue.
 *
 * Handing an annotated string to the alias endpoint makes it look for a file
 * whose name literally ends in " [input]", which never exists -- it raises
 * "Input file not found" and takes the whole queue submission down. That is
 * what the mask editor hit; see `@/utils/annotatedPath`.
 */
function aliasablePath(value: string): AnnotatedPath | null {
  const split = splitPathAnnotation(value);
  if (split.type === 'output' || split.type === 'temp') return null;
  if (!split.path.trim()) return null;
  return split;
}

// App-generated aliases are `<prefix><hex token>` (input aliases may also carry
// a file extension — see secrets.token_hex(...) in the backend). Requiring the
// token to be hex means a real user file/prefix that merely *starts* with the
// marker isn't mistaken for an alias, without coupling to the exact token length.
function isAliasPath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  if (normalized.includes("/") || !normalized.startsWith(ALIAS_PREFIX)) return false;
  return /^[0-9a-f]+(\.[^/]+)?$/.test(normalized.slice(ALIAS_PREFIX.length));
}

function isFilePrefixAlias(value: string): boolean {
  if (!value.startsWith(FILE_PREFIX_ALIAS_PREFIX)) return false;
  return /^[0-9a-f]+$/.test(value.slice(FILE_PREFIX_ALIAS_PREFIX.length));
}

/**
 * The node that actually owns the widget a boundary input drives, following
 * the chain when the boundary drives ANOTHER placeholder's promoted slot.
 *
 * `resolveInnerWidgetForBoundaryName` stops at the first node inside the
 * definition, which under chained promotion is a nested placeholder rather than
 * the LoadImage. Stopping there failed the "is this really an input file?"
 * test, so the outer instance's LIVE value -- the one that executes -- was
 * never aliased at all, and the real filename shipped in the embedded copy.
 *
 * The link walk is repeated here rather than reused because the next hop needs
 * the target INPUT (its `name` is the nested definition's boundary slot), and
 * the shared helper only hands back the widget name. `seen` stops a definition
 * cycle from recursing forever.
 */
function resolveBoundaryOwnerNode(
  definition: WorkflowSubgraphDefinition | undefined,
  boundaryName: string,
  workflow: Workflow,
  seen: Set<string> = new Set(),
): WorkflowNode | null {
  if (!definition || seen.has(definition.id)) return null;
  seen.add(definition.id);
  const boundaryInput = (definition.inputs ?? []).find((slot) => slot.name === boundaryName);
  const linkId = boundaryInput?.linkIds?.[0];
  if (linkId === undefined) return null;
  const link = (definition.links ?? []).find((entry) => entry.id === linkId);
  if (!link) return null;
  const target = (definition.nodes ?? []).find((entry) => entry.id === link.target_id);
  if (!target) return null;
  if (!isSubgraphPlaceholder(target, workflow)) return target;
  const nestedBoundary = target.inputs?.[link.target_slot]?.name;
  if (!nestedBoundary) return null;
  const nested = findSubgraph(workflow, target.type);
  return resolveBoundaryOwnerNode(nested, nestedBoundary, workflow, seen);
}

/**
 * The input-file widgets a subgraph placeholder owns, as {value index, value}.
 *
 * Promoting a LoadImage's `image` widget to the subgraph boundary moves the
 * LIVE value onto the placeholder -- the inner node keeps a copy that stops
 * being updated. Every walk here recurses into `definitions.subgraphs[*].nodes`,
 * so it used to alias that stale inner copy and skip the placeholder entirely,
 * because a placeholder's `type` is the definition's id and never satisfies
 * `isLoadImageType`. With obfuscation on, an alias that landed on a placeholder
 * was therefore never resolved back, and `mobile_object_info` strips alias
 * entries from the offered options -- so the card showed an unofferable
 * `.mi-<hash>` while the run itself still worked off the hard link.
 *
 * Three things this must not get wrong:
 *
 *  - The value index is NOT the boundary slot. A placeholder's `widgets_values`
 *    is ordered by `properties.proxyWidgets` when it has one; the resolver
 *    settles that (via getPlaceholderValueIndexForBoundarySlot) and hands back
 *    a real index.
 *  - Proxy defs carry `PROXY_INDEX_OFFSET`-shifted indices and must never reach
 *    a positional write. This resolver returns boundary defs only; the guard
 *    below keeps that true if that ever changes.
 *  - The def's `name` is a DISPLAY LABEL, so it is matched on `inputName` (the
 *    canonical schema name) instead -- otherwise relabelling a promoted slot
 *    quietly took the widget out of scope again.
 */
function placeholderInputFileWidgets(
  node: WorkflowNode,
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Array<{ widgetIndex: number; value: string }> {
  if (!isSubgraphPlaceholder(node, workflow)) return [];
  // Bypassed: excluded from the prompt, so its file may legitimately be gone.
  if (node.mode === 4) return [];
  if (!Array.isArray(node.widgets_values)) return [];
  const definition = findSubgraph(workflow, node.type);
  if (!definition) return [];

  const found: Array<{ widgetIndex: number; value: string }> = [];
  for (const definitionEntry of resolveSubgraphPlaceholderInputWidgetDefs(node, workflow, nodeTypes)) {
    const { widgetIndex, inputIndex, connected } = definitionEntry;
    if (connected) continue; // fed by a link, not a stored value
    if (widgetIndex < 0 || widgetIndex >= PROXY_INDEX_OFFSET) continue;
    const canonicalName = definitionEntry.inputName ?? definitionEntry.name;
    if (!INPUT_KEYS.includes(canonicalName as (typeof INPUT_KEYS)[number])) continue;
    // Only widgets belonging to a LoadImage-ish inner node name input files.
    const boundaryName = node.inputs?.[inputIndex]?.name;
    // Follows chained promotion; see resolveBoundaryOwnerNode.
    const owner = boundaryName
      ? resolveBoundaryOwnerNode(definition, boundaryName, workflow)
      : null;
    if (!owner || !isLoadImageType(owner.type)) continue;
    if (owner.mode === 4) continue;
    const value = node.widgets_values[widgetIndex];
    if (typeof value !== "string") continue;
    found.push({ widgetIndex, value });
  }
  return found;
}

type FileKind = "input" | "prefix";

function fileWidgets(workflow: Workflow, nodeTypes: NodeTypes, kind: FileKind): FileWidget[] {
  const found: FileWidget[] = [];
  for (const target of collectScopedWorkflowNodes(workflow)) {
    const { node } = target;
    const keys = kind === "input" ? inputFileKeys(node.type, nodeTypes) : ["filename_prefix"];
    if (!keys.length) continue;
    if (Array.isArray(node.widgets_values)) {
      const widgets = kind === "input"
        ? [...getInputWidgetDefinitions(nodeTypes, node), ...getWidgetDefinitions(nodeTypes, node)]
        : getWidgetDefinitions(nodeTypes, node);
      for (const widget of widgets) {
        const name = widget.inputName ?? widget.name;
        if (keys.includes(name)) found.push(...fileWidgetSources(workflow, nodeTypes, target, name, widget.widgetIndex));
      }
    } else {
      for (const key of keys) {
        if (node.widgets_values?.[key] != null || node.inputs?.some(input => input.name === key)) {
          found.push(...fileWidgetSources(workflow, nodeTypes, target, key, 0));
        }
      }
    }
  }
  return found;
}

function replaceWidgets(
  workflow: Workflow,
  widgets: FileWidget[],
  replace: (value: string, slot: FileWidget) => string,
): Workflow {
  const changes = new Map<WorkflowNode, WorkflowNode>();
  for (const slot of widgets) {
    const { node, name, widgetIndex, value } = slot;
    if (typeof value !== "string") continue;
    const next = replace(value, slot);
    if (value === next) continue;
    const current = changes.get(node) ?? node;
    const values = current.widgets_values;
    const updated = Array.isArray(values) ? [...values] : { ...values };
    if (Array.isArray(updated)) updated[widgetIndex] = next;
    else {
      updated[name] = next;
      // Video Helper Suite's player names the file too, or still the last one.
      const preview = updated.videopreview as { params?: Record<string, unknown> } | null | undefined;
      if (typeof preview?.params?.filename === "string" && (preview.params.type ?? "input") === "input") {
        const params: Record<string, unknown> = { ...preview.params, filename: splitPathAnnotation(next).path };
        delete params.subfolder;
        updated.videopreview = { ...preview, params };
      }
    }
    changes.set(node, { ...node, widgets_values: updated });
  }
  return changes.size ? mapScopeNodes(workflow, nodes => nodes.map(node => changes.get(node) ?? node)) : workflow;
}

function replacePath(value: string, aliases: Record<string, string>): string {
  const split = aliasablePath(value);
  return split && aliases[split.path] ? aliases[split.path] + split.suffix : value;
}

// A backend value node remains in the prompt, unlike a frontend PrimitiveNode
// whose value has already been written into the receiving image widget.
function mapPromptPaths(
  prompt: Record<string, unknown>,
  sourceKeys: Map<number, Set<string>>,
  nodeTypes: NodeTypes,
  replace: (value: string) => string,
): Record<string, unknown> {
  let result: Record<string, unknown> | null = null;
  // A name or a text made from the value must come out as it was written.
  const readAsText = new Set<string>();
  for (const entry of Object.values(prompt)) {
    const { class_type: type, inputs } = (entry ?? {}) as { class_type?: unknown; inputs?: Record<string, unknown> };
    for (const [key, value] of Object.entries(inputs ?? {})) {
      if (Array.isArray(value) && !inputFileKeys(String(type), nodeTypes).includes(key)) readAsText.add(String(value[0]));
    }
  }
  for (const [nodeId, value] of Object.entries(prompt)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const node = value as Record<string, unknown>;
    const inputs = node.inputs;
    if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
    const loader = isLoadImageType(node.class_type) || inputFileKeys(String(node.class_type), nodeTypes).length > 0;
    const keys = isLoadImageType(node.class_type) ? INPUT_KEYS : sourceKeys.get(Number(nodeId.split(":").at(-1)));
    if (!keys || (!loader && readAsText.has(nodeId))) continue;
    let nextInputs: Record<string, unknown> | null = null;
    for (const key of keys) {
      const value = (inputs as Record<string, unknown>)[key];
      if (typeof value !== "string") continue;
      const next = replace(value);
      if (next === value) continue;
      nextInputs ??= { ...(inputs as Record<string, unknown>) };
      nextInputs[key] = next;
    }
    if (!nextInputs) continue;
    result ??= { ...prompt };
    result[nodeId] = { ...node, inputs: nextInputs };
  }
  return result ?? prompt;
}

export async function obfuscateWorkflowInputPaths(
  written: Workflow,
  nodeTypes: NodeTypes,
): Promise<Workflow> {
  const hidden = await obfuscateQueuedInputPaths({}, validateForUse(written, nodeTypes), nodeTypes);
  return writeNamedWidgetValues(hidden.workflow, nodeTypes);
}

export async function obfuscateQueuedInputPaths(
  prompt: Record<string, unknown>,
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Promise<{ prompt: Record<string, unknown>; workflow: Workflow }> {
  const images = fileWidgets(workflow, nodeTypes, "input");
  const pathOf = (value: unknown) => {
    const path = typeof value === "string" ? aliasablePath(value)?.path : undefined;
    return path === undefined || isAliasPath(path) ? undefined : path;
  };
  const activePaths = new Set<string>();
  const kept = new Set<string>();
  const inactive = new Set<string>();
  const sourceKeys = new Map<number, Set<string>>();
  for (const { node, name } of images) {
    const keys = sourceKeys.get(node.id) ?? new Set<string>();
    keys.add(name);
    sourceKeys.set(node.id, keys);
  }
  for (const slot of images) {
    const path = pathOf(slot.value);
    if (path !== undefined) (slot.active ? activePaths : slot.kept ? kept : inactive).add(path);
  }
  // A value node that nothing running reads is in the prompt all the same.
  mapPromptPaths(prompt, sourceKeys, nodeTypes, value => {
    const path = pathOf(value);
    if (path !== undefined && !kept.has(path) && !inactive.has(path)) activePaths.add(path);
    return value;
  });
  const aliases = activePaths.size === 0 ? {} : await createInputAliases(Array.from(activePaths));
  // A missing file rejects the entire request. Only a file no run loads may be
  // omitted, so when one is missing each is looked up on its own.
  const missing = new Set<string>();
  const unused = [...new Set([...kept, ...inactive])].filter(path => !activePaths.has(path));
  const isMissing = (error: unknown, path?: string) => error instanceof InputFileNotFoundError
    || (error instanceof NotAnInputFileError && (path === undefined || kept.has(path)));
  if (unused.length > 1) {
    try {
      Object.assign(aliases, await createInputAliases(unused));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  for (const path of unused) {
    if (aliases[path]) continue;
    try {
      aliases[path] = (await createInputAliases([path]))[path];
    } catch (error) {
      if (!isMissing(error, path)) throw error;
      missing.add(path);
    }
  }
  for (const path of [...activePaths, ...unused]) {
    if (!missing.has(path) && (!aliases[path] || aliases[path] === path)) throw new Error("Failed to create input aliases");
  }
  // Each value only ever becomes its own alias. One that names no file is
  // cleared when nothing reads it, and otherwise left as it is.
  const hidden = replaceWidgets(workflow, images, (value, slot) => {
    const path = pathOf(value);
    if (path === undefined) return value;
    if (missing.has(path)) return slot.kept ? value : "";
    return replacePath(value, aliases);
  });

  // The executable prefix is the server's destination. Only alias the embedded copy.
  const outputs = fileWidgets(hidden, nodeTypes, "prefix");
  const prefixes = new Set<string>();
  for (const { value } of outputs) {
    // A value that is also an input file already has its alias.
    if (typeof value === "string" && value && !isFilePrefixAlias(value)
      && !isAliasPath(splitPathAnnotation(value).path)) prefixes.add(value);
  }
  const prefixAliases = prefixes.size === 0 ? {} : await createFilePrefixAliases(Array.from(prefixes));
  return {
    prompt: mapPromptPaths(prompt, sourceKeys, nodeTypes, value => {
      const path = pathOf(value);
      if (path === undefined) return value;
      if (missing.has(path)) return kept.has(path) ? value : "";
      return replacePath(value, aliases);
    }),
    workflow: replaceWidgets(hidden, outputs, value => prefixAliases[value] ?? value),
  };
}

/**
 * Give every subfolder input value the ` [input]` annotation the pickers write.
 *
 * `object_info` enumerates only TOP-LEVEL input files, so a bare
 * `sub/img.png` is a value the combo's option list can never account for and
 * the widget reports "Missing on ComfyUI server" — for a file that is right
 * there and runs fine. Workflows saved before the annotation convention, and
 * alias restores (the alias table stores bare relative paths), both produce
 * exactly that shape. Annotating on load converges them on the one spelling
 * ComfyUI resolves by path and the combo already recognises as valid.
 *
 * Idempotent, and deliberately narrow: only the widgets the alias layer
 * itself manages (LoadImage-style inputs and promoted placeholder slots), so
 * a model path or an `[output]`-annotated value is never touched. Alias
 * values are top-level by construction, so they pass through unchanged for
 * the restore pass to resolve.
 */
export function annotateWorkflowInputPaths(
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Workflow {
  const annotate = (value: unknown): unknown => (
    typeof value === "string" ? annotateInputPath(value) : value
  );

  const annotateNode = (node: WorkflowNode): WorkflowNode => {
    const promoted = placeholderInputFileWidgets(node, workflow, nodeTypes);
    if (promoted.length > 0 && Array.isArray(node.widgets_values)) {
      let nextValues: unknown[] | null = null;
      for (const { widgetIndex, value } of promoted) {
        const annotated = annotate(value);
        if (annotated === value) continue;
        nextValues ??= [...(node.widgets_values as unknown[])];
        nextValues[widgetIndex] = annotated;
      }
      return nextValues ? { ...node, widgets_values: nextValues } : node;
    }
    if (!isLoadImageType(node.type)) return node;
    if (Array.isArray(node.widgets_values)) {
      let nextValues: unknown[] | null = null;
      for (const definition of getInputWidgetDefinitions(nodeTypes, node)) {
        if (!INPUT_KEYS.includes(definition.name as (typeof INPUT_KEYS)[number])) continue;
        const value = node.widgets_values[definition.widgetIndex];
        const annotated = annotate(value);
        if (annotated === value) continue;
        nextValues ??= [...node.widgets_values];
        nextValues[definition.widgetIndex] = annotated;
      }
      return nextValues ? { ...node, widgets_values: nextValues } : node;
    }
    let nextValues: Record<string, unknown> | null = null;
    for (const key of INPUT_KEYS) {
      const value = node.widgets_values?.[key];
      const annotated = annotate(value);
      if (annotated === value) continue;
      nextValues ??= { ...node.widgets_values };
      nextValues[key] = annotated;
    }
    return nextValues ? { ...node, widgets_values: nextValues } : node;
  };

  return mapScopeNodes(workflow, (nodes) => nodes.map(annotateNode));
}

function inputAliases(widgets: FileWidget[]): string[] {
  const aliases = new Set<string>();
  for (const { value } of widgets) {
    if (typeof value !== "string") continue;
    const { path } = splitPathAnnotation(value);
    if (isAliasPath(path)) aliases.add(path);
  }
  return Array.from(aliases);
}

function prefixAliases(widgets: FileWidget[]): string[] {
  const aliases = new Set<string>();
  for (const { value } of widgets) {
    if (typeof value === "string" && isFilePrefixAlias(value)) aliases.add(value);
  }
  return Array.from(aliases);
}

export function hasRecognizedInputAliasShape(workflow: Workflow, nodeTypes: NodeTypes): boolean {
  return inputAliases(fileWidgets(workflow, nodeTypes, "input")).length > 0;
}

export async function restoreWorkflowInputPaths(
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Promise<Workflow> {
  const widgets = fileWidgets(workflow, nodeTypes, "input");
  const aliases = inputAliases(widgets);
  if (!aliases.length) return workflow;
  const resolved = await resolveInputAliases(aliases);
  return replaceWidgets(workflow, widgets, value => replacePath(value, resolved));
}

export function hasRecognizedFilePrefixAliasShape(workflow: Workflow, nodeTypes: NodeTypes): boolean {
  return prefixAliases(fileWidgets(workflow, nodeTypes, "prefix")).length > 0;
}

export async function restoreWorkflowFilePrefixes(
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Promise<Workflow> {
  const widgets = fileWidgets(workflow, nodeTypes, "prefix");
  const aliases = prefixAliases(widgets);
  if (!aliases.length) return workflow;
  const resolved = await resolveFilePrefixAliases(aliases);
  return replaceWidgets(workflow, widgets, value => resolved[value] ?? value);
}

export function hasRecognizedPathAliasShape(workflow: Workflow, nodeTypes: NodeTypes): boolean {
  return hasRecognizedInputAliasShape(workflow, nodeTypes)
    || hasRecognizedFilePrefixAliasShape(workflow, nodeTypes);
}

export async function restoreWorkflowPathAliases(
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Promise<Workflow> {
  const inputRestored = await restoreWorkflowInputPaths(workflow, nodeTypes);
  return restoreWorkflowFilePrefixes(inputRestored, nodeTypes);
}
