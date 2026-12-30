/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import * as apiClient from '@/api/client';
import { AppMenu } from '@/components/AppMenu';
import { isWorkflowModified, useWorkflowStore } from '@/hooks/useWorkflow';
import { useWorkflowErrorsStore } from '@/hooks/useWorkflowErrors';
import { useWorkflowUndoStore } from '@/hooks/useWorkflowUndo';
import { flushDomHosts, noteNodeAdded } from '../bridge';
import { presentNodeAt } from '../layout';
import { buildWorkflowPromptInputs, getNodeWidgetIndexMap } from '@/utils/workflowInputs';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { useDomHostStore } from '../store';
import { app } from '../runtime/app';
import { whenOrdersRead, widgetOrderPending } from '../orderPending';
import { readHostOrders } from '../start';
import { clearTypeWidgetOrders } from '@/utils/workflowInputs/widgetOrders';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';

// Fake desktop extensions, written the way real ones are: against `app` and
// the node prototype, with no knowledge of this frontend.
const fake = vi.hoisted(() => ({
  calls: [] as string[],
  bus: new EventTarget(),
  listeners: 0,
  extensions: [] as any[],
}));

vi.mock('../loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../loader')>();
  return {
    ...actual,
    listExtensions: async () => ['/extensions/PanelPack/panel.js'],
    importPack: async (pack: string) => {
      const { app } = await import('../runtime/app');
      if (pack !== 'PanelPack') return { extensions: [], error: null };
      const extensions = fake.extensions.filter((e) => !app.extensions.includes(e));
      for (const extension of extensions) app.registerExtension(extension);
      return { extensions, error: null };
    },
  };
});

const { domHost, startDomHost } = await import('../controller');

const panelExtension = {
  name: 'test.panel',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'PanelNode') return;
    const created = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function (...args: unknown[]) {
      created?.apply(this, args);
      fake.calls.push(`onNodeCreated id=${this.id} graph=${!!this.graph}`);
      const state = this.widgets.find((w: any) => w.name === 'state');
      state.hidden = true;
      const root = document.createElement('div');
      root.className = 'test-panel';
      const input = document.createElement('input');
      root.append(input);
      this.addDOMWidget('panel', 'panel', root, {
        getValue: () => input.value,
        setValue: (v: unknown) => { input.value = String(v ?? ''); },
      });
      this.__input = input;
      // Sizes itself the way panel extensions do; a loaded node's saved size wins.
      this.setSize([480, 360]);
      this.properties.panelVersion = 2;
    };
    const configure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function (info: any, ...rest: unknown[]) {
      configure?.apply(this, [info, ...rest]);
      fake.calls.push(`onConfigure title=${this.widgets.find((w: any) => w.name === 'title').value} saved=${info.widgets_values?.[0]}`);
      if (this.properties.legacy === '(none)') this.properties.legacy = '';
    };
    nodeType.prototype.onAdded = function () { fake.calls.push('onAdded'); };
  },
  nodeCreated(node: any) { if (node.comfyClass === 'PanelNode') fake.calls.push(`nodeCreated id=${node.id}`); },
  loadedGraphNode(node: any) { if (node.comfyClass === 'PanelNode') fake.calls.push('loadedGraphNode'); },
  setup() { fake.calls.push('setup'); },
};
fake.extensions.push(panelExtension);

// A pack's widget type for a schema input, the way a pack's configuration
// panel is built: a DOM widget that stands in for a STRING input.
const configExtension = {
  name: 'test.config',
  getCustomWidgets() {
    return {
      TEST_CONFIG(node: any, name: string) {
        const input = document.createElement('input');
        input.className = 'test-config';
        const widget = node.addDOMWidget(name, 'TEST_CONFIG', input, {
          getValue: () => input.value,
          setValue: (v: unknown) => { input.value = String(v ?? ''); },
        });
        input.addEventListener('change', () => {
          const graph = node.graph;
          graph?.beforeChange(); graph?.canvasAction((c: any) => c.emitBeforeChange());
          graph?.afterChange(); graph?.canvasAction((c: any) => c.emitAfterChange());
        });
        return { widget, minWidth: 400 };
      },
      AUTOCOMPLETE_TEXT_PROMPT(node: any, name: string) {
        const area = document.createElement('textarea');
        return { widget: node.addDOMWidget(name, 'AUTOCOMPLETE_TEXT_PROMPT', area, { getValue: () => area.value, setValue: (v: unknown) => { area.value = String(v ?? ''); } }) };
      },
    };
  },
};
fake.extensions.push(configExtension);

// Swaps a schema input's widget for its own, after a widget of its own, the
// way AlekPet's IDE node does: desktop saves `code` at position 1, not 0.
const swapExtension = {
  name: 'test.swap',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'SwapNode') return;
    nodeType.prototype.onNodeCreated = function () {
      const index = this.widgets.findIndex((w: any) => w.name === 'code');
      const [schema] = this.widgets.splice(index, 1);
      this.addWidget('combo', 'language', 'python', () => {}, { values: ['python', 'js'] });
      const area = document.createElement('textarea');
      area.value = String(schema.value);
      this.__area = area;
      // Subscribed for the node's lifetime, released in its removal hook.
      const onStatus = () => {};
      fake.bus.addEventListener('status', onStatus);
      fake.listeners++;
      this.onRemoved = () => { fake.bus.removeEventListener('status', onStatus); fake.listeners--; };
      this.addDOMWidget('code', 'code', area, { getValue: () => area.value, setValue: (v: unknown) => { area.value = String(v ?? ''); } });
    };
  },
};
fake.extensions.push(swapExtension);

// Moves its widgets when its own control changes, the way packs that sort
// their widgets on a mode switch do: `mode` flips `b` ahead of `a`.
const reorderExtension = {
  name: 'test.reorder',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'ReorderNode') return;
    nodeType.prototype.onNodeCreated = function () {
      this.addWidget('combo', 'mode', 'plain', (value: string) => {
        if (value !== 'flip') return;
        const a = this.widgets.findIndex((w: any) => w.name === 'a');
        const [moved] = this.widgets.splice(a, 1);
        this.widgets.splice(this.widgets.findIndex((w: any) => w.name === 'b') + 1, 0, moved);
      }, { values: ['plain', 'flip'] });
      this.addDOMWidget('panel', 'panel', document.createElement('div'), { getValue: () => 'p', setValue() {} });
    };
  },
};
fake.extensions.push(reorderExtension);

// Shows one input first and still saves every value at its schema slot, the
// way a pack that arranges its own form does.
const arrangeExtension = {
  name: 'test.arrange',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'ArrangeNode') return;
    nodeType.prototype.onNodeCreated = function () {
      const action = this.widgets.findIndex((w: any) => w.name === 'action');
      this.widgets.unshift(...this.widgets.splice(action, 1));
    };
    nodeType.prototype.onSerialize = function (info: any) {
      info.widgets_values = ['count', 'notes', 'action'].map((name) => this.widgets.find((w: any) => w.name === name).value);
    };
    nodeType.prototype.onConfigure = function (info: any) {
      ['count', 'notes', 'action'].forEach((name, index) => { this.widgets.find((w: any) => w.name === name).value = info.widgets_values[index]; });
    };
  },
};
fake.extensions.push(arrangeExtension);

// Saves its values by name, a dictionary in place of the list, as stock allows.
const keyedExtension = {
  name: 'test.keyed',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'KeyedNode') return;
    nodeType.prototype.onSerialize = function (info: any) {
      info.widgets_values = Object.fromEntries(['mode', 'notes'].map((name) => [name, this.widgets.find((w: any) => w.name === name).value]));
    };
    nodeType.prototype.onConfigure = function (info: any) {
      const saved = info.widgets_values ?? {};
      for (const name of ['mode', 'notes']) if (name in saved) this.widgets.find((w: any) => w.name === name).value = saved[name];
    };
  },
};
fake.extensions.push(keyedExtension);

// Saves in its own order and refuses a value it does not know for one input,
// so that input's saved position cannot be read off a probe save.
const strictExtension = {
  name: 'test.strict',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'StrictNode') return;
    nodeType.prototype.onNodeCreated = function () {
      const file = this.widgets.find((w: any) => w.name === 'file');
      let held = file.value;
      Object.defineProperty(file, 'value', { get: () => held, set: (v: unknown) => { held = v === 'a.txt' || v === 'none' ? v : 'none'; } });
      const index = this.widgets.find((w: any) => w.name === 'index');
      let at = index.value;
      Object.defineProperty(index, 'value', { get: () => at, set: (v: unknown) => { at = Number.isFinite(Number(v)) ? Number(v) : 0; } });
      this.widgets.splice(1, 0, ...this.widgets.splice(this.widgets.indexOf(file), 1));
    };
    nodeType.prototype.onSerialize = function (info: any) {
      info.widgets_values = ['label', 'index', 'file'].map((name) => this.widgets.find((w: any) => w.name === name).value);
    };
    nodeType.prototype.onConfigure = function (info: any) {
      ['label', 'index', 'file'].forEach((name, i) => { this.widgets.find((w: any) => w.name === name).value = info.widgets_values[i]; });
    };
  },
};
fake.extensions.push(strictExtension);

// Reads the type at the other end of its input's link, as a relay node does to name itself.
const readerExtension = {
  name: 'test.reader',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'ReaderNode') return;
    nodeType.prototype.onConnectionsChange = function (_type: number, _slot: number, connected: boolean, link: any) {
      if (!connected || !link) return;
      const resolved = link.resolve(this.graph);
      fake.calls.push(`reader source=${resolved.outputNode?.type} type=${resolved.output?.type} title=${this.graph.getNodeById(link.origin_id)?.title}`);
    };
  },
};
fake.extensions.push(readerExtension);

// Puts a widget of its own first, and reads another's value as its type on creation.
const leadExtension = {
  name: 'test.lead',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name !== 'LeadNode') return;
    nodeType.prototype.onNodeCreated = function () {
      const mode = this.widgets.find((w: any) => w.name === 'mode');
      this.strict = mode.value.includes('Strict');
      const info = this.addWidget('text', 'info', '', () => {}, {});
      this.widgets.splice(this.widgets.indexOf(info), 1);
      this.widgets.unshift(info);
    };
  },
};
fake.extensions.push(leadExtension);

// A node the server defines that its pack runs in the browser only.
const browserOnlyExtension = {
  name: 'test.browserOnly',
  beforeRegisterNodeDef(nodeType: any, nodeData: any) {
    if (nodeData.name === 'BrowserOnlyNode') nodeType.prototype.isVirtualNode = true;
  },
};
fake.extensions.push(browserOnlyExtension);


const nodeTypes: NodeTypes = {
  PanelNode: {
    name: 'PanelNode', display_name: 'Panel Node', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { title: ['STRING', {}], seed: ['INT', { default: 0, control_after_generate: true }], state: ['STRING', { multiline: false }] } },
    input_order: { required: ['title', 'seed', 'state'] },
    output: ['STRING'], output_name: ['text'],
  },
  ConfigNode: {
    name: 'ConfigNode', display_name: 'Config', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { configuration: ['STRING', { default: '{}', widgetType: 'TEST_CONFIG' }], steps: ['INT', { default: 20 }] } },
    input_order: { required: ['configuration', 'steps'] },
    output: [],
  },
  PromptNode: {
    name: 'PromptNode', display_name: 'Prompt', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { text: ['AUTOCOMPLETE_TEXT_PROMPT,STRING', { widgetType: 'AUTOCOMPLETE_TEXT_PROMPT', multiline: true }] } },
    output: [],
  },
  SwapNode: {
    name: 'SwapNode', display_name: 'Swap', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { code: ['STRING', { multiline: true }] } },
    output: [],
  },
  ReorderNode: {
    name: 'ReorderNode', display_name: 'Reorder', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { a: ['STRING', {}], b: ['STRING', {}] } },
    input_order: { required: ['a', 'b'] },
    output: [],
  },
  BrowserOnlyNode: {
    name: 'BrowserOnlyNode', display_name: 'Browser only', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: {} }, output: [],
  },
  ArrangeNode: {
    name: 'ArrangeNode', display_name: 'Arrange', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { count: ['INT', { default: 1 }], notes: ['STRING', { multiline: true }], action: [['make', 'check'], {}] } },
    input_order: { required: ['count', 'notes', 'action'] },
    output: [],
  },
  KeyedNode: {
    name: 'KeyedNode', display_name: 'Keyed', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { mode: [['a', 'b'], {}], notes: ['STRING', {}] } },
    input_order: { required: ['mode', 'notes'] },
    output: [],
  },
  'CR LoRA Stack': {
    name: 'CR LoRA Stack', display_name: 'LoRA stack', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { label: ['STRING', {}] } }, input_order: { required: ['label'] }, output: [],
  },
  StrictNode: {
    name: 'StrictNode', display_name: 'Strict', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { label: ['STRING', {}], index: ['INT', { default: 0 }], file: [['none', 'a.txt'], {}] } },
    input_order: { required: ['label', 'index', 'file'] },
    output: [],
  },
  ReaderNode: {
    name: 'ReaderNode', display_name: 'Reader', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { value: ['*', {}] } }, output: [],
  },
  LeadNode: {
    name: 'LeadNode', display_name: 'Lead', description: '', category: 'test', python_module: 'custom_nodes.PanelPack',
    input: { required: { flag: ['BOOLEAN', { default: false }], mode: [['Loose', 'Strict step'], {}] } },
    input_order: { required: ['flag', 'mode'] },
    output: [],
  },
  PlainNode: {
    name: 'PlainNode', display_name: 'Plain', description: '', category: 'test', python_module: 'nodes',
    input: { required: { value: ['INT', {}] } }, output: [],
  },
} as unknown as NodeTypes;

function panelNode(values: unknown[] = ['hello', 5, 'fixed', '{"a":1}', 'typed'], properties: Record<string, unknown> = {}): WorkflowNode {
  return { id: 3, type: 'PanelNode', pos: [0, 0], size: [400, 300], flags: {}, order: 0, mode: 0, inputs: [], outputs: [{ name: 'text', type: 'STRING', links: null }], properties, widgets_values: values };
}

function workflowWith(nodes: WorkflowNode[]): Workflow {
  return { nodes, links: [], groups: [], config: {}, version: 0.4, last_node_id: 9, last_link_id: 0 } as unknown as Workflow;
}

async function settle() {
  for (let i = 0; i < 20; i++) { await Promise.resolve(); await domHost.running; }
}

const KEY = 'root/node:3';
const storeNode = () => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 3)!;

function panelWidget(name: string, key = KEY) {
  return domHost.nodeFor(key)!.widgets.find((widget) => widget.name === name)!;
}

async function runPanelWorkflow(count: number, onSubmit?: (request: any) => void) {
  const previousFetch = globalThis.fetch;
  const requests: any[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    if (String(url) === '/api/prompt') {
      const request = JSON.parse(init.body);
      requests.push(request);
      onSubmit?.(request);
      return Response.json({ prompt_id: `prompt-${requests.length}` });
    }
    return Response.json({ queue_running: [], queue_pending: [] });
  }));
  try {
    const queued = await useWorkflowStore.getState().queueWorkflow(count);
    return { queued, requests };
  } finally {
    vi.stubGlobal('fetch', previousFetch);
  }
}

beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  startDomHost();
});

beforeEach(() => { fake.calls.length = 0; });

afterEach(async () => {
  domHost.teardown();
  useWorkflowStore.setState({ workflow: null });
  await settle();
});

describe('extension host', () => {
  it('runs the stock load sequence and restores values before onConfigure', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    expect(fake.calls).toEqual([
      'setup',
      'nodeCreated id=-1',
      'onNodeCreated id=3 graph=false',
      'onAdded',
      'onConfigure title=hello saved=hello',
      'loadedGraphNode',
    ]);
    const node = domHost.nodeFor(KEY) as any;
    // title, seed, control_after_generate, state, then the panel's own slot.
    expect(node.widgets.map((w: any) => w.name)).toEqual(['title', 'seed', 'control_after_generate', 'state', 'panel']);
    expect(node.__input.value).toBe('typed');
  });

  it('publishes panel nodes only, with the widgets the panel hid', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode(), { ...panelNode(), id: 4, type: 'PlainNode', widgets_values: [1] }]), nodeTypes, activeSessionId: null });
    await settle();
    const entries = useDomHostStore.getState().entries;
    expect(Object.keys(entries)).toEqual([KEY]);
    expect(entries[KEY]).toMatchObject({ status: 'ready', pack: 'PanelPack', hiddenWidgetNames: ['state'] });
  });

  it('writes a panel edit back to its own slot, and nothing at load', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const before = useWorkflowStore.getState().workflow;
    const build = useDomHostStore.getState().entries[KEY].build;
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(1000);
      expect(useWorkflowStore.getState().workflow).toBe(before);
      const node = domHost.nodeFor(KEY) as any;
      node.__input.value = 'edited';
      domHost.touched(KEY);
      node.widgets.find((w: any) => w.name === 'state').value = '{"a":2}';
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    expect(storeNode().widgets_values).toEqual(['hello', 5, 'fixed', '{"a":2}', 'edited']);
    await settle();
    expect(useDomHostStore.getState().entries[KEY].build).toBe(build);
  });

  it('shows a pack\'s own widget for a schema input in the panel, in place of the app\'s, and saves it at its slot', async () => {
    const config: WorkflowNode = { ...panelNode(), id: 5, type: 'ConfigNode', widgets_values: ['{"a":1}', 20] };
    useWorkflowStore.setState({ workflow: workflowWith([config]), nodeTypes, activeSessionId: null });
    await settle();
    const key = 'root/node:5';
    expect(useDomHostStore.getState().entries[key]).toMatchObject({ status: 'ready', hiddenWidgetNames: ['configuration'] });
    const node = domHost.nodeFor(key) as any;
    const { hostedWidgets } = await import('../controller');
    expect(hostedWidgets(node).map((w: any) => w.name)).toEqual(['configuration']);
    const input = node.widgets[0].element as HTMLInputElement;
    expect(input.value).toBe('{"a":1}');
    vi.useFakeTimers();
    try {
      input.value = '{"a":2}';
      // The pack's edit runs stock's change bracket on every canvas.
      input.dispatchEvent(new Event('change'));
      domHost.touched(key);
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    expect(useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 5)!.widgets_values).toEqual(['{"a":2}', 20]);
  });

  it('leaves an input the app draws with its own port of the pack\'s control to the app', async () => {
    const prompt: WorkflowNode = { ...panelNode(), id: 6, type: 'PromptNode', widgets_values: ['a cat'] };
    useWorkflowStore.setState({ workflow: workflowWith([prompt]), nodeTypes, activeSessionId: null });
    await settle();
    expect(useDomHostStore.getState().entries['root/node:6']).toBeUndefined();
    expect((domHost.nodeFor('root/node:6') as any).widgets[0].element.value).toBe('a cat');
  });

  it('has the app read and queue a node in the order desktop saves it, and saves every widget of it', async () => {
    const swap: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'SwapNode', widgets_values: ['js', 'print(1)'] };
    useWorkflowStore.setState({ workflow: workflowWith([swap]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor('root/node:8') as any;
    // Restored by position, as stock's configure does.
    expect(node.widgets.map((w: any) => [w.name, w.value])).toEqual([['language', 'js'], ['code', 'print(1)']]);
    const workflow = useWorkflowStore.getState().workflow!;
    const stored = workflow.nodes.find((n) => n.id === 8)!;
    // `code` is saved at 1, after the extension's own widget, not at its schema slot.
    expect(getNodeWidgetIndexMap(workflow, stored)).toEqual({ language: 0, code: 1 });
    expect(getActiveNodeInputDefinitions(nodeTypes.SwapNode, stored).map((d) => [d.name, d.value])).toEqual([['code', 'print(1)']]);
    expect(buildWorkflowPromptInputs(workflow, nodeTypes, stored, 'SwapNode', new Set([8]), getNodeWidgetIndexMap(workflow, stored))).toMatchObject({ code: 'print(1)' });
    // The extension's own widget is saved too, at its position.
    vi.useFakeTimers();
    try {
      node.widgets[0].value = 'python';
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    expect(useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 8)!.widgets_values).toEqual(['python', 'print(1)']);
  });

  it('builds a node for LiteGraph.createNode outside the graph, as stock builds a new one', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const { LiteGraph } = await import('../runtime/app');
    // A type this workflow has none of, as Use Everywhere asks for KSampler.
    const made = (LiteGraph as any).createNode('PlainNode', 'Probe') as any;
    expect(made.title).toBe('Probe');
    expect(made.graph).toBeNull();
    expect(made.inputs.find((i: any) => i.name === 'value')).toMatchObject({ widget: { name: 'value' }, localized_name: 'value' });
    expect(made.widgets.map((w: any) => w.name)).toEqual(['value']);
    expect(domHost.nodeFor('root/node:3')!.graph!._nodes).not.toContain(made);
    expect((LiteGraph as any).createNode('NoSuchType')).toBeNull();
  });

  it('applies a card edit of a schema widget in place and calls its callback', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor(KEY) as any;
    const title = node.widgets.find((w: any) => w.name === 'title');
    const seen: unknown[] = [];
    title.callback = (v: unknown) => seen.push(v);
    useWorkflowStore.getState().updateNodeWidget(KEY, 0, 'from card', 'title');
    await settle();
    expect(domHost.nodeFor(KEY)).toBe(node);
    expect(title.value).toBe('from card');
    expect(seen).toEqual(['from card']);
  });

  it('applies a card edit of a text box to that input when the pack shows its widgets in another order', async () => {
    const arranged: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'ArrangeNode', widgets_values: [5, '', 'make'] };
    useWorkflowStore.setState({ workflow: workflowWith([arranged]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor('root/node:8') as any;
    expect(node.widgets.map((w: any) => [w.name, w.value])).toEqual([['action', 'make'], ['count', 5], ['notes', '']]);
    vi.useFakeTimers();
    try {
      useWorkflowStore.getState().updateNodeWidget('root/node:8', 1, 'typed', 'notes');
      domHost.reconcile();
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    await settle();
    expect((domHost.nodeFor('root/node:8') as any).widgets.map((w: any) => [w.name, w.value])).toEqual([['action', 'make'], ['count', 5], ['notes', 'typed']]);
    expect(useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 8)!.widgets_values).toEqual([5, 'typed', 'make']);
  });

  it('keeps a panel edit of a node whose onSerialize saves its values by name', async () => {
    const keyed: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'KeyedNode', widgets_values: { mode: 'a', notes: 'first' } as any };
    useWorkflowStore.setState({ workflow: workflowWith([keyed]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor('root/node:8') as any;
    expect(node.widgets.map((w: any) => [w.name, w.value])).toEqual([['mode', 'a'], ['notes', 'first']]);
    // The panel changes one key; the other is the store's.
    node.widgets.find((w: any) => w.name === 'mode').value = 'b';
    domHost.touched('root/node:8');
    flushDomHosts();
    const saved = () => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 8)!.widgets_values;
    expect(saved()).toEqual({ mode: 'b', notes: 'first' });
    // A change the app makes to the dictionary reaches the panel.
    useWorkflowStore.getState().applyNodeEdit('root/node:8', {}, [], {}, { mode: 'b', notes: 'from card' });
    await settle();
    expect((domHost.nodeFor('root/node:8') as any).widgets.map((w: any) => [w.name, w.value])).toEqual([['mode', 'b'], ['notes', 'from card']]);
    expect(saved()).toEqual({ mode: 'b', notes: 'from card' });
  });

  it('applies a card edit to its own input when the pack would not let its saved position be read', async () => {
    const strict: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'StrictNode', widgets_values: ['x', 0, 'none'] };
    useWorkflowStore.setState({ workflow: workflowWith([strict]), nodeTypes, activeSessionId: null });
    await settle();
    // The host shows `file` second; a save keeps schema order.
    expect((domHost.nodeFor('root/node:8') as any).widgets.map((w: any) => w.name)).toEqual(['label', 'file', 'index']);
    vi.useFakeTimers();
    try {
      useWorkflowStore.getState().updateNodeWidget('root/node:8', 1, 4, 'index');
      domHost.reconcile();
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    await settle();
    expect((domHost.nodeFor('root/node:8') as any).widgets.map((w: any) => [w.name, w.value])).toEqual([['label', 'x'], ['file', 'none'], ['index', 4]]);
    expect(useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 8)!.widgets_values).toEqual(['x', 4, 'none']);
  });

  it('lets a pack script follow a link to a node the host does not build', async () => {
    // A type the server does not define (a subgraph, a frontend-only node), which the host does not build.
    const source: WorkflowNode = { ...panelNode(), id: 1, itemKey: 'root/node:1', type: 'NotOnServer', title: 'Source', widgets_values: [], outputs: [{ name: 'INT', type: 'INT', links: [5] }] };
    const reader: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'ReaderNode', widgets_values: [], inputs: [{ name: 'value', type: '*', link: 5 }], outputs: [] };
    useWorkflowStore.setState({ workflow: { ...workflowWith([source, reader]), links: [[5, 1, 0, 8, 0, 'INT']] } as Workflow, nodeTypes, activeSessionId: null });
    await settle();
    expect(fake.calls).toContain('reader source=NotOnServer type=INT title=Source');
    // Found by id only: the node list stays the nodes the host runs.
    const graph = domHost.nodeFor('root/node:8')!.graph!;
    expect(graph._nodes.map((n: any) => n.id)).toEqual([8]);
    expect(domHost.nodeFor('root/node:1')).toBeFalsy();
  });

  it('answers a registry lookup of any server node type with its definition', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const { LiteGraph } = await import('../runtime/app');
    const registry = (LiteGraph as any).registered_node_types;
    // A type the host built: its class, as stock registers it.
    expect(registry.PanelNode.nodeData.input.required.title).toEqual(['STRING', {}]);
    expect(new registry.PanelNode()).toBeInstanceOf((LiteGraph as any).LGraphNode);
    // A type in no node of this workflow: its definition, as a script reads it.
    expect(registry.ConfigNode.nodeData.input.required.steps).toEqual(['INT', { default: 20 }]);
    expect(registry.ConfigNode).toBe(registry.ConfigNode);
    expect('ConfigNode' in registry).toBe(true);
    expect(registry.NoSuchType).toBeUndefined();
    expect('NoSuchType' in registry).toBe(false);
    // LiteGraph.getNodeType reads the same registry, as stock's does.
    expect((LiteGraph as any).getNodeType('PanelNode')).toBe(registry.PanelNode);
    expect((LiteGraph as any).getNodeType('ConfigNode')).toBe(registry.ConfigNode);
    expect((LiteGraph as any).getNodeType('NoSuchType')).toBeUndefined();
  });

  it('rebuilds the node when its panel state changes underneath it', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor(KEY);
    const build = useDomHostStore.getState().entries[KEY].build;
    const values = [...(storeNode().widgets_values as unknown[])];
    values[4] = 'undone';
    useWorkflowStore.getState().applyNodeEdit(KEY, {}, [], {}, values);
    await settle();
    const rebuilt = domHost.nodeFor(KEY) as any;
    expect(rebuilt).not.toBe(node);
    expect(useDomHostStore.getState().entries[KEY].build).not.toBe(build);
    expect(rebuilt.__input.value).toBe('undone');
  });

  it.each(['Save test', 'Download to Device'])('persists load-time normalizations through %s', async (action) => {
    const workflow = workflowWith([panelNode(undefined, { legacy: '(none)' })]);
    const initial = useWorkflowStore.getState();
    const save = vi.spyOn(apiClient, 'saveUserWorkflow').mockResolvedValue();
    const createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:workflow');
    const previousURL = globalThis.URL;
    vi.stubGlobal('URL', class extends previousURL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = vi.fn();
    });
    const clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const click = async (label: string) => {
      // The menu's panels are lazy: wait until the button is there.
      let button: HTMLButtonElement | undefined;
      for (let attempt = 0; attempt < 50 && !button; attempt++) {
        button = [...document.body.querySelectorAll('button')].find((element) => element.textContent?.trim().startsWith(label));
        if (!button) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
      }
      if (!button) throw new Error(`no ${label} button`);
      await act(async () => button!.click());
    };
    try {
      await act(async () => root.render(createElement(AppMenu, { open: true, onClose: vi.fn() })));
      // The workflow arrives once the menu is already open, so only the
      // save's own flush can write the normalization.
      await act(async () => {
        useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), currentFilename: 'test.json', workflowSource: { type: 'user', filename: 'test.json' }, nodeTypes, activeSessionId: null });
        await settle();
        // Save is offered for a workflow that differs from the saved file.
        const saved = structuredClone(workflow);
        (saved.nodes[0].widgets_values as unknown[])[0] = 'saved';
        useWorkflowStore.setState({ originalWorkflow: saved });
      });
      expect(storeNode().properties.legacy).toBe('(none)');
      if (action === 'Download to Device') {
        await click('Save As...');
        await click(action);
        expect(createObjectURL).toHaveBeenCalledOnce();
        const json = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = reject;
          reader.readAsText(createObjectURL.mock.calls[0][0]);
        });
        expect(JSON.parse(json).nodes[0].properties.legacy).toBe('');
      } else {
        await click(action);
        await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
        expect(save.mock.calls[0][1].nodes[0].properties.legacy).toBe('');
      }
    } finally {
      await act(async () => root.unmount());
      container.remove();
      vi.stubGlobal('URL', previousURL);
      clickLink.mockRestore();
      save.mockRestore();
      useWorkflowStore.setState(initial);
    }
  });

  it('keeps presentation width out of saved properties, widget values, and undo', async () => {
    const workflow = workflowWith([panelNode(undefined, { width: 400 })]);
    const initial = useWorkflowStore.getState();
    useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), nodeTypes, activeSessionId: 'resize-tab' });
    try {
      await settle();
      flushDomHosts();
      const node = domHost.nodeFor(KEY)!;
      node.onResize = ([width]: number[]) => {
        node.properties.width = width;
        panelWidget('title').value = String(width);
      };
      presentNodeAt(node, 380);
      expect(node.size[0]).toBe(380);
      flushDomHosts();
      expect(storeNode().properties.width).toBe(400);
      expect((storeNode().widgets_values as unknown[])[0]).toBe('hello');
      const state = useWorkflowStore.getState();
      expect(isWorkflowModified(state.workflow, state.originalWorkflow)).toBe(false);
      expect(useWorkflowUndoStore.getState().histories['resize-tab']?.undo ?? []).toHaveLength(0);
    } finally {
      useWorkflowStore.setState(initial);
    }
  });

  it('restores widget values by widget when a resize callback reorders the widgets', async () => {
    const workflow = workflowWith([panelNode(undefined, { width: 400 })]);
    useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor(KEY)!;
    const [first, second] = [node.widgets[0], node.widgets[1]] as any[];
    const before = [first.value, second.value];
    expect(before[0]).not.toEqual(before[1]);
    node.onResize = () => {
      [node.widgets[0], node.widgets[1]] = [node.widgets[1], node.widgets[0]];
      first.value = 'changed by resize';
    };
    presentNodeAt(node, 380);
    expect([first.value, second.value]).toEqual(before);
  });

  it('keeps a pending panel edit of a name-keyed node when the app edits another key meanwhile', async () => {
    const keyed: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'KeyedNode', widgets_values: { mode: 'a', notes: 'saved' } as any };
    useWorkflowStore.setState({ workflow: workflowWith([keyed]), nodeTypes, activeSessionId: null });
    await settle();
    const saved = () => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 8)!.widgets_values;
    vi.useFakeTimers();
    try {
      (domHost.nodeFor('root/node:8') as any).widgets.find((w: any) => w.name === 'notes').value = 'from panel';
      domHost.touched('root/node:8');
      useWorkflowStore.getState().updateNodeWidget('root/node:8', 0, 'b', 'mode');
      domHost.reconcile();
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    await settle();
    expect(saved()).toEqual({ mode: 'b', notes: 'from panel' });
    expect((domHost.nodeFor('root/node:8') as any).widgets.map((w: any) => [w.name, w.value])).toEqual([['mode', 'b'], ['notes', 'from panel']]);
  });

  it('saves a list when a pack moves from saving a dictionary to saving a list', async () => {
    const keyed: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'KeyedNode', widgets_values: { mode: 'a', notes: 'saved' } as any };
    useWorkflowStore.setState({ workflow: workflowWith([keyed]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor('root/node:8') as any;
    node.widgets.find((w: any) => w.name === 'notes').value = 'edited';
    node.onSerialize = function (info: any) { info.widgets_values = this.widgets.map((w: any) => w.value); };
    domHost.touched('root/node:8');
    flushDomHosts();
    expect(useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 8)!.widgets_values).toEqual(['a', 'edited']);
  });

  it('saves a load-time normalization at queue without marking the tab modified or adding an undo step', async () => {
    const { isWorkflowModified } = await import('@/hooks/useWorkflow');
    const { useWorkflowUndoStore } = await import('@/hooks/useWorkflowUndo');
    const loaded = workflowWith([panelNode(undefined, { legacy: '(none)' })]);
    useWorkflowStore.setState({ workflow: loaded, originalWorkflow: structuredClone(loaded), nodeTypes, activeSessionId: 'tab-n', workflowLoadedAt: 7, parkedSessions: {} });
    await settle();
    flushDomHosts();
    const state = useWorkflowStore.getState();
    expect(storeNode().properties.legacy).toBe('');
    expect(isWorkflowModified(state.workflow, state.originalWorkflow)).toBe(false);
    expect(useWorkflowUndoStore.getState().histories['tab-n']?.undo ?? []).toHaveLength(0);
    // A real panel edit afterwards is still an edit.
    vi.useFakeTimers();
    try {
      const node = domHost.nodeFor(KEY) as any;
      node.__input.value = 'edited';
      domHost.touched(KEY);
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    const after = useWorkflowStore.getState();
    expect(isWorkflowModified(after.workflow, after.originalWorkflow)).toBe(true);
    expect(useWorkflowUndoStore.getState().histories['tab-n']?.undo).toHaveLength(1);
    useWorkflowStore.setState({ activeSessionId: null, originalWorkflow: null });
  });

  it('writes the panel edits of one flush, on several nodes, as one undo step', async () => {
    const { useWorkflowUndoStore } = await import('@/hooks/useWorkflowUndo');
    const loaded = workflowWith([panelNode(), { ...panelNode(), id: 4 }]);
    useWorkflowStore.setState({ workflow: loaded, originalWorkflow: structuredClone(loaded), nodeTypes, activeSessionId: 'tab-c', workflowLoadedAt: 8, parkedSessions: {} });
    await settle();
    vi.useFakeTimers();
    try {
      for (const key of [KEY, 'root/node:4']) {
        const node = domHost.nodeFor(key) as any;
        node.__input.value = `edited ${key}`;
        domHost.touched(key);
        node.properties.panelVersion = 3;
      }
      vi.advanceTimersByTime(300);
    } finally { vi.useRealTimers(); }
    const nodes = useWorkflowStore.getState().workflow!.nodes;
    expect(nodes.map((n) => (n.widgets_values as unknown[])[4])).toEqual(['edited root/node:3', 'edited root/node:4']);
    expect(useWorkflowUndoStore.getState().histories['tab-c']?.undo).toHaveLength(1);
    useWorkflowStore.setState({ activeSessionId: null, originalWorkflow: null });
  });

  describe('a panel that reorders its widgets', () => {
    const RKEY = 'root/node:9';
    const reorderNode = (): WorkflowNode => ({ ...panelNode(), id: 9, itemKey: RKEY, type: 'ReorderNode', widgets_values: ['A', 'B', 'plain', 'p'] } as WorkflowNode);
    const stored = () => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 9)!;

    it('keeps a card edit the host already applied, on the widget it was made to', async () => {
      useWorkflowStore.setState({ workflow: workflowWith([reorderNode()]), nodeTypes, activeSessionId: null });
      await settle();
      const node = domHost.nodeFor(RKEY) as any;
      vi.useFakeTimers();
      try {
        const mode = node.widgets.find((w: any) => w.name === 'mode');
        mode.value = 'flip';
        mode.callback('flip');
        // Before the panel's write lands, the card edits `a` at its saved position.
        useWorkflowStore.getState().updateNodeWidget(RKEY, 0, 'from card', 'a');
        await Promise.resolve(); await Promise.resolve();
        vi.advanceTimersByTime(300);
      } finally { vi.useRealTimers(); }
      expect(node.widgets.find((w: any) => w.name === 'a').value).toBe('from card');
      expect(node.widgets.find((w: any) => w.name === 'b').value).toBe('B');
      const workflow = useWorkflowStore.getState().workflow!;
      expect(stored().widgets_values).toEqual(['B', 'from card', 'flip', 'p']);
      expect(getNodeWidgetIndexMap(workflow, stored())).toMatchObject({ b: 0, a: 1, mode: 2 });
    });

    it('keeps a card edit the host has not caught up with yet', async () => {
      useWorkflowStore.setState({ workflow: workflowWith([reorderNode()]), nodeTypes, activeSessionId: null });
      await settle();
      const node = domHost.nodeFor(RKEY) as any;
      const mode = node.widgets.find((w: any) => w.name === 'mode');
      mode.value = 'flip';
      mode.callback('flip');
      useWorkflowStore.setState((s) => ({ workflow: { ...s.workflow!, nodes: s.workflow!.nodes.map((n) => (n.id === 9 ? { ...n, widgets_values: ['from card', 'B', 'plain', 'p'] } : n)) } }));
      flushDomHosts();
      expect(stored().widgets_values).toEqual(['B', 'from card', 'flip', 'p']);
      expect(node.widgets.find((w: any) => w.name === 'a').value).toBe('from card');
    });
  });

  it('builds a node the app just added as stock creates one, and saves it whole', async () => {
    // What addNode makes: schema defaults and a placeholder size.
    const added = { ...panelNode(['', 0, 'randomize', '']), size: [200, 100] as [number, number], properties: { 'Node name for S&R': 'PanelNode' } };
    noteNodeAdded(KEY, added);
    useWorkflowStore.setState({ workflow: workflowWith([added]), nodeTypes, activeSessionId: null });
    await settle();
    // No configure and no loadedGraphNode: stock never configures a new node.
    expect(fake.calls).toEqual(['nodeCreated id=-1', 'onNodeCreated id=3 graph=false', 'onAdded']);
    flushDomHosts();
    const saved = storeNode();
    expect(saved.size).toEqual([480, 360]);
    expect(saved.widgets_values).toEqual(['', 0, 'randomize', '', '']);
    expect(saved.properties).toEqual({ 'Node name for S&R': 'PanelNode', panelVersion: 2 });
    // Its own save is not an outside edit: the node is kept.
    const node = domHost.nodeFor(KEY);
    await settle();
    expect(domHost.nodeFor(KEY)).toBe(node);
  });

  it('loads an added node the user already edited like any other', async () => {
    const added = { ...panelNode(['', 0, 'fixed', '']), size: [200, 100] as [number, number] };
    noteNodeAdded(KEY, added);
    // Edited before the host came up (it was off, or still loading).
    const edited = { ...added, widgets_values: ['typed in the card', 0, 'fixed', ''] };
    useWorkflowStore.setState({ workflow: workflowWith([edited]), nodeTypes, activeSessionId: null });
    await settle();
    expect(fake.calls).toContain('onConfigure title=typed in the card saved=typed in the card');
    expect(storeNode().size).toEqual([200, 100]);
  });

  it('leaves a node its pack marks as browser-only out of the prompt, though the server defines it', async () => {
    const { buildPromptFromWorkflow } = await import('@/utils/buildPromptFromWorkflow');
    const browserOnly: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'BrowserOnlyNode', outputs: [], widgets_values: [] };
    useWorkflowStore.setState({ workflow: workflowWith([panelNode(), browserOnly]), nodeTypes, activeSessionId: null });
    await settle();
    expect(Object.keys(buildPromptFromWorkflow(useWorkflowStore.getState().workflow!, nodeTypes))).toEqual(['3']);
    useDomHostStore.setState({ virtualTypes: {} });
  });

  it('asks again when the server does not say which pack owns a type, before calling the load finished', async () => {
    vi.useFakeTimers();
    const previousFetch = globalThis.fetch;
    let asked = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (asked++ === 0) throw new TypeError('Failed to fetch');
      return { ok: true, json: async () => ({ packs: { UnansweredNode: null } }) };
    }));
    try {
      const unanswered: WorkflowNode = { ...panelNode(), id: 9, itemKey: 'root/node:9', type: 'UnansweredNode', outputs: [], widgets_values: [] };
      useWorkflowStore.setState({ workflow: workflowWith([unanswered]), nodeTypes, activeSessionId: null, workflowLoadedAt: 42 });
      await vi.advanceTimersByTimeAsync(500);
      expect(useDomHostStore.getState().settledLoadedAt).not.toBe(42);

      await vi.advanceTimersByTimeAsync(1000);
      expect(asked).toBe(2);
      expect(useDomHostStore.getState().settledLoadedAt).toBe(42);
    } finally {
      vi.stubGlobal('fetch', previousFetch);
      vi.useRealTimers();
      useWorkflowStore.setState({ workflowLoadedAt: undefined });
    }
  });

  it('builds a node on defaults, as stock does, when its pack cannot take the save read by schema slot', async () => {
    // Saved as desktop saves it: the pack's own widget first. By schema slot
    // `mode` would start as `true`, which the pack's creation hook cannot read.
    const lead: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'LeadNode', widgets_values: ['note', true, 'Strict step'] };
    useWorkflowStore.setState({ workflow: workflowWith([lead]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor('root/node:8') as any;
    expect(node.widgets.map((w: any) => [w.name, w.value])).toEqual([['info', 'note'], ['flag', true], ['mode', 'Strict step']]);
    const workflow = useWorkflowStore.getState().workflow!;
    expect(getNodeWidgetIndexMap(workflow, workflow.nodes.find((n) => n.id === 8)!)).toEqual({ info: 0, flag: 1, mode: 2 });
  });

  it('gives a trailing seed the control widget stock adds by convention', async () => {
    // An INT named seed with no control_after_generate option, as the last
    // widget: there is no later slot to reveal the control by a gap.
    const types = { ...nodeTypes, SeedLast: { name: 'SeedLast', display_name: 'Seed last', description: '', category: 'test', python_module: 'custom_nodes.PanelPack', input: { required: { title: ['STRING', {}], seed: ['INT', { default: 0 }] } }, input_order: { required: ['title', 'seed'] }, output: [] } } as unknown as NodeTypes;
    const seen: string[] = [];
    const extension = { name: 'test.seedlast', nodeCreated(node: any) { if (node.comfyClass === 'SeedLast') seen.push(node.widgets.map((w: any) => w.name).join(',')); } };
    fake.extensions.push(extension);
    const { app } = await import('../runtime/app');
    app.registerExtension(extension);
    useWorkflowStore.setState({ workflow: workflowWith([panelNode(), { ...panelNode(), id: 6, type: 'SeedLast', widgets_values: ['t', 4, 'fixed'] }]), nodeTypes: types, activeSessionId: null });
    await settle();
    expect(seen).toEqual(['title,seed,control_after_generate']);
    expect((domHost.nodeFor('root/node:6') as any).widgets[2].value).toBe('fixed');
  });

  it('removes the node when the workflow drops it', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const removed = vi.fn();
    (domHost.nodeFor(KEY) as any).onRemoved = removed;
    useWorkflowStore.setState({ workflow: workflowWith([]) });
    await settle();
    expect(removed).toHaveBeenCalledOnce();
    expect(useDomHostStore.getState().entries[KEY]).toBeUndefined();
  });

  it('gives a subgraph stand-in graph the root graph as its root, and lists subgraphs on the root', async () => {
    const workflow = {
      ...workflowWith([panelNode(), { ...panelNode(), id: 10, type: 'sg-1', widgets_values: [] }]),
      definitions: { subgraphs: [{ id: 'sg-1', name: 'Sub', nodes: [panelNode()], links: [], inputs: [], outputs: [] }] },
    } as unknown as Workflow;
    useWorkflowStore.setState({ workflow, nodeTypes, activeSessionId: null });
    await settle();
    const root = domHost.nodeFor(KEY)!.graph as any;
    const inner = domHost.nodeFor('root/subgraph:sg-1/node:3')!.graph as any;
    expect(root.isRootGraph).toBe(true);
    expect(root.rootGraph).toBe(root);
    expect(inner.isRootGraph).toBe(false);
    expect(inner.rootGraph).toBe(root);
    expect(root.subgraphs.get('sg-1')).toBe(inner);
  });

  it('drops a removed subgraph definition from the root registry', async () => {
    const withSub = {
      ...workflowWith([panelNode(), { ...panelNode(), id: 10, type: 'sg-1', widgets_values: [] }]),
      definitions: { subgraphs: [{ id: 'sg-1', name: 'Sub', nodes: [panelNode()], links: [], inputs: [], outputs: [] }] },
    } as unknown as Workflow;
    useWorkflowStore.setState({ workflow: withSub, nodeTypes, activeSessionId: null });
    await settle();
    const root = domHost.nodeFor(KEY)!.graph as any;
    expect(root.subgraphs.has('sg-1')).toBe(true);
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]) });
    await settle();
    expect(root.subgraphs.has('sg-1')).toBe(false);
    expect(domHost.graphs.has('sg-1')).toBe(false);
  });

  it('finishes the teardown when a removal hook throws', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor(KEY) as any;
    const graph = node.graph;
    const later = vi.fn();
    node.onRemoved = () => { throw new Error('boom'); };
    node.widgets[0].onRemove = () => { throw new Error('widget boom'); };
    node.widgets[1].onRemove = later;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      useWorkflowStore.setState({ workflow: workflowWith([]) });
      await settle();
    } finally { errors.mockRestore(); }
    expect(later).toHaveBeenCalledOnce();
    expect(node.graph).toBeNull();
    expect(graph._nodes).not.toContain(node);
  });

  it('lists server node types when the registry is enumerated', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const { LiteGraph } = await import('../runtime/app');
    const keys = Object.keys((LiteGraph as any).registered_node_types);
    expect(keys).toEqual(expect.arrayContaining(['PanelNode', 'ConfigNode']));
    expect(keys).not.toContain('NoSuchType');
  });

  it('hands an executed output only to the node its execution id names', async () => {
    const inner = panelNode();
    const workflow = {
      ...workflowWith([panelNode(), { ...panelNode(), id: 10, type: 'sg-1', widgets_values: [] }]),
      definitions: { subgraphs: [{ id: 'sg-1', name: 'Sub', nodes: [inner], links: [], inputs: [], outputs: [] }] },
    } as unknown as Workflow;
    useWorkflowStore.setState({ workflow, nodeTypes, activeSessionId: null });
    await settle();
    const rootSeen = vi.fn();
    const innerSeen = vi.fn();
    (domHost.nodeFor(KEY) as any).onExecuted = rootSeen;
    (domHost.nodeFor('root/subgraph:sg-1/node:3') as any).onExecuted = innerSeen;
    domHost.dispatchMessage('executed', { node: '3', display_node: '3', output: { text: ['root'] } });
    domHost.dispatchMessage('executed', { node: '10:3', display_node: '10:3', output: { text: ['inner'] } });
    expect(rootSeen.mock.calls).toEqual([[{ text: ['root'] }]]);
    expect(innerSeen.mock.calls).toEqual([[{ text: ['inner'] }]]);
  });

  describe('queue hooks of hosted widgets', () => {
    const useWorkflow = async (workflow: Workflow) => {
      useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), nodeTypes, activeSessionId: null });
      await settle();
    };

    it('sends a serializer\'s result in the prompt, awaited, and leaves the saved workflow alone', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const title = panelWidget('title');
      const serializeValue = vi.fn(async (node: unknown, index: number) => `${(node as any).id}:${index}:sent`);
      title.serializeValue = serializeValue;
      const { requests } = await runPanelWorkflow(1);
      expect(requests[0].prompt['3'].inputs.title).toBe('3:0:sent');
      expect(serializeValue).toHaveBeenCalledOnce();
      expect((storeNode().widgets_values as unknown[])[0]).toBe('hello');
    });

    it('wraps an array a serializer returns, as stock does', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      panelWidget('title').serializeValue = () => ['a', 'b'];
      const { requests } = await runPanelWorkflow(1);
      expect(requests[0].prompt['3'].inputs.title).toEqual({ __value__: ['a', 'b'] });
    });

    it('skips a widget whose options.serialize is false', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const title = panelWidget('title');
      title.options = { ...title.options, serialize: false };
      const serializeValue = vi.fn(async () => 'not sent');
      title.serializeValue = serializeValue;
      const { requests } = await runPanelWorkflow(1);
      expect(serializeValue).not.toHaveBeenCalled();
      expect(requests[0].prompt['3'].inputs.title).toBe('hello');
    });

    it('sends a value beforeQueued wrote to a widget in that same prompt', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const title = panelWidget('title');
      title.beforeQueued = () => { title.value = 'written before queue'; };
      const { requests } = await runPanelWorkflow(1);
      expect(requests[0].prompt['3'].inputs.title).toBe('written before queue');
    });

    it('leaves a linked input to its link', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const serializeValue = vi.fn(async () => 'not sent');
      panelWidget('title').serializeValue = serializeValue;
      const output = { '3': { inputs: { title: ['7', 0] } } };
      await domHost.serializePrompt(output);
      expect(output['3'].inputs.title).toEqual(['7', 0]);
      expect(serializeValue).not.toHaveBeenCalled();
    });

    it('calls beforeQueued before each prompt is built and afterQueued after each is accepted, for a batch', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const title = panelWidget('title');
      const order: string[] = [];
      title.beforeQueued = vi.fn(() => { order.push('before'); });
      title.serializeValue = vi.fn(async () => { order.push('serialize'); return 'x'; });
      title.afterQueued = vi.fn(() => { order.push('after'); });
      const { requests } = await runPanelWorkflow(2, () => order.push('submit'));
      expect(requests).toHaveLength(2);
      expect(order).toEqual(['before', 'serialize', 'submit', 'after', 'before', 'serialize', 'submit', 'after']);
      expect(title.beforeQueued).toHaveBeenCalledWith({ isPartialExecution: false });
    });

    it('does not call afterQueued for a prompt the server rejected', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const title = panelWidget('title');
      title.beforeQueued = vi.fn();
      title.afterQueued = vi.fn();
      const previousFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { message: 'rejected' } }, { status: 400 })));
      try {
        expect(await useWorkflowStore.getState().queueWorkflow(1)).toBe(false);
      } finally {
        vi.stubGlobal('fetch', previousFetch);
      }
      expect(title.beforeQueued).toHaveBeenCalledOnce();
      expect(title.afterQueued).not.toHaveBeenCalled();
    });

    it('serializes a hosted node inside a subgraph into its expanded prompt entry', async () => {
      const workflow = {
        ...workflowWith([{ ...panelNode(), id: 10, type: 'sg-1', widgets_values: [] }]),
        definitions: { subgraphs: [{ id: 'sg-1', name: 'Sub', nodes: [panelNode()], links: [], inputs: [], outputs: [] }] },
      } as unknown as Workflow;
      await useWorkflow(workflow);
      const innerKey = 'root/subgraph:sg-1/node:3';
      const serializeValue = vi.fn(async () => 'inner sent');
      panelWidget('title', innerKey).serializeValue = serializeValue;
      const { requests } = await runPanelWorkflow(1);
      expect(requests[0].prompt['10:3'].inputs.title).toBe('inner sent');
      expect(serializeValue).toHaveBeenCalledOnce();
    });

    it('stops the Run with a visible error when a hook throws', async () => {
      await useWorkflow(workflowWith([panelNode()]));
      const title = panelWidget('title');
      for (const hook of ['beforeQueued', 'serializeValue'] as const) {
        title[hook] = () => { throw new Error(`${hook} failed`); };
        const { queued, requests } = await runPanelWorkflow(1);
        expect(queued).toBe(false);
        expect(requests).toHaveLength(0);
        expect(useWorkflowErrorsStore.getState().error).toContain(`${hook} failed`);
        delete title[hook];
      }
    });
  });

  describe('serializers against what the app already resolves', () => {
    const useWorkflow = async (workflow: Workflow) => {
      useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), nodeTypes, activeSessionId: null });
      await settle();
    };

    it('resolves a save prefix through the host\'s own text replacements, as the app does', async () => {
      await useWorkflow(workflowWith([panelNode(['%date:yyyy%/clip'])]));
      const title = panelWidget('title');
      const { applyTextReplacements } = (window as any).comfyAPI.utils;
      title.serializeValue = () => applyTextReplacements((window as any).comfyAPI.app.app, title.value);
      const { requests } = await runPanelWorkflow(1);
      expect(requests[0].prompt['3'].inputs.title).toMatch(/^\d{4}\/clip$/);
    });

    describe('seed tokens', () => {
      const seedType = 'Seed (rgthree)';
      const typesWithSeed = {
        ...nodeTypes,
        [seedType]: { ...nodeTypes.PanelNode, name: seedType, input: { required: { seed: ['INT', { default: -1, min: 0, max: 1000000 }] } }, input_order: { required: ['seed'] } },
        SavePrefix: { ...nodeTypes.PanelNode, name: 'SavePrefix', input: { required: { filename_prefix: ['STRING', {}] } }, input_order: { required: ['filename_prefix'] } },
      } as NodeTypes;
      const setup = async (seedValue: number, prefix: string, scoped = false) => {
        const seed: WorkflowNode = { ...panelNode([seedValue]), id: 5, type: seedType, title: 'Seed', outputs: [] };
        const save: WorkflowNode = { ...panelNode([prefix]), id: 6, type: 'SavePrefix', outputs: [] };
        const workflow = scoped
          ? {
              ...workflowWith([save, { ...panelNode([]), id: 10, type: 'sg-seed' }]),
              definitions: { subgraphs: [{ id: 'sg-seed', name: 'Sub', nodes: [seed], links: [], inputs: [], outputs: [] }] },
            } as unknown as Workflow
          : workflowWith([seed, save]);
        useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), nodeTypes: typesWithSeed, activeSessionId: null });
        await settle();
        const widget = panelWidget('filename_prefix', 'root/node:6');
        const { applyTextReplacements } = (window as any).comfyAPI.utils;
        widget.serializeValue = () => applyTextReplacements(app, widget.value);
      };

      it('names a file after the seed the run resolved, not the saved sentinel', async () => {
        await setup(-1, '%Seed.seed%');
        const { requests } = await runPanelWorkflow(1);
        const { prompt } = requests[0];
        expect(prompt['5'].inputs.seed).toBeGreaterThanOrEqual(0);
        expect(prompt['6'].inputs.filename_prefix).toBe(String(prompt['5'].inputs.seed));
      });

      it('reads the seed of a node inside an expanded subgraph', async () => {
        await setup(-1, '%Seed.seed%', true);
        const { requests } = await runPanelWorkflow(1);
        const { prompt } = requests[0];
        expect(prompt['10:5'].inputs.seed).toBeGreaterThanOrEqual(0);
        expect(prompt['6'].inputs.filename_prefix).toBe(String(prompt['10:5'].inputs.seed));
      });

      it('resolves a titled subgraph placeholder and an executed seed in one value', async () => {
        await setup(-1, '%Settings.text%_%Seed.seed%', true);
        const placeholder = (useWorkflowStore.getState().workflow as Workflow).nodes.find((n) => n.id === 10)!;
        placeholder.title = 'Settings';
        placeholder.widgets_values = { text: 'scene-42' } as any;
        const { requests } = await runPanelWorkflow(1);
        const { prompt } = requests[0];
        expect(prompt['6'].inputs.filename_prefix).toBe(`scene-42_${prompt['10:5'].inputs.seed}`);
      });

      it('keeps a fixed seed and applies other tokens once', async () => {
        await setup(42, 'a/%Seed.seed%_%date:yyyy%');
        const { requests } = await runPanelWorkflow(1);
        expect(requests[0].prompt['6'].inputs.filename_prefix).toMatch(/^a\/42_\d{4}$/);
      });
    });

    it('leaves a type the app draws and serializes itself to the app', async () => {
      const native: WorkflowNode = { ...panelNode(['kept']), id: 6, itemKey: 'root/node:6', type: 'CR LoRA Stack' };
      await useWorkflow(workflowWith([panelNode(), native]));
      const label = domHost.nodeFor('root/node:6')!.widgets.find((widget: any) => widget.name === 'label')!;
      label.serializeValue = () => 'overlaid';
      const { requests } = await runPanelWorkflow(1);
      expect(requests[0].prompt['6'].inputs.label).toBe('kept');
    });

    it('sends the varied value of a run variation, not the stand-in\'s', async () => {
      const lead: WorkflowNode = { ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'LeadNode', widgets_values: ['note', false, 'Loose'] };
      await useWorkflow(workflowWith([lead]));
      const mode = domHost.nodeFor('root/node:8')!.widgets.find((widget: any) => widget.name === 'mode')!;
      mode.serializeValue = async () => mode.value;
      const previousFetch = globalThis.fetch;
      const requests: any[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (String(url) === '/api/prompt') { requests.push(JSON.parse(init.body)); return Response.json({ prompt_id: `p${requests.length}` }); }
        return Response.json({ queue_running: [], queue_pending: [] });
      }));
      try {
        await useWorkflowStore.getState().queueWorkflow(2, undefined, false, false, { nodeId: 8, subgraphId: null, widgetIndex: 2, widgetName: 'mode', values: ['Strict step', 'Loose'] } as any);
      } finally { vi.stubGlobal('fetch', previousFetch); }
      expect(requests.map((request) => request.prompt['8'].inputs.mode)).toEqual(['Strict step', 'Loose']);
    });
  });

  it('keeps a run another tab owns away from the nodes of the tab on screen', async () => {
    useWorkflowStore.setState({
      workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: 'tab-B',
      promptToSession: { 'parked-prompt': 'tab-A', 'own-prompt': 'tab-B' }, workflowLoadedAt: 1234567,
    });
    try {
      await settle();
      delete (app as any).nodeOutputs['3'];
      const seen = vi.fn();
      domHost.nodeFor(KEY)!.onExecuted = seen;
      const executed = (prompt_id?: string) => ({ node: '3', display_node: '3', ...(prompt_id ? { prompt_id } : {}), output: { text: [prompt_id ?? 'unowned'] } });
      domHost.dispatchMessage('executed', executed('parked-prompt'));
      expect(seen).not.toHaveBeenCalled();
      expect((app as any).nodeOutputs['3']).toBeUndefined();
      // The tab's own run, a run nobody is known to own, and one with no id still arrive.
      domHost.dispatchMessage('executed', executed('own-prompt'));
      domHost.dispatchMessage('executed', executed('stranger-prompt'));
      domHost.dispatchMessage('executed', executed());
      expect(seen.mock.calls).toEqual([[{ text: ['own-prompt'] }], [{ text: ['stranger-prompt'] }], [{ text: ['unowned'] }]]);
    } finally {
      useWorkflowStore.setState({ promptToSession: {}, activeSessionId: null });
    }
  });

  it('hands extensions the status and executing events in stock\'s shapes', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const { api } = await import('../runtime/app');
    const seen: unknown[] = [];
    const listen = (event: Event) => seen.push((event as CustomEvent).detail);
    api.addEventListener('status', listen);
    api.addEventListener('executing', listen);
    domHost.dispatchMessage('status', { status: { exec_info: { queue_remaining: 2 } }, sid: 'abc' });
    domHost.dispatchMessage('executing', { node: '10:3', display_node: '10', prompt_id: 'p' });
    domHost.dispatchMessage('executing', { node: null, prompt_id: 'p' });
    api.removeEventListener('status', listen);
    api.removeEventListener('executing', listen);
    expect(seen).toEqual([{ exec_info: { queue_remaining: 2 } }, '10', null]);
  });

  it('writes a panel edit onto the node as the store holds it now, not as the host last saw it', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    await settle();
    const node = domHost.nodeFor(KEY) as any;
    // A card edit lands while the host has not caught up yet (it is still
    // busy, e.g. importing another pack's scripts).
    const running = domHost.running;
    domHost.running = new Promise(() => {});
    try {
      useWorkflowStore.getState().updateNodeWidget(KEY, 0, 'from card', 'title');
      await Promise.resolve();
      node.__input.value = 'edited';
      domHost.touched(KEY);
      flushDomHosts();
    } finally { domHost.running = running; }
    expect(storeNode().widgets_values).toEqual(['from card', 5, 'fixed', '{"a":1}', 'edited']);
    // The host still catches up with the card edit afterwards.
    domHost.reconcile();
    await settle();
    expect(node.widgets.find((w: any) => w.name === 'title').value).toBe('from card');
  });

  it('builds the nodes afresh when the tab loads another workflow, and drops panel edits made in the old one', async () => {
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null, workflowLoadedAt: 1 });
    await settle();
    const node = domHost.nodeFor(KEY) as any;
    const titleCallback = vi.fn();
    node.widgets.find((w: any) => w.name === 'title').callback = titleCallback;
    node.__input.value = 'edited in the old workflow';
    domHost.touched(KEY);
    // A reload or revert replaces the tab's workflow in place.
    useWorkflowStore.setState({ workflow: workflowWith([panelNode(['reloaded', 5, 'fixed', '{"a":1}', 'typed'])]), workflowLoadedAt: 2 });
    await settle();
    flushDomHosts();
    expect(storeNode().widgets_values).toEqual(['reloaded', 5, 'fixed', '{"a":1}', 'typed']);
    const rebuilt = domHost.nodeFor(KEY) as any;
    expect(rebuilt).not.toBe(node);
    expect(rebuilt.__input.value).toBe('typed');
    expect(titleCallback).not.toHaveBeenCalled();
  });

  it('writes an edit still pending at a tab switch to the tab that was parked', async () => {
    const original = workflowWith([panelNode()]);
    useWorkflowStore.setState({ workflow: original, nodeTypes, activeSessionId: 'tab-a', workflowLoadedAt: 1, parkedSessions: {} });
    await settle();
    const node = domHost.nodeFor(KEY) as any;
    node.__input.value = 'edited before switching';
    domHost.touched(KEY);
    useWorkflowStore.setState({
      workflow: workflowWith([panelNode(['other tab', 1, 'fixed', '{}', 'other'])]),
      activeSessionId: 'tab-b',
      workflowLoadedAt: 2,
      parkedSessions: { 'tab-a': { workflow: original, workflowLoadedAt: 1 } as any },
    });
    await settle();
    const parked = useWorkflowStore.getState().parkedSessions['tab-a'].workflow!;
    expect(parked.nodes[0].widgets_values).toEqual(['hello', 5, 'fixed', '{"a":1}', 'edited before switching']);
    expect(storeNode().widgets_values).toEqual(['other tab', 1, 'fixed', '{}', 'other']);
    useWorkflowStore.setState({ activeSessionId: null, parkedSessions: {} });
  });

  it('leaves a node type the app draws itself to the app, even when its pack decorates every node', async () => {
    const NATIVE = 'mxSlider';
    const everyNode = {
      name: 'test.every-node',
      nodeCreated(node: any) {
        if (node.comfyClass !== NATIVE) return;
        node.addDOMWidget('decor', 'decor', document.createElement('div'), { getValue: () => 'decorated', setValue() {} });
        node.properties.normalized = true;
      },
    };
    const { app } = await import('../runtime/app');
    app.registerExtension(everyNode);
    const types = { ...nodeTypes, [NATIVE]: { name: NATIVE, display_name: 'Native', description: '', category: 'test', python_module: 'custom_nodes.PanelPack', input: { required: { text: ['STRING', {}] } }, output: [] } } as unknown as NodeTypes;
    const native = { ...panelNode(), id: 7, type: NATIVE, widgets_values: ['kept'] };
    useWorkflowStore.setState({ workflow: workflowWith([panelNode(), native]), nodeTypes: types, activeSessionId: null });
    await settle();
    flushDomHosts();
    expect(useDomHostStore.getState().entries['root/node:7']).toBeUndefined();
    const stored = useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 7)!;
    expect(stored.widgets_values).toEqual(['kept']);
    expect(stored.properties).toEqual({});
  });

  it('writes modes a panel sets, on its own node and on others, without undoing the app\'s', async () => {
    const plain = { ...panelNode(), id: 4, type: 'PlainNode', widgets_values: [1] };
    useWorkflowStore.setState({ workflow: workflowWith([panelNode(), plain]), nodeTypes, activeSessionId: null });
    await settle();
    const modes = () => Object.fromEntries(useWorkflowStore.getState().workflow!.nodes.map((n) => [n.id, n.mode]));
    const node = domHost.nodeFor(KEY) as any;
    // A bypasser panel: mutes another node and bypasses itself.
    node.graph.getNodeById(4).mode = 2;
    node.mode = 4;
    flushDomHosts();
    expect(modes()).toEqual({ 3: 4, 4: 2 });
    await settle();
    // The app turns node 4 back on; the stand-in follows rather than winning.
    useWorkflowStore.setState((s) => ({ workflow: { ...s.workflow!, nodes: s.workflow!.nodes.map((n) => (n.id === 4 ? { ...n, mode: 0 } : n)) } }));
    flushDomHosts();
    expect(modes()).toEqual({ 3: 4, 4: 0 });
    await settle();
    expect(node.graph.getNodeById(4).mode).toBe(0);
    expect(node.changeMode(4)).toBe(false);
  });

  it('runs a frontend-only node an extension registers, leaves it out of the prompt, and applies it before queue', async () => {
    const { LiteGraph } = await import('../runtime/app');
    const { LGraphNode } = await import('../runtime/litegraph');
    const { isUninstalledNodeType } = await import('@/utils/missingNodes');
    const { buildPromptFromWorkflow } = await import('@/utils/buildPromptFromWorkflow');
    // custom-scripts' PresetText, reduced: a virtual node whose picked value
    // is pushed into the widget it feeds when the graph is turned into a prompt.
    class PresetPicker extends LGraphNode {
      constructor(title?: string) {
        super(title);
        (this as any).isVirtualNode = true;
        this.serialize_widgets = true;
        this.addWidget('combo', 'preset', 'low', () => {}, { values: ['low', 'high'] });
        this.addOutput('value', 'INT');
        this.applyToGraph = () => {
          for (const id of this.outputs[0].links ?? []) {
            const link = this.graph!.getLink(id)!;
            const target = this.graph!.getNodeById(link.target_id)!;
            target.widgets.find((w: any) => w.name === target.inputs[link.target_slot].widget.name).value = this.widgets[0].value === 'high' ? 42 : 1;
          }
        };
      }
    }
    LiteGraph.registerNodeType('Preset Picker (test)', PresetPicker as any);
    const picker: WorkflowNode = { id: 8, type: 'Preset Picker (test)', pos: [0, 0], size: [200, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [{ name: 'value', type: 'INT', links: [7] }], properties: {}, widgets_values: ['high'] };
    const target: WorkflowNode = { ...panelNode(), id: 4, type: 'PlainNode', inputs: [{ name: 'value', type: 'INT', link: 7, widget: { name: 'value' } }], outputs: [], widgets_values: [1] };
    // Before any pack's scripts registered it, it is a missing node.
    expect(isUninstalledNodeType(picker, nodeTypes)).toBe(true);
    const workflow = { ...workflowWith([panelNode(), picker, target]), links: [[7, 8, 0, 4, 0, 'INT']] } as unknown as Workflow;
    useWorkflowStore.setState({ workflow, nodeTypes, activeSessionId: null });
    await settle();
    expect(useDomHostStore.getState().virtualTypes).toEqual({ 'Preset Picker (test)': true });
    expect(isUninstalledNodeType(picker, nodeTypes)).toBe(false);
    expect(useDomHostStore.getState().entries['root/node:8']?.status).toBe('ready');
    domHost.applyVirtualNodes();
    flushDomHosts();
    const queued = useWorkflowStore.getState().workflow!;
    expect(queued.nodes.find((n) => n.id === 4)!.widgets_values).toEqual([42]);
    const prompt = buildPromptFromWorkflow(queued, nodeTypes);
    expect(Object.keys(prompt).sort()).toEqual(['3', '4']);
    expect((prompt['4'] as any).inputs.value).toBe(42);
    useDomHostStore.setState({ virtualTypes: {} });
  });

  it('builds a new node of a type a pack registers, for the app to add', async () => {
    const { LiteGraph } = await import('../runtime/app');
    const { LGraphNode } = await import('../runtime/litegraph');
    class Switcher extends LGraphNode {
      constructor(title?: string) {
        super(title);
        (this as any).isVirtualNode = true;
        this.properties.sort = 'position';
        this.addOutput('OPT_CONNECTION', '*');
      }
    }
    LiteGraph.registerNodeType('Switcher (test)', Switcher as any);
    useWorkflowStore.setState({ workflow: workflowWith([panelNode()]), nodeTypes, activeSessionId: null });
    const state = await domHost.newNodeState('Switcher (test)', 'PanelPack');
    expect(state).toMatchObject({ inputs: [], outputs: [{ name: 'OPT_CONNECTION', type: '*' }], properties: { sort: 'position' } });
    // Stock saves no values for a node without widgets.
    expect(state).not.toHaveProperty('widgets_values');
    expect(useDomHostStore.getState().virtualTypes['Switcher (test)']).toBe(true);
    expect(await domHost.newNodeState('Not registered', 'PanelPack')).toBeNull();
    useDomHostStore.setState({ virtualTypes: {} });
  });

  describe('waiting for the host to read the saved order', () => {
    const swap = (): WorkflowNode => ({ ...panelNode(), id: 8, itemKey: 'root/node:8', type: 'SwapNode', widgets_values: ['js', 'print(1)'] } as WorkflowNode);
    const pending = () => { const { workflow, nodeTypes: types } = useWorkflowStore.getState(); return widgetOrderPending(workflow!, types!, workflow!.nodes.find((n) => n.id === 8)!); };
    afterEach(() => useDomHostStore.setState({ hostState: 'idle' }));

    it('holds a reordering pack\'s node, and its edits, until the host publishes its order', async () => {
      useDomHostStore.setState({ hostState: 'started' });
      useWorkflowStore.setState({ workflow: workflowWith([swap()]), nodeTypes, activeSessionId: null });
      expect(pending()).toBe(true);
      useWorkflowStore.getState().updateNodeWidget('root/node:8', 1, 'edited', 'code');
      expect(useWorkflowStore.getState().workflow!.nodes[0].widgets_values).toEqual(['js', 'print(1)']);
      await settle();
      expect(pending()).toBe(false);
      const workflow = useWorkflowStore.getState().workflow!;
      const node = workflow.nodes[0];
      expect(getNodeWidgetIndexMap(workflow, node)).toEqual({ language: 0, code: 1 });
      useWorkflowStore.getState().updateNodeWidget('root/node:8', 1, 'edited', 'code');
      expect(useWorkflowStore.getState().workflow!.nodes[0].widgets_values).toEqual(['js', 'edited']);
    });

    it('holds a Run until every custom node\'s order is read', async () => {
      useDomHostStore.setState({ hostState: 'started' });
      useWorkflowStore.setState({ workflow: workflowWith([swap()]), nodeTypes, activeSessionId: null });
      let released = false;
      const waiting = whenOrdersRead(() => useWorkflowStore.getState())!.then(() => { released = true; });
      await Promise.resolve();
      expect(released).toBe(false);
      await settle();
      await waiting;
      expect(released).toBe(true);
      expect(whenOrdersRead(() => useWorkflowStore.getState())).toBeNull();
    });

    it('reads a workflow that is not on screen in the order desktop saves it, as Bulk Process and a parked Run build it', async () => {
      clearTypeWidgetOrders();
      const offscreen = workflowWith([{ ...swap(), itemKey: undefined }]);
      const promptCode = () => (buildPromptFromWorkflow(offscreen, nodeTypes) as any)['8'].inputs.code;
      // Read by schema slot, `code` is the first value.
      expect(promptCode()).toBe('js');
      await readHostOrders(offscreen, nodeTypes);
      expect(getNodeWidgetIndexMap(offscreen, offscreen.nodes[0])).toEqual({ language: 0, code: 1 });
      expect(promptCode()).toBe('print(1)');
      // A save of another length (an older version of the pack) is read by slot.
      const older = { ...offscreen, nodes: [{ ...offscreen.nodes[0], widgets_values: ['print(1)'] }] };
      expect(getNodeWidgetIndexMap(older, older.nodes[0])).toBeNull();
      clearTypeWidgetOrders();
    });

    it('releases the probe nodes it builds to read a parked workflow', async () => {
      clearTypeWidgetOrders();
      fake.listeners = 0;
      await readHostOrders(workflowWith([{ ...swap(), itemKey: undefined }]), nodeTypes);
      expect(fake.listeners).toBe(0);
      clearTypeWidgetOrders();
    });

    it('has a Run of a parked tab read the host\'s order first, and send the values as desktop saved them', async () => {
      clearTypeWidgetOrders();
      const parkedWorkflow = workflowWith([{ ...swap(), itemKey: undefined }]);
      useWorkflowStore.setState({ workflow: workflowWith([]), nodeTypes, activeSessionId: 'active', parkedSessions: { parked: { workflow: parkedWorkflow } as never } });
      const original = globalThis.fetch;
      const posted = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async () => ({ ok: true, json: async () => ({ prompt_id: 'p' }) }));
      vi.stubGlobal('fetch', posted);
      try {
        await useWorkflowStore.getState().queueWorkflow(1, 'parked');
        const call = posted.mock.calls.find(([url]) => String(url) === '/api/prompt');
        expect(JSON.parse(String(call![1]!.body)).prompt['8'].inputs.code).toBe('print(1)');
      } finally {
        vi.stubGlobal('fetch', original);
        useWorkflowStore.setState({ parkedSessions: {}, activeSessionId: null });
        clearTypeWidgetOrders();
      }
    });

    it('has queueWorkflow wait for the order, then queue', async () => {
      useDomHostStore.setState({ hostState: 'started' });
      // The host is busy with something else until released.
      domHost.running = new Promise(() => {});
      useWorkflowStore.setState({ workflow: workflowWith([swap()]), nodeTypes, activeSessionId: null });
      const original = globalThis.fetch;
      const posted = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
      vi.stubGlobal('fetch', posted);
      try {
        const run = useWorkflowStore.getState().queueWorkflow(1);
        await new Promise((resolve) => setTimeout(resolve, 20));
        const urls = () => (posted.mock.calls as unknown[][]).map(([url]) => String(url));
        expect(urls()).not.toContain('/api/prompt');
        domHost.running = null;
        domHost.reconcile();
        await settle();
        await run;
        expect(urls()).toContain('/api/prompt');
      } finally { vi.stubGlobal('fetch', original); }
    });

    it('reads a node whose class never registers by schema slot, so nothing waits on it', async () => {
      useDomHostStore.setState({ hostState: 'started' });
      const ghost = { ...swap(), id: 8, type: 'GhostNode', itemKey: 'root/node:8' } as WorkflowNode;
      useWorkflowStore.setState({ workflow: workflowWith([panelNode(), ghost]), nodeTypes, activeSessionId: null });
      expect(pending()).toBe(true);
      await settle();
      expect(pending()).toBe(false);
      expect(whenOrdersRead(() => useWorkflowStore.getState())).toBeNull();
    });

    it('waits on nothing once the host has failed', () => {
      useDomHostStore.setState({ hostState: 'failed' });
      useWorkflowStore.setState({ workflow: workflowWith([swap()]), nodeTypes, activeSessionId: null });
      expect(pending()).toBe(false);
      useWorkflowStore.getState().updateNodeWidget('root/node:8', 1, 'edited', 'code');
      expect(useWorkflowStore.getState().workflow!.nodes[0].widgets_values).toEqual(['js', 'edited']);
    });

    it('gives a node the app added the values the host builds, in the order desktop saves them', async () => {
      useDomHostStore.setState({ hostState: 'started' });
      const added = { ...swap(), widgets_values: [''] } as WorkflowNode;
      noteNodeAdded('root/node:8', added);
      useWorkflowStore.setState({ workflow: workflowWith([added]), nodeTypes, activeSessionId: null });
      await settle();
      flushDomHosts();
      expect(useWorkflowStore.getState().workflow!.nodes[0].widgets_values).toEqual(['python', '']);
      expect(pending()).toBe(false);
    });
  });

  describe('slot edits from a panel', () => {
    // A dynamic-inputs pack: grows an input when the node is created, and
    // reshapes the node from its panel later.
    const slotTypes = {
      ...nodeTypes,
      SlotNode: { name: 'SlotNode', display_name: 'Slots', description: '', category: 'test', python_module: 'custom_nodes.PanelPack', input: { required: { value: ['INT', {}] } }, output: ['IMAGE'], output_name: ['r'] },
    } as unknown as NodeTypes;
    const slotNode = (inputs: WorkflowNode['inputs']): WorkflowNode =>
      ({ id: 6, type: 'SlotNode', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs, outputs: [{ name: 'r', type: 'IMAGE', links: null }], properties: {}, widgets_values: [1] });
    const source: WorkflowNode = { id: 5, type: 'PlainNode', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [{ name: 'o', type: 'IMAGE', links: [1, 2] }], properties: {}, widgets_values: [0] };
    const linked = () => ({
      ...workflowWith([source, slotNode([{ name: 'a', type: 'IMAGE', link: 1 }, { name: 'b', type: 'IMAGE', link: 2 }])]),
      links: [[1, 5, 0, 6, 0, 'IMAGE'], [2, 5, 0, 6, 1, 'IMAGE']],
      last_link_id: 2,
    }) as unknown as Workflow;
    const node6 = () => useWorkflowStore.getState().workflow!.nodes.find((n) => n.id === 6)!;

    beforeAll(async () => {
      const { app } = await import('../runtime/app');
      app.registerExtension({
        name: 'test.slots',
        nodeCreated(node: any) {
          if (node.comfyClass !== 'SlotNode') return;
          node.addDOMWidget('panel', 'panel', document.createElement('div'), { getValue: () => null, setValue() {} }).serialize = false;
          if (!node.inputs.some((i: any) => i.name === 'image_1')) node.addInput('image_1', 'IMAGE');
        },
      });
    });

    it('writes added and removed slots, carrying links to their new index', async () => {
      useWorkflowStore.setState({ workflow: linked(), nodeTypes: slotTypes, activeSessionId: null });
      await settle();
      const before = useWorkflowStore.getState().workflow;
      flushDomHosts();
      // Loading is not an edit.
      expect(useWorkflowStore.getState().workflow).toBe(before);
      const node = domHost.nodeFor('root/node:6') as any;
      node.removeInput(0);
      node.addInput('c', 'IMAGE');
      node.outputs[0].label = 'result';
      flushDomHosts();
      const saved = node6();
      expect(saved.inputs).toEqual([{ name: 'b', type: 'IMAGE', link: 2 }, { name: 'c', type: 'IMAGE', link: null }]);
      expect(saved.outputs).toEqual([{ name: 'r', type: 'IMAGE', links: null, label: 'result' }]);
      const workflow = useWorkflowStore.getState().workflow!;
      expect(workflow.links).toEqual([[2, 5, 0, 6, 0, 'IMAGE']]);
      expect(workflow.nodes.find((n) => n.id === 5)!.outputs[0].links).toEqual([2]);
      // Its own write is not an outside reshape: the node is kept, and nothing more is written.
      await settle();
      expect(domHost.nodeFor('root/node:6')).toBe(node);
      const after = useWorkflowStore.getState().workflow;
      flushDomHosts();
      expect(useWorkflowStore.getState().workflow).toBe(after);
    });

    it('writes a disconnect made from the panel', async () => {
      useWorkflowStore.setState({ workflow: linked(), nodeTypes: slotTypes, activeSessionId: null });
      await settle();
      const node = domHost.nodeFor('root/node:6') as any;
      node.disconnectInput(1);
      // Gone from the stand-in graph too, at both ends.
      expect(node.graph.getLink(2)).toBeNull();
      expect(node.graph.getNodeById(5).outputs[0].links).toEqual([1]);
      flushDomHosts();
      expect(node6().inputs.map((i) => i.link)).toEqual([1, null]);
      expect(useWorkflowStore.getState().workflow!.links).toEqual([[1, 5, 0, 6, 0, 'IMAGE']]);
    });

    it('rebuilds a node the app reshaped instead of writing stale slots over it', async () => {
      useWorkflowStore.setState({ workflow: linked(), nodeTypes: slotTypes, activeSessionId: null });
      await settle();
      const node = domHost.nodeFor('root/node:6');
      const grown = [...node6().inputs, { name: 'd', type: 'IMAGE', link: null }];
      useWorkflowStore.setState((s) => ({ workflow: { ...s.workflow!, nodes: s.workflow!.nodes.map((n) => (n.id === 6 ? { ...n, inputs: grown } : n)) } }));
      await settle();
      expect(domHost.nodeFor('root/node:6')).not.toBe(node);
      flushDomHosts();
      expect(node6().inputs.map((i) => i.name)).toEqual(['a', 'b', 'd']);
    });

    it('saves the slots a new node grew when it was created, not its widget inputs', async () => {
      const added = slotNode([]);
      noteNodeAdded('root/node:6', added);
      useWorkflowStore.setState({ workflow: workflowWith([added]), nodeTypes: slotTypes, activeSessionId: null });
      await settle();
      flushDomHosts();
      expect(node6().inputs).toEqual([{ name: 'image_1', type: 'IMAGE', link: null }]);
    });
  });

  describe('an edit whose subgraph definition is gone', () => {
    const setupScopes = async () => {
      const workflow = {
        ...workflowWith([panelNode(['root title', 5, 'fixed', 'root state', 'root panel']), { ...panelNode([]), id: 10, type: 'sg-1' }]),
        definitions: { subgraphs: [{ id: 'sg-1', itemKey: 'root/subgraph:sg-1', name: 'Sub', nodes: [panelNode(['inner title', 5, 'fixed', 'inner state', 'inner panel'])], links: [], inputs: [], outputs: [] }] },
      } as unknown as Workflow;
      useWorkflowStore.setState({ workflow, originalWorkflow: structuredClone(workflow), nodeTypes, activeSessionId: 'scopes', workflowLoadedAt: 19 });
      await settle();
    };

    it('is dropped, not written into a root node with the same id', async () => {
      await setupScopes();
      const innerKey = 'root/subgraph:sg-1/node:3';
      panelWidget('state', innerKey).value = 'new inner state';
      domHost.touched(innerKey);
      useWorkflowStore.getState().deleteContainer('root/subgraph:sg-1', { deleteNodes: true });
      expect(useWorkflowStore.getState().workflow!.definitions!.subgraphs).toHaveLength(0);
      flushDomHosts();
      expect((storeNode().widgets_values as any[])[3]).toBe('root state');
    });

    it('still writes an edit of the root node and of a node in a definition that remains', async () => {
      await setupScopes();
      const innerKey = 'root/subgraph:sg-1/node:3';
      panelWidget('state', innerKey).value = 'new inner state';
      panelWidget('state').value = 'new root state';
      domHost.touched(innerKey);
      domHost.touched(KEY);
      flushDomHosts();
      const inner = useWorkflowStore.getState().workflow!.definitions!.subgraphs![0].nodes![0];
      expect((inner.widgets_values as any[])[3]).toBe('new inner state');
      expect((storeNode().widgets_values as any[])[3]).toBe('new root state');
    });
  });
});
