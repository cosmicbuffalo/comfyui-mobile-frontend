import { fedGroups } from '@/utils/fedGroupSlots';
import type { SuppressedGroupNode } from '@/utils/hostGroups';
import { isHostedVirtualNode } from '@/utils/missingNodes';
import type { Workflow, WorkflowNode, NodeTypes } from '@/api/types';
import { BOUNDARY_VALUE_NODE, getBoundaryLinkType } from '@/utils/boundaryLinkTypes';
import { branchInputNames } from '../branchNode';
import { extractLoraList, findLoraListIndex, isLoraList, isLoraManagerNodeType, isPowerLoraLoaderNodeType } from '@/utils/loraManager';
import { isPowerPuterNodeType, readPowerPuterWidgets, toPowerPuterOutputsValue, POWER_PUTER_CODE_WIDGET, POWER_PUTER_OUTPUTS_WIDGET } from '@/utils/powerPuter';
import { extractTriggerWordList, extractTriggerWordListLoose, isTriggerWordList, extractTriggerWordMessage, findTriggerWordListIndex, findTriggerWordMessageIndex, isTriggerWordToggleNodeType } from '@/utils/triggerWordToggle';
import { getComboOptions, isComboType, isMultiSelectCombo, sentComboValue } from './comboValues';
import { coerceRestoredWidgetValue } from './coerceRestoredWidgetValue';
import { getActiveNodeInputDefinitions } from './dynamicComboRebuild';
import { walkWidgetSlots } from './widgetSlotWalk';
import { getDefaultWidgetValue, isOmittedFromPrompt, isUnsavedWidgetType, unsavedWidgetInitialValue } from './defaultInputs';
import { applyTextReplacements, finalizeInputValue } from './textReplacements';
import { processDynamicPrompt } from '@/utils/dynamicPrompts';
import { appendVhsBatchManagerInputs } from '@/utils/packAfterQueued';
import { appendMxSliderInputs } from '@/utils/mxSlider';
import { LORA_TEXT_SYNC_TYPES, applyLoraValuesToText } from '@/utils/loraSyntax';
import { EASY_SET_NODE, PASS_THROUGH_VIRTUAL_NODES, getSetGetName, isGetNode, isSetNode } from '@/utils/setGetNodes';
import { getPrimitiveInlineValue, getWidgetValue, isRecord } from './widgetSlots';

/**
 * LiteGraph.isValidConnection: `*` and the empty type match anything, and a
 * comma-separated type connects when any of its members does.
 */
function typesConnect(a: string, b: string): boolean {
  const left = a.toUpperCase();
  const right = b.toUpperCase();
  if (left === '' || left === '*' || right === '' || right === '*') return true;
  if (!left.includes(',') && !right.includes(',')) return left === right;
  return left.split(',').some((l) => right.split(',').some((r) => typesConnect(l, r)));
}

/**
 * Which input slot does a bypassed node forward an output slot from?
 *
 * Ports ExecutableNodeDTO._getBypassSlotIndex: prefer the input at the SAME
 * index as the output, then an exact type match, then the first compatible
 * input. Matching only on type — as this used to — sends every output of a
 * multi-slot node (an image/latent switch, a two-image batcher) back to input
 * 0 when it is bypassed.
 *
 * Choose the slot independently of its connection; resolving an empty chosen
 * slot yields nothing, as stock does.
 */
export function findBypassInputSlot(
  sourceNode: WorkflowNode,
  outputSlotIndex: number,
  outputType: string,
  targetType: string,
): number | null {
  const inputs = sourceNode.inputs ?? [];
  if (targetType === '' || targetType === '*') {
    return inputs.length > outputSlotIndex ? outputSlotIndex : 0;
  }

  const sameSlot = inputs[outputSlotIndex];
  if (
    sameSlot &&
    typesConnect(String(sameSlot.type), outputType) &&
    typesConnect(String(sameSlot.type), targetType)
  ) {
    return outputSlotIndex;
  }

  const exact = inputs.findIndex(
    (input) => input.type === targetType,
  );
  if (exact !== -1) return exact;

  const compatible = inputs.findIndex(
    (input) =>
      typesConnect(String(input.type), outputType) &&
      typesConnect(String(input.type), targetType),
  );
  return compatible === -1 ? null : compatible;
}

/** An expanded node, with the names of its widgets a subgraph node's own value reaches. */
export interface HostFedNode extends WorkflowNode {
  host_fed_widgets?: string[];
}

/** A node output, or (`widgetInfo`) the value of a subgraph's host widget. */
export interface ResolvedSource {
  nodeId: number;
  slotIndex: number;
  widgetInfo?: { value: unknown };
}

/**
 * Ports ExecutableNodeDTO.resolveInput / resolveOutput. `targetType` is the
 * type a bypassed source is matched against: the consuming input's type, kept
 * across virtual hops, reset to the chosen input's type on a bypass hop and to
 * the SubgraphNode input's type where a link enters a subgraph.
 */
export function resolveSource(
  workflow: Workflow,
  linkId: number,
  visitedLinkIds: Set<number> = new Set(),
  promptKeyMap?: Map<number, string>,
  targetType?: string
): ResolvedSource | null {
  if (visitedLinkIds.has(linkId)) return null;
  visitedLinkIds.add(linkId);

  const link = workflow.links.find((l) => l[0] === linkId);
  if (!link) return null;

  const sourceNodeId = link[1];
  const sourceSlotIndex = link[2];
  const sourceNode = workflow.nodes.find((n) => n.id === sourceNodeId);

  if (!sourceNode) return null;

  const type = getBoundaryLinkType(link)
    ?? targetType
    ?? String(workflow.nodes.find((n) => n.id === link[3])?.inputs?.[link[4]]?.type ?? link[5] ?? '');
  const follow = (nextLinkId: number | null | undefined) =>
    nextLinkId == null ? null : resolveSource(workflow, nextLinkId, visitedLinkIds, promptKeyMap, type);

  // A muted node produces no output at all — ComfyUI's ExecutableNodeDTO
  // .resolveOutput returns early on LGraphEventMode.NEVER, and the consuming
  // input is simply left out of the prompt.
  if (sourceNode.mode === 2) return null;
  if (sourceNode.type === BOUNDARY_VALUE_NODE) {
    return { nodeId: sourceNodeId, slotIndex: sourceSlotIndex, widgetInfo: { value: (sourceNode.widgets_values as unknown[])[0] } };
  }

  // Stock checks modes before virtual links: a bypassed getter can only
  // forward a physical input, so an inputless getter supplies nothing.
  if (sourceNode.mode === 4) {
    const outputDef = sourceNode.outputs[sourceSlotIndex];
    if (!outputDef) return null;

    const bypassSlot = findBypassInputSlot(
      sourceNode,
      sourceSlotIndex,
      String(outputDef.type),
      type,
    );
    const bypassLink = bypassSlot === null ? null : sourceNode.inputs[bypassSlot]?.link;
    if (bypassLink != null) {
      return resolveSource(workflow, bypassLink, visitedLinkIds, promptKeyMap);
    }
    return null;
  }

  // LGraphNode.getInputLink: a virtual node passes output N through input N.
  // A PrimitiveNode has none; its value reaches only the widgets it feeds.
  if (PASS_THROUGH_VIRTUAL_NODES.has(sourceNode.type) || sourceNode.type === 'PrimitiveNode') {
    return follow(sourceNode.inputs?.[sourceSlotIndex]?.link);
  }

  if (isGetNode(sourceNode)) {
    const getterName = getSetGetName(sourceNode);
    if (!getterName) return null;

    const setterNode = sourceNode.type === 'GetNode'
      ? findKJSetterNode(workflow, sourceNode, getterName, promptKeyMap)
      : findEasySetterNode(workflow, sourceNode, getterName, promptKeyMap);
    return follow(setterNode?.inputs?.[0]?.link);
  }

  if (isSetNode(sourceNode)) {
    return follow(sourceNode.inputs?.[0]?.link);
  }

  return { nodeId: sourceNodeId, slotIndex: sourceSlotIndex };
}

function getPromptScope(promptKey: string | undefined): string | null {
  if (!promptKey) return null;
  const scopeEnd = promptKey.lastIndexOf(':');
  return scopeEnd === -1 ? '' : promptKey.slice(0, scopeEnd);
}

/** The scopes enclosing `scope`, nearest first, ending at the root (''). */
function ancestorScopes(scope: string): string[] {
  const ancestors: string[] = [];
  while (scope !== '') {
    const cut = scope.lastIndexOf(':');
    scope = cut === -1 ? '' : scope.slice(0, cut);
    ancestors.push(scope);
  }
  return ancestors;
}

function findKJSetterNode(
  workflow: Workflow,
  getterNode: WorkflowNode,
  getterName: string,
  promptKeyMap?: Map<number, string>
): WorkflowNode | undefined {
  const candidates = workflow.nodes.filter(
    (node) => node.type === 'SetNode' && getSetGetName(node) === getterName
  );

  const getterScope = getPromptScope(promptKeyMap?.get(getterNode.id));
  if (getterScope === null) return candidates[0];
  const scopeOf = (node: WorkflowNode) => getPromptScope(promptKeyMap?.get(node.id));

  const own = candidates.find((node) => scopeOf(node) === getterScope);
  if (own) return own;
  // resolveVirtualOutput: a Set in an enclosing graph, but none at all when
  // more than one of that name is in reach.
  const ancestors = ancestorScopes(getterScope);
  const inReach = candidates.filter((node) => {
    const scope = scopeOf(node);
    return scope !== null && ancestors.includes(scope);
  });
  return inReach.length === 1 ? inReach[0] : undefined;
}

// easy-use's findSetter: the first easy setNode of that name in its own graph.
function findEasySetterNode(
  workflow: Workflow,
  getterNode: WorkflowNode,
  getterName: string,
  promptKeyMap?: Map<number, string>
): WorkflowNode | undefined {
  const getterScope = getPromptScope(promptKeyMap?.get(getterNode.id));
  return workflow.nodes.find((node) => node.type === EASY_SET_NODE
    && getSetGetName(node) === getterName
    && (getterScope === null || getPromptScope(promptKeyMap?.get(node.id)) === getterScope));
}

/**
 * In a prompt, an array is a `[node_id, slot]` link. Stock therefore wraps
 * every array widget value as `{ __value__: [...] }` (graphToPrompt), and the
 * backend unwraps it before the node sees it. A bare array value is validated
 * as a link instead, which fails or throws.
 */
function wrapArrayWidgetValues(inputs: Record<string, unknown>, linkKeys: Set<string>): void {
  for (const [name, value] of Object.entries(inputs)) {
    if (Array.isArray(value) && !linkKeys.has(name)) inputs[name] = { __value__: value };
  }
}

/**
 * Stock's graphToPrompt sends a `curve` widget (the CURVE input type) as
 * `{ __type__: 'CURVE', __value__: <curve> }`; the backend unwraps it.
 */
function wrapCurveWidgetValue(typeOrOptions: string | unknown[], value: unknown): unknown {
  if (typeof typeOrOptions !== 'string' || typeOrOptions.toUpperCase() !== 'CURVE' || value == null) return value;
  if (typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>).__type__ === 'CURVE') return value;
  return { __type__: 'CURVE', __value__: value };
}

// Stock serializes a node the server has no class for with no class_type: its
// saved widget values under LiteGraph's placeholder names (UNKNOWN, UNKNOWN_1, …),
// anything but a string, number or boolean as JSON text (errorNodeWidgets.ts),
// and then its links. The server then rejects the prompt, as it does stock's.
export function buildMissingNodePromptInputs(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  node: WorkflowNode,
  allowedNodeIds: Set<number>,
  promptKeyMap?: Map<number, string>
): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  (Array.isArray(node.widgets_values) ? node.widgets_values : []).forEach((value, index) => {
    const scalar = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
    inputs[index ? `UNKNOWN_${index}` : 'UNKNOWN'] = scalar ? value : JSON.stringify(value);
  });
  return { ...inputs, ...buildWorkflowPromptInputs(workflow, nodeTypes, node, node.type, allowedNodeIds, null, undefined, promptKeyMap) };
}

export function buildWorkflowPromptInputs(
  workflow: Workflow,
  nodeTypes: NodeTypes,
  node: WorkflowNode,
  classType: string,
  allowedNodeIds: Set<number>,
  widgetIndexMap: Record<string, number> | null,
  seedOverrides?: Record<number, number>,
  promptKeyMap?: Map<number, string>,
  keepFilenameTokens?: boolean,
): Record<string, unknown> {
  const inputs: Record<string, unknown> = {};
  const linkKeys = new Set<string>();
  // Stock serializes every widget first and overwrites it only where the link
  // resolves, so a widget whose link leads nowhere (a muted source) keeps its
  // own value.
  const deadLinks = new Set<string>();
  // PrimitiveNode.applyToGraph runs in any mode and writes its value into each
  // widget it feeds directly, which then serializes like a saved value; the
  // link itself resolves to nothing.
  const primitiveValues = new Map<string, unknown>();
  const context = { nodeTypes, seedOverrides, keepFilenameTokens };

  for (const input of node.inputs) {
    if (input.link == null) continue;
    const directLink = workflow.links.find((l) => l[0] === input.link);
    const directSource = directLink ? workflow.nodes.find((n) => n.id === directLink[1]) : undefined;
    if (directSource?.type === 'PrimitiveNode') {
      let value = getPrimitiveInlineValue(directSource);
      if (value && typeof value === 'string' && directSource.properties?.['Run widget replace on values']) {
        value = applyTextReplacements(workflow, value, context);
      }
      if (value !== undefined) primitiveValues.set(input.widget?.name ?? input.name, value);
      deadLinks.add(input.name);
      continue;
    }
    const resolved = resolveSource(workflow, input.link, new Set(), promptKeyMap);
    if (!resolved) {
      deadLinks.add(input.name);
      continue;
    }
    if (resolved.widgetInfo) {
      if (resolved.widgetInfo.value !== undefined) inputs[input.name] = resolved.widgetInfo.value;
      else deadLinks.add(input.name);
      continue;
    }
    if (allowedNodeIds.has(resolved.nodeId)) {
      const nodeKey = promptKeyMap?.get(resolved.nodeId) ?? String(resolved.nodeId);
      inputs[input.name] = [nodeKey, resolved.slotIndex];
      linkKeys.add(input.name);
      continue;
    }
    const sourceNode = workflow.nodes.find((n) => n.id === resolved.nodeId);
    if (!sourceNode) continue;
    // A frontend-only node a desktop extension runs (PresetText) is not in the
    // prompt: its applyToGraph already wrote what it sends into this widget.
    if (isHostedVirtualNode(sourceNode)) {
      deadLinks.add(input.name);
      continue;
    }
    console.warn(
      `[workflowInputs] Missing source node for input '${input.name}' on node ${node.id} (${node.type}).`,
      {
        sourceNodeId: resolved.nodeId,
        sourceNodeType: sourceNode.type,
        sourceAllowed: false
      }
    );
  }

  const withPrimitiveValues = () => {
    for (const [name, value] of primitiveValues) if (!(name in inputs)) inputs[name] = value;
  };
  const typeDef = nodeTypes[classType];
  if (!typeDef?.input) {
    // Stock's stand-in for an uninstalled node has no widget to write into.
    if (typeDef) withPrimitiveValues();
    // Power Puter's widgets are invisible to the schema walk below, so they are
    // appended unconditionally rather than being lost to this early return.
    appendPowerPuterInputs(node, classType, inputs);
    wrapArrayWidgetValues(inputs, linkKeys);
    return inputs;
  }

  const widgetValuesArray = Array.isArray(node.widgets_values) ? node.widgets_values : null;

  const activeInputDefinitions = getActiveNodeInputDefinitions(typeDef, node, widgetIndexMap);
  for (const definition of activeInputDefinitions) {
    const { name, qualifiedName, inputDef, widgetIndex, connected, value } = definition;
    try {
      const [typeOrOptions, inputOptions] = inputDef;
      if (isOmittedFromPrompt(typeOrOptions, inputOptions)) continue;
      // No widgets_values slot to read, but stock still sends its value.
      const linked = connected && !deadLinks.has(qualifiedName);
      const fed = primitiveValues.has(qualifiedName);
      if (isUnsavedWidgetType(typeOrOptions)) {
        if (!linked && !(qualifiedName in inputs)) {
          inputs[qualifiedName] = fed ? primitiveValues.get(qualifiedName) : unsavedWidgetInitialValue(typeOrOptions);
        }
        continue;
      }
      if (widgetIndex === null || linked || qualifiedName in inputs) continue;

      // Apply the seed override for either conventional seed name. Dynamic seed
      // children submit under their qualified key just like every other child.
      if (
        !fed &&
        (name === 'seed' || name === 'noise_seed') &&
        seedOverrides?.[node.id] !== undefined
      ) {
        inputs[qualifiedName] = seedOverrides[node.id];
        continue;
      }

      let promptValue = fed
        ? primitiveValues.get(qualifiedName)
        : inputOptions?.widgetType === 'COMFY_BRANCH_INPUT_NAMES' ? branchInputNames(node) : value;
      // A widget with no saved slot (the node is older than the input) still
      // serializes the value stock creates it with.
      // A null is the default too, unlike stock: released versions of this app
      // padded skipped slots with it, and those files have to keep running.
      if (promptValue === undefined) {
        promptValue = getDefaultWidgetValue(typeOrOptions, inputOptions);
      }
      if (promptValue === undefined) continue;

      if (isComboType(typeOrOptions)) {
        promptValue = sentComboValue(promptValue, getComboOptions(typeOrOptions, inputOptions), isMultiSelectCombo(inputOptions));
      } else {
        // A load has converted these already; a value no load saw gets the same rules.
        promptValue = coerceRestoredWidgetValue(typeOrOptions, inputOptions, promptValue);
      }
      // Stock sends the value a subgraph node holds as it is: the link from the
      // boundary replaces what the widget inside serialized.
      if ((node as HostFedNode).host_fed_widgets?.includes(qualifiedName)) {
        inputs[qualifiedName] = promptValue;
        continue;
      }
      if (inputOptions?.dynamicPrompts === true && typeof promptValue === 'string') {
        promptValue = processDynamicPrompt(promptValue);
      }
      inputs[qualifiedName] = wrapCurveWidgetValue(typeOrOptions, finalizeInputValue(workflow, classType, qualifiedName, promptValue, context));
    } catch (e) {
      console.error(`Error processing input '${qualifiedName}' for node ${node.id} (${node.type}):`, e);
    }
  }

  // Include any widgets defined in widgetIndexMap that weren't captured by the type definition
  // This is important for nodes with dynamic widgets (like rgthree's) or when the object_info
  // is slightly out of sync with the workflow.
  if (widgetIndexMap) {
    for (const [name, index] of Object.entries(widgetIndexMap)) {
      const definition = activeInputDefinitions.find(input => input.qualifiedName === name);
      if (definition && isOmittedFromPrompt(definition.inputDef[0], definition.inputDef[1])) continue;
      if (!(name in inputs) && primitiveValues.has(name)) {
        inputs[name] = finalizeInputValue(workflow, classType, name, primitiveValues.get(name), context);
      }
      if (!(name in inputs) && widgetValuesArray && index < widgetValuesArray.length) {
        const value = widgetValuesArray[index];
        if (value !== undefined && value !== null) {
          inputs[name] = finalizeInputValue(workflow, classType, name, value, context);
        }
      }
      if (!(name in inputs) && !widgetValuesArray) {
        const value = getWidgetValue(node, name, index);
        if (value !== undefined && value !== null) {
          inputs[name] = finalizeInputValue(workflow, classType, name, value, context);
        }
      }
    }
  }

  // Special handling for Power Lora Loader (rgthree) which has dynamic widgets not in object_info.
  // We ensure all widgets that look like Lora objects are included in the prompt inputs.
  if (isPowerLoraLoaderNodeType(classType) || isPowerLoraLoaderNodeType(node.type)) {
    if (widgetValuesArray) {
      // rgthree names each row lora_1, lora_2, … as it rebuilds them on load.
      let row = 0;
      widgetValuesArray.forEach((val, idx) => {
        if (typeof val === 'object' && val !== null && 'lora' in val) {
          row += 1;
          // Check if this index was already added under any name
          const alreadyAdded = Object.values(widgetIndexMap || {}).some(index => index === idx) ||
            (widgetIndexMap === null && activeInputDefinitions.some(
              (definition) => definition.widgetIndex === idx,
            ));
          
          if (!alreadyAdded) {
            const name = `lora_${row}`;
            if (!(name in inputs)) {
              // PowerLoraLoaderWidget.serializeValue: strengthTwo only travels
              // in "Separate Model & Clip" mode, defaulting to 1.
              const { strengthTwo, ...rest } = val as Record<string, unknown>;
              inputs[name] = node.properties?.['Show Strengths'] === 'Separate Model & Clip'
                ? { ...rest, strengthTwo: strengthTwo ?? 1 }
                : rest;
            }
          }
        }
      });
    }
  }

  const hasSeedInput = Object.keys(inputs).some(
    (name) => name === 'seed' || name === 'noise_seed' ||
      name.endsWith('.seed') || name.endsWith('.noise_seed'),
  );
  if (seedOverrides?.[node.id] !== undefined && !hasSeedInput) {
    inputs.seed = seedOverrides[node.id];
  }

  appendLoraManagerInputs(node, inputs, widgetValuesArray, widgetIndexMap);
  appendLoraManagerAutocompleteMeta(node, typeDef, inputs, widgetValuesArray, widgetIndexMap);
  appendTriggerWordToggleInputs(node, inputs, widgetValuesArray, widgetIndexMap);
  appendPowerPuterInputs(node, classType, inputs);
  appendVhsBatchManagerInputs(workflow, nodeTypes, node, classType, inputs);
  appendMxSliderInputs(node, classType, inputs);
  appendCustomComboInputs(node, classType, inputs);
  append3dWidgetInputs(node, typeDef, classType, inputs);
  wrapArrayWidgetValues(inputs, linkKeys);
  for (const group of [...((node as SuppressedGroupNode).unowned_groups ?? []), ...fedGroups(node)]) {
    for (const name of Object.keys(inputs)) if (name.startsWith(`${group}.`)) delete inputs[name];
  }

  return inputs;
}

/**
 * Widgets stock's 3D extension adds beside the schema: Load 3D's buttons, sent
 * with their fixed values, and the viewer of Save GLB and Preview 3D, which
 * always reads as empty, whatever was saved.
 */
function append3dWidgetInputs(node: WorkflowNode, typeDef: NodeTypes[string], classType: string, inputs: Record<string, unknown>) {
  if (classType === 'SaveGLB' || classType === 'Preview3D') inputs.image ??= '';
  if (classType !== 'Load3D') return;
  for (const slot of walkWidgetSlots(typeDef, node, (entry) => ({ value: entry.fallback }))) {
    if (slot.kind === 'button') inputs[slot.name] = slot.fallback;
  }
}

/**
 * Core's Custom Combo is built by the frontend (extensions/core/customWidgets.ts):
 * widgets_values is [choice, index, option1, option2, …], every option a string
 * widget the prompt carries, and the hidden index widget sends where the choice
 * sits among the options (-1 when it is none of them). A choice fed by a node
 * output is not resolved there, so the saved choice is matched instead.
 */
function appendCustomComboInputs(node: WorkflowNode, classType: string, inputs: Record<string, unknown>) {
  // Stock always saves at least the trailing empty option1.
  if (classType !== 'CustomCombo' || !Array.isArray(node.widgets_values) || node.widgets_values.length < 3) return;
  const options = node.widgets_values.slice(2);
  options.forEach((value, index) => {
    inputs[`option${index + 1}`] = value;
  });
  const choice = Array.isArray(inputs.choice) ? node.widgets_values[0] : inputs.choice;
  inputs.index = options.findIndex((value) => value === choice);
}

/**
 * rgthree's Power Puter declares an empty input schema — `object_info` reports
 * neither of its two widgets, because both are added client-side and its
 * `optional` is a bare `FlexibleOptionalInputType(any_type)`. The schema walk
 * above therefore contributes nothing for this node, and the widget-index
 * fallback only fires when a `widget_idx_map` happens to be present, which it
 * is not for a workflow saved by the desktop frontend.
 *
 * Without this the prompt reaches the backend carrying only the node's wired
 * `a`/`b`/... inputs, and `main()` raises on `kwargs['code']` — the whole run
 * fails (rgthree-comfy#758). Both names and the nested `{outputs: [...]}`
 * envelope are exactly what `main()` reads back out
 * (`get_dict_value(kwargs, 'outputs.outputs')`).
 */
function appendPowerPuterInputs(
  node: WorkflowNode,
  classType: string,
  inputs: Record<string, unknown>
) {
  if (!isPowerPuterNodeType(classType) && !isPowerPuterNodeType(node.type)) return;

  const { outputs, code } = readPowerPuterWidgets(node);

  // A wired input always wins: `a`-style sockets are named by upstream from a
  // fixed alphabet that excludes both names, but a future rename upstream must
  // not have us clobber a real link with a widget value.
  if (!(POWER_PUTER_CODE_WIDGET in inputs)) {
    inputs[POWER_PUTER_CODE_WIDGET] = code;
  }
  if (!(POWER_PUTER_OUTPUTS_WIDGET in inputs)) {
    inputs[POWER_PUTER_OUTPUTS_WIDGET] = toPowerPuterOutputsValue(outputs);
  }
}

/**
 * Lora Manager's list widgets are DOM widgets, and ComfyUI serializes those into
 * the prompt as `{ __value__: <value> }`. Sending the bare array instead is not
 * just a cosmetic divergence from the desktop frontend: in ComfyUI's prompt
 * format a two-element array IS a `[node_id, slot]` link, so a node holding
 * exactly two loras hands every consumer something that looks like a wired
 * input. Impact Pack's on-prompt hook walks each input for links and evaluates
 * `vv[0] in <set>` on it, which raises `unhashable type: 'dict'` and takes down
 * that hook's whole try block -- so ImpactWildcardProcessor silently stops
 * populating its wildcards whenever a two-lora Lora Loader shares the workflow
 * (issue #87). Every Lora Manager node reads both shapes (`get_loras_list`,
 * `_get_toggle_data`), so the wrapped one is safe and unambiguous.
 *
 * Only wrapped when the value is genuinely one of these lists -- an unrelated
 * node with a `loras` input that really is a link must be left alone.
 */

const asDomWidgetValue = (value: unknown): Record<string, unknown> => ({ __value__: value });

function appendLoraManagerInputs(
  node: WorkflowNode,
  inputs: Record<string, unknown>,
  widgetValuesArray: unknown[] | null,
  widgetIndexMap: Record<string, number> | null
) {
  if ('loras' in inputs) {
    if (isLoraList(inputs.loras)) {
      if (LORA_TEXT_SYNC_TYPES.has(node.type) && typeof inputs.text === 'string') {
        inputs.text = applyLoraValuesToText(inputs.text, inputs.loras);
      }
      inputs.loras = asDomWidgetValue(inputs.loras);
    }
    return;
  }
  // Only Lora Manager's own nodes carry the list. Searching any node's values
  // took an empty array (an Image Comparer's images, a box list) for one and
  // sent a `loras` input stock never sends.
  if (!isLoraManagerNodeType(node.type)) return;

  const mappedIndex = widgetIndexMap?.loras;
  const listIndex = mappedIndex !== undefined ? mappedIndex : findLoraListIndex(node);
  if (listIndex === null) return;

  const rawValue = widgetValuesArray?.[listIndex];
  const loraList = extractLoraList(rawValue);
  if (loraList) {
    inputs.loras = asDomWidgetValue(loraList);
  }
}

// LoRA Manager (web/comfyui/vue-widgets createAutocompleteTextWidgetFactory)
// puts a hidden `__lm_autocomplete_meta_<name>` widget before each autocomplete
// text widget; its serializeValue sends the saved object, else the default,
// with the session-only lastAccepted stripped.
function appendLoraManagerAutocompleteMeta(
  node: WorkflowNode,
  typeDef: NodeTypes[string] | undefined,
  inputs: Record<string, unknown>,
  widgetValuesArray: unknown[] | null,
  widgetIndexMap: Record<string, number> | null,
) {
  for (const sect of ['required', 'optional'] as const) {
    for (const [name, def] of Object.entries(typeDef?.input?.[sect] ?? {})) {
      if (typeof def?.[0] !== 'string' || !def[0].toUpperCase().includes('AUTOCOMPLETE_TEXT_')) continue;
      const key = `__lm_autocomplete_meta_${name}`;
      // The pack restores widget values by the names it saves in
      // __lm_widget_ids, this hidden widget's among them.
      const widgetIds = node.properties?.__lm_widget_ids;
      const savedAt = Array.isArray(widgetIds) ? widgetIds.indexOf(key) : -1;
      const index = widgetIndexMap?.[key] ?? (savedAt >= 0 ? savedAt : undefined);
      const saved = index === undefined ? undefined : widgetValuesArray?.[index];
      if (isRecord(saved)) {
        const value = { ...saved };
        delete value.lastAccepted;
        inputs[key] = value;
      } else {
        inputs[key] = { version: 1, textWidgetName: name };
      }
    }
  }
}

function appendTriggerWordToggleInputs(
  node: WorkflowNode,
  inputs: Record<string, unknown>,
  widgetValuesArray: unknown[] | null,
  widgetIndexMap: Record<string, number> | null
) {
  if (!isTriggerWordToggleNodeType(node.type)) return;

  // `trigger_words` is an input SLOT on this node, not a widget: Lora Manager
  // adds it with `addInput(...)`, and the node's five widget values are
  // group_mode / default_active / allow_strength_adjustment / the toggle DOM
  // widget / orinalMessage. object_info still declares it, so our positional
  // fallback -- which cannot see the undeclared DOM widget -- shifts up by one
  // and hands `trigger_words` the toggle list. Lora Manager ignores a non-string
  // override, so the value never did anything, but it put a two-element array of
  // objects on the wire, which is the shape that breaks Impact Pack's prompt hook
  // (see the note on `asDomWidgetValue`). Dropping it is what the desktop
  // frontend sends for an unlinked optional; a genuine link is a
  // [promptKey, slot] pair and fails the list check below, so it survives.
  if (isTriggerWordList(inputs.trigger_words, false)) {
    delete inputs.trigger_words;
  }

  const mappedListIndex = widgetIndexMap?.toggle_trigger_words;
  const listIndex = mappedListIndex !== undefined
    ? mappedListIndex
    : findTriggerWordListIndex(node);
  if (listIndex === null) return;

  if ('toggle_trigger_words' in inputs) {
    // Same DOM-widget wrapping as `loras` above, for the same reason.
    if (Array.isArray(inputs.toggle_trigger_words)) {
      inputs.toggle_trigger_words = asDomWidgetValue(inputs.toggle_trigger_words);
    }
  } else {
    const rawValue = widgetValuesArray?.[listIndex];
    const triggerList = extractTriggerWordList(rawValue) ?? extractTriggerWordListLoose(rawValue);
    if (triggerList) {
      inputs.toggle_trigger_words = asDomWidgetValue(triggerList);
    }
  }

  const mappedMessageIndex = widgetIndexMap?.originalMessage ?? widgetIndexMap?.orinalMessage;
  const messageIndex = mappedMessageIndex !== undefined
    ? mappedMessageIndex
    : findTriggerWordMessageIndex(node, listIndex);
  if (messageIndex === null) return;

  const messageValue = widgetValuesArray?.[messageIndex];
  const message = extractTriggerWordMessage(messageValue);
  if (message === null) return;

  const messageKey = widgetIndexMap && 'originalMessage' in widgetIndexMap
    ? 'originalMessage'
    : (widgetIndexMap && 'orinalMessage' in widgetIndexMap
      ? 'orinalMessage'
      : 'orinalMessage');

  if (!(messageKey in inputs)) {
    inputs[messageKey] = message;
  }
}
