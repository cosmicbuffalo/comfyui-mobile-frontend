/* eslint-disable @typescript-eslint/no-explicit-any */
// The module objects ComfyUI's /scripts/*.js shims read from window.comfyAPI.
// Keys and export names match the stock shim files one for one; see
// comfyui_frontend_package/static/scripts.

import { recordMissing } from './tracking';
import { api, app, LiteGraph, setCoreWidgets } from './app';
import { buildSchemaWidget, extensionRuntimeRef } from './nodeClasses';
import { LGraphNode, createDomWidget } from './litegraph';
import { closeDialog, showDialog } from './chrome';
import { t } from '@/i18n';
import { applyTextReplacements as applyAppTextReplacements } from '@/utils/workflowInputs/textReplacements';
import type { NodeTypes, Workflow } from '@/api/types';
import { createComponents, getFromPngBuffer, getFromPngFile, getFromWebpFile, toggleElement } from './components';

/**
 * The workflow stock's utils.applyTextReplacements reads its nodes from: the
 * one being queued, set by the controller.
 */
export const textReplacementSource: { current: (() => { workflow: Workflow | null; nodeTypes?: NodeTypes | null; scopedSeedOverrides?: Record<string, number> }) | null } = { current: null };

/** ui/utils.ts $el: "tag.class#id", then props, then children. */
export function $el(tag: string, propsOrChildren?: any, children?: any): HTMLElement {
  const split = tag.split('.');
  const [name, id] = (split.shift() ?? 'div').split('#');
  const element = document.createElement(name || 'div');
  if (id) element.id = id;
  if (split.length) element.classList.add(...split);
  if (propsOrChildren) {
    if (typeof propsOrChildren === 'string') propsOrChildren = { textContent: propsOrChildren };
    else if (propsOrChildren instanceof Element) propsOrChildren = [propsOrChildren];
    if (Array.isArray(propsOrChildren)) element.append(...propsOrChildren);
    else {
      const { parent, $: callback, dataset, style, for: htmlFor, ...rest } = propsOrChildren;
      if (rest.for) element.setAttribute('for', rest.for);
      if (htmlFor) element.setAttribute('for', htmlFor);
      if (style) Object.assign(element.style, style);
      if (dataset) Object.assign(element.dataset, dataset);
      Object.assign(element, rest);
      if (children) element.append(...(Array.isArray(children) ? children : [children]));
      if (parent) parent.append(element);
      if (callback) callback(element);
    }
  }
  return element;
}

class ComfyDialog {
  element: HTMLElement;
  textElement: HTMLElement;
  constructor(type = 'div', buttons: HTMLElement[] | null = null) {
    this.textElement = $el('p', { $: (p: HTMLElement) => { p.style.whiteSpace = 'pre-wrap'; } });
    this.element = $el(`${type}.comfy-modal`, { parent: document.body }, [$el('div.comfy-modal-content', [this.textElement, ...(buttons ?? this.createButtons())])]);
    this.element.style.display = 'none';
  }
  // The content node while the host dialog holds it. It goes back into
  // `element` on close, so a pack that looks inside `element` still finds it.
  private lent: Element | null = null;
  createButtons() { return [$el('button', { type: 'button', textContent: t('Close'), onclick: () => this.close() })]; }
  close() {
    this.element.style.display = 'none';
    const lent = this.lent;
    if (!lent) return;
    this.lent = null;
    // The host dialog is ours only while it still holds this node: the host's
    // own Close, or another dialog opening, has already taken ours down.
    if (lent.isConnected) closeDialog();
    this.element.append(lent);
  }
  show(html: unknown) {
    if (typeof html === 'string') this.textElement.innerHTML = html;
    else this.textElement.replaceChildren(...(Array.isArray(html) ? html : [html]));
    // The real content, not a copy: a copy drops every listener (the buttons'
    // included), never shows a later change, and cannot be closed from here.
    const content = this.lent ?? this.element.firstElementChild ?? this.textElement;
    this.lent = content;
    showDialog(content);
  }
}

function widgetFactory(type: string) {
  return (node: LGraphNode, inputName: string, inputData: any) => {
    const [first, options] = Array.isArray(inputData) ? inputData : [undefined, {}];
    // Each constructor is its own type; only COMBO reads the values list
    // from inputData[0] (extensions pass '' there for the others).
    const typeOrOptions = type === 'COMBO' && Array.isArray(first) ? first : type;
    return { widget: buildSchemaWidget(node, inputName, typeOrOptions, options ?? {}, undefined, extensionRuntimeRef()) };
  };
}

const ComfyWidgets: Record<string, any> = {
  INT: widgetFactory('INT'),
  FLOAT: widgetFactory('FLOAT'),
  BOOLEAN: widgetFactory('BOOLEAN'),
  STRING: widgetFactory('STRING'),
  COMBO: widgetFactory('COMBO'),
  MARKDOWN: (node: LGraphNode, inputName: string, inputData: any) => {
    const div = document.createElement('div');
    div.className = 'comfy-markdown';
    div.textContent = String(inputData?.[1]?.default ?? '');
    const widget = node.addDOMWidget(inputName, 'MARKDOWN', div, { getValue: () => div.textContent, setValue: (v: unknown) => { div.textContent = String(v ?? ''); } });
    // Stock's markdown editor is not here; a card draws the text as markdown
    // and edits it in the app's own text box (MarkdownPanelWidget).
    widget.__markdown = true;
    return { widget };
  },
  IMAGEUPLOAD: () => { recordMissing('ComfyWidgets.IMAGEUPLOAD'); return { widget: null }; },
};

function addValueControlWidgets(node: LGraphNode, target: any, defaultValue = 'randomize') {
  const control = node.addWidget('combo', 'control_after_generate', defaultValue, () => {}, { values: ['fixed', 'increment', 'decrement', 'randomize'], serialize: false });
  control.__control = true;
  target.linkedWidgets = [...(target.linkedWidgets ?? []), control];
  return [control];
}

function addStylesheet(urlOrFile: string, relativeTo?: string) {
  return new Promise<void>((resolve, reject) => {
    let url = urlOrFile;
    if (!url.endsWith('.css')) url += '.css';
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = relativeTo ? new URL(url, relativeTo).toString() : url;
    link.onload = () => resolve();
    link.onerror = reject;
    document.head.append(link);
  });
}

function getStorageValue(id: string) {
  const clientId = sessionStorage.getItem('Comfy.ClientId');
  return (clientId && sessionStorage.getItem(`${id}:${clientId}`)) ?? localStorage.getItem(id);
}

function setStorageValue(id: string, value: string) {
  const clientId = sessionStorage.getItem('Comfy.ClientId');
  if (clientId) sessionStorage.setItem(`${id}:${clientId}`, value);
  localStorage.setItem(id, value);
}

/** utils.ts prop: the setter fires on the caller's own first assignment. */
function prop(target: any, name: string, defaultValue: any, onChanged?: (v: any, p: any, target: any, name: string) => void) {
  let current: any;
  Object.defineProperty(target, name, { get: () => current, set: (v) => { const p = current; current = v; onChanged?.(v, p, target, name); } });
  return defaultValue;
}

function applyClasses(element: HTMLElement, classList: string | string[] | Record<string, boolean>, ...required: string[]) {
  const list = typeof classList === 'string' ? classList.split(' ') : Array.isArray(classList) ? classList : Object.entries(classList).filter(([, on]) => on).map(([c]) => c);
  element.className = '';
  element.classList.add(...required, ...list.filter(Boolean));
}

const { ComfyButton, ComfyButtonGroup, ComfyPopup, ComfySplitButton } = createComponents({ $el, applyClasses, prop });

const unsupportedMetadata = (name: string) => async () => { recordMissing(`pnginfo.${name}`); return {}; };

setCoreWidgets(ComfyWidgets);

// ComfyUI.dialog is a ComfyDialog: packs build their own with
// `new app.ui.dialog.constructor()` (PresetText, mtb Note Plus).
if (typeof document !== 'undefined') (app as any).ui.dialog = new ComfyDialog();

export const STOCK_MODULES: Record<string, Record<string, unknown>> = {
  app: { app, ComfyApp: class ComfyApp {}, sanitizeNodeName: (s: string) => String(s).replace(/[&<>"'`=]/g, '') },
  api: { api, ComfyApi: class ComfyApi {}, UnauthorizedError: class UnauthorizedError extends Error {}, PromptExecutionError: class PromptExecutionError extends Error {} },
  widgets: {
    ComfyWidgets,
    isValidWidgetType: (type: string) => type in ComfyWidgets,
    addValueControlWidget: (node: LGraphNode, target: any, defaultValue?: string) => addValueControlWidgets(node, target, defaultValue)[0],
    addValueControlWidgets,
    updateControlWidgetLabel() {},
  },
  utils: {
    clone: (value: unknown) => structuredClone(value),
    applyTextReplacements: (_app: unknown, value: string) => {
      const source = textReplacementSource.current?.();
      if (!source?.workflow) { recordMissing('utils.applyTextReplacements'); return value; }
      return applyAppTextReplacements(source.workflow, String(value), { nodeTypes: source.nodeTypes ?? undefined, scopedSeedOverrides: source.scopedSeedOverrides });
    },
    addStylesheet,
    uploadFile: () => { recordMissing('utils.uploadFile'); },
    prop,
    getStorageValue,
    setStorageValue,
    $el,
    applyClasses,
    toggleElement,
  },
  ui: { $el, ComfyDialog, ComfyUI: class ComfyUI {} },
  button: { ComfyButton },
  buttonGroup: { ComfyButtonGroup },
  popup: { ComfyPopup },
  splitButton: { ComfySplitButton },
  pnginfo: {
    getPngMetadata: getFromPngFile,
    getWebpMetadata: getFromWebpFile,
    getFlacMetadata: unsupportedMetadata('getFlacMetadata'),
    getAvifMetadata: unsupportedMetadata('getAvifMetadata'),
    getLatentMetadata: unsupportedMetadata('getLatentMetadata'),
    // Rebuilds the whole graph from A1111 parameters: a graph edit.
    importA1111: async () => { recordMissing('pnginfo.importA1111'); return 'core-nodes-unavailable'; },
  },
  png: { getFromPngBuffer, getFromPngFile },
  dialog: { ComfyDialog },
  domWidget: {
    isDOMWidget: (widget: any) => !!widget?.__dom,
    isComponentWidget: () => false,
    DOMWidgetImpl: class DOMWidgetImpl {},
    ComponentWidgetImpl: class ComponentWidgetImpl {},
    addWidget: (node: LGraphNode, widget: any) => node.addCustomWidget(widget),
    createDomWidget,
  },
  widgetInputs: {
    PrimitiveNode: class PrimitiveNode extends LGraphNode {},
    getWidgetConfig: (slot: any) => slot?.widget?.config ?? slot?.widget?.[Symbol.for('GET_CONFIG')]?.() ?? null,
    convertToInput: () => { recordMissing('widgetInputs.convertToInput'); },
    setWidgetConfig: () => {},
    mergeIfValid: () => null,
  },
  LiteGraph: { LiteGraph },
};

export { api };
