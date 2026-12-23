/* eslint-disable @typescript-eslint/no-explicit-any */
// Per-type node classes, built the way litegraphService.registerNodeDef builds
// them, so `nodeType.prototype` patches made in beforeRegisterNodeDef apply.
//
// The one deliberate difference is where the widget list comes from. Stock
// derives it from the definition; this runtime derives it from the app's own
// slot mapping (getActiveNodeInputDefinitions), so widget N here is always
// the value the rest of the app reads at widgets_values[N]. The two agree for
// every definition the slot tests cover, and where they could not (dynamic
// combos, converted widgets) agreeing with the app is what keeps write-back
// from shifting values into the wrong slot.

import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { defaultValueControlValues, getNodeWidgetIndexMap, valueControlSlotCount } from '@/utils/workflowInputs/widgetSlots';
import { withoutWidgetOrders } from '@/utils/workflowInputs/widgetOrders';
import { isLoraManagerNodeType } from '@/utils/loraManager';
import { stockNumberWidgetOptions } from '@/utils/workflowInputs/numberWidgetOptions';
import { LGraphNode, LiteGraphConstants, nodeConstruction, type NodeHostHooks } from './litegraph';

export interface ExtensionRuntime {
  invokeSync(method: string, ...args: unknown[]): unknown[];
  invokeAsync(method: string, ...args: unknown[]): Promise<unknown[]>;
  customWidgets(): Record<string, (node: LGraphNode, inputName: string, inputData: unknown, app: unknown) => any>;
  app: unknown;
}

let runtimeRef: ExtensionRuntime | null = null;
export function setExtensionRuntime(runtime: ExtensionRuntime) { runtimeRef = runtime; }
/** The runtime, for ComfyWidgets constructors extensions call directly. */
export function extensionRuntimeRef(): ExtensionRuntime {
  if (!runtimeRef) throw new Error('extension runtime not installed');
  return runtimeRef;
}

/** The saved node a constructor is building, so slot mapping can see it. */
let pendingWorkflowNode: WorkflowNode | null = null;
// The node's values as the app reads them (saved order applied), by input name.
let pendingValues: Map<string, unknown> | null = null;
// Build with each widget's default, as stock's constructor does (see instantiate).
let stockDefaults = false;

const VALUE_CONTROL_MODES = ['fixed', 'increment', 'decrement', 'randomize'];

function inputSpec(entry: unknown): [string | unknown[], Record<string, unknown>] {
  const [typeOrOptions, options] = Array.isArray(entry) ? entry : [entry, {}];
  return [typeOrOptions as string | unknown[], (options ?? {}) as Record<string, unknown>];
}

function comboValues(typeOrOptions: string | unknown[], options: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(typeOrOptions)) return typeOrOptions;
  if (String(typeOrOptions).toUpperCase() === 'COMBO') return Array.isArray(options.options) ? options.options : [];
  return null;
}

function defaultFor(typeOrOptions: string | unknown[], options: Record<string, unknown>) {
  if (options.default !== undefined) return options.default;
  const values = comboValues(typeOrOptions, options);
  if (values) return values[0];
  switch (String(typeOrOptions).toUpperCase()) {
    case 'INT': case 'FLOAT': return 0;
    case 'BOOLEAN': return false;
    case 'STRING': return '';
    default: return undefined;
  }
}

/**
 * Inputs the app draws with its own port of the pack's control: LoRA
 * Manager's autocompleting prompt and LoRA text (see widgetDefinitions.ts),
 * which it keeps in step with its own LoRA list.
 */
function appDrawsInput(node: LGraphNode, name: string, types: string) {
  return /AUTOCOMPLETE_TEXT_(PROMPT|LORAS)/i.test(types) || (isLoraManagerNodeType(String((node as any).comfyClass ?? node.type ?? '')) && name === 'text');
}

/** ComfyWidgets' INT/FLOAT/BOOLEAN/STRING/COMBO, as widget objects. */
export function buildSchemaWidget(node: LGraphNode, name: string, typeOrOptions: string | unknown[], options: Record<string, unknown>, value: unknown, runtime: ExtensionRuntime) {
  const type = Array.isArray(typeOrOptions) ? 'COMBO' : String(typeOrOptions);
  const upper = type.toUpperCase();
  const resolved = value === undefined ? defaultFor(typeOrOptions, options) : value;
  // addInputWidget: an input's widgetType (which an extension may set in
  // beforeRegisterNodeDef) picks its widget over its type.
  const widgetType = typeof options.widgetType === 'string' ? options.widgetType : type;
  const custom = runtime.customWidgets()[widgetType];
  if (custom && !['INT', 'FLOAT', 'BOOLEAN', 'STRING', 'COMBO'].includes(widgetType.toUpperCase())) {
    try {
      const made = custom(node, name, [typeOrOptions, options], runtime.app);
      const widget = made?.widget ?? made;
      if (widget) {
        // The pack's own control for this input (a configuration
        // panel): the panel shows it in place of the app's, unless the app
        // has its own port of it.
        if (!appDrawsInput(node, name, `${type} ${widgetType}`)) widget.__packWidget = widgetType;
        return widget;
      }
    } catch (error) {
      console.warn(`[mobile extension host] custom widget ${type} failed`, error);
    }
  }
  const values = comboValues(typeOrOptions, options);
  if (values) return node.addWidget('combo', name, resolved, () => {}, { ...options, values });
  if (upper === 'INT' || upper === 'FLOAT') {
    const stock = stockNumberWidgetOptions(upper, options) as Record<string, unknown>;
    const step = Number(stock.step ?? 1);
    return node.addWidget(options.display === 'slider' ? 'slider' : 'number', name, resolved, () => {}, {
      min: stock.min, max: stock.max, step: step * 10, step2: step,
      precision: upper === 'INT' ? 0 : stock.precision, round: upper === 'INT' ? undefined : stock.round, ...(upper === 'FLOAT' && { float: true }),
    });
  }
  if (upper === 'BOOLEAN') return node.addWidget('toggle', name, resolved, () => {}, { on: options.label_on, off: options.label_off });
  if (upper === 'STRING') {
    if (options.multiline) {
      // ComfyWidgets.STRING multiline: a textarea DOM widget, like stock.
      const textarea = document.createElement('textarea');
      textarea.className = 'comfy-multiline-input';
      textarea.value = String(resolved ?? '');
      textarea.placeholder = String(options.placeholder ?? name);
      const widget = node.addDOMWidget(name, 'customtext', textarea, {
        getValue: () => textarea.value,
        setValue: (v: unknown) => { textarea.value = String(v ?? ''); },
      });
      textarea.addEventListener('input', () => { widget.callback?.(widget.value); node.__host.markDirty(node); });
      widget.options.minNodeSize = [400, 200];
      if (options.dynamicPrompts !== undefined) widget.dynamicPrompts = options.dynamicPrompts;
      return widget;
    }
    return node.addWidget('text', name, resolved, () => {}, {});
  }
  return node.addWidget(type.toLowerCase(), name, resolved, () => {}, { ...options });
}

function buildInputsAndWidgets(node: LGraphNode, def: NodeTypeDefinition, runtime: ExtensionRuntime) {
  const saved = pendingWorkflowNode;
  const required = def.input?.required ?? {};
  const optional = def.input?.optional ?? {};
  // Sockets first (inputs that have no widget), as addInputs' first pass.
  const order = [...(def.input_order?.required ?? Object.keys(required)), ...(def.input_order?.optional ?? Object.keys(optional))];
  // Stock's constructor lays widgets out in schema order whatever order a
  // save holds them in; configure then restores them by position.
  const slotDefs = saved ? withoutWidgetOrders(() => getActiveNodeInputDefinitions(def, saved, null)) : [];
  const widgetNames = new Set(slotDefs.filter((d) => d.widgetIndex !== null).map((d) => d.qualifiedName));
  for (const name of order) {
    const [typeOrOptions, options] = inputSpec(required[name] ?? optional[name]);
    if (!saved && comboValues(typeOrOptions, options)) continue;
    if (widgetNames.has(name) || (!saved && ['INT', 'FLOAT', 'BOOLEAN', 'STRING'].includes(String(typeOrOptions).toUpperCase()) && !options.forceInput)) continue;
    node.inputs.push({ name, type: Array.isArray(typeOrOptions) ? 'COMBO' : String(typeOrOptions), link: null, localized_name: name });
  }
  // Widgets, in slot order, each followed by the value-control widgets stock
  // adds after it (a seed's control_after_generate, a controlled combo's
  // pair), as many as the app's own slot mapping counts. Any slot the mapping
  // still leaves open is filled the same way, so widget N stays slot N.
  const withSlots = slotDefs.filter((d) => d.widgetIndex !== null).sort((a, b) => (a.widgetIndex as number) - (b.widgetIndex as number));
  let cursor = 0;
  let previous: any = null;
  const addControls = (count: number, initial: unknown[]) => {
    for (let fill = 0; fill < count; fill += 1) {
      const filler = fill === 0
        ? node.addWidget('combo', 'control_after_generate', initial[0] ?? 'randomize', () => {}, { values: VALUE_CONTROL_MODES, serialize: false })
        : node.addWidget('text', 'control_filter_list', initial[fill] ?? '', () => {}, {});
      filler.__control = true;
      if (previous) previous.linkedWidgets = [...(previous.linkedWidgets ?? []), filler];
    }
  };
  for (const slot of withSlots) {
    const index = slot.widgetIndex as number;
    if (cursor < index) addControls(index - cursor, [VALUE_CONTROL_MODES[0]]);
    const [typeOrOptions, options] = inputSpec(slot.inputDef);
    const value = stockDefaults ? undefined : pendingValues?.has(slot.qualifiedName) ? pendingValues.get(slot.qualifiedName) : slot.value;
    const widget = buildSchemaWidget(node, slot.qualifiedName, typeOrOptions, options, value, runtime);
    widget.__schema = { inputName: slot.qualifiedName, slot: index };
    (node as any).__schemaSlots = { ...((node as any).__schemaSlots ?? {}), [slot.qualifiedName]: index };
    if (options.tooltip) widget.tooltip = options.tooltip;
    if (!node.inputs.some((i) => i.name === slot.qualifiedName)) node.inputs.push({ name: slot.qualifiedName, type: Array.isArray(typeOrOptions) ? 'COMBO' : String(typeOrOptions), link: null, widget: { name: slot.qualifiedName }, localized_name: slot.qualifiedName });
    previous = widget;
    const controls = saved ? valueControlSlotCount(saved, slot.qualifiedName, typeOrOptions, options, index + 1) : 0;
    if (controls) {
      // addValueControlWidget's starting mode: a declared one, else randomize.
      const declared = options.control_after_generate;
      const initial = String(typeOrOptions).toUpperCase() === 'INT'
        ? [typeof declared === 'string' && VALUE_CONTROL_MODES.includes(declared) ? declared : 'randomize']
        : defaultValueControlValues(typeOrOptions, options);
      addControls(controls, initial);
    }
    cursor = index + 1 + controls;
  }
  def.output?.forEach((type, index) => {
    node.outputs.push({ name: def.output_name?.[index] ?? type, type: Array.isArray(type) ? 'COMBO' : type, links: null, localized_name: def.output_name?.[index] ?? type });
  });
}

export function createNodeClass(type: string, def: NodeTypeDefinition, runtime: ExtensionRuntime): typeof LGraphNode {
  const nodeData = structuredClone(def);
  class ComfyNode extends LGraphNode {
    static title = def.display_name || type;
    static type = type;
    static comfyClass = type;
    static nodeData = nodeData;
    static category = def.category;
    constructor(title?: string) {
      super(title);
      // ComfyNode.nodeData: the definition beforeRegisterNodeDef was handed,
      // with whatever extensions changed in it.
      buildInputsAndWidgets(this, (this.constructor as typeof ComfyNode).nodeData, runtime);
      const [w, h] = this.computeSize();
      this.size = [Math.max(w + (this.widgets.length ? 60 : 0), LiteGraphConstants.NODE_WIDTH), h];
      this.serialize_widgets = true;
      void runtime.invokeAsync('nodeCreated', this);
    }
  }
  Object.defineProperty(ComfyNode, 'name', { value: `ComfyNode_${type.replace(/\W/g, '_')}` });
  (ComfyNode.prototype as any).comfyClass = type;
  return ComfyNode;
}

/**
 * LiteGraph.createNode for a saved node: constructor, then onNodeCreated.
 *
 * Widgets start at the saved values read by schema slot. A pack that adds
 * widgets of its own saves in another order, so those are other widgets'
 * values and its hooks may throw on them; the node is then built as stock
 * builds it, on defaults, and configure restores the save by position.
 */
export function instantiate(cls: typeof LGraphNode, saved: WorkflowNode, workflow: Workflow, hooks: NodeHostHooks): LGraphNode {
  const def = (cls as any).nodeData as NodeTypeDefinition | undefined;
  const build = (defaults: boolean) => {
    pendingWorkflowNode = saved;
    pendingValues = def ? new Map(getActiveNodeInputDefinitions(def, saved, withoutWidgetOrders(() => getNodeWidgetIndexMap(workflow, saved))).map((d) => [d.qualifiedName, d.value])) : null;
    stockDefaults = defaults;
    nodeConstruction.hooks = hooks;
    let node: LGraphNode;
    try {
      node = new cls(saved.title ?? cls.title);
    } finally {
      pendingWorkflowNode = null;
      pendingValues = null;
      stockDefaults = false;
      nodeConstruction.hooks = null;
    }
    node.type = cls.type;
    node.id = saved.id;
    node.mode ||= LiteGraphConstants.ALWAYS;
    node.onNodeCreated?.();
    return node;
  };
  try { return build(false); } catch { return build(true); }
}
