/* eslint-disable @typescript-eslint/no-explicit-any */
// LiteGraph-shaped primitives for running desktop extension code that was
// written against the stock frontend. Only the surface extensions actually use
// is provided; anything else reads as undefined, and the first read of each
// missing member is logged to the browser console (./tracking.ts). Nothing
// about it leaves the browser.
//
// Semantics follow the stock frontend's LGraphNode / LGraph / domWidget.ts.
// Values live on these objects while extension code runs; the host
// (../host/nodeHost.ts) diffs them back into the workflow store.

import { isDrawing, requestNodeRedraw } from './redraw';
import { tracked } from './tracking';

export const LiteGraphConstants = {
  VERSION: 0.4,
  NODE_TITLE_HEIGHT: 30,
  NODE_TITLE_TEXT_Y: 20,
  NODE_SLOT_HEIGHT: 20,
  NODE_WIDGET_HEIGHT: 20,
  NODE_WIDTH: 140,
  NODE_MIN_WIDTH: 50,
  NODE_COLLAPSED_RADIUS: 10,
  NODE_COLLAPSED_WIDTH: 80,
  NODE_TITLE_COLOR: '#999',
  NODE_SELECTED_TITLE_COLOR: '#FFF',
  NODE_TEXT_SIZE: 14,
  NODE_TEXT_COLOR: '#AAA',
  NODE_TEXT_HIGHLIGHT_COLOR: '#EEE',
  NODE_SUBTEXT_SIZE: 12,
  NODE_DEFAULT_SHAPE: 2,
  NODE_FONT: 'Inter',
  NODE_DEFAULT_BYPASS_COLOR: '#FF00FF',
  NODE_DEFAULT_COLOR: '#333',
  NODE_DEFAULT_BGCOLOR: '#353535',
  NODE_DEFAULT_BOXCOLOR: '#666',
  NODE_BOX_OUTLINE_COLOR: '#FFF',
  NODE_ERROR_COLOUR: '#E00',
  DEFAULT_SHADOW_COLOR: 'rgba(0,0,0,0.5)',
  DEFAULT_GROUP_FONT: 24,
  WIDGET_BGCOLOR: '#222',
  WIDGET_OUTLINE_COLOR: '#666',
  WIDGET_ADVANCED_OUTLINE_COLOR: 'rgba(56, 139, 253, 0.8)',
  WIDGET_TEXT_COLOR: '#DDD',
  WIDGET_SECONDARY_TEXT_COLOR: '#999',
  WIDGET_DISABLED_TEXT_COLOR: '#666',
  LINK_COLOR: '#9A9',
  EVENT_LINK_COLOR: '#A86',
  CONNECTING_LINK_COLOR: '#AFA',
  ROUND_RADIUS: 8,
  BOX_SHAPE: 1,
  ROUND_SHAPE: 2,
  CIRCLE_SHAPE: 3,
  CARD_SHAPE: 4,
  ARROW_SHAPE: 5,
  GRID_SHAPE: 6,
  INPUT: 1,
  OUTPUT: 2,
  EVENT: -1,
  ACTION: -1,
  ALWAYS: 0,
  ON_EVENT: 1,
  NEVER: 2,
  ON_TRIGGER: 3,
  UP: 1,
  DOWN: 2,
  LEFT: 3,
  RIGHT: 4,
  CENTER: 5,
  NO_TITLE: 1,
  TRANSPARENT_TITLE: 2,
  AUTOHIDE_TITLE: 3,
  VERTICAL_LAYOUT: 'vertical',
  STRAIGHT_LINK: 0,
  LINEAR_LINK: 1,
  SPLINE_LINK: 2,
  alwaysSnapToGrid: false,
  snaps_for_comfy: true,
  middle_click_slot_add_default_node: false,
  release_link_on_empty_shows_menu: false,
  pointerevents_method: 'pointer',
  vueNodesMode: false,
  dialog_close_on_mouse_leave: false,
  dialog_close_on_mouse_leave_delay: 500,
  use_uuids: false,
  catch_exceptions: true,
  throw_errors: true,
};

export const NODE_COLORS: Record<string, { color: string; bgcolor: string; groupcolor: string }> = {
  red: { color: '#322', bgcolor: '#533', groupcolor: '#A88' },
  brown: { color: '#332922', bgcolor: '#593930', groupcolor: '#b06634' },
  green: { color: '#232', bgcolor: '#353', groupcolor: '#8A8' },
  blue: { color: '#223', bgcolor: '#335', groupcolor: '#88A' },
  pale_blue: { color: '#2a363b', bgcolor: '#3f5159', groupcolor: '#3f789e' },
  cyan: { color: '#233', bgcolor: '#355', groupcolor: '#8AA' },
  purple: { color: '#323', bgcolor: '#535', groupcolor: '#a1309b' },
  yellow: { color: '#432', bgcolor: '#653', groupcolor: '#b58b2a' },
  black: { color: '#222', bgcolor: '#000', groupcolor: '#444' },
};

/** What a node needs from whoever is hosting it. */
export interface NodeHostHooks {
  /** Something on the node changed; schedule a write-back. */
  markDirty(node: LGraphNode): void;
  /** A widget was added after the node was built (DOM widgets included). */
  widgetAdded(node: LGraphNode, widget: any): void;
  widgetRemoved(node: LGraphNode, widget: any): void;
  /** A stock feature this frontend cannot perform was used. */
  unsupported(node: LGraphNode | null, feature: string): void;
}

const NOOP_HOOKS: NodeHostHooks = { markDirty() {}, widgetAdded() {}, widgetRemoved() {}, unsupported() {} };

/**
 * The hooks for the node being constructed. Stock fires `nodeCreated` from
 * inside the constructor, so a node must know its host before its subclass
 * constructor runs.
 */
export const nodeConstruction: { hooks: NodeHostHooks | null } = { hooks: null };

let widgetIdCounter = 0;
const nextWidgetId = () => `dh-widget-${++widgetIdCounter}`;


const VALUE = Symbol('domHostWidgetValue');
const ACCESSOR = Symbol('domHostValueAccessor');

/** Gives a widget a `value` accessor so writes reach the host. */
function makeValueAccessor(widget: any, node: LGraphNode) {
  widget[VALUE] = widget.value;
  const get = () => widget[VALUE];
  (get as any)[ACCESSOR] = true;
  Object.defineProperty(widget, 'value', {
    configurable: true,
    enumerable: true,
    get,
    set: (next: unknown) => {
      if (Object.is(widget[VALUE], next)) return;
      widget[VALUE] = next;
      node.__host.markDirty(node);
    },
  });
}

/** domWidget.ts DOMWidgetImpl, minus the canvas positioning. */
export function createDomWidget(node: LGraphNode, name: string, type: string, element: HTMLElement, options: any = {}) {
  const widget: any = {
    id: nextWidgetId(),
    name,
    type,
    element,
    options: { hideOnZoom: true, ...options },
    y: 0,
    computedHeight: undefined,
    width: undefined,
    hidden: false,
    __dom: true,
    get margin() { return this.options.margin ?? 10; },
    // Stock keeps inputEl as a deprecated read/write alias of element.
    get inputEl() { return this.element; },
    set inputEl(value: HTMLElement) { this.element = value; },
    isVisible() { return !this.hidden && !this.computedDisabled && node.isWidgetVisible(this); },
    draw(...args: unknown[]) { this.options.onDraw?.(this, ...args); },
    onRemove() { node.__host.widgetRemoved(node, this); },
    computeLayoutSize() {
      if (this.type === 'hidden') return { minHeight: 0, maxHeight: 0, minWidth: 0 };
      const styles = typeof document === 'undefined' ? null : getComputedStyle(this.element);
      let minHeight = this.options.getMinHeight?.() ?? (styles ? parseInt(styles.getPropertyValue('--comfy-widget-min-height'), 10) : NaN);
      let maxHeight = this.options.getMaxHeight?.() ?? (styles ? parseInt(styles.getPropertyValue('--comfy-widget-max-height'), 10) : NaN);
      let preferredHeight = this.options.getHeight?.() ?? (styles ? parseInt(styles.getPropertyValue('--comfy-widget-height'), 10) : NaN);
      if (typeof preferredHeight === 'string' && preferredHeight.endsWith('%')) preferredHeight = NaN;
      if (Number.isNaN(Number(minHeight)) && !Number.isNaN(Number(preferredHeight))) minHeight = Number(preferredHeight);
      minHeight = Number(minHeight); maxHeight = Number(maxHeight);
      return {
        minHeight: Number.isNaN(minHeight) ? 50 : minHeight,
        maxHeight: Number.isNaN(maxHeight) ? undefined : maxHeight,
        minWidth: 0,
      };
    },
  };
  // domWidget.ts redefines value on the instance to go through the options.
  Object.defineProperty(widget, 'value', {
    configurable: true,
    enumerable: true,
    get() { return widget.options.getValue?.() ?? ''; },
    set(next: unknown) {
      widget.options.setValue?.(next);
      widget.callback?.(widget.value);
      node.__host.markDirty(node);
    },
  });
  return widget;
}

const UNASSIGNED_NODE_ID = -1;
const SUBGRAPH_INPUT_ID = -10;
const SUBGRAPH_OUTPUT_ID = -20;

export class LLink {
  id: number;
  origin_id: number;
  origin_slot: number;
  target_id: number;
  target_slot: number;
  type: string;
  constructor(id: number, type: string, originId: number, originSlot: number, targetId: number, targetSlot: number) {
    this.id = id; this.type = type;
    this.origin_id = originId; this.origin_slot = originSlot;
    this.target_id = targetId; this.target_slot = targetSlot;
  }

  /** LLink.resolve: the nodes and slots at both ends, or a subgraph's boundary slot. */
  resolve(network: LGraph) {
    const inputNode = this.target_id === UNASSIGNED_NODE_ID ? undefined : (network.getNodeById(this.target_id) ?? undefined);
    const input = inputNode?.inputs[this.target_slot];
    const subgraphInput = this.origin_id === SUBGRAPH_INPUT_ID ? network.inputNode?.slots[this.origin_slot] : undefined;
    if (subgraphInput) return { inputNode, input, subgraphInput, link: this };
    const outputNode = this.origin_id === UNASSIGNED_NODE_ID ? undefined : (network.getNodeById(this.origin_id) ?? undefined);
    const output = outputNode?.outputs[this.origin_slot];
    const subgraphOutput = this.target_id === SUBGRAPH_OUTPUT_ID ? network.outputNode?.slots[this.target_slot] : undefined;
    if (subgraphOutput) return { outputNode, output, subgraphInput: undefined, subgraphOutput, link: this };
    return { inputNode, outputNode, input, output, subgraphInput, subgraphOutput, link: this };
  }

  static resolve(linkId: number | null | undefined, network: LGraph) {
    return linkId == null ? undefined : network.getLink(linkId)?.resolve(network);
  }
}

// Keys LGraphNode.configure handles itself, or that are not the node's.
const CONFIGURED_ELSEWHERE = new Set(['id', 'type', 'properties', 'inputs', 'outputs', 'itemKey', 'title', 'pos', 'size', 'flags', 'order', 'mode', 'color', 'bgcolor', 'shape']);

export class LGraphNode {
  static title = 'Node';
  static type = '';
  static comfyClass = '';
  static nodeData: any = null;
  static category = '';

  id: number = -1;
  type = '';
  comfyClass = '';
  title = '';
  pos: number[] = [0, 0];
  size: number[] = [LiteGraphConstants.NODE_WIDTH, 60];
  flags: Record<string, unknown> = {};
  order = 0;
  __mode = 0;
  inputs: any[] = [];
  outputs: any[] = [];
  widgets: any[] = [];
  serialize_widgets = true;
  resizable = true;
  graph: LGraph | null = null;
  color: string | undefined = undefined;
  bgcolor: string | undefined = undefined;
  boxcolor: string | undefined = undefined;
  shape: number | undefined = undefined;
  imgs: unknown[] | undefined = undefined;
  imageIndex: number | null = null;
  widgets_start_y: number | undefined = undefined;
  selected = false;
  has_errors = false;
  // Declared only, as stock has it: a pack may set it on the prototype.
  declare isVirtualNode?: boolean;
  __host: NodeHostHooks = nodeConstruction.hooks ?? NOOP_HOOKS;
  __restoreValues: unknown[] | null = null;
  __properties: Record<string, unknown> = {};

  /** A mode an extension sets (a bypass toggle in its panel) is written back. */
  get mode() { return this.__mode; }
  set mode(value: number) {
    if (value === this.__mode) return;
    this.__mode = value;
    this.__host.markDirty(this);
  }

  constructor(title?: string) {
    const ctor = this.constructor as typeof LGraphNode;
    this.title = title ?? ctor.title;
    this.type = ctor.type;
    this.comfyClass = ctor.comfyClass;
    this.properties = {};
    // Every instance is tracked, so extension reads of stock members this
    // runtime lacks show up in the node's diagnostics.
    return tracked(this, 'node', (key) => this.__host.unsupported(this, `node.${key}`));
  }

  /** Property writes mark the node dirty, like a widget edit. */
  get properties(): Record<string, unknown> { return this.__properties; }
  set properties(next: Record<string, unknown>) {
    const markDirty = () => this.__host.markDirty(this);
    this.__properties = new Proxy({ ...(next ?? {}) }, {
      set(target, key, value) {
        const changed = !Object.is(target[key as string], value);
        target[key as string] = value;
        if (changed) markDirty();
        return true;
      },
      deleteProperty(target, key) {
        if (key in target) { delete target[key as string]; markDirty(); }
        return true;
      },
    });
  }

  get width() { return this.size[0]; }
  get height() { return this.size[1]; }

  // ---- widgets ------------------------------------------------------------

  addWidget(type: string, name: string, value: unknown, callback?: unknown, options?: unknown) {
    let opts: any = options ?? {};
    let cb: any = callback;
    if (cb && typeof cb === 'object') { opts = cb; cb = undefined; }
    if (typeof opts === 'string') opts = { property: opts };
    if (typeof cb === 'string') { opts = { property: cb, ...opts }; cb = undefined; }
    const widget: any = { type: String(type).toLowerCase(), name, value, callback: typeof cb === 'function' ? cb : undefined, options: opts, y: opts.y ?? 0 };
    if (widget.type === 'combo' && !widget.options.values) widget.options.values = [];
    return this.addCustomWidget(widget);
  }

  addCustomWidget(widget: any) {
    widget.id ??= nextWidgetId();
    widget.options ??= {};
    if (!widget.__dom) makeValueAccessor(widget, this);
    this.widgets.push(widget);
    // LGraphNode.addCustomWidget: a widget added while the node is being
    // restored picks up its saved positional value.
    if (this.__restoreValues && widget.serialize !== false) {
      const index = this.widgets.filter((w) => w.serialize !== false).indexOf(widget);
      if (index >= 0 && index < this.__restoreValues.length && this.__restoreValues[index] !== undefined) setWidgetValueQuietly(widget, this.__restoreValues[index]);
    }
    this.__host.widgetAdded(this, widget);
    return widget;
  }

  addDOMWidget(name: string, type: string, element: HTMLElement, options: any = {}) {
    const widget = createDomWidget(this, name, type, element, options);
    this.addCustomWidget(widget);
    return widget;
  }

  removeWidget(widget: any) {
    const index = this.widgets.indexOf(widget);
    if (index < 0) return;
    this.widgets.splice(index, 1);
    widget.onRemove?.();
    this.__host.widgetRemoved(this, widget);
    this.__host.markDirty(this);
  }

  removeWidgetByName(name: string) {
    const widget = this.widgets.find((w) => w.name === name);
    if (widget) this.removeWidget(widget);
  }

  isWidgetVisible(widget: any) {
    return !widget.hidden && !widget.options?.hidden;
  }

  // ---- slots --------------------------------------------------------------

  // Ports of LGraphNode's slot methods. The controller diffs the slots
  // against what it built and writes adds, removals and disconnects back.

  addInput(name: string, type: string, extra: Record<string, unknown> = {}) {
    const input = Object.assign({ name, type: type || 0, link: null }, extra);
    this.inputs ||= [];
    this.inputs.push(input);
    this.expandToFitContent();
    this.onInputAdded?.(input);
    this.setDirtyCanvas(true, true);
    return input;
  }

  addOutput(name: string, type: string, extra: Record<string, unknown> = {}) {
    const output = Object.assign({ name, type, links: null }, extra);
    this.outputs ||= [];
    this.outputs.push(output);
    this.onOutputAdded?.(output);
    this.expandToFitContent();
    this.setDirtyCanvas(true, true);
    return output;
  }

  addInputs(list: Array<[string, string, Record<string, unknown>?]>) { for (const [name, type, extra] of list) this.addInput(name, type, extra); }
  addOutputs(list: Array<[string, string, Record<string, unknown>?]>) { for (const [name, type, extra] of list) this.addOutput(name, type, extra); }

  removeInput(slot: number) {
    if (this.graph) this.disconnectInput(slot);
    const info = this.inputs.splice(slot, 1);
    for (let i = slot; i < this.inputs.length; ++i) {
      const link = this.inputs[i]?.link != null ? this.graph?.getLink(this.inputs[i].link) : null;
      if (link) link.target_slot--;
    }
    this.onInputRemoved?.(slot, info[0]);
    this.setDirtyCanvas(true, true);
  }

  removeOutput(slot: number) {
    if (this.graph) this.disconnectOutput(slot);
    this.outputs.splice(slot, 1);
    for (let i = slot; i < this.outputs.length; ++i) {
      for (const id of this.outputs[i]?.links ?? []) {
        const link = this.graph?.getLink(id);
        if (link) link.origin_slot--;
      }
    }
    this.onOutputRemoved?.(slot);
    this.setDirtyCanvas(true, true);
  }

  disconnectInput(slot: number | string) {
    if (typeof slot === 'string') slot = this.findInputSlot(slot);
    const input = this.inputs?.[slot];
    if (!input) return false;
    const id = input.link;
    if (id != null) {
      input.link = null;
      const link = this.graph?.getLink(id);
      if (link) {
        const origin = this.graph!.getNodeById(link.origin_id);
        const output = origin?.outputs?.[link.origin_slot];
        if (!output?.links?.length) return false;
        const at = output.links.indexOf(id);
        if (at >= 0) output.links.splice(at, 1);
        this.graph!.removeLink(id);
        this.onConnectionsChange?.(LiteGraphConstants.INPUT, slot, false, link, input);
        origin!.onConnectionsChange?.(LiteGraphConstants.OUTPUT, link.origin_slot, false, link, output);
        origin!.setDirtyCanvas(false, true);
      }
    }
    this.setDirtyCanvas(false, true);
    return true;
  }

  disconnectOutput(slot: number | string, targetNode?: LGraphNode | number) {
    if (typeof slot === 'string') slot = this.findOutputSlot(slot);
    const output = this.outputs?.[slot];
    if (!output?.links?.length) return false;
    const graph = this.graph;
    if (!graph) return false;
    const target = targetNode == null ? null : typeof targetNode === 'number' ? graph.getNodeById(targetNode) : targetNode;
    for (const id of [...output.links]) {
      const link = graph.getLink(id);
      if (!link || (target && link.target_id !== target.id)) continue;
      output.links.splice(output.links.indexOf(id), 1);
      const node = graph.getNodeById(link.target_id);
      const input = node?.inputs?.[link.target_slot];
      if (input) input.link = null;
      graph.removeLink(id);
      node?.onConnectionsChange?.(LiteGraphConstants.INPUT, link.target_slot, false, link, input);
      node?.setDirtyCanvas(false, true);
      this.onConnectionsChange?.(LiteGraphConstants.OUTPUT, slot, false, link, output);
      if (target) break;
    }
    if (!target) output.links = null;
    this.setDirtyCanvas(false, true);
    return true;
  }

  findInputSlot(name: string) { return this.inputs.findIndex((i) => i.name === name); }
  findOutputSlot(name: string) { return this.outputs.findIndex((o) => o.name === name); }
  getInputInfo(slot: number) { return this.inputs[slot] ?? null; }
  getOutputInfo(slot: number) { return this.outputs[slot] ?? null; }

  getInputLink(slot: number) {
    const id = this.inputs[slot]?.link;
    return id == null ? null : this.graph?.getLink(id) ?? null;
  }

  getInputNode(slot: number) {
    const link = this.getInputLink(slot);
    return link ? this.graph?.getNodeById(link.origin_id) ?? null : null;
  }

  getOutputNodes(slot: number) {
    const links: number[] = this.outputs[slot]?.links ?? [];
    return links.map((id) => this.graph?.getLink(id)).filter(Boolean).map((l: any) => this.graph?.getNodeById(l.target_id)).filter(Boolean);
  }

  isInputConnected(slot: number) { return this.inputs[slot]?.link != null; }
  isOutputConnected(slot: number) { return (this.outputs[slot]?.links?.length ?? 0) > 0; }

  connect() { this.__host.unsupported(this, 'node.connect'); return null; }

  // ---- size / drawing -----------------------------------------------------

  /** Stock: only a subgraph's node is one. */
  isSubgraphNode() { return false; }

  /** [x, y, width, height] of the node with its title bar, as the canvas lays it out. */
  get boundingRect() {
    const title = LiteGraphConstants.NODE_TITLE_HEIGHT;
    return [this.pos[0], this.pos[1] - title, this.size[0], this.size[1] + title];
  }

  computeSize(out?: number[]): number[] {
    const slotRows = Math.max(this.inputs.filter((i) => !i.widget).length, this.outputs.length, 1);
    let height = slotRows * LiteGraphConstants.NODE_SLOT_HEIGHT;
    let width = LiteGraphConstants.NODE_WIDTH;
    let widgetsHeight = 0;
    for (const widget of this.widgets) {
      if (!this.isWidgetVisible(widget)) continue;
      let h: number;
      if (widget.computeSize) {
        const size = widget.computeSize(width);
        h = size[1];
        if (size[0] > width && Number.isFinite(size[0])) width = size[0];
      } else if (widget.computeLayoutSize) {
        h = widget.computeLayoutSize(this).minHeight;
      } else h = LiteGraphConstants.NODE_WIDGET_HEIGHT;
      widgetsHeight += h + 4;
    }
    if (this.widgets.length) height += widgetsHeight + 8;
    const result = out ?? [0, 0];
    result[0] = width; result[1] = height;
    return result;
  }

  setSize(size: number[]) {
    this.size = [size[0], size[1]];
    this.onResize?.(this.size);
  }

  // Stock takes (foreground, background). A value change it announces is
  // written back; a draw hook asking for its next frame is not one.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  setDirtyCanvas(..._args: unknown[]) {
    if (!isDrawing()) this.__host.markDirty(this);
    requestNodeRedraw(this);
  }
  setDirty() { this.__host.markDirty(this); }
  expandToFitContent() {}
  getTitle() { return this.title || (this.constructor as typeof LGraphNode).title; }
  /** LGraphNode.changeMode: ALWAYS, ON_EVENT, NEVER and ON_TRIGGER only (bypass is set on `mode`). */
  changeMode(mode: number) {
    if (![0, 1, 2, 3].includes(mode)) return false;
    // ON_TRIGGER also adds event slots, which ComfyUI never executes.
    if (mode === 3) this.__host.unsupported(this, 'node.changeMode(ON_TRIGGER) slots');
    this.mode = mode;
    return true;
  }
  collapse() { this.__host.unsupported(this, 'node.collapse'); }
  setProperty(name: string, value: unknown) {
    const previous = this.properties[name];
    this.properties[name] = value;
    for (const widget of this.widgets) if (widget.options?.property === name) widget.value = value;
    this.onPropertyChanged?.(name, value, previous);
  }
  addProperty(name: string, defaultValue: unknown) {
    if (!(name in this.properties)) this.properties[name] = defaultValue;
  }
  // Canvas hit tests. Nothing is drawn here, so nothing is under any point;
  // extensions call these from canvas pointer handlers, which never fire.
  getInputOnPos() { return undefined; }
  getOutputOnPos() { return undefined; }
  getWidgetOnPos() { return undefined; }
  getSlotInPosition() { return null; }
  getSlotOnPos() { return undefined; }
  getInputPos(slot: number) { return this.getConnectionPos(true, slot); }
  getOutputPos(slot: number) { return this.getConnectionPos(false, slot); }
  getConnectionPos(_isInput: boolean, _slot: number, out?: number[]) { const r = out ?? [0, 0]; r[0] = this.pos[0]; r[1] = this.pos[1]; return r; }
  getBounding(out?: number[]) { const r = out ?? [0, 0, 0, 0]; r[0] = this.pos[0]; r[1] = this.pos[1]; r[2] = this.size[0]; r[3] = this.size[1]; return r; }
  trigger() {}
  triggerSlot() { this.__host.unsupported(this, 'node.triggerSlot'); }
  setOutputData() {}
  getInputData() { return undefined; }
  clone() { this.__host.unsupported(this, 'node.clone'); return null; }

  // ---- (de)serialization --------------------------------------------------

  /** LGraphNode.serialize, including the onSerialize hook. */
  serialize(): Record<string, any> {
    const o: Record<string, any> = {
      id: this.id,
      type: this.type,
      pos: [...this.pos],
      size: [...this.size],
      flags: { ...this.flags },
      order: this.order,
      mode: this.mode,
      inputs: this.inputs.map((i) => ({ ...i })),
      outputs: this.outputs.map((o2) => ({ ...o2 })),
      properties: JSON.parse(JSON.stringify(this.properties ?? {})),
    };
    if (this.title && this.title !== (this.constructor as typeof LGraphNode).title) o.title = this.title;
    if (this.color) o.color = this.color;
    if (this.bgcolor) o.bgcolor = this.bgcolor;
    if (this.shape) o.shape = this.shape;
    if (this.serialize_widgets) {
      // Stock writes each value at its widget's index, so an unsaved widget
      // leaves a hole (null once saved) where configure, reading only saved
      // widgets, does not.
      const values: unknown[] = [];
      this.widgets.forEach((w, index) => {
        if (w.serialize === false) return;
        const v = w.value;
        values[index] = v === undefined ? null : v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v;
      });
      o.widgets_values = Array.from(values, (v) => (v === undefined ? null : v));
    }
    this.onSerialize?.(o);
    return o;
  }

  /** LGraphNode.configure: fields, properties, slots, positional widget values, onConfigure. */
  configure(info: Record<string, any>) {
    for (const key of ['title', 'pos', 'size', 'flags', 'order', 'mode', 'color', 'bgcolor', 'shape'] as const) {
      if (info[key] !== undefined) (this as any)[key] = Array.isArray(info[key]) ? [...info[key]] : info[key] && typeof info[key] === 'object' ? { ...info[key] } : info[key];
    }
    // Every other saved key lands on the node too: the rest of stock's
    // canonical fields (widgets_values, boxcolor, ...) and, as extension
    // fields, whatever a pack saved there. itemKey is this app's own.
    for (const [key, value] of Object.entries(info)) {
      if (CONFIGURED_ELSEWHERE.has(key) || value === undefined) continue;
      try { (this as any)[key] = value && typeof value === 'object' ? structuredClone(value) : value; } catch { (this as any)[key] = value; }
    }
    if (info.properties) {
      for (const [key, value] of Object.entries(info.properties)) {
        const previous = this.properties[key];
        this.properties[key] = value;
        this.onPropertyChanged?.(key, value, previous);
      }
    }
    if (Array.isArray(info.inputs)) {
      // litegraphService.configure: keep the definition's slots, take saved
      // links and labels, append extra saved slots.
      const merged = info.inputs.map((saved: any) => {
        const own = this.inputs.find((i) => i.name === saved.name);
        return own ? { ...saved, type: own.type ?? saved.type, widget: own.widget ?? saved.widget } : { ...saved };
      });
      this.inputs = merged;
    }
    if (Array.isArray(info.outputs)) this.outputs = info.outputs.map((o: any) => ({ ...o }));
    this.inputs.forEach((input, index) => { if (input.link != null) this.onConnectionsChange?.(LiteGraphConstants.INPUT, index, true, this.graph?.getLink(input.link) ?? null, input); });
    this.outputs.forEach((output, index) => { if (output.links?.length) this.onConnectionsChange?.(LiteGraphConstants.OUTPUT, index, true, null, output); });
    if (Array.isArray(info.widgets_values)) {
      this.__restoreValues = info.widgets_values;
      let index = 0;
      for (const widget of this.widgets) {
        if (widget.serialize === false) continue;
        if (index < info.widgets_values.length && info.widgets_values[index] !== undefined) {
          setWidgetValueQuietly(widget, info.widgets_values[index]);
        }
        index += 1;
      }
    }
    for (const widget of this.widgets) {
      if (widget.options?.property && widget.options.property in this.properties) setWidgetValueQuietly(widget, this.properties[widget.options.property]);
    }
    this.onConfigure?.(info);
  }

  // Hook slots extensions assign. `declare` keeps them off the instance:
  // a defined field would shadow the methods extensions put on the prototype.
  declare onNodeCreated?: (...args: any[]) => any;
  declare onConfigure?: (...args: any[]) => any;
  declare onSerialize?: (...args: any[]) => any;
  declare onAdded?: (...args: any[]) => any;
  declare onRemoved?: (...args: any[]) => any;
  declare onResize?: (...args: any[]) => any;
  declare onExecuted?: (...args: any[]) => any;
  declare onExecutionStart?: (...args: any[]) => any;
  declare onConnectionsChange?: (...args: any[]) => any;
  declare onConnectInput?: (...args: any[]) => any;
  declare onConnectOutput?: (...args: any[]) => any;
  declare onPropertyChanged?: (...args: any[]) => any;
  declare onWidgetChanged?: (...args: any[]) => any;
  declare onInputAdded?: (...args: any[]) => any;
  declare onOutputAdded?: (...args: any[]) => any;
  declare onInputRemoved?: (...args: any[]) => any;
  declare onOutputRemoved?: (...args: any[]) => any;
  declare onDrawForeground?: (...args: any[]) => any;
  declare onDrawBackground?: (...args: any[]) => any;
  declare onMouseDown?: (...args: any[]) => any;
  declare onMouseMove?: (...args: any[]) => any;
  declare onMouseUp?: (...args: any[]) => any;
  declare onDblClick?: (...args: any[]) => any;
  declare onKeyDown?: (...args: any[]) => any;
  declare onGraphConfigured?: (...args: any[]) => any;
  declare onAfterGraphConfigured?: (...args: any[]) => any;
  declare getExtraMenuOptions?: (...args: any[]) => any;
  declare applyToGraph?: (...args: any[]) => any;
}

/** Restores a saved value without reporting it as an edit. */
export function setWidgetValueQuietly(widget: any, value: unknown) {
  if (widget.__dom) {
    widget.options?.setValue?.(value);
    return;
  }
  const getter = Object.getOwnPropertyDescriptor(widget, 'value')?.get as any;
  if (getter?.[ACCESSOR]) widget[VALUE] = value;
  else widget.value = value; // an accessor the extension installed itself
}

export class LGraph {
  id = '';
  _nodes: LGraphNode[] = [];
  _nodes_by_id: Record<number, LGraphNode> = {};
  links: Map<number, LLink> & Record<number, LLink> = new Map() as any;
  _groups: unknown[] = [];
  extra: Record<string, unknown> = {};
  config: Record<string, unknown> = {};
  subgraphs = new Map<string, LGraph>();
  __standIns: Record<number, LGraphNode> = {};
  /** A subgraph's boundary, as links to and from it resolve their slots. */
  inputNode?: { slots: any[] };
  outputNode?: { slots: any[] };
  rootGraph: LGraph = this;
  isRootGraph = true;
  status = 1;
  declare onNodeAdded?: (node: LGraphNode) => void;
  declare onNodeRemoved?: (node: LGraphNode) => void;
  declare onConfigure?: (...args: unknown[]) => void;
  __host: { unsupported(feature: string): void; markGraphDirty(): void } = { unsupported() {}, markGraphDirty() {} };

  get nodes() { return this._nodes; }
  get groups() { return this._groups; }

  getNodeById(id: number | string | null | undefined) {
    if (id == null) return null;
    return this._nodes_by_id[Number(id)] ?? this.__standIns[Number(id)] ?? null;
  }

  /**
   * The workflow's other nodes, which the host does not build (a subgraph, a
   * frontend-only node the app draws itself). On desktop every linked node exists, and pack scripts follow a
   * link to read the type or title at its other end, so each gets a stand-in
   * with its identity, mode and sockets. They are found by id only: the node
   * list stays the nodes the host runs. A mode a script sets on one is not
   * written back.
   */
  setStandIns(nodes: Array<{ id: number; type: string; title?: string; mode?: number; inputs?: any[]; outputs?: any[]; properties?: Record<string, unknown> }>) {
    this.__standIns = {};
    for (const saved of nodes) {
      const node = new LGraphNode(saved.title ?? saved.type);
      node.id = saved.id;
      node.type = saved.type;
      node.comfyClass = saved.type;
      node.__mode = saved.mode ?? 0;
      node.inputs = (saved.inputs ?? []).map((input) => ({ ...input }));
      node.outputs = (saved.outputs ?? []).map((output) => ({ ...output, links: output.links ? [...output.links] : output.links }));
      node.properties = { ...(saved.properties ?? {}) };
      node.graph = this;
      this.__standIns[saved.id] = node;
    }
  }

  getLink(id: number) { return this.links.get(id) ?? null; }

  removeLink(id: number) { this.links.delete(id); delete this.links[id]; }

  setLinks(links: LLink[]) {
    const map = new Map<number, LLink>() as any;
    for (const link of links) { map.set(link.id, link); map[link.id] = link; }
    this.links = map;
  }

  // The host adds nodes when the workflow does (attach); an extension adding
  // one is a graph edit this frontend does not take from panels, and a node
  // kept here without being in the workflow would be found by later lookups.
  add(node: LGraphNode) {
    this.__host.unsupported('graph.add');
    return node;
  }

  /** Called by the host for a node the workflow has. */
  attach(node: LGraphNode) {
    node.graph = this;
    this._nodes.push(node);
    this._nodes_by_id[node.id] = node;
    node.onAdded?.(this);
    this.onNodeAdded?.(node);
    return node;
  }

  remove(node: LGraphNode) {
    if (!this._nodes.includes(node)) return;
    // The host removes nodes when the workflow does; an extension removing
    // one is a graph edit this frontend does not take from panels.
    this.__host.unsupported('graph.remove');
  }

  /** Called by the host when the workflow drops a node. */
  detach(node: LGraphNode) {
    this._nodes = this._nodes.filter((n) => n !== node);
    delete this._nodes_by_id[node.id];
    // Each pack callback runs on its own: a throw skips none of the rest.
    const isolate = (fn: (() => void) | undefined) => {
      try { fn?.(); } catch (error) { console.error('[mobile extension host] removal hook failed', error); }
    };
    isolate(() => node.onRemoved?.());
    for (const widget of [...node.widgets]) isolate(() => widget.onRemove?.());
    isolate(() => this.onNodeRemoved?.(node));
    node.graph = null;
  }

  findNodesByType(type: string) { return this._nodes.filter((n) => n.type === type); }
  findNodesByClass(cls: unknown) { return this._nodes.filter((n) => n instanceof (cls as typeof LGraphNode)); }
  findNodeByTitle(title: string) { return this._nodes.find((n) => n.title === title) ?? null; }
  computeExecutionOrder() { return [...this._nodes]; }
  updateExecutionOrder() {}
  // Stock takes (foreground, background); either way the host just marks the node dirty.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  setDirtyCanvas(..._args: unknown[]) {
    if (!isDrawing()) this.__host.markGraphDirty();
    requestNodeRedraw();
  }
  change() { this.__host.markGraphDirty(); }
  beforeChange() {}
  afterChange() {}
  sendActionToCanvas() {}
  /** The canvases showing this graph (stock's attachCanvas list): the app's one canvas, once set to it. */
  list_of_graphcanvas: LGraphCanvas[] | null = null;
  /** Runs an action on every canvas showing this graph, as stock does. */
  canvasAction(action: (canvas: LGraphCanvas) => void) {
    for (const canvas of this.list_of_graphcanvas ?? []) action(canvas);
  }
  clear() { this.__host.unsupported('graph.clear'); }
  configure() { this.__host.unsupported('graph.configure'); }
  serialize() { this.__host.unsupported('graph.serialize'); return { nodes: this._nodes.map((n) => n.serialize()), links: [], groups: [] }; }
  attachCanvas() {}
  detachCanvas() {}
  trigger() {}
  declare onStateChanged?: () => void;
  declare onNodeChanged?: () => void;
}

/** A canvas that is never drawn: extensions get stable objects and no-ops. */
export class LGraphCanvas {
  static active_canvas: LGraphCanvas | null = null;
  static node_colors = NODE_COLORS;
  static link_type_colors: Record<string, string> = {};
  static gradients: Record<string, unknown> = {};
  static DEFAULT_BACKGROUND_IMAGE = '';
  static onMenuAdd() {}
  static onMenuNodeColors() {}
  static onGroupAdd() {}
  static onGroupAlign() {}
  static onShowPropertyEditor() {}
  static alignNodes() {}
  static getBoundaryNodes() { return null; }

  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  graph: LGraph | null;
  ds = { scale: 1, offset: [0, 0], visible_area: [0, 0, 0, 0], computeVisibleArea() {}, convertCanvasToOffset: (p: number[]) => p, convertOffsetToCanvas: (p: number[]) => p, changeScale() {}, changeDeltaScale() {}, reset() {} };
  selected_nodes: Record<number, LGraphNode> = {};
  selectedItems = new Set<unknown>();
  graph_mouse = [0, 0];
  canvas_mouse = [0, 0];
  mouse = [0, 0];
  visible_area = [0, 0, 0, 0];
  visible_nodes: LGraphNode[] = [];
  read_only = false;
  low_quality = false;
  editor_alpha = 1;
  allow_dragcanvas = true;
  allow_dragnodes = true;
  allow_interaction = true;
  render_shadows = false;
  default_connection_color_byType: Record<string, string> = {};
  node_dragged: LGraphNode | null = null;
  pointer = { isDown: false, eDown: null, eMove: null, eUp: null };
  current_node: LGraphNode | null = null;
  node_over: LGraphNode | null = null;
  node_capturing_input: LGraphNode | null = null;
  connecting_links: unknown = null;
  dragging_canvas = false;
  declare onDrawForeground?: (...args: unknown[]) => void;
  declare onDrawBackground?: (...args: unknown[]) => void;
  declare onMouse?: (...args: unknown[]) => void;
  declare onNodeMoved?: (...args: unknown[]) => void;
  declare onSelectionChange?: (...args: unknown[]) => void;
  declare _mousedown_callback?: (...args: unknown[]) => void;
  declare _mousemove_callback?: (...args: unknown[]) => void;
  declare _mouseup_callback?: (...args: unknown[]) => void;
  declare _mousewheel_callback?: (...args: unknown[]) => void;

  constructor(graph: LGraph | null) {
    this.graph = graph;
    this.canvas = typeof document === 'undefined' ? ({} as HTMLCanvasElement) : document.createElement('canvas');
    this.ctx = null;
    try { this.ctx = this.canvas.getContext?.('2d') ?? null; } catch { this.ctx = null; }
    LGraphCanvas.active_canvas = this;
  }

  get subgraph() { return this.graph && !this.graph.isRootGraph ? this.graph : undefined; }
  getCurrentGraph() { return this.graph; }
  setGraph(graph: LGraph) {
    const previous = this.graph as LGraph | undefined;
    if (previous?.list_of_graphcanvas) previous.list_of_graphcanvas = previous.list_of_graphcanvas.filter((c) => c !== this);
    this.graph = graph;
    if (graph) graph.list_of_graphcanvas = [...(graph.list_of_graphcanvas ?? []).filter((c) => c !== this), this];
  }
  setDirty() {}
  draw() {}
  drawFrontCanvas() {}
  drawBackCanvas() {}
  drawNode() {}
  renderLink() {}
  processKey() {}
  processMouseDown() {}
  processMouseMove() {}
  processMouseUp() {}
  processMouseWheel() {}
  processContextMenu() {}
  processWidgetClick() {}
  processSelect() {}
  selectNode() {}
  selectNodes() {}
  selectItems() {}
  deselectAll() {}
  deselectNode() {}
  bringToFront() {}
  centerOnNode() {}
  deleteSelected() {}
  copyToClipboard() {}
  pasteFromClipboard() {}
  emitBeforeChange() {}
  emitAfterChange() {}
  captureCanvasState() {}
  checkState() {}
  getWidgetAtCursor() { return null; }
  getNodeOnPos() { return null; }
  adjustMouseEvent() {}
  convertEventToCanvasOffset(event: { clientX: number; clientY: number }) { return [event.clientX, event.clientY]; }
  convertOffsetToCanvas(pos: number[]) { return pos; }
  convertCanvasToOffset(pos: number[]) { return pos; }
  prompt(title: string, value: unknown, callback: (v: unknown) => void) {
    const dialog = document.createElement('div') as HTMLDivElement & { close(): void };
    dialog.className = 'graphdialog rounded';
    dialog.innerHTML = '<span class="name"></span> <input autofocus type="text" class="value"/><button class="rounded">OK</button>';
    dialog.querySelector('.name')!.textContent = title;
    const input = dialog.querySelector<HTMLInputElement>('.value')!;
    input.value = String(value ?? '');
    dialog.close = () => dialog.remove();
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') dialog.close();
      else if (event.key === 'Enter') { callback(input.value); dialog.close(); }
    });
    dialog.querySelector('button')!.addEventListener('click', () => { callback(input.value); dialog.close(); });
    document.body.append(dialog);
    input.focus();
    return dialog;
  }
  _deserializeItems() { return null; }
}
