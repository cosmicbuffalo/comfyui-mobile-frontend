import { upperTypeName } from '@/utils/workflowInputs/typeName';
import type { Workflow, WorkflowNode } from '@/api/types';
import { learnedWidgetOrderMap, widgetOrdersSuspended } from './widgetOrders';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function getPrimitiveInlineValue(node: WorkflowNode): unknown {
  const type = String(node.type || '');
  if (!type.startsWith('Primitive') && node.type !== 'PrimitiveNode') {
    return undefined;
  }

  if (Array.isArray(node.widgets_values)) {
    return node.widgets_values[0];
  }

  if (isRecord(node.widgets_values)) {
    const value = node.widgets_values.value;
    return value !== undefined ? value : node.widgets_values[0];
  }

  return undefined;
}

export function getWidgetValue(
  node: WorkflowNode,
  name: string,
  index: number | undefined
): unknown {
  const values = node.widgets_values;
  if (Array.isArray(values)) {
    if (index === undefined || index < 0 || index >= values.length) return undefined;
    return values[index];
  }
  if (isRecord(values)) {
    if (values[name] !== undefined) return values[name];
    if (node.type === 'VHS_VideoCombine' && name === 'save_image' && values.save_output !== undefined) {
      return values.save_output;
    }
  }
  return undefined;
}

export function getWorkflowWidgetIndexMap(
  workflow: Workflow,
  nodeId: number
): Record<string, number> | null {
  const entry = workflow.widget_idx_map?.[String(nodeId)];
  if (entry) {
    return entry;
  }
  const extraMap = workflow.extra?.widget_idx_map as Record<string, Record<string, number>> | undefined;
  return extraMap?.[String(nodeId)] ?? null;
}

export const RGTHREE_SEED_NODE_TYPE = 'Seed (rgthree)';

// Node types that explicitly strip the auto-added control_after_generate widget
// from their seed input. For these, the seed widget itself encodes the mode via
// special values (-1/-2/-3), and any value at widgets_values[seedIndex + 1] is
// unrelated stale data — typically an empty string left over from older saves.
const NODE_TYPES_WITHOUT_SEED_CONTROL: ReadonlySet<string> = new Set([
  RGTHREE_SEED_NODE_TYPE,
  'RandomSeedNoise',
]);

/**
 * True when this node type strips ComfyUI's auto-added control_after_generate
 * widget, so a freshly built node must not reserve a slot for it.
 */
export function nodeTypeStripsSeedControl(nodeType: string): boolean {
  return NODE_TYPES_WITHOUT_SEED_CONTROL.has(nodeType);
}

/**
 * Decide whether to skip past ComfyUI's auto-added control_after_generate slot
 * that conventionally follows an INT seed widget.
 *
 * Most ComfyUI nodes have this widget; some custom nodes (Efficient KSampler
 * family) strip it in their own JS. The resulting saved workflows can be in
 * any of three shapes at the control slot:
 *   - present, string value (stock ComfyUI: 'fixed' / 'randomize' / etc.)
 *   - present, null value (Efficient Nodes leaves the slot but blanks it)
 *   - absent entirely (slot index >= widgets_values.length)
 *
 * Returns true (bump past the slot) when the value at controlSlotIndex is a
 * string, null, or out of bounds (stock still creates the control widget, so
 * a later widget sits after it), except for node types that strip it. Returns false when the slot holds a real
 * widget value (number / boolean / non-null object) — that means
 * control_after_generate wasn't there to begin with and the slot belongs to
 * the next declared widget.
 */

export function skipImplicitSeedControlSlot(
  node: WorkflowNode,
  controlSlotIndex: number,
): boolean {
  if (!Array.isArray(node.widgets_values)) return false;
  if (controlSlotIndex >= node.widgets_values.length) return !nodeTypeStripsSeedControl(node.type);
  const value = node.widgets_values[controlSlotIndex];
  if (value === null) return true;
  if (typeof value === 'string') return true;
  return false;
}

/**
 * Whether an input is followed by a control_after_generate slot. Stock adds the
 * control for an INT that declares `control_after_generate`, or by convention
 * for one named seed/noise_seed that leaves it unset; an explicit `false` means
 * none. The saved value still decides, for the packs that strip it in JS.
 */
export function hasSeedControlSlot(
  node: WorkflowNode,
  name: string,
  typeOrOptions: unknown,
  inputOptions: Record<string, unknown> | undefined,
  controlSlotIndex: number,
): boolean {
  if (upperTypeName(typeOrOptions) !== 'INT') return false;
  const declared = inputOptions?.control_after_generate;
  if (declared === false) return false;
  if (declared === undefined && name !== 'seed' && name !== 'noise_seed') return false;
  return skipImplicitSeedControlSlot(node, controlSlotIndex);
}

const VALUE_CONTROL_MODES = new Set(['fixed', 'increment', 'decrement', 'randomize', 'increment-wrap']);

const isPlainCombo = (typeOrOptions: unknown) =>
  Array.isArray(typeOrOptions) || upperTypeName(typeOrOptions) === 'COMBO';

/**
 * How many value-control slots follow this input in widgets_values: the INT
 * control above, one after a FLOAT (useFloatWidget) and two after a COMBO
 * (useComboWidget's mode plus control_filter_list) that declares
 * control_after_generate.
 */
export function valueControlSlotCount(
  node: WorkflowNode,
  name: string,
  typeOrOptions: unknown,
  inputOptions: Record<string, unknown> | undefined,
  controlSlotIndex: number,
): number {
  if (hasSeedControlSlot(node, name, typeOrOptions, inputOptions, controlSlotIndex)) return 1;
  if (!Array.isArray(node.widgets_values) || !inputOptions?.control_after_generate) return 0;
  if (upperTypeName(typeOrOptions) === 'FLOAT') return 1;
  return isPlainCombo(typeOrOptions) ? 2 : 0;
}

/** The values a FLOAT's or COMBO's value-control widgets start with. */
export function defaultValueControlValues(
  typeOrOptions: unknown,
  inputOptions: Record<string, unknown> | undefined,
): unknown[] {
  const declared = inputOptions?.control_after_generate;
  if (!declared) return [];
  const isFloat = upperTypeName(typeOrOptions) === 'FLOAT';
  if (!isFloat && !isPlainCombo(typeOrOptions)) return [];
  // addValueControlWidgets: a declared string that is not a mode is a name.
  const mode = typeof declared === 'string'
    ? (VALUE_CONTROL_MODES.has(declared) ? declared : 'randomize')
    : (isFloat ? 'fixed' : 'randomize');
  return isFloat ? [mode] : [mode, ''];
}

/**
 * Stock's LOAD_3D widget (extensions/core/load3d.ts getCustomWidgets) adds the
 * "upload 3d model", "upload extra resources" and "clear" buttons ahead of the
 * viewport when the node already has a model_file widget, and saves their
 * values. Core Load3D is the only node that has them: Load3DAdvanced's viewport
 * is retyped to LOAD_3D_ADVANCED, and the 3D previews have no model_file widget.
 */
export const LOAD3D_BUTTON_VALUES: readonly string[] = ['upload3dmodel', 'uploadExtraResources', 'clear'];

export const GOOGLE_TRANSLATE_TYPES: readonly string[] = ['GoogleTranslateTextNode', 'GoogleTranslateCLIPTextEncodeNode'];
export const GOOGLE_TRANSLATE_BUTTON = 'Manual Trasnlate';

/**
 * alekpet's Google Translate nodes splice a "Manual Trasnlate" button widget
 * (saved as its label) between manual_translate and text. A save without it
 * keeps schema order.
 */
function googleTranslateOrder(node: WorkflowNode): Record<string, number> | null {
  if (!GOOGLE_TRANSLATE_TYPES.includes(node.type) || !Array.isArray(node.widgets_values) || node.widgets_values[3] !== GOOGLE_TRANSLATE_BUTTON) return null;
  return { from_translate: 0, to_translate: 1, manual_translate: 2, [GOOGLE_TRANSLATE_BUTTON]: 3, text: 4 };
}

export function getNodePropertyWidgetIndexMap(
  node: WorkflowNode
): Record<string, number> | null {
  // The extension host builds a node as stock does, by schema slot.
  if (widgetOrdersSuspended()) return null;
  // Where desktop saves this node's values (see widgetOrders.ts): the
  // extension host's reading of the node itself comes first. Schema order
  // from the host (it also says so for a node it never built) leaves the
  // save's own evidence below to speak.
  const learned = learnedWidgetOrderMap(node);
  if (learned) return learned;
  // Load3D saved by stock holds its button values between model_file and the
  // viewport. A save without them (older, or a node mobile created) keeps schema order.
  if (node.type === 'Load3D' && Array.isArray(node.widgets_values)) {
    let buttons = 0;
    while (LOAD3D_BUTTON_VALUES.includes(node.widgets_values[1 + buttons] as string)) buttons += 1;
    if (buttons > 0) return { model_file: 0, image: 1 + buttons, width: 2 + buttons, height: 3 + buttons };
  }
  // LoRA Manager saves its widget ids with the node.
  const widgetIds = node.properties?.__lm_widget_ids;
  if (!Array.isArray(widgetIds)) return googleTranslateOrder(node);

  const result: Record<string, number> = {};
  widgetIds.forEach((value, index) => {
    if (typeof value !== 'string' || !value) return;
    if (value.startsWith('__lm_')) return;
    result[value] = index;
  });

  return Object.keys(result).length > 0 ? result : null;
}

export function getNodeWidgetIndexMap(
  workflow: Workflow,
  node: WorkflowNode
): Record<string, number> | null {
  return getWorkflowWidgetIndexMap(workflow, node.id) ?? getNodePropertyWidgetIndexMap(node);
}

export function isWidgetInputType(typeOrOptions: string | unknown[]): boolean {
  if (Array.isArray(typeOrOptions)) {
    // Any array-typed input is a legacy combo/widget option list.
    return true;
  }
  const normalized = upperTypeName(typeOrOptions);
  return normalized === 'INT' ||
    normalized === 'FLOAT' ||
    normalized === 'BOOLEAN' ||
    normalized === 'STRING' ||
    normalized.includes('AUTOCOMPLETE_TEXT_LORAS') ||
    normalized.includes('AUTOCOMPLETE_TEXT_PROMPT');
}

// V3 combo type strings used by ComfyUI's newer API format.
// - COMBO: options in inputDef[1].options (string array)
// - COMFY_DYNAMICCOMBO_V3: options in inputDef[1].options (array of {key, inputs} objects)
// - EASY_COMBO: options in inputDef[1].options (array of {label, value} objects)
// COMFY_AUTOGROW_V3 and COMFY_MATCHTYPE_V3 are socket-only, NOT widget combos.
