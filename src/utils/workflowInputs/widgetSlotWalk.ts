/**
 * The widgets a node of a schema has, in the order stock saves them, under the
 * names stock gives them. The caller supplies each value, which also picks a
 * DynamicCombo's branch and a DynamicGroup's row count.
 */
import type { NodeTypeDefinition, WorkflowNode } from '@/api/types';
import { upperTypeName } from './typeName';
import { DYNAMIC_COMBO_V3, getDynamicComboSubInputs, orderedInputNames } from './comboValues';
import { getDefaultWidgetValue, isViewportWidgetType } from './defaultInputs';
import { occupiesWidgetSlot } from './dynamicComboRebuild';
import { getDynamicGroupSubInputs, groupLimits, groupRowCount, isDynamicGroup } from './dynamicGroups';
import { autogrowInputs, isAutogrow } from './autogrow';
import { defaultValueControlValues, LOAD3D_BUTTON_VALUES, nodeTypeStripsSeedControl } from './widgetSlots';

type InputDef = [string | unknown[], Record<string, unknown>?];

export interface WidgetSlot {
  name: string;
  /** Schema type of an input's own widget; unset for the ones stock adds. */
  type?: string | unknown[];
  options?: Record<string, unknown>;
  /** The value stock creates the widget with. */
  fallback: unknown;
  /** `extra` is one the frontend adds beside the schema, which a saved node may or may not have. */
  kind: 'input' | 'seedControl' | 'control' | 'extra' | 'button';
  /**
   * On a control a DynamicCombo rebuilt: the name of the one stock 1.61.21
   * strands in its place, which holds the setting under the bare name there.
   * Stock 1.63.0 removes that widget, so the two hold one value.
   */
  replaces?: string;
  value: unknown;
}

/**
 * null leaves an optional slot (a seed control, a frontend-added widget) out. An
 * `extra` the node does not have must get null: CustomCombo's options are asked
 * for until one does.
 */
type Take = (slot: Omit<WidgetSlot, 'value'>, index: number) => { value: unknown } | null;

const LOAD3D_BUTTON_NAMES = ['upload 3d model', 'upload extra resources', 'clear'];
const UPLOAD_FLAGS = ['image_upload', 'video_upload', 'animated_image_upload', 'audio_upload'];
const BOUNDING_BOX_PARTS = ['x', 'y', 'width', 'height'];
/** Core nodes the 3D extension gives an `image` widget. */
const VIEWPORT_IMAGE_TYPES = ['SaveGLB', 'Preview3D'];
const VALUE_CONTROL_MODES = ['fixed', 'increment', 'decrement', 'randomize', 'increment-wrap'];

/** A spec string that is not a mode renames the control (valueControlWidgets.ts). */
function controlName(defaultName: string, options: Record<string, unknown> | undefined) {
  const spec = options?.[defaultName];
  if (typeof spec === 'string' && spec.trim() && !(defaultName === 'control_after_generate' && VALUE_CONTROL_MODES.includes(spec))) return spec;
  return options?.control_prefix ? `${String(options.control_prefix)} ${defaultName}` : defaultName;
}

/** INT controls by schema or seed-name convention; FLOAT and COMBO only when declared. */
function controlsFor(name: string, type: string | unknown[], options: Record<string, unknown> | undefined) {
  const declared = options?.control_after_generate;
  if (upperTypeName(type) === 'INT') {
    if (!(declared ?? (name === 'seed' || name === 'noise_seed'))) return [];
    return [{ name: controlName('control_after_generate', options), fallback: typeof declared === 'string' && VALUE_CONTROL_MODES.includes(declared) ? declared : 'randomize', kind: 'seedControl' as const }];
  }
  return defaultValueControlValues(type, options).map((fallback, index) => ({
    name: controlName(index ? 'control_filter_list' : 'control_after_generate', options),
    fallback,
    kind: 'control' as const,
  }));
}

export function walkWidgetSlots(typeDef: NodeTypeDefinition, file: WorkflowNode, take: Take): WidgetSlot[] {
  // A node straight from a file may have no inputs array yet.
  const node = file.inputs ? file : { ...file, inputs: [] };
  const required = typeDef.input?.required ?? {};
  const optional = typeDef.input?.optional ?? {};
  const order = orderedInputNames(typeDef);
  const slots: WidgetSlot[] = [];
  const used = new Set<string>();

  // Removing a DynamicCombo's children leaves their controls behind, so the
  // default branch built with the node strands one control for each it has.
  const stranded: { base: string; child: string; combo: string; name?: string; replaced?: boolean }[] = [];
  const strand = (qualified: string, def: InputDef, combo = qualified) => {
    const [type, options] = def;
    if (upperTypeName(type) !== DYNAMIC_COMBO_V3) return;
    for (const sub of getDynamicComboSubInputs(type, options, getDefaultWidgetValue(type, options), qualified)) {
      stranded.push(...controlsFor(sub.qualifiedName, ...sub.inputDef).map((control) => ({ base: control.name, child: sub.qualifiedName, combo })));
      strand(sub.qualifiedName, sub.inputDef, combo);
    }
  };
  for (const name of order) {
    const def = required[name] ?? optional[name];
    if (def) strand(name, def);
  }

  // Stock renames a repeated widget name to `name#1`, `name#2`. A combo's
  // children are rebuilt on restore, after every other widget, so they come last.
  const outsideCombos = new Map<string, number>();
  for (const name of order) {
    const def = required[name] ?? optional[name];
    if (!def || !occupiesWidgetSlot(node, name, def[0], def[1])) continue;
    for (const control of controlsFor(name, def[0], def[1])) outsideCombos.set(control.name, (outsideCombos.get(control.name) ?? 0) + 1);
  }
  // Stranded controls take the names after the outer ones.
  for (const entry of stranded) {
    const index = outsideCombos.get(entry.base) ?? 0;
    outsideCombos.set(entry.base, index + 1);
    entry.name = index ? `${entry.base}#${index}` : entry.base;
  }
  // One each: the same child's control, else another of the same combo.
  const replacedBy = (base: string, child: string) => {
    const open = stranded.filter((entry) => !entry.replaced && entry.base === base && child.startsWith(`${entry.combo}.`));
    const match = open.find((entry) => entry.child === child) ?? open[0];
    if (match) match.replaced = true;
    return match?.name;
  };
  const outsideSeen = new Map<string, number>();
  const insideSeen = new Map<string, number>();
  const uniqueControlName = (base: string, inCombo: boolean) => {
    const seen = inCombo ? insideSeen : outsideSeen;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const index = inCombo ? (outsideCombos.get(base) ?? 0) + count : count;
    return index ? `${base}#${index}` : base;
  };

  const emit = (slot: Omit<WidgetSlot, 'value'>) => {
    const taken = take(slot, slots.length);
    if (!taken) return undefined;
    slots.push({ ...slot, value: taken.value });
    used.add(slot.name);
    return taken;
  };

  const visit = (qualified: string, name: string, def: InputDef, inCombo: boolean, row: boolean) => {
    const [type, options] = def;
    if (isAutogrow(type)) {
      for (const child of autogrowInputs(options, qualified, node)) visit(child.qualifiedName, child.name, child.inputDef, inCombo, row);
      return;
    }
    if (!occupiesWidgetSlot(node, qualified, type, options)) return;
    // Stock adds Load3D's buttons with the viewport once model_file exists.
    if (typeDef.name === 'Load3D' && isViewportWidgetType(type) && used.has('model_file')) {
      LOAD3D_BUTTON_NAMES.forEach((button, index) => emit({ name: button, fallback: LOAD3D_BUTTON_VALUES[index], kind: 'button' }));
    }
    const fallback = getDefaultWidgetValue(type, options);
    const taken = emit({ name: qualified, type, options, fallback, kind: 'input' });
    if (!taken) return;
    if (isDynamicGroup(type)) {
      const rows = Math.min(groupRowCount(taken.value, options), Math.max(groupLimits(options).max, Array.isArray(node.widgets_values) ? node.widgets_values.length : 0));
      for (const sub of getDynamicGroupSubInputs(options, qualified, rows)) visit(sub.qualifiedName, sub.name, sub.inputDef, inCombo, true);
      return;
    }
    if (upperTypeName(type) === 'BOUNDING_BOX') {
      const box = (taken.value ?? fallback) as Record<string, unknown> | undefined;
      for (const part of BOUNDING_BOX_PARTS) emit({ name: part, fallback: box?.[part] ?? 0, kind: 'extra' });
    }
    let auxiliary = 0;
    // A `parent.child` name never matches the seed convention.
    for (const control of controlsFor(inCombo || row ? qualified : name, type, options)) {
      if (control.kind === 'seedControl' && nodeTypeStripsSeedControl(node.type)) {
        // The pack removed it; only a saved map that names it says otherwise.
        const probe = take({ ...control, fallback: undefined }, slots.length);
        if (!probe || probe.value === undefined) continue;
      }
      emit(row
        ? { ...control, name: `${qualified}.${auxiliary++}` }
        : { ...control, name: uniqueControlName(control.name, inCombo), ...(inCombo ? { replaces: replacedBy(control.name, qualified) } : {}) });
    }
    for (const sub of getDynamicComboSubInputs(type, options, taken.value ?? fallback, qualified)) {
      visit(sub.qualifiedName, sub.name, sub.inputDef, inCombo || upperTypeName(type) === DYNAMIC_COMBO_V3, row);
    }
  };

  for (const name of order) {
    const def = required[name] ?? optional[name];
    if (def) visit(name, name, def, false, false);
  }
  if (order.some((name) => UPLOAD_FLAGS.some((flag) => (required[name] ?? optional[name])?.[1]?.[flag]))) {
    emit({ name: 'upload', fallback: 'image', kind: 'extra' });
  }
  if (VIEWPORT_IMAGE_TYPES.includes(node.type) && !used.has('image')) emit({ name: 'image', fallback: '', kind: 'extra' });
  // customWidgets.ts: an index, then a text widget per option.
  if (node.type === 'CustomCombo') {
    emit({ name: 'index', fallback: 0, kind: 'extra' });
    for (let option = 1; emit({ name: `option${option}`, fallback: '', kind: 'extra' }); option += 1);
  }
  for (const entry of stranded) emit({ name: entry.name!, fallback: 'randomize', kind: 'extra' });
  return slots;
}
