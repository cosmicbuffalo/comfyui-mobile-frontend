import { isAbsentGroupChild } from '@/utils/fedGroupSlots';
import { groupOwnerName, HOST_CHILD_INDEX, type HostGroupNode } from '@/utils/hostGroups';
import { hostGroupLayout } from '@/utils/hostGroupLayout';
import { upperTypeName } from '@/utils/workflowInputs/typeName';
import { DYNAMIC_COMBO_V3 } from '@/utils/workflowInputs/comboValues';
import { mentionsSeed } from '@/utils/seedUtils';
import type { WorkflowInput, WorkflowLink, WorkflowNode, NodeTypes, NodeTypeDefinition, NodeInputEntry, Workflow, WorkflowSubgraphLink, WorkflowSubgraphDefinition } from '@/api/types';
import { branchInputNames } from './branchNode';
import { getDefaultWidgetValue, getNodePropertyWidgetIndexMap, getWidgetValue, isComboType, isV3ComboType, isWidgetInputType, getComboOptions, getDynamicComboSubInputs, hasFormatWidgets, valueControlSlotCount, occupiesWidgetSlot } from '@/utils/workflowInputs';
import { findLoraListIndex, isLoraList, isLoraManagerNodeType, isPowerLoraLoaderNodeType } from '@/utils/loraManager';
import { isPowerPuterNodeType, readPowerPuterWidgets, POWER_PUTER_MAX_OUTPUTS, POWER_PUTER_OUTPUT_TYPES } from '@/utils/powerPuter';
import { modelWidgetKind } from '@/utils/modelWidgetKind';
import { isDynamicGroup, readGroupRows } from './workflowInputs/dynamicGroups';
import { getGroupRowLayouts, getActiveNodeInputDefinitions } from './workflowInputs/dynamicComboRebuild';
import { isAutogrow } from './workflowInputs/autogrow';
import { isEditorOnlyWidgetType, isViewportWidgetType } from './workflowInputs/defaultInputs';
import { stockNumberWidgetOptions } from './workflowInputs/numberWidgetOptions';
import { primitiveWidgetSpec } from './wiredNumbers';
import {
  extractTriggerWordList,
  extractTriggerWordListLoose,
  findTriggerWordListIndex,
  isTriggerWordToggleNodeType
} from '@/utils/triggerWordToggle';
import { SUBGRAPH_INPUT_NODE_ID, getInstanceNumber, getLinkId, getLinkOriginId, getLinkOriginSlot, getMobileDefMeta, findSubgraph } from '@/utils/canonicalWorkflowOps';
import { interpolateInstanceLabel } from '@/utils/subgraphInstanceLabels';
import { collectSubgraphInstances, getInstanceProxyLabel, getInstanceSlotLabel } from '@/utils/boundarySlotLabels';
import { isUninstalledNodeType } from '@/utils/missingNodes';

export interface WidgetDefinition {
  name: string;
  /** Canonical schema/socket name; differs from `name` for DynamicCombo children. */
  inputName?: string;
  type: string;
  options?: Record<string, unknown> | unknown[];
  value: unknown;
  widgetIndex: number;
  isCombo: boolean;
  connected: boolean;
  inputIndex: number;
}

/** Individual stock widgets inside the row editor remain valid promotion targets. */
export function getDynamicGroupFieldDefinitions(nodeTypes: NodeTypes | null, node: WorkflowNode): WidgetDefinition[] {
  const typeDef = nodeTypes && getNodeTypeDefinition(nodeTypes, node.type);
  if (!typeDef) return [];
  const active = getActiveNodeInputDefinitions(typeDef, node);
  const groups = active.filter(def => isDynamicGroup(def.inputDef[0])).map(def => `${def.qualifiedName}.`);
  return active.filter(def => def.widgetIndex !== null && !isDynamicGroup(def.inputDef[0])
    && groups.some(prefix => def.qualifiedName.startsWith(prefix))).map(def => ({
    name: def.qualifiedName, inputName: def.qualifiedName, type: isComboType(def.inputDef[0]) ? 'COMBO' : String(def.inputDef[0]),
    options: isComboType(def.inputDef[0]) ? getComboEntryOptions(def.inputDef) : stockNumberWidgetOptions(def.inputDef[0], def.inputDef[1]),
    value: def.value, widgetIndex: def.widgetIndex!, isCombo: isComboType(def.inputDef[0]), connected: def.connected, inputIndex: def.inputIndex,
  }));
}

function getNodeTypeDefinition(
  nodeTypes: NodeTypes | null,
  nodeType: string
): NodeTypeDefinition | null {
  if (!nodeTypes) return null;
  return nodeTypes[nodeType] || null;
}

// Python round() ties to even; Math.round ties up.
function roundHalfToEven(value: number): number {
  const floor = Math.floor(value);
  if (value - floor !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * The stock WidgetResolutionPreview's math, which mirrors
 * ResolutionSelector.execute: the W × H the node will output, or null.
 */
export function resolutionPreview(ratio: unknown, megapixels: unknown, multiple: unknown): { width: number; height: number } | null {
  const match = typeof ratio === 'string' ? /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/.exec(ratio) : null;
  const mp = typeof megapixels === 'number' ? megapixels : NaN;
  const step = typeof multiple === 'number' && multiple > 0 ? multiple : null;
  if (!match || !Number.isFinite(mp) || mp <= 0 || step === null) return null;
  const wRatio = Number(match[1]);
  const hRatio = Number(match[2]);
  if (!(wRatio > 0) || !(hRatio > 0)) return null;
  const scale = Math.sqrt((mp * 1024 * 1024) / (wRatio * hRatio));
  const width = roundHalfToEven((wRatio * scale) / step) * step;
  const height = roundHalfToEven((hRatio * scale) / step) * step;
  return width && height ? { width, height } : null;
}

export function getStandardLoraOptions(nodeTypes: NodeTypes | null): unknown[] {
  if (!nodeTypes) return [];
  const standardLoraNode = getNodeTypeDefinition(nodeTypes, 'LoraLoader');
  const inputDef = standardLoraNode?.input?.required?.['lora_name'];
  if (!inputDef) return [];
  const [typeOrOptions, inputOptions] = inputDef;
  // LoraLoader is still a legacy array combo in current ComfyUI, but read it
  // through getComboOptions so the lora picker keeps working if it moves to the
  // V3 string form — an empty list here silently drops every choice.
  if (!isComboType(typeOrOptions)) return [];
  return getComboOptions(typeOrOptions, inputOptions);
}

function buildLoraManagerWidgetDefinitions(
  node: WorkflowNode,
  nodeTypes: NodeTypes | null
): WidgetDefinition[] {
  if (!Array.isArray(node.widgets_values)) return [];
  const listIndex = findLoraListIndex(node);
  if (listIndex === null) return [];
  const rawList = node.widgets_values[listIndex];
  if (!isLoraList(rawList)) return [];

  const loraOptions = getStandardLoraOptions(nodeTypes);
  const definitions: WidgetDefinition[] = [];
  const list = rawList;

  if (list.length > 0) {
    definitions.push({
      name: 'Loras',
      type: 'LM_LORA_HEADER',
      options: undefined,
      value: list.every((entry) => entry?.active !== false),
      widgetIndex: listIndex,
      isCombo: false,
      connected: false,
      inputIndex: -1
    });
  }

  list.forEach((entry, index) => {
    definitions.push({
      name: entry?.name || 'Lora',
      type: 'LM_LORA',
      options: {
        entryIndex: index,
        choices: loraOptions.length > 0 ? loraOptions : undefined
      },
      value: entry,
      widgetIndex: listIndex,
      isCombo: false,
      connected: false,
      inputIndex: -1
    });
  });

  definitions.push({
    name: 'Add Lora',
    type: 'LM_LORA_ADD',
    options: { choices: loraOptions.length > 0 ? loraOptions : undefined },
    value: null,
    widgetIndex: listIndex,
    isCombo: false,
    connected: false,
    inputIndex: -1
  });

  return definitions;
}

function buildTriggerWordToggleWidgetDefinitions(
  node: WorkflowNode,
  allowStrengthAdjustment: boolean,
  preferredListIndex?: number | null
): WidgetDefinition[] {
  if (!Array.isArray(node.widgets_values)) return [];
  const listIndex = preferredListIndex ?? findTriggerWordListIndex(node);
  if (listIndex === null) return [];
  if (listIndex < 0 || listIndex >= node.widgets_values.length) return [];

  const rawList = node.widgets_values[listIndex];
  const list = extractTriggerWordList(rawList) ?? extractTriggerWordListLoose(rawList);
  if (!Array.isArray(list) || list.length === 0) return [];

  return list.map((entry, index) => ({
    name: entry?.text || 'Trigger Word',
    type: 'TW_WORD',
    options: {
      entryIndex: index,
      allowStrengthAdjustment
    },
    value: entry,
    widgetIndex: listIndex,
    isCombo: false,
    connected: false,
    inputIndex: -1
  }));
}

function collectWidgetDefinitions(
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
  workflow?: Workflow | null,
): WidgetDefinition[] {
  try {
    // Handle PrimitiveNode specially - it's a frontend-only node type
    if (node.type === 'PrimitiveNode') {
      const outputType = node.outputs?.[0]?.type;
      // Until it feeds something it has no value to show.
      if (!outputType || outputType === '*') return [];

      const normalizedType = String(outputType).toUpperCase();
      const value = Array.isArray(node.widgets_values) ? node.widgets_values[0] : undefined;
      const spec = workflow && nodeTypes ? primitiveWidgetSpec(workflow, node, nodeTypes) : undefined;
      const isNumber = normalizedType === 'INT' || normalizedType === 'FLOAT';
      const specType = spec && (isComboType(spec[0]) ? 'COMBO' : spec[0]);

      // Determine widget name from the output name or connected target
      const outputName = node.outputs?.[0]?.name || 'value';

      return [{
        name: outputName,
        type: normalizedType,
        options: !spec || specType !== normalizedType ? undefined
          : isNumber ? stockNumberWidgetOptions(normalizedType, spec[1])
            : normalizedType === 'COMBO' ? getComboEntryOptions(spec) : spec[1],
        value,
        widgetIndex: 0,
        isCombo: false,
        connected: false,
        inputIndex: -1
      }];
    }

    // Handle Power Puter (rgthree) specially. Neither of its widgets appears in
    // object_info -- see the note in `@/utils/powerPuter` -- so without this the
    // card renders as a node with no parameters at all.
    if (isPowerPuterNodeType(node.type)) {
      const { outputs, outputsIndex, codeIndex, code } = readPowerPuterWidgets(node);
      // Where a widget slot is missing entirely (a node saved before the
      // outputs widget existed, or one whose code was never touched), fall back
      // to the slot upstream would have written, so the first edit lands in the
      // right place instead of appending a stray value.
      const resolvedOutputsIndex = outputsIndex ?? 0;
      const resolvedCodeIndex = codeIndex ?? (resolvedOutputsIndex === 0 ? 1 : 0);
      return [
        {
          name: 'outputs',
          type: 'POWER_PUTER_OUTPUTS',
          options: {
            choices: [...POWER_PUTER_OUTPUT_TYPES],
            maxOutputs: POWER_PUTER_MAX_OUTPUTS,
          },
          value: outputs,
          widgetIndex: resolvedOutputsIndex,
          isCombo: false,
          connected: false,
          inputIndex: -1
        },
        {
          name: 'code',
          type: 'STRING',
          options: { multiline: true },
          value: code,
          widgetIndex: resolvedCodeIndex,
          isCombo: false,
          connected: false,
          inputIndex: -1
        }
      ];
    }

    // Handle Power Lora Loader (rgthree) specially
    if (isPowerLoraLoaderNodeType(node.type)) {
      const definitions: WidgetDefinition[] = [];

      const showSeparate = node.properties?.['Show Strengths'] === 'Separate Model & Clip';

      // Try to get Lora options from the standard LoraLoader if available
      const loraOptions = getStandardLoraOptions(nodeTypes);

      if (Array.isArray(node.widgets_values)) {
        const widgetValues = node.widgets_values;
        const loraIndices: number[] = [];
        widgetValues.forEach((value, index) => {
          if (
            typeof value === 'object' &&
            value !== null &&
            'lora' in value &&
            'strength' in value
          ) {
            loraIndices.push(index);
          }
        });

        if (loraIndices.length > 0) {
          // Add Toggle All header
          definitions.push({
            name: 'Loras',
            type: 'POWER_LORA_HEADER',
            options: { loraIndices },
            value: loraIndices.every((index) => (widgetValues[index] as { on?: unknown }).on !== false),
            widgetIndex: -1,
            isCombo: false,
            connected: false,
            inputIndex: -1
          });

          loraIndices.forEach((index, position) => {
            const value = widgetValues[index];
            definitions.push({
              name: 'Lora',
              type: 'POWER_LORA',
              options: {
                choices: loraOptions.length > 0 ? loraOptions : undefined,
                showSeparate,
                position
              },
              value,
              widgetIndex: index,
              isCombo: false,
              connected: false,
              inputIndex: -1
            });
          });
        }

        // Add the "Add Lora" button at the end
        definitions.push({
          name: 'Add Lora',
          type: 'POWER_LORA_ADD',
          options: undefined,
          value: null,
          widgetIndex: node.widgets_values.length,
          isCombo: false,
          connected: false,
          inputIndex: -1
        });
      }
      return definitions;
    }

    const typeDef = getNodeTypeDefinition(nodeTypes, node.type);
    if (!typeDef?.input) {
      const loraManagerDefs = isLoraManagerNodeType(node.type)
        ? buildLoraManagerWidgetDefinitions(node, nodeTypes)
        : [];
      if (loraManagerDefs.length > 0) {
        return loraManagerDefs;
      }
      const triggerWordDefs = isTriggerWordToggleNodeType(node.type)
        ? buildTriggerWordToggleWidgetDefinitions(node, false)
        : [];
      if (triggerWordDefs.length > 0) {
        return triggerWordDefs;
      }
      const hasSeedOutput = node.outputs?.some((output) =>
        mentionsSeed(String(output.name || '')) &&
        String(output.type || '').toUpperCase().includes('INT')
      );
      if (hasSeedOutput && Array.isArray(node.widgets_values) && node.widgets_values.length > 0) {
        return [{
          name: 'seed',
          type: 'INT',
          options: undefined,
          value: node.widgets_values[0],
          widgetIndex: 0,
          isCombo: false,
          connected: false,
          inputIndex: -1
        }];
      }
      return [];
    }

    const requiredOrder = typeDef.input_order?.required || Object.keys(typeDef.input.required || {});
    const optionalOrder = typeDef.input_order?.optional || Object.keys(typeDef.input.optional || {});
    const definitions: WidgetDefinition[] = [];
    const propertyWidgetIndexMap = getNodePropertyWidgetIndexMap(node);
    let widgetIndex = 0;

    const processInput = (
      name: string,
      qualifiedName: string,
      input: [string | unknown[], Record<string, unknown>?],
    ) => {
      if (!input) return; // Defensive check
      const [typeOrOptions, inputOptions] = input;
      if (isAutogrow(typeOrOptions)) return;
      if (inputOptions?.widgetType === 'COMFY_BRANCH_INPUT_NAMES') { widgetIndex += 1; return; }
      if (isDynamicGroup(typeOrOptions)) {
        definitions.push({ name, inputName: qualifiedName, type: 'DYNAMIC_GROUP', value: readGroupRows(node, qualifiedName, widgetIndex, inputOptions), widgetIndex, isCombo: false, connected: false, inputIndex: -1,
          options: { ...inputOptions, __connected: node.inputs.filter(i => i.link != null).map(i => i.name) } });
        widgetIndex = getGroupRowLayouts(node, qualifiedName, widgetIndex, inputOptions).at(-1)?.end ?? widgetIndex + 1;
        return;
      }
      // ResolutionSelector's live W × H, worked out from its siblings below.
      if (upperTypeName(typeOrOptions) === 'RESOLUTION_PREVIEW') {
        definitions.push({ name, inputName: qualifiedName, type: 'RESOLUTION_PREVIEW', options: inputOptions, value: null, widgetIndex: -1, isCombo: false, connected: false, inputIndex: -1 });
        return;
      }
      // The camera preview edits these; CameraAngle's view still holds its saved slot.
      if (isEditorOnlyWidgetType(typeOrOptions)) return;
      if (inputOptions?.widgetType === 'CAMERA_ANGLE_VIEW') {
        widgetIndex += 1;
        return;
      }
      // Stock saves the 3D viewport as a widget slot; a node mobile created holds it as a socket instead.
      if (isViewportWidgetType(typeOrOptions)) {
        if (occupiesWidgetSlot(node, qualifiedName, typeOrOptions, inputOptions)) widgetIndex += 1;
        return;
      }
      // A legacy combo array contains values, not a type name. Joining every
      // filename here repeatedly walked entire model catalogs during edits.
      const normalizedType = Array.isArray(typeOrOptions) ? 'COMBO' : String(typeOrOptions);
      const typeSignatureUpper = normalizedType.toUpperCase();
      const isAutocompleteLoras = typeSignatureUpper.includes('AUTOCOMPLETE_TEXT_LORAS');
      const isAutocompletePrompt = typeSignatureUpper.includes('AUTOCOMPLETE_TEXT_PROMPT');
      const isLoraManagerTextInput =
        isLoraManagerNodeType(node.type) && name === 'text';
      const isAutocompleteTextInput =
        isAutocompleteLoras || isAutocompletePrompt || isLoraManagerTextInput;
      const inputIndex = node.inputs.findIndex((i) => i.name === qualifiedName);
      const inputEntry = inputIndex >= 0 ? node.inputs[inputIndex] : undefined;
      const isConnected = inputEntry?.link != null;
      const isWidgetType = occupiesWidgetSlot(
        node,
        qualifiedName,
        typeOrOptions,
        inputOptions,
      );
      const isBranchSelector = inputOptions?.widgetType === 'COMFY_BRANCH_SELECTOR';
      const isCombo = (isBranchSelector || isComboType(typeOrOptions)) && !isAutocompleteTextInput;
      const resolvedWidgetIndex = propertyWidgetIndexMap?.[qualifiedName]
        ?? (qualifiedName === name ? propertyWidgetIndexMap?.[name] : undefined)
        ?? widgetIndex;
      const comboOptions: Record<string, unknown> = isBranchSelector
        ? { ...inputOptions, options: branchInputNames(node) }
        : isCombo ? getComboEntryOptions(input)! : { ...stockNumberWidgetOptions(normalizedType, inputOptions) };
      // PrimitiveString holds free text (often popped out of a multiline widget
      // like CLIP text) — render it as a multiline textarea, not a one-line box.
      const isPrimitiveStringValue =
        node.type === 'PrimitiveString' && typeSignatureUpper === 'STRING';
      if (isAutocompleteTextInput || isPrimitiveStringValue) {
        comboOptions.multiline = true;
      }
      if (isWidgetType) {
        // Show the default the prompt falls back to when the slot holds nothing.
        const value = getWidgetValue(node, qualifiedName, resolvedWidgetIndex) ?? inputOptions?.default;
        definitions.push({
          name,
          inputName: qualifiedName,
          type: isCombo ? 'COMBO' : (isAutocompleteTextInput ? 'STRING' : normalizedType),
          options: comboOptions,
          value,
          widgetIndex: resolvedWidgetIndex,
          isCombo,
          connected: Boolean(isConnected),
          inputIndex
        });
      }

      if (isWidgetType) {
        widgetIndex = Math.max(widgetIndex + 1, resolvedWidgetIndex + 1);
        const controlSlots = valueControlSlotCount(node, name, typeOrOptions, inputOptions, resolvedWidgetIndex + 1);
        if (controlSlots) {
          // ComfyUI auto-adds a control_after_generate widget after every INT
          // seed input. Some custom nodes (Efficient KSampler family) strip it
          // on the JS side, so widgets_values may be one slot shorter — or
          // keep the slot but leave it null. Skip past the slot only when it
          // doesn't look like a real subsequent widget value; bump for
          // strings ('fixed'/'randomize'/etc.), null, and out-of-bounds
          // (slot absent entirely), but NOT for numbers/booleans/objects
          // which would be the value of the next real widget.
          widgetIndex = Math.max(widgetIndex, resolvedWidgetIndex + 1 + controlSlots);
        }
        // COMFY_DYNAMICCOMBO_V3: the selected option exposes conditional
        // sub-inputs (e.g. width/height/crop) that appear as additional
        // widgets in widgets_values right after the combo value.
        // Process them recursively so they show up as widget definitions.
        if (typeSignatureUpper === 'COMFY_DYNAMICCOMBO_V3' || hasFormatWidgets(inputOptions)) {
          const lastDef = definitions[definitions.length - 1];
          const subInputs = getDynamicComboSubInputs(
            typeOrOptions,
            inputOptions,
            lastDef?.value ?? getDefaultWidgetValue(typeOrOptions, inputOptions),
            qualifiedName,
          );
          for (const { name: subName, qualifiedName: subQualifiedName, inputDef: subInputDef } of subInputs) {
            processInput(subName, subQualifiedName, subInputDef);
          }
        }
      }
    };

    for (const name of requiredOrder) {
      const input = typeDef.input.required?.[name];
      if (input) processInput(name, name, input);
    }

    for (const name of optionalOrder) {
      const input = typeDef.input.optional?.[name];
      if (input) processInput(name, name, input);
    }

    for (const preview of definitions.filter((def) => def.type === 'RESOLUTION_PREVIEW')) {
      const options = preview.options as Record<string, unknown> | undefined;
      const sibling = (key: string, fallback: string) => definitions.find((def) => def.name === (options?.[key] ?? fallback))?.value;
      preview.value = resolutionPreview(sibling('ratio_widget', 'aspect_ratio'), sibling('megapixels_widget', 'megapixels'), sibling('multiple_widget', 'multiple'));
    }

    if (isLoraManagerNodeType(node.type)) {
      definitions.push(...buildLoraManagerWidgetDefinitions(node, nodeTypes));
    }

    if (isTriggerWordToggleNodeType(node.type)) {
      const allowStrengthValue = definitions.find(
        (def) => def.name === 'allow_strength_adjustment'
      )?.value;
      const mappedListIndex = definitions.find(
        (def) => def.name === 'toggle_trigger_words'
      )?.widgetIndex;
      definitions.push(
        ...buildTriggerWordToggleWidgetDefinitions(
          node,
          Boolean(allowStrengthValue),
          mappedListIndex ?? null
        )
      );
    }

    return definitions;
  } catch (e) {
    console.error(`Error collecting widget definitions for node ${node.id} (${node.type}):`, e);
    return []; // Return empty array on error to prevent crash
  }
}

export function getWidgetDefinitions(
  nodeTypes: NodeTypes | null,
  node: WorkflowNode,
  workflow?: Workflow | null,
): Array<{ name: string; inputName?: string; type: string; options?: Record<string, unknown>; value: unknown; widgetIndex: number; connected: boolean; inputIndex: number }> {
  return collectWidgetDefinitions(nodeTypes, node, workflow)
    .filter((def) => !def.isCombo && !isAbsentGroupChild(node, def.inputName ?? def.name))
    .map((def) => ({
      name: def.name,
      inputName: def.inputName,
      type: def.type,
      options: def.options as Record<string, unknown> | undefined,
      value: def.value,
      widgetIndex: def.widgetIndex,
      connected: def.connected,
      inputIndex: def.inputIndex
    }));
}

export function getInputWidgetDefinitions(
  nodeTypes: NodeTypes | null,
  node: WorkflowNode
): Array<{ name: string; inputName?: string; type: string; value: unknown; options: Record<string, unknown> | unknown[]; widgetIndex: number; connected: boolean; inputIndex: number }> {
  return collectWidgetDefinitions(nodeTypes, node)
    .filter((def) => def.isCombo && !isAbsentGroupChild(node, def.inputName ?? def.name))
    .map((def) => ({
      name: def.name,
      inputName: def.inputName,
      type: def.type,
      value: def.value,
      options: def.options as Record<string, unknown> | unknown[],
      // A promoted selector is also drawn inside the subgraph, routed back to its host.
      ...(def.connected && !Array.isArray(def.options) && def.options?.__dynamicCombo ? { disabled: true } : {}),
      widgetIndex: def.widgetIndex,
      connected: def.connected,
      inputIndex: def.inputIndex
    }));
}

/**
 * widgetIndex offset applied to proxy widget indices to avoid collisions with
 * input.widget promoted widget indices.
 */
export const PROXY_INDEX_OFFSET = 10000;

export function getSubgraphDefinitionsMap(workflow: Workflow | null | undefined): Map<string, WorkflowSubgraphDefinition> {
  return new Map((workflow?.definitions?.subgraphs ?? []).map((definition) => [definition.id, definition]));
}

/**
 * Fallback widget-ness test for a boundary input whose interior link lands on
 * an inner node whose serialized `inputs[]` is truncated. Mirrors the
 * widget/socket split ComfyUI applies to node schema types.
 */
function boundaryTypeLooksLikeWidget(type: unknown): boolean {
  const typeName = String(type ?? '');
  return isWidgetInputType(typeName) || isV3ComboType(typeName);
}

/**
 * Does a subgraph boundary input carry a widget, as ComfyUI decides it?
 *
 * Stock follows the boundary slot's link into the subgraph and keeps the input
 * only when the inner node's target input carries `widget` -- see
 * `SubgraphNode._resolveInputWidget` (which sets `input.widgetId`) and
 * `SubgraphInput.getConnectedWidgets`. The declared boundary type is NOT the
 * test: `COMFY_DYNAMICCOMBO_V3` boundary inputs are widgets, and a `STRING`
 * boundary feeding a `forceInput` socket is not.
 *
 * With nodeTypes, resolve the live widget by name: a missing node or a renamed
 * widget has no widgetId and consumes no value (SubgraphNode.ts:475-485,
 * 580-617; LGraphNode.ts:4355-4357 in the shipped frontend source maps).
 * Link resolution wins when it is conclusive; the type test is only a fallback
 * for boundary inputs whose link cannot be followed.
 */
function boundaryInputHasWidget(
  subgraph: WorkflowSubgraphDefinition,
  boundaryInputIndex: number,
  nodeTypes?: NodeTypes | null,
  subgraphMap?: Map<string, WorkflowSubgraphDefinition>,
  seen = new Set<string>(),
): boolean {
  const input = subgraph.inputs?.[boundaryInputIndex];
  if (!input) return false;

  let resolvedAnyLink = false;
  let unreadableTarget = false;
  // The link table, which repairSubgraphLinkIds rebuilds `linkIds` from.
  for (const link of subgraph.links ?? []) {
    if (link.origin_id !== -10 || link.origin_slot !== boundaryInputIndex) continue;
    const innerNode = (subgraph.nodes ?? []).find((node) => node.id === link.target_id);
    const targetInput = innerNode?.inputs?.[link.target_slot];
    if (!targetInput) {
      unreadableTarget = true;
      continue;
    }
    // Stock iterates every link and takes the first that yields a widget.
    // It asks the node for the widget (getWidgetFromSlot), and a reroute has
    // none even when its input copied a `widget` marker from where it leads,
    // so a boundary feeding a reroute promotes nothing.
    if (innerNode && innerNode.type !== 'Reroute' && innerNode.type !== 'Reroute (rgthree)') {
      if (!nodeTypes && targetInput.widget != null) return true;
      const nested = subgraphMap?.get(innerNode.type);
      if (nested && !seen.has(nested.id)) {
        const slot = nested.inputs?.findIndex((entry) => entry.name === targetInput.name) ?? -1;
        // A child of a group the inner host owns is a widget of that host.
        if (slot < 0 && targetInput.widget && nested.inputs?.some((entry) => targetInput.name.startsWith(`${entry.name}.`))) return true;
        if (boundaryInputHasWidget(nested, slot, nodeTypes, subgraphMap, new Set([...seen, nested.id]))) return true;
      } else if (nodeTypes?.[innerNode.type] && targetInput.widget) {
        const name = targetInput.widget.name;
        if ([...collectWidgetDefinitions(nodeTypes, innerNode), ...getDynamicGroupFieldDefinitions(nodeTypes, innerNode)].some((widget) => (widget.inputName ?? widget.name) === name)) return true;
      } else if (targetInput.widget != null && !isUninstalledNodeType(innerNode, nodeTypes)) {
        // A frontend-only node has no object_info entry but keeps its widgets.
        return true;
      }
    }
    resolvedAnyLink = true;
  }

  // A link resolved to a real socket input: definitively not a widget.
  if (resolvedAnyLink) return false;
  // Stock only promotes through a link it can follow, so a boundary input
  // with no interior link holds no widget slot. The type test
  // stands in only when a link lands on an inner node whose serialized inputs
  // are too short to show the target; the live node still has it.
  return unreadableTarget && boundaryTypeLooksLikeWidget(input.type);
}

/**
 * Return the widgets_values index for a subgraph boundary input slot.
 *
 * ComfyUI stores placeholder widgets_values in the order of every widget-backed
 * boundary input, including boundary widgets that are omitted from the
 * placeholder node's shorter inputs[] array. Consequently this index cannot be
 * derived from a visible/promoted input's position on the placeholder.
 */
export function getSubgraphBoundaryWidgetIndexForSlot(
  subgraph: WorkflowSubgraphDefinition | undefined,
  boundaryInputIndex: number,
  nodeTypes?: NodeTypes | null,
  subgraphMap?: Map<string, WorkflowSubgraphDefinition>,
): number | null {
  if (!subgraph) return null;
  const inputs = subgraph.inputs ?? [];
  if (boundaryInputIndex < 0 || boundaryInputIndex >= inputs.length) return null;
  if (!boundaryInputHasWidget(subgraph, boundaryInputIndex, nodeTypes, subgraphMap)) return null;

  let widgetIndex = 0;
  for (let index = 0; index < boundaryInputIndex; index += 1) {
    if (boundaryInputHasWidget(subgraph, index, nodeTypes, subgraphMap)) widgetIndex += 1;
  }
  return widgetIndex;
}

/**
 * The subgraph's boundary inputs that back a widget, paired with the
 * widgets_values index each one owns.
 */
export function getSubgraphBoundaryWidgetSlots(
  subgraph: WorkflowSubgraphDefinition | undefined,
  nodeTypes?: NodeTypes | null,
  subgraphMap?: Map<string, WorkflowSubgraphDefinition>,
): Array<{ boundarySlot: number; widgetIndex: number }> {
  const slots: Array<{ boundarySlot: number; widgetIndex: number }> = [];
  if (!subgraph) return slots;
  (subgraph.inputs ?? []).forEach((_input, boundarySlot) => {
    if (!boundaryInputHasWidget(subgraph, boundarySlot, nodeTypes, subgraphMap)) return;
    slots.push({ boundarySlot, widgetIndex: slots.length });
  });
  return slots;
}

/**
 * Which slot of a placeholder's `widgets_values` holds a boundary input's value.
 *
 * Two orders exist and they are not the same one.
 *
 * `subgraph.inputs` is the boundary: sockets, in socket order. A frontend that
 * promotes widgets onto the placeholder also writes
 * `properties.proxyWidgets` — the placeholder's WIDGET list, in the order the
 * widgets are drawn — and serializes `widgets_values` in that order. The two
 * lists diverge as soon as proxyWidgets carries an entry the boundary does not:
 * a widget reached straight inside a node (`["3", "seed"]`) rather than through
 * a boundary input (`["-1", "unet_name"]`).
 *
 * ComfyUI's own Z Image Turbo template does exactly that, and every value from
 * the divergence onwards lands one or more slots off — the card showed
 * `unet_name: 8` (the steps value) and `/prompt` refused it with "Value not in
 * list". So when a proxyWidgets list is present it decides, and the boundary
 * order stays the answer for the older shape that has no such list.
 */
export function getPlaceholderValueIndexForBoundarySlot(
  placeholderNode: WorkflowNode | undefined,
  subgraph: WorkflowSubgraphDefinition | undefined,
  boundarySlot: number,
  nodeTypes?: NodeTypes | null,
  subgraphMap?: Map<string, WorkflowSubgraphDefinition>,
): number | null {
  const boundaryWidgetIndex = getSubgraphBoundaryWidgetIndexForSlot(subgraph, boundarySlot, nodeTypes, subgraphMap);
  if (boundaryWidgetIndex === null) return null;

  const name = (subgraph?.inputs ?? [])[boundarySlot]?.name;
  const proxyIndex = findProxyWidgetIndex(placeholderNode, name);
  return proxyIndex ?? boundaryWidgetIndex;
}

/** Position of a boundary-routed (`-1`) entry in `properties.proxyWidgets`. */
function findProxyWidgetIndex(
  placeholderNode: WorkflowNode | undefined,
  widgetName: string | undefined,
): number | null {
  if (!placeholderNode || !widgetName) return null;
  const proxyWidgets = (placeholderNode.properties as Record<string, unknown> | undefined)
    ?.proxyWidgets;
  if (!Array.isArray(proxyWidgets) || proxyWidgets.length === 0) return null;
  const index = (proxyWidgets as unknown[]).findIndex(
    (entry) =>
      Array.isArray(entry)
      && String(entry[0]) === '-1'
      && entry[1] === widgetName,
  );
  return index === -1 ? null : index;
}

function getSubgraphBoundaryWidgetIndexForInput(
  subgraph: WorkflowSubgraphDefinition | undefined,
  input: WorkflowInput,
  nodeTypes?: NodeTypes | null,
  subgraphMap?: Map<string, WorkflowSubgraphDefinition>,
): number | null {
  if (!subgraph) return null;
  const boundaryInputIndex = (subgraph.inputs ?? []).findIndex(
    (boundaryInput) => boundaryInput.name === input.name,
  );
  return boundaryInputIndex === -1
    ? null
    : getSubgraphBoundaryWidgetIndexForSlot(subgraph, boundaryInputIndex, nodeTypes, subgraphMap);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface LinkedWidgetRoute {
  subgraphId: string | null;
  nodeId: number;
  widgetIndex: number;
  widgetName?: string;
  itemKey?: string;
}

function resolvePlaceholderInlineWidgetValue(
  placeholderNode: WorkflowNode,
  input: WorkflowNode['inputs'][number],
  widgetIndex: number,
): unknown {
  const values = placeholderNode.widgets_values;
  const widgetName = input.widget?.name;
  if (Array.isArray(values)) {
    return widgetIndex >= 0 && widgetIndex < values.length
      ? values[widgetIndex]
      : undefined;
  }
  if (isRecord(values)) {
    if (widgetName && values[widgetName] !== undefined) return values[widgetName];
    if (values[input.name] !== undefined) return values[input.name];
    if (input.localized_name && values[input.localized_name] !== undefined) {
      return values[input.localized_name];
    }
  }
  return undefined;
}

function resolvePlaceholderParentScope(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
): {
  subgraphId: string | null;
  nodes: WorkflowNode[];
  links: Array<WorkflowLink | WorkflowSubgraphLink>;
} | null {
  // An itemKey match only means anything when there IS one: comparing two
  // absent keys puts every node of an unannotated workflow in the root scope.
  const holds = (node: WorkflowNode) =>
    node === placeholderNode
    || (placeholderNode.itemKey != null && node.itemKey === placeholderNode.itemKey);

  if ((canonical.nodes ?? []).some(holds)) {
    return { subgraphId: null, nodes: canonical.nodes ?? [], links: canonical.links ?? [] };
  }

  for (const subgraph of canonical.definitions?.subgraphs ?? []) {
    if ((subgraph.nodes ?? []).some(holds)) {
      return {
        subgraphId: subgraph.id,
        nodes: subgraph.nodes ?? [],
        links: subgraph.links ?? [],
      };
    }
  }

  return null;
}

/**
 * Which instance each definition is being read through, as a set of placeholder
 * node ids — normally the scope stack the user navigated in by.
 *
 * A definition's interior is shared, so a promoted widget fed from outside has
 * as many values as the type has instances. The stack says which one the view
 * means; without it, only a lone instance is unambiguous.
 */
export type InstanceHint = ReadonlySet<number> | null | undefined;

/** Subgraphs cannot nest infinitely; this only guards against a malformed file. */
const MAX_BOUNDARY_HOPS = 32;

/**
 * Step out through a subgraph's input boundary to whatever actually holds the
 * value.
 *
 * A promoted widget on a nested placeholder is fed from the enclosing scope, so
 * the link it carries ends at the input sentinel rather than at a node with a
 * value — and every such widget renders blank. Reading it means finding the
 * placeholder that instantiates this definition and looking at ITS input for
 * the same boundary slot: either a value typed onto that placeholder, or
 * another link, which may cross another boundary in turn.
 *
 * With several instances to choose between, `hint` names the one being read
 * through. Failing that a lone instance is taken, since there is nothing else
 * it could mean; anything more ambiguous resolves to nothing rather than to an
 * arbitrary sibling's value.
 */
function resolveBoundaryInputSource(
  canonical: Workflow,
  subgraphId: string,
  boundarySlot: number,
  hint: InstanceHint,
  hops: number,
  nodeTypes: NodeTypes | null,
): { route: LinkedWidgetRoute; value: unknown } | null {
  if (hops >= MAX_BOUNDARY_HOPS) return null;
  const instances = collectSubgraphInstances(canonical, subgraphId);
  const chosen =
    instances.find((entry) => hint?.has(entry.node.id))
    ?? (instances.length === 1 ? instances[0] : null);
  if (!chosen) return null;

  const outerInput = chosen.node.inputs?.[boundarySlot];
  if (!outerInput) return null;
  if (outerInput.link != null) {
    return resolveLinkedWidgetRoute(chosen.node, outerInput, canonical, hint, hops + 1, nodeTypes);
  }

  // Nothing feeds it out there either, so the value is the one typed onto the
  // placeholder itself.
  const outerDef = findSubgraph(canonical, chosen.node.type);
  const outerSlot = (outerDef?.inputs ?? []).findIndex((slot) => slot.name === outerInput.name);
  const widgetIndex =
    (outerSlot === -1
      ? null
      : getPlaceholderValueIndexForBoundarySlot(chosen.node, outerDef, outerSlot, nodeTypes, getSubgraphDefinitionsMap(canonical)))
    ?? getSubgraphBoundaryWidgetIndexForInput(outerDef, outerInput, nodeTypes, getSubgraphDefinitionsMap(canonical));
  if (widgetIndex == null) return null;
  const value = resolvePlaceholderInlineWidgetValue(chosen.node, outerInput, widgetIndex);
  if (value === undefined) return null;
  return {
    route: {
      subgraphId: chosen.parentSubgraphId,
      nodeId: chosen.node.id,
      widgetIndex,
      widgetName: outerInput.widget?.name,
      itemKey: chosen.node.itemKey,
    },
    value,
  };
}

function resolveLinkedWidgetRoute(
  placeholderNode: WorkflowNode,
  input: WorkflowNode['inputs'][number],
  canonical: Workflow,
  hint?: InstanceHint,
  hops = 0,
  nodeTypes: NodeTypes | null = null,
): { route: LinkedWidgetRoute; value: unknown } | null {
  if (input.link == null) return null;
  const parentScope = resolvePlaceholderParentScope(placeholderNode, canonical);
  if (!parentScope) return null;
  const link = parentScope.links.find((candidate) => getLinkId(candidate) === input.link);
  if (!link) return null;

  const originNodeId = getLinkOriginId(link);
  const originSlot = getLinkOriginSlot(link);
  if (originNodeId === SUBGRAPH_INPUT_NODE_ID && parentScope.subgraphId) {
    return resolveBoundaryInputSource(
      canonical,
      parentScope.subgraphId,
      originSlot,
      hint,
      hops,
      nodeTypes,
    );
  }
  if (originNodeId < 0) return null;
  const sourceNode = parentScope.nodes.find((node) => node.id === originNodeId);
  if (!sourceNode) return null;

  const widgetName = sourceNode.outputs?.[originSlot]?.name ?? input.widget?.name;
  const value =
    getWidgetValue(sourceNode, widgetName ?? '', originSlot) ??
    (originSlot !== 0 ? getWidgetValue(sourceNode, widgetName ?? '', 0) : undefined);

  return {
    route: {
      subgraphId: parentScope.subgraphId,
      nodeId: sourceNode.id,
      widgetIndex: originSlot,
      widgetName,
      itemKey: sourceNode.itemKey,
    },
    value,
  };
}

/**
 * Resolve the actual inner node + widget name a subgraph boundary input
 * feeds, by walking its link rather than matching the boundary's own name
 * against inner node schemas directly.
 *
 * ComfyUI appends a numeric suffix to a boundary port name when two promoted
 * widgets share the same underlying name -- e.g. two separate VAELoader
 * nodes (an image vae and an audio vae) each expose a widget literally named
 * `vae_name`, so the second one's boundary port becomes `vae_name_1` to stay
 * unique. That suffixed name never matches any real object_info schema key
 * (VAELoader's schema only ever has `vae_name`), so looking up options or
 * type info keyed directly by the boundary name silently comes back empty --
 * the widget renders with no choices at all, as if the model files were
 * missing, even though they're installed.
 */
export function resolveInnerWidgetForBoundaryName(
  sg: WorkflowSubgraphDefinition | undefined,
  boundaryInputName: string,
): { innerNode: WorkflowNode; widgetName: string } | null {
  if (!sg) return null;
  const boundaryInput = (sg.inputs ?? []).find((i) => i.name === boundaryInputName);
  // Stock takes the host widget from the first link that reaches one
  // (SubgraphNode._resolveInputWidget); a socket listed before it has none.
  for (const linkId of boundaryInput?.linkIds ?? []) {
    const link = (sg.links ?? []).find((l) => l.id === linkId);
    const innerNode = link && (sg.nodes ?? []).find((n) => n.id === link.target_id);
    const widgetName = innerNode?.inputs?.[link!.target_slot]?.widget?.name;
    if (innerNode && widgetName) return { innerNode, widgetName };
  }
  return null;
}

/**
 * Look up a widget's type-info entry (options/bounds) from object_info,
 * preferring the specific inner node + real widget name a boundary input's
 * link resolves to, and falling back to a broad by-name search across all
 * inner nodes only when link resolution isn't possible (e.g. no linkIds
 * recorded). The broad search is what silently breaks on a disambiguated
 * name like `vae_name_1` -- see resolveInnerWidgetForBoundaryName.
 */
function findInnerWidgetTypeEntry(
  sg: WorkflowSubgraphDefinition | undefined,
  boundaryInputName: string,
  nodeTypes: NodeTypes | null,
): NodeInputEntry | undefined {
  if (!sg || !nodeTypes) return undefined;

  const resolved = resolveInnerWidgetForBoundaryName(sg, boundaryInputName);
  if (resolved) {
    const typeDef = nodeTypes[resolved.innerNode.type];
    const entry =
      typeDef?.input?.required?.[resolved.widgetName] ??
      typeDef?.input?.optional?.[resolved.widgetName]
      ?? (typeDef && getActiveNodeInputDefinitions(typeDef, resolved.innerNode).find(def => def.qualifiedName === resolved.widgetName)?.inputDef);
    if (entry) return entry;
  }

  for (const innerNode of sg.nodes ?? []) {
    const typeDef = nodeTypes[innerNode.type];
    if (!typeDef) continue;
    const entry =
      typeDef.input?.required?.[boundaryInputName] ?? typeDef.input?.optional?.[boundaryInputName];
    if (entry) return entry;
  }
  return undefined;
}

function getComboEntryOptions(
  entry: NodeInputEntry | undefined,
): Record<string, unknown> | undefined {
  if (!entry || !isComboType(entry[0])) return undefined;
  const [typeOrOptions, inputOptions] = entry;
  return {
    ...(inputOptions ?? {}),
    options: getComboOptions(typeOrOptions, inputOptions),
    ...(upperTypeName(typeOrOptions) === DYNAMIC_COMBO_V3 ? { __dynamicCombo: true } : {}),
  };
}

/**
 * Resolve all promoted widget definitions (both COMBO and non-COMBO) for a
 * subgraph placeholder node in a single pass.
 *
 * Promoted widgets appear as placeholder inputs with `input.widget: { name }` set.
 * Their values are usually stored in `placeholderNode.widgets_values[]` in
 * promoted-input order. When ComfyUI serializes the promoted input as a linked
 * primitive/control node, values live on that linked source instead.
 */
/**
 * The value a promoted widget runs with when its placeholder holds none: the
 * inner widget's own, walking through nested placeholders (each of which may
 * hold its own value) down to the concrete widget. Stock initializes the host
 * widget from its interior widget in exactly this case and skips a missing
 * entry on load, so the interior value is what it shows too. Cycle-guarded.
 */
export function resolveInnerBoundaryValue(
  placeholder: WorkflowNode,
  boundaryName: string,
  canonical: Workflow,
  nodeTypes: NodeTypes | null,
  visited = new Set<string>(),
): unknown {
  if (visited.has(placeholder.type)) return undefined;
  visited.add(placeholder.type);
  const definition = findSubgraph(canonical, placeholder.type);
  const target = resolveInnerWidgetForBoundaryName(definition, boundaryName);
  if (!target) return undefined;
  const { innerNode, widgetName } = target;
  const nested = findSubgraph(canonical, innerNode.type);
  if (nested) {
    const input = innerNode.inputs.find((entry) => entry.widget?.name === widgetName);
    if (!input) return undefined;
    const slot = nested.inputs?.findIndex((entry) => entry.name === input.name) ?? -1;
    if (slot < 0) return (innerNode as { host_group_values?: Record<string, unknown> }).host_group_values?.[input.name];
    const index = getPlaceholderValueIndexForBoundarySlot(innerNode, nested, slot, nodeTypes, getSubgraphDefinitionsMap(canonical));
    const ownValue = index == null ? undefined : resolvePlaceholderInlineWidgetValue(innerNode, input, index);
    return ownValue ?? resolveInnerBoundaryValue(innerNode, input.name, canonical, nodeTypes, visited);
  }
  return [...getWidgetDefinitions(nodeTypes, innerNode), ...getInputWidgetDefinitions(nodeTypes, innerNode), ...getDynamicGroupFieldDefinitions(nodeTypes, innerNode)]
    .find((widget) => (widget.inputName ?? widget.name) === widgetName)?.value;
}

interface HostChildWidget {
  name: string;
  inputName: string;
  type: string;
  value: unknown;
  options: Record<string, unknown>;
  widgetIndex: number;
  connected: boolean;
  inputIndex: number;
  disabled?: boolean;
}

/** The widget stock creates on a host for one child of a promoted group. */
function hostChildWidget(
  host: WorkflowNode,
  input: WorkflowInput,
  owner: string,
  definition: WorkflowSubgraphDefinition,
  canonical: Workflow,
  nodeTypes: NodeTypes | null,
): HostChildWidget | null {
  if (!nodeTypes) return null;
  const layout = hostGroupLayout(host, definition, nodeTypes, getSubgraphDefinitionsMap(canonical));
  const spec = layout?.children.find((child) => child.name === input.name)?.spec;
  if (!spec) return null;
  const [typeOrOptions, inputOptions] = spec;
  const suffix = input.name.slice(owner.length);
  const target = resolveInnerWidgetForBoundaryName(definition, owner);
  const innerType = target && nodeTypes[target.innerNode.type];
  const interior = innerType
    ? getActiveNodeInputDefinitions(innerType, target.innerNode).find((entry) => entry.qualifiedName === target.widgetName + suffix)?.value
    : undefined;
  const combo = isComboType(typeOrOptions);
  const type = upperTypeName(typeOrOptions);
  return {
    name: input.label ?? suffix.slice(1),
    inputName: input.name,
    type: combo ? 'COMBO' : type,
    value: (host as HostGroupNode).host_group_values?.[input.name] ?? interior ?? getDefaultWidgetValue(typeOrOptions, inputOptions),
    options: {
      ...(combo ? getComboEntryOptions(spec as NodeInputEntry) : stockNumberWidgetOptions(type, inputOptions) as Record<string, unknown> ?? inputOptions),
      __hostGroupChild: true,
      // Stock hands a child down one level only; a host above another sends none.
      ...(target && findSubgraph(canonical, target.innerNode.type) ? { __hostGroupChildUnsent: true } : {}),
    },
    widgetIndex: HOST_CHILD_INDEX + host.inputs.indexOf(input),
    connected: input.link != null,
    inputIndex: host.inputs.indexOf(input),
    // Switching a nested selector would have to rebuild its children.
    ...(type === DYNAMIC_COMBO_V3 ? { disabled: true } : {}),
  };
}

function resolveAllSubgraphPlaceholderWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null,
  instances?: InstanceHint,
): { widgets: ReturnType<typeof getWidgetDefinitions>; inputWidgets: ReturnType<typeof getInputWidgetDefinitions> } {
  const promotedInputs = (placeholderNode.inputs ?? []).filter((inp) => inp.widget != null);
  if (promotedInputs.length === 0) return { widgets: [], inputWidgets: [] };

  const sg = findSubgraph(canonical, placeholderNode.type);
  const instanceNumber = getInstanceNumber(placeholderNode);

  const widgets: ReturnType<typeof getWidgetDefinitions> = [];
  const inputWidgets: ReturnType<typeof getInputWidgetDefinitions> = [];

  promotedInputs.forEach((inp, promotedIndex) => {
    const typeName = String(inp.type);
    const branchSelector = findInnerWidgetTypeEntry(sg, inp.name, nodeTypes)?.[1]?.widgetType === 'COMFY_BRANCH_SELECTOR';
    const innerBranch = branchSelector ? resolveInnerWidgetForBoundaryName(sg, inp.name)?.innerNode : undefined;
    const isCombo = isV3ComboType(typeName) || Boolean(branchSelector);
    const widgetName = inp.widget!.name;
    // `label` is the template author's explicit display override (e.g.
    // "audio_vae" for a second vae_name_1 input, "duration" for value_1) --
    // it takes priority over localized_name/name, which are often just the
    // raw internal widget identifier.
    //
    // A label edited in this app sits above both, at whichever level it was
    // edited: THIS instance's override (properties, see boundarySlotLabels)
    // first, then the DEFINITION's boundary slot, shared by every instance.
    // Either may carry the {n} instance token.
    //
    // The definition's label outranks the one on the placeholder's own slot,
    // which is a CACHE of it — `applyBoundaryPresentation` overwrites that from
    // the boundary on every normalization. Reading the cache first meant
    // renaming a shared type's slot changed nothing on the cards until
    // something happened to re-seat them.
    const defSlot =
      sg?.inputs?.find((slot) => slot.name === inp.name) ?? undefined;
    const instanceLabel = getInstanceSlotLabel(placeholderNode, 'input', inp.name);
    const rawName =
      instanceLabel || defSlot?.label || inp.label || inp.localized_name || inp.name;
    const name = interpolateInstanceLabel(rawName ?? '', instanceNumber) || inp.name;
    const linkedSource = resolveLinkedWidgetRoute(placeholderNode, inp, canonical, instances, 0, nodeTypes);
    // `name` above is the display label -- an instance override, the boundary
    // slot's label, `{n}`-interpolated. `inputName` is the canonical schema
    // name of the widget the boundary actually drives, which is what a caller
    // matching against ComfyUI input names (e.g. "image") has to compare
    // against. Ordinary defs from getInputWidgetDefinitions carry it; these did
    // not, so any such match silently missed every relabelled promotion.
    const inputName =
      resolveInnerWidgetForBoundaryName(sg, inp.name)?.widgetName
      ?? inp.widget?.name
      ?? inp.name;
    const owner = sg && groupOwnerName(inp.name, sg);
    if (sg && owner !== undefined) {
      const def = hostChildWidget(placeholderNode, inp, owner, sg, canonical, nodeTypes);
      if (def) (def.type === 'COMBO' ? inputWidgets : widgets).push(def);
      return;
    }
    const boundarySlot = (sg?.inputs ?? []).findIndex((b) => b.name === inp.name);
    const widgetIndex = (boundarySlot === -1
      ? null
      : getPlaceholderValueIndexForBoundarySlot(placeholderNode, sg, boundarySlot, nodeTypes, getSubgraphDefinitionsMap(canonical)))
      ?? getSubgraphBoundaryWidgetIndexForInput(sg, inp, nodeTypes, getSubgraphDefinitionsMap(canonical))
      ?? (sg?.inputs && boundarySlot !== -1 && nodeTypes ? null : promotedIndex);
    if (widgetIndex === null) return;
    const inlineValue = resolvePlaceholderInlineWidgetValue(placeholderNode, inp, widgetIndex);
    // No entry on the placeholder (templates ship widgets_values: []) means the
    // inner widget's value is the one that runs -- show it rather than an empty
    // field. null reads as "no value" too, as it does when the prompt is built.
    const value = inlineValue ?? linkedSource?.value
      ?? (inp.link == null
        ? resolveInnerBoundaryValue(placeholderNode, inp.name, canonical, nodeTypes)
        : undefined);
    const inputIndex = placeholderNode.inputs.indexOf(inp);
    // A promoted widget whose value is populated by a connection (the input has
    // a link) is not an editable widget — it must render as a connection button
    // only, never a widget control, whether or not a value resolves through the
    // link. Only an unlinked promoted widget is editable on the placeholder.
    const connected = inp.link != null;

    if (isCombo) {
      let options: Record<string, unknown> | unknown[] = [];
      const entry = findInnerWidgetTypeEntry(sg, inp.name, nodeTypes);
      options = branchSelector && innerBranch ? { options: branchInputNames(innerBranch), widgetType: 'COMFY_BRANCH_SELECTOR' } : getComboEntryOptions(entry) ?? options;
      // The promoted widget is shown under its display label (e.g. "Checkpoint"),
      // but the rich model picker is detected from the ComfyUI input name. Carry
      // the kind detected from the inner widget name (e.g. ckpt_name) so the
      // picker still appears on the promoted widget.
      const modelKind = modelWidgetKind(widgetName);
      const extraMeta: Record<string, unknown> = {};
      if (linkedSource) extraMeta.__linkedSource = linkedSource.route;
      if (modelKind) extraMeta.__modelKind = modelKind;
      inputWidgets.push({
        name,
        inputName,
        type: 'COMBO',
        value,
        options: Object.keys(extraMeta).length
          ? { ...(Array.isArray(options) ? { options } : options), ...extraMeta }
          : options,
        widgetIndex,
        connected,
        inputIndex,
      });
    } else {
      let options: Record<string, unknown> | undefined = undefined;
      const entry = findInnerWidgetTypeEntry(sg, inp.name, nodeTypes);
      if (entry && !isComboType(entry[0])) {
        options = stockNumberWidgetOptions(entry[0], entry[1] as Record<string, unknown> | undefined);
      }
      widgets.push({
        name,
        inputName,
        type: typeName,
        options: linkedSource
          ? { ...(options ?? {}), __linkedSource: linkedSource.route }
          : options,
        value,
        widgetIndex,
        connected,
        inputIndex,
      });
    }
  });

  return { widgets, inputWidgets };
}

/**
 * widgets_values index for a subgraph placeholder's input slot. With canonical
 * workflow context this follows the full widget-typed boundary order; the
 * promoted-input position is retained only as a legacy fallback. Returns null
 * when the slot isn't a promoted widget (pure connection, proxy- or boundary-fed).
 */
export function getPlaceholderWidgetIndexForInput(
  placeholderNode: WorkflowNode,
  inputIndex: number,
  canonical?: Workflow,
  nodeTypes: NodeTypes | null = null,
): number | null {
  const inputs = placeholderNode.inputs ?? [];
  const input = inputs[inputIndex];
  if (!input || input.widget == null) return null;

  const subgraph = findSubgraph(canonical, placeholderNode.type);
  const boundarySlot = (subgraph?.inputs ?? []).findIndex((b) => b.name === input.name);
  const valueIndex = boundarySlot === -1
    ? null
    : getPlaceholderValueIndexForBoundarySlot(placeholderNode, subgraph, boundarySlot, nodeTypes, getSubgraphDefinitionsMap(canonical));
  if (valueIndex !== null) return valueIndex;
  const boundaryWidgetIndex = getSubgraphBoundaryWidgetIndexForInput(subgraph, input, nodeTypes, getSubgraphDefinitionsMap(canonical));
  if (boundaryWidgetIndex !== null) return boundaryWidgetIndex;
  if (subgraph?.inputs && boundarySlot !== -1 && nodeTypes) return null;

  let widgetIndex = 0;
  for (let i = 0; i < inputIndex; i += 1) {
    if (inputs[i].widget != null) widgetIndex += 1;
  }
  return widgetIndex;
}

/**
 * True when a placeholder's promoted widget input is populated by a connection
 * (it has a link) rather than being an editable widget. Such inputs render as a
 * connection button only — never a widget control — regardless of whether a
 * value resolves through the link. Kept in sync with the `connected` flag
 * computed in resolveAllSubgraphPlaceholderWidgetDefs.
 */
export function isPlaceholderPromotedConnection(
  inp: WorkflowInput,
): boolean {
  return inp.widget != null && inp.link != null;
}

/** Resolve non-COMBO promoted widget definitions for a subgraph placeholder node. */
export function resolveSubgraphPlaceholderWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null,
  instances?: InstanceHint,
): ReturnType<typeof getWidgetDefinitions> {
  return resolveAllSubgraphPlaceholderWidgetDefs(placeholderNode, canonical, nodeTypes, instances).widgets;
}

/** Resolve COMBO promoted widget definitions for a subgraph placeholder node. */
export function resolveSubgraphPlaceholderInputWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null,
  instances?: InstanceHint,
): ReturnType<typeof getInputWidgetDefinitions> {
  return resolveAllSubgraphPlaceholderWidgetDefs(placeholderNode, canonical, nodeTypes, instances).inputWidgets;
}

/**
 * Routing metadata embedded in options for proxy widget definitions.
 * Used by NodeCard to route updates to the correct inner subgraph node.
 */
export interface ProxyWidgetRoute {
  subgraphId: string;
  innerNodeId: number;
  innerWidgetIndex: number;
  /** Canonical schema name, qualified for nested DynamicCombo children. */
  innerWidgetName?: string;
}

const SEED_CONTROL_MODES = ['fixed', 'randomize', 'increment', 'decrement'];

/**
 * Resolve all widget definitions (both COMBO and non-COMBO) for a subgraph
 * placeholder node using the `proxyWidgets` mechanism in a single pass.
 *
 * `properties.proxyWidgets` is an array of [innerNodeId, widgetName] pairs referencing
 * inner subgraph nodes' widgets. Values are stored in those inner nodes' widgets_values.
 * The sentinel "-1" means the widget is handled by the input.widget slot-promotion mechanism.
 *
 * Returns widgetIndex values offset by PROXY_INDEX_OFFSET to avoid collisions.
 * Options include a `__proxy` key with ProxyWidgetRoute routing metadata.
 */
export function resolveAllSubgraphProxyWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null
): { widgets: ReturnType<typeof getWidgetDefinitions>; inputWidgets: ReturnType<typeof getInputWidgetDefinitions> } {
  const proxyWidgets = (placeholderNode.properties as Record<string, unknown>)?.proxyWidgets;
  if (!Array.isArray(proxyWidgets) || proxyWidgets.length === 0) return { widgets: [], inputWidgets: [] };

  const sg = findSubgraph(canonical, placeholderNode.type);
  if (!sg) return { widgets: [], inputWidgets: [] };
  const instanceNumber = getInstanceNumber(placeholderNode);
  const proxyLabels = getMobileDefMeta(sg).proxyLabels ?? {};

  const widgets: ReturnType<typeof getWidgetDefinitions> = [];
  const inputWidgets: ReturnType<typeof getInputWidgetDefinitions> = [];

  (proxyWidgets as [string, string][]).forEach(([innerNodeIdStr, widgetName], proxyIndex) => {
    if (innerNodeIdStr === '-1') return; // Handled by input.widget mechanism
    const innerNodeId = Number(innerNodeIdStr);
    const innerNode = (sg.nodes ?? []).find((n) => n.id === innerNodeId);
    if (!innerNode) return;

    // A custom label wins over the derived "Node title: widget" default, at
    // whichever level it was set: THIS instance's override first, then the
    // definition-shared one. Either may carry the {n} instance token.
    const customLabel =
      getInstanceProxyLabel(placeholderNode, innerNodeId, widgetName) ||
      proxyLabels[`${innerNodeId}:${widgetName}`];
    const nodeTitle = (innerNode as { title?: string }).title;
    const defaultName = nodeTitle ? `${nodeTitle}: ${widgetName}` : widgetName;
    const displayName =
      interpolateInstanceLabel(customLabel || defaultName, instanceNumber) || widgetName;
    const proxy: ProxyWidgetRoute = {
      subgraphId: placeholderNode.type,
      innerNodeId,
      innerWidgetIndex: -1, // set below per branch
    };

    // Try non-COMBO first. proxyWidgets entries may use either the bare child
    // name or the qualified DynamicCombo name (desktop serializes the latter,
    // e.g. "resize_type.multiplier").
    const matchesWidgetName = (def: { name: string; inputName?: string }) =>
      def.name === widgetName || def.inputName === widgetName;
    const innerWidgetDef = getWidgetDefinitions(nodeTypes, innerNode).find(matchesWidgetName);
    if (innerWidgetDef) {
      proxy.innerWidgetIndex = innerWidgetDef.widgetIndex;
      proxy.innerWidgetName = innerWidgetDef.inputName ?? innerWidgetDef.name;
      widgets.push({
        ...innerWidgetDef,
        name: displayName,
        widgetIndex: PROXY_INDEX_OFFSET + proxyIndex,
        options: {
          ...(innerWidgetDef.options as Record<string, unknown> ?? {}),
          __proxy: proxy,
        },
        inputIndex: -1,
      });
      return;
    }

    // Try COMBO
    const innerInputWidgetDef = getInputWidgetDefinitions(nodeTypes, innerNode).find(matchesWidgetName);
    if (innerInputWidgetDef) {
      proxy.innerWidgetIndex = innerInputWidgetDef.widgetIndex;
      proxy.innerWidgetName = innerInputWidgetDef.inputName ?? innerInputWidgetDef.name;
      // Proxy widgets are shown under "Node: widget" labels, so carry the model
      // picker kind detected from the real inner widget name (e.g. lora_name).
      const modelKind = modelWidgetKind(widgetName);
      inputWidgets.push({
        ...innerInputWidgetDef,
        name: displayName,
        widgetIndex: PROXY_INDEX_OFFSET + proxyIndex,
        options: {
          ...(innerInputWidgetDef.options as Record<string, unknown> ?? {}),
          __proxy: proxy,
          ...(modelKind ? { __modelKind: modelKind } : {}),
        },
        inputIndex: -1,
      });
      return;
    }

    // Some seed helper nodes (for example EasySeed) expose seed only as an INT
    // output and store control_after_generate in widgets_values[seedIndex + 1],
    // so object_info has no COMBO input definition for the control. If the
    // workflow explicitly proxies that control, synthesize the missing combo so
    // placeholder cards read/write the actual inner node value.
    if (widgetName === 'control_after_generate') {
      const seedWidgetDef = getWidgetDefinitions(nodeTypes, innerNode).find(
        (def) => def.name === 'seed' || def.name === 'noise_seed',
      );
      if (!seedWidgetDef) return;

      const controlWidgetIndex = seedWidgetDef.widgetIndex + 1;
      const widgetValues = Array.isArray(innerNode.widgets_values)
        ? innerNode.widgets_values
        : [];
      const controlValue = widgetValues[controlWidgetIndex];
      if (typeof controlValue !== 'string') return;

      proxy.innerWidgetIndex = controlWidgetIndex;
      proxy.innerWidgetName = 'control_after_generate';
      inputWidgets.push({
        name: displayName,
        type: 'COMBO',
        value: controlValue,
        widgetIndex: PROXY_INDEX_OFFSET + proxyIndex,
        connected: false,
        inputIndex: -1,
        options: {
          options: SEED_CONTROL_MODES.includes(controlValue)
            ? SEED_CONTROL_MODES
            : [...SEED_CONTROL_MODES, controlValue],
          __proxy: proxy,
        },
      });
    }
  });

  return { widgets, inputWidgets };
}

/** Resolve non-COMBO proxy widget definitions for a subgraph placeholder node. */
export function resolveSubgraphProxyWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null
): ReturnType<typeof getWidgetDefinitions> {
  return resolveAllSubgraphProxyWidgetDefs(placeholderNode, canonical, nodeTypes).widgets;
}

/** Resolve COMBO proxy widget definitions for a subgraph placeholder node. */
export function resolveSubgraphProxyInputWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null
): ReturnType<typeof getInputWidgetDefinitions> {
  return resolveAllSubgraphProxyWidgetDefs(placeholderNode, canonical, nodeTypes).inputWidgets;
}

/**
 * Resolve promoted widget definitions for a subgraph placeholder node that
 * are exposed ONLY through the subgraph definition's own boundary `inputs[]`
 * list — i.e. neither given a placeholder-level socket entry with
 * `input.widget` set (the `resolveAllSubgraphPlaceholderWidgetDefs` slot
 * mechanism) nor listed in `properties.proxyWidgets` (the
 * `resolveAllSubgraphProxyWidgetDefs` mechanism).
 *
 * A subgraph template author can promote a widget to the boundary without
 * exposing it as a connectable socket on the placeholder card at all — the
 * value still lives in `placeholderNode.widgets_values[]`, positionally
 * aligned with the subgraph definition's widget-typed boundary inputs, but
 * the placeholder's own `inputs[]` array has no entry for it whatsoever. The
 * two existing mechanisms only look at `placeholderNode.inputs[]` and
 * `properties.proxyWidgets`, so they never see these — leaving widgets like a
 * promoted seed completely unreachable (findSeedWidgetIndex returns null,
 * and the whole seed control section silently disappears from the UI).
 *
 * Reads and writes both work off the resolved `widgetIndex` alone (no
 * `__proxy`/`__linkedSource` routing is attached), because these values are
 * genuinely stored directly on the placeholder's own `widgets_values`.
 *
 * Mostly a safety net now: `normalizeSubgraphPlaceholders` gives every loaded
 * placeholder its full boundary slot list, so the slot mechanism above covers
 * these and this returns nothing. It still fires for placeholders assembled
 * in memory that have not been through a load or a persistence pass.
 */
export function resolveAllSubgraphBoundaryWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null
): { widgets: ReturnType<typeof getWidgetDefinitions>; inputWidgets: ReturnType<typeof getInputWidgetDefinitions> } {
  const sg = findSubgraph(canonical, placeholderNode.type);
  if (!sg) return { widgets: [], inputWidgets: [] };

  const boundaryWidgetSlots = getSubgraphBoundaryWidgetSlots(sg, nodeTypes, getSubgraphDefinitionsMap(canonical));
  if (boundaryWidgetSlots.length === 0) return { widgets: [], inputWidgets: [] };

  // Names already resolved via slot promotion — skip those to avoid duplicates.
  const alreadyCovered = new Set<string>();
  for (const inp of placeholderNode.inputs ?? []) {
    if (inp.widget?.name) alreadyCovered.add(inp.widget.name);
  }

  const widgets: ReturnType<typeof getWidgetDefinitions> = [];
  const inputWidgets: ReturnType<typeof getInputWidgetDefinitions> = [];

  // widgetIndex is the boundary input's position among the widget-backed
  // boundary inputs — the same order ComfyUI writes widgets_values in,
  // regardless of which of those also got a placeholder-level socket entry.
  boundaryWidgetSlots.forEach(({ boundarySlot, widgetIndex }) => {
    const boundaryInput = sg.inputs?.[boundarySlot];
    const boundaryName = boundaryInput?.name;
    if (!boundaryInput || !boundaryName || alreadyCovered.has(boundaryName)) return;

    const typeName = String(boundaryInput.type);
    const branchSelector = findInnerWidgetTypeEntry(sg, boundaryName, nodeTypes)?.[1]?.widgetType === 'COMFY_BRANCH_SELECTOR';
    const innerBranch = branchSelector ? resolveInnerWidgetForBoundaryName(sg, boundaryName)?.innerNode : undefined;
    const isCombo = isV3ComboType(typeName) || Boolean(branchSelector);
    const name =
      interpolateInstanceLabel(
        boundaryInput.label || boundaryInput.localized_name || boundaryName,
        getInstanceNumber(placeholderNode),
      ) || boundaryName;
    const value = Array.isArray(placeholderNode.widgets_values)
      ? placeholderNode.widgets_values[widgetIndex]
      : undefined;

    if (isCombo) {
      let options: Record<string, unknown> | unknown[] = [];
      const entry = findInnerWidgetTypeEntry(sg, boundaryName, nodeTypes);
      options = branchSelector && innerBranch ? { options: branchInputNames(innerBranch), widgetType: 'COMFY_BRANCH_SELECTOR' } : getComboEntryOptions(entry) ?? options;
      const modelKind = modelWidgetKind(boundaryName);
      inputWidgets.push({
        name,
        type: 'COMBO',
        value,
        options: modelKind
          ? { ...(Array.isArray(options) ? { options } : options), __modelKind: modelKind }
          : options,
        widgetIndex,
        connected: false,
        inputIndex: -1,
      });
    } else {
      let options: Record<string, unknown> | undefined;
      const entry = findInnerWidgetTypeEntry(sg, boundaryName, nodeTypes);
      if (entry && !isComboType(entry[0])) {
        options = stockNumberWidgetOptions(entry[0], entry[1] as Record<string, unknown> | undefined);
      }
      widgets.push({
        name,
        type: typeName,
        options,
        value,
        widgetIndex,
        connected: false,
        inputIndex: -1,
      });
    }
  });

  return { widgets, inputWidgets };
}

/** Resolve non-COMBO boundary-only widget definitions for a subgraph placeholder node. */
export function resolveSubgraphBoundaryWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null
): ReturnType<typeof getWidgetDefinitions> {
  return resolveAllSubgraphBoundaryWidgetDefs(placeholderNode, canonical, nodeTypes).widgets;
}

/** Resolve COMBO boundary-only widget definitions for a subgraph placeholder node. */
export function resolveSubgraphBoundaryInputWidgetDefs(
  placeholderNode: WorkflowNode,
  canonical: Workflow,
  nodeTypes: NodeTypes | null
): ReturnType<typeof getInputWidgetDefinitions> {
  return resolveAllSubgraphBoundaryWidgetDefs(placeholderNode, canonical, nodeTypes).inputWidgets;
}
