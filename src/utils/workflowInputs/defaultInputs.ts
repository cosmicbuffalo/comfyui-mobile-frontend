import { upperTypeName } from '@/utils/workflowInputs/typeName';
import type { NodeTypeDefinition } from '@/api/types';
import { initialSocketType } from '../matchType';
import { DYNAMIC_COMBO_V3, getComboOptions, getDynamicComboSubInputs, isComboType, isMultiSelectCombo, normalizeComboValue, orderedInputNames } from './comboValues';
import { defaultValueControlValues, isWidgetInputType, LOAD3D_BUTTON_VALUES } from './widgetSlots';
import { isDynamicGroup, groupLimits, getDynamicGroupSubInputs } from './dynamicGroups';
import { isAutogrow, autogrowInputs } from './autogrow';

/**
 * Widget types stock creates but never saves into widgets_values
 * (`widget.serialize = false`), each with the value such a widget starts at.
 * They take no widgets_values slot, yet still go into the prompt -- a required
 * one missing from it fails validation.
 */
const UNSAVED_WIDGET_INITIAL_VALUES: Record<string, () => unknown> = {
  // Core ImageCompare's `compare_view` (stock `useImageCompareWidget`). The
  // node ignores the value, but ComfyUI rejects the output without it.
  IMAGECOMPARE: () => ['', ''],
};

/** Stock widgets that hold only editor state: never saved and never sent. */
const EDITOR_ONLY_WIDGET_TYPES = new Set(['CAMERA_INFO_STATE', 'RESOLUTION_PREVIEW']);

/**
 * The 3D nodes' own viewport (Load 3D, the new 3D previews). Stock saves its
 * slot (starting as "") and sends the viewer's camera when queueing; the node
 * accepts the saved value too, so mobile keeps and sends it but draws no
 * control for it. Nodes mobile created before this held it as a plain socket.
 */
const VIEWPORT_WIDGET_TYPES = new Set(['LOAD_3D', 'LOAD_3D_ADVANCED']);

export function isViewportWidgetType(typeOrOptions: string | unknown[]): boolean {
  return typeof typeOrOptions === 'string' && VIEWPORT_WIDGET_TYPES.has(typeOrOptions.toUpperCase());
}

export function isEditorOnlyWidgetType(typeOrOptions: string | unknown[]): boolean {
  return typeof typeOrOptions === 'string' && EDITOR_ONLY_WIDGET_TYPES.has(typeOrOptions.toUpperCase());
}

/** Widget types that take no widgets_values slot. */
export function isUnsavedWidgetType(typeOrOptions: string | unknown[]): boolean {
  return isEditorOnlyWidgetType(typeOrOptions) || (typeof typeOrOptions === 'string'
    && Object.prototype.hasOwnProperty.call(UNSAVED_WIDGET_INITIAL_VALUES, typeOrOptions.toUpperCase()));
}

/**
 * Inputs the prompt never carries: editor-only widgets, CameraAngle's saved
 * `view` (a widgetType override on a STRING), and a DynamicGroup's row count,
 * whose rows go in as their own `name.N.field` inputs.
 */
export function isOmittedFromPrompt(typeOrOptions: string | unknown[], inputOptions?: Record<string, unknown>): boolean {
  return isAutogrow(typeOrOptions) || isDynamicGroup(typeOrOptions) || isEditorOnlyWidgetType(typeOrOptions) || inputOptions?.widgetType === 'CAMERA_ANGLE_VIEW';
}

/** The prompt value of an unsaved widget type; undefined for any other type. */
export function unsavedWidgetInitialValue(typeOrOptions: string | unknown[]): unknown {
  if (typeof typeOrOptions !== 'string') return undefined;
  return UNSAVED_WIDGET_INITIAL_VALUES[typeOrOptions.toUpperCase()]?.();
}

export function isWidgetBackedInput(
  typeOrOptions: string | unknown[],
  inputOptions?: Record<string, unknown>
): boolean {
  if (isAutogrow(typeOrOptions)) return false;
  if (typeOrOptions === 'WEBCAM') return true;
  if (inputOptions?.forceInput === true || inputOptions?.defaultInput === true) return false;
  if (isDynamicGroup(typeOrOptions)) return true;
  if (isViewportWidgetType(typeOrOptions)) return true;
  if (inputOptions?.socketless === true) return true;
  if (typeof inputOptions?.widgetType === 'string' && inputOptions.widgetType) return true;
  if (isComboType(typeOrOptions) || isWidgetInputType(typeOrOptions)) return true;
  return Object.prototype.hasOwnProperty.call(inputOptions ?? {}, 'default') &&
    inputOptions?.default !== null;
}

/**
 * True when an input accepts a link. Current V3 widgets can have a coexisting
 * input socket unless they declare `socketless`; legacy array combos remain
 * widget-only. `forceInput` suppresses only the widget, never the socket.
 */

export function isConnectionSocketInput(
  typeOrOptions: string | unknown[],
  inputOptions?: Record<string, unknown>,
): boolean {
  if (typeOrOptions === 'WEBCAM') return false;
  if (isAutogrow(typeOrOptions)) return false;
  if (inputOptions?.forceInput === true || inputOptions?.defaultInput === true) return true;
  if (isDynamicGroup(typeOrOptions)) return false;
  // Legacy array combos are widget-only. Serializing their entire option list
  // as a comma-joined socket type bloats workflows and cannot participate in
  // meaningful connection compatibility checks.
  if (Array.isArray(typeOrOptions)) return false;
  const widgetBacked = isWidgetBackedInput(typeOrOptions, inputOptions);
  if (widgetBacked) return inputOptions?.socketless !== true;
  return true;
}

/** The value a freshly created widget should start at. */

export function getDefaultWidgetValue(
  typeOrOptions: string | unknown[],
  inputOptions?: Record<string, unknown>
): unknown {
  if (inputOptions?.widgetType === 'COMFY_BRANCH_INPUT_NAMES') return [];
  if (inputOptions?.widgetType === 'COMFY_BRANCH_SELECTOR') return '';
  const declared = inputOptions?.default;
  if (typeOrOptions === 'WEBCAM') return declared ?? '';
  if (isViewportWidgetType(typeOrOptions)) return '';
  if (isDynamicGroup(typeOrOptions)) return groupLimits(inputOptions).min;
  if (inputOptions?.widgetType === 'CAMERA_ANGLE_VIEW') return 'camera';
  if (isComboType(typeOrOptions)) {
    const comboOptions = getComboOptions(typeOrOptions, inputOptions);
    if (isMultiSelectCombo(inputOptions)) {
      if (declared !== undefined) {
        return normalizeComboValue(declared, comboOptions, true);
      }
      return [];
    }
    if (declared !== undefined) {
      // Custom nodes occasionally publish a default that is display-equivalent
      // to an option but differs by an invisible Unicode variation selector.
      // Start the widget with the actual option value so the UI, slot walker,
      // and prompt serializer agree from the moment the node is created.
      return normalizeComboValue(declared, comboOptions);
    }
    return comboOptions[0] ?? '';
  }
  switch (upperTypeName(typeOrOptions)) {
    case 'INT': return declared ?? 0;
    case 'FLOAT': return declared ?? 0.0;
    case 'STRING': return declared ?? '';
    case 'BOOLEAN': return declared ?? false;
    default: return declared;
  }
}

/**
 * The widgets_values a freshly created node of this type should start with, in
 * slot order. Mirrors the slot layout that widgetDefinitions/seedUtils expect —
 * notably a COMFY_DYNAMICCOMBO_V3 is followed immediately by the sub-inputs of
 * its default option, so a new node is not born misaligned.
 */

export function buildDefaultWidgetValues(
  typeDef: {
    name?: string;
    input?: {
      required?: Record<string, [string | unknown[], Record<string, unknown>?]>;
      optional?: Record<string, [string | unknown[], Record<string, unknown>?]>;
    };
    input_order?: { required?: string[]; optional?: string[] };
  },
  options?: { emitSeedControl?: boolean }
): unknown[] {
  // Desktop adds the control_after_generate widget when the schema flag is set
  // OR — when the flag is absent — for any INT named seed/noise_seed, so only
  // an explicit `control_after_generate: false` omits the slot. Node packs that
  // strip the widget on the JS side instead are suppressed via the caller's
  // emitSeedControl option.
  const emitSeedControl = options?.emitSeedControl ?? true;
  const required = typeDef.input?.required ?? {};
  const optional = typeDef.input?.optional ?? {};
  const values: unknown[] = [];
  const order = orderedInputNames(typeDef);
  let hasModelFileWidget = false;

  const emit = (inputDef: [string | unknown[], Record<string, unknown>?], name: string) => {
    const [typeOrOptions, inputOptions] = inputDef;
    if (!isWidgetBackedInput(typeOrOptions, inputOptions)) return;
    if (isUnsavedWidgetType(typeOrOptions)) return;
    // Stock adds Load3D's buttons with the viewport once model_file exists.
    if (typeDef.name === 'Load3D' && isViewportWidgetType(typeOrOptions) && hasModelFileWidget) {
      values.push(...LOAD3D_BUTTON_VALUES);
    }
    if (name === 'model_file') hasModelFileWidget = true;
    const value = getDefaultWidgetValue(typeOrOptions, inputOptions);
    values.push(value);
    if (isDynamicGroup(typeOrOptions)) {
      for (const sub of getDynamicGroupSubInputs(inputOptions, name, Number(value))) emit(sub.inputDef, sub.qualifiedName);
    }
    const seedControl = inputOptions?.control_after_generate;
    if (
      emitSeedControl &&
      upperTypeName(typeOrOptions) === 'INT' &&
      seedControl !== false &&
      (seedControl !== undefined || name === 'seed' || name === 'noise_seed')
    ) {
      values.push(
        typeof seedControl === 'string' && seedControl.length > 0
          ? seedControl
          : 'randomize',
      );
    }
    values.push(...defaultValueControlValues(typeOrOptions, inputOptions));
    if (upperTypeName(typeOrOptions) === DYNAMIC_COMBO_V3) {
      // Stock names a child `parent.child`, so its seed/noise_seed convention never matches one.
      for (const sub of getDynamicComboSubInputs(typeOrOptions, inputOptions, value, name)) {
        emit(sub.inputDef, sub.qualifiedName);
      }
    }
  };

  for (const name of order) {
    const inputDef = required[name] ?? optional[name];
    if (inputDef) emit(inputDef, name);
  }
  return values;
}

export interface ConnectionInputDefinition {
  name: string;
  type: string;
  widget?: { name: string };
}

function collectDefaultConnectionInputs(
  qualifiedName: string,
  inputDef: [string | unknown[], Record<string, unknown>?],
  result: ConnectionInputDefinition[],
  selectedOverride?: unknown,
): void {
  const [typeOrOptions, inputOptions] = inputDef;
  const widgetBacked = isWidgetBackedInput(typeOrOptions, inputOptions);
  if (isAutogrow(typeOrOptions)) {
    result.push({ name: qualifiedName, type: 'COMFY_AUTOGROW_V3' });
    for (const child of autogrowInputs(inputOptions, qualifiedName)) {
      collectDefaultConnectionInputs(child.qualifiedName, child.inputDef, result);
    }
    return;
  }
  if (isDynamicGroup(typeOrOptions)) {
    for (const sub of getDynamicGroupSubInputs(inputOptions, qualifiedName, groupLimits(inputOptions).min)) {
      collectDefaultConnectionInputs(sub.qualifiedName, sub.inputDef, result);
    }
    return;
  }
  if (isConnectionSocketInput(typeOrOptions, inputOptions)) {
    result.push({
      name: qualifiedName,
      type: initialSocketType(inputDef),
      ...(widgetBacked ? { widget: { name: qualifiedName } } : {}),
    });
  }
  if (upperTypeName(typeOrOptions) !== DYNAMIC_COMBO_V3) return;
  const selected = selectedOverride ?? getDefaultWidgetValue(typeOrOptions, inputOptions);
  for (const sub of getDynamicComboSubInputs(
    typeOrOptions,
    inputOptions,
    selected,
    qualifiedName,
  )) {
    collectDefaultConnectionInputs(
      sub.qualifiedName,
      sub.inputDef,
      result,
    );
  }
}

/** Connection sockets a freshly-created node needs, including active dynamic children. */

export function buildDefaultConnectionInputs(
  typeDef: NodeTypeDefinition,
): ConnectionInputDefinition[] {
  const required = typeDef.input?.required ?? {};
  const optional = typeDef.input?.optional ?? {};
  const order = orderedInputNames(typeDef);
  const result: ConnectionInputDefinition[] = [];
  for (const name of order) {
    const inputDef = required[name] ?? optional[name];
    if (inputDef) collectDefaultConnectionInputs(name, inputDef, result);
  }
  return result;
}

/** Sockets contributed by one DynamicCombo selection, fully qualified. */

export function getDynamicComboConnectionInputs(
  inputName: string,
  inputDef: [string | unknown[], Record<string, unknown>?],
  selectedValue: unknown,
): ConnectionInputDefinition[] {
  const [typeOrOptions, inputOptions] = inputDef;
  const result: ConnectionInputDefinition[] = [];
  for (const sub of getDynamicComboSubInputs(
    typeOrOptions,
    inputOptions,
    selectedValue,
    inputName,
  )) {
    collectDefaultConnectionInputs(
      sub.qualifiedName,
      sub.inputDef,
      result,
    );
  }
  return result;
}

/**
 * The canonical test for "does this input occupy a widgets_values slot on THIS
 * node". Every walk over a node's widget slots must use it, or the walks drift
 * and a write lands on a different widget than the one on screen.
 */
