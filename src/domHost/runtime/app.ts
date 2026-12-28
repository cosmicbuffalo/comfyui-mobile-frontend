/* eslint-disable @typescript-eslint/no-explicit-any */
// The `app` and `api` objects desktop extensions import from /scripts/app.js
// and /scripts/api.js. ComfyUI serves those paths as one-line shims that read
// `window.comfyAPI.<module>.<export>`, so installing these objects there is
// all an unmodified extension needs to bind to this runtime.

import { getComfySettings, setComfySetting } from '@/api/comfySettingsClient';
import { clientId as appClientId } from '@/api/client/clientIdentity';
import { beginChainBottom, chainIdle, currentChainEntry, domHostSocket, expireChainEntry, settleChainEntry } from '../bridge';
import { LGraph, LGraphCanvas, LGraphNode, LLink, LiteGraphConstants, NODE_COLORS } from './litegraph';
import { recordMissing, tracked } from './tracking';
import { showContextMenu, closeAllContextMenus, showToast, showDialog, closeDialog } from './chrome';
import { installRefusalWatch } from './refusals';
import { customWidgetConstructors } from '@/utils/workflowInputs/socketTypes';
import type { ExtensionRuntime } from './nodeClasses';

export interface ComfyExtension {
  name: string;
  [hook: string]: unknown;
}

export interface QueueHandlers {
  /** Runs the app's own Run action. */
  queue(count: number, front: boolean): Promise<boolean>;
  /** The current prompt, as stock's graphToPrompt returns it. */
  graphToPrompt(): Promise<{ output: Record<string, unknown>; workflow: unknown }>;
}

const extensions: ComfyExtension[] = [];
let coreWidgetConstructors: Record<string, any> = {};

/** ComfyWidgets, which lives with the stock module stand-ins. */
export function setCoreWidgets(widgets: Record<string, any>) {
  coreWidgetConstructors = widgets;
}
const settingsCache: Record<string, unknown> = {};
const settingDefaults: Record<string, unknown> = {};
const settingListeners = new Map<string, Set<(value: unknown, previous: unknown) => void>>();
let queueHandlers: QueueHandlers | null = null;

export function setQueueHandlers(handlers: QueueHandlers | null) { queueHandlers = handlers; }

// ---- queue wrappers ---------------------------------------------------------
//
// Extensions wrap app.queuePrompt, app.graphToPrompt and api.queuePrompt to
// add to what Run sends (metadata, widget maps, settings) or to drive Run
// themselves. The app builds and sends its own prompts, so the host offers
// each prompt it is about to send to those wrappers (passPromptThrough), and
// the app's Run goes through a wrapped app.queuePrompt (queueThrough). The
// stock implementations at the bottom of each chain hand back to the app.
//
// Packs whose queue-time behaviour the app ports natively keep their wrappers
// out: running both would apply the same hook twice.

/** Web keys of packs the app's own queue path already covers. */
export const NATIVE_QUEUE_PACKS: ReadonlySet<string> = new Set([
  'cg-use-everywhere',
  'feihou-toolbox',
]);

let runningPack: string | null = null;
const extensionPacks = new WeakMap<object, string>();

/** Runs `fn` with assignments it makes attributed to `pack`. */
export function attributeTo<T>(pack: string | null, fn: () => T): T {
  const previous = runningPack;
  runningPack = pack;
  try { return fn(); } finally { runningPack = previous; }
}

/** Marks the start/end of a pack's scripts loading (imports are awaited, so not a closure). */
export function setLoadingPack(pack: string | null) { runningPack = pack; }

/** How long a pack's scripts, or one awaited extension hook, may take before it counts as a load error. */
export const EXTENSION_WAIT_LIMIT_MS = 120_000;

/** Resolves with the limit's message instead of the value when the wait runs out. */
export function withinWaitLimit<T>(work: Promise<T>, message: string): Promise<T | { limit: string }> {
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<{ limit: string }>((resolve) => { timer = setTimeout(() => resolve({ limit: message }), EXTENSION_WAIT_LIMIT_MS); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

let hookLimitHandler: ((pack: string | null, message: string) => void) | null = null;
/** Told when an awaited hook of a pack's extension ran out of time. */
export function setHookLimitHandler(handler: typeof hookLimitHandler) { hookLimitHandler = handler; }

/** Waits for an extension's hook; a hook still pending at the limit is reported and no longer waited for. */
async function awaitHook<T>(extension: ComfyExtension, method: string, work: Promise<T>): Promise<T | undefined> {
  const message = `${extension.name}.${method} did not finish within ${EXTENSION_WAIT_LIMIT_MS / 1000} seconds`;
  const result = await withinWaitLimit(work, message);
  if (result && typeof result === 'object' && 'limit' in result && (result as { limit: unknown }).limit === message) {
    console.error(`[mobile extension host] ${message}`);
    hookLimitHandler?.(extensionPacks.get(extension) ?? null, message);
    return undefined;
  }
  return result as T;
}

const callHook = (extension: ComfyExtension, fn: (...a: unknown[]) => unknown, args: unknown[]) =>
  attributeTo(extensionPacks.get(extension) ?? null, () => fn.call(extension, ...args, app));

type Prompt = { output: Record<string, unknown>; workflow: any };
let pendingPrompt: Prompt | null = null;
/** Stock's QueuePromptOptions: what api.queuePrompt's third argument carries. */
export interface QueuePromptOptions { partialExecutionTargets?: string[]; previewMethod?: string }
export type SendPrompt = (data: Prompt, number: number, options?: QueuePromptOptions) => Promise<Response>;
let pendingSend: SendPrompt | null = null;
let sentResponse: Response | null = null;
let insideRun = 0;

function wrappable<T extends object>(target: T, key: string, original: (...args: any[]) => any) {
  let current = original;
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get: () => current,
    set(value) {
      if (runningPack && NATIVE_QUEUE_PACKS.has(runningPack)) {
        console.info(`[mobile extension host] ${runningPack}: ${key} wrapper skipped, the app handles this pack's queue behaviour itself`);
        return;
      }
      current = value;
    },
  });
  return () => current !== original;
}

/**
 * The prompt the app is about to send, offered to the extensions' wrappers.
 * Null when no wrapper is installed (the app sends it as it is). Otherwise
 * the response of the send the chain made, or null when a wrapper chose not
 * to queue.
 */
export async function passPromptThrough(prompt: Prompt, number: number, send: SendPrompt): Promise<{ response: Response | null } | null> {
  if (!graphToPromptWrapped() && !apiQueueWrapped()) return null;
  // One run at a time: the wrappers reach this run's prompt and send through
  // module state, which a second run started while a wrapper awaits would
  // overwrite.
  const previous = promptRunLock;
  let release!: () => void;
  promptRunLock = new Promise<void>((resolve) => { release = resolve; });
  try {
    await previous;
    return await passPromptThroughNow(prompt, number, send);
  } finally {
    release();
  }
}

let promptRunLock: Promise<void> = Promise.resolve();

async function passPromptThroughNow(prompt: Prompt, number: number, send: SendPrompt): Promise<{ response: Response | null } | null> {
  const viaGraph = graphToPromptWrapped();
  const viaApi = apiQueueWrapped();
  if (!viaGraph && !viaApi) return null;
  let data = prompt;
  if (viaGraph) {
    pendingPrompt = prompt;
    try { data = (await app.graphToPrompt()) as Prompt; } finally { pendingPrompt = null; }
    if (!data?.output) return { response: null };
  }
  if (!viaApi) return { response: await send(data, number) };
  pendingSend = send;
  sentResponse = null;
  try {
    await api.queuePrompt(number, data, undefined);
  } catch (error) {
    // Stock throws on a rejected prompt; the app reads the rejection itself.
    if (!sentResponse) throw error;
  } finally {
    pendingSend = null;
  }
  const response = sentResponse;
  sentResponse = null;
  return { response };
}

/** Run through a wrapped app.queuePrompt; null when there is none, or Run is already inside it. */
export function queueThrough(count: number, front: boolean): Promise<boolean> | null {
  if (insideRun || !appQueueWrapped()) return null;
  const chain = currentChainEntry();
  // A wrapper that never settles must not hold every later Run. Only the
  // wrapper's own waiting counts: the limit pauses while the app's queue runs
  // at the bottom, which posts for as long as the batch takes.
  const message = `app.queuePrompt did not finish within ${EXTENSION_WAIT_LIMIT_MS / 1000} seconds`;
  return new Promise<boolean>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const disarm = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
    const arm = () => {
      disarm();
      timer = setTimeout(() => {
        expired = true;
        if (chain) expireChainEntry(chain);
        reject(new Error(message));
      }, EXTENSION_WAIT_LIMIT_MS);
    };
    // Set before the wrapper runs: it may reach the bottom synchronously.
    if (chain) chain.onBottom = (active) => { if (expired) return; if (active) disarm(); else arm(); };
    arm();
    // Stock lets a wrapper's exception propagate and queues nothing, however it is thrown.
    let work: Promise<unknown>;
    try { work = Promise.resolve(app.queuePrompt(front ? -1 : 0, count)); } catch (error) { work = Promise.reject(error); }
    work.then(async (value) => {
      disarm();
      if (expired) return;
      if (!chain) { resolve(value !== false); return; }
      // The Run's result is what the app's own queue made of it; a wrapper that
      // never called through queued nothing, whatever it returned.
      await chainIdle(chain);
      resolve(chain.reached && chain.queued);
    }, (error) => { disarm(); if (!expired) reject(error); })
      .finally(() => { if (chain) settleChainEntry(chain); });
  });
}

let graphToPromptWrapped = () => false;
let apiQueueWrapped = () => false;
let appQueueWrapped = () => false;

export async function loadSettings() {
  let loaded: Record<string, unknown> = {};
  try { loaded = await getComfySettings(); } catch { /* keep none */ }
  // Refilled in place: app.ui.settings.settingsLookup holds this object.
  for (const key of Object.keys(settingsCache)) delete settingsCache[key];
  Object.assign(settingsCache, loaded);
}

function getSetting(id: string, fallback?: unknown) {
  if (id in settingsCache) return settingsCache[id];
  if (id in settingDefaults) return settingDefaults[id];
  return fallback;
}

async function setSetting(id: string, value: unknown) {
  const previous = getSetting(id);
  settingsCache[id] = value;
  for (const listener of settingListeners.get(id) ?? []) listener(value, previous);
  try { await setComfySetting(id, value); } catch (error) { console.warn('[mobile extension host] setting not saved', id, error); }
}

// ---- api --------------------------------------------------------------------

// Composes an EventTarget instead of extending one: native methods reject a
// Proxy as `this`, and the shim is reached through the access tracker.
class ComfyApiShim {
  __events = new EventTarget();
  api_host = typeof location === 'undefined' ? '' : location.host;
  api_base = '';
  initialClientId: string | null = null;
  user = '';
  get socket() { return domHostSocket(); }
  reportedUnknownMessageTypes = new Set<string>();
  __clientId: string | null = null;

  get clientId() { return this.__clientId ?? appClientId; }
  set clientId(value: string | null) { this.__clientId = value; this.initialClientId ??= value; }

  apiURL(route: string) { return route.startsWith('/api') ? this.api_base + route : `${this.api_base}/api${route}`; }
  fileURL(route: string) { return `${this.api_base}${route}`; }
  internalURL(route: string) { return `${this.api_base}/internal${route}`; }

  fetchApi(route: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers ?? {});
    if (this.user) headers.set('Comfy-User', this.user);
    return fetch(this.apiURL(route), { cache: 'no-cache', ...options, headers });
  }

  addEventListener(type: string, callback: any, options?: any) { this.__events.addEventListener(type, callback, options); }
  removeEventListener(type: string, callback: any, options?: any) { this.__events.removeEventListener(type, callback, options); }
  dispatchEvent(event: Event) { return this.__events.dispatchEvent(event); }
  dispatchCustomEvent(type: string, detail?: unknown) {
    return this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async getExtensions() { return (await this.fetchApi('/extensions', { cache: 'no-store' })).json(); }
  async getNodeDefs() { return (await this.fetchApi('/object_info', { cache: 'no-store' })).json(); }
  async getEmbeddings() { return (await this.fetchApi('/embeddings', { cache: 'no-store' })).json(); }
  async getModelFolders() { return (await this.fetchApi('/models')).json(); }
  async getModels(folder: string) { return (await this.fetchApi(`/models/${encodeURIComponent(folder)}`)).json(); }
  async getLoras() { return this.getModels('loras'); }
  async getSystemStats() { return (await this.fetchApi('/system_stats')).json(); }
  async getHistory(maxItems = 200) { return { History: Object.values(await (await this.fetchApi(`/history?max_items=${maxItems}`)).json()) }; }
  async getQueue() {
    const data = await (await this.fetchApi('/queue')).json();
    return { Running: data.queue_running ?? [], Pending: data.queue_pending ?? [] };
  }
  async getSetting(id: string) { return getSetting(id); }
  async storeSetting(id: string, value: unknown) { return setSetting(id, value); }
  async getSettings() { return { ...settingsCache }; }
  async getUserData(file: string, options?: RequestInit) { return this.fetchApi(`/userdata/${encodeURIComponent(file)}`, options); }
  async storeUserData(file: string, data: unknown, options: { overwrite?: boolean; stringify?: boolean; throwOnError?: boolean } = {}) {
    const { overwrite = true, stringify = true } = options;
    return this.fetchApi(`/userdata/${encodeURIComponent(file)}?overwrite=${overwrite}`, { method: 'POST', body: stringify ? JSON.stringify(data) : (data as BodyInit) });
  }
  async deleteItem(type: string, id: string) { return this.fetchApi(`/${type}`, { method: 'POST', body: JSON.stringify({ delete: [id] }) }); }
  async clearItems(type: string) { return this.fetchApi(`/${type}`, { method: 'POST', body: JSON.stringify({ clear: true }) }); }
  async interrupt() { return this.fetchApi('/interrupt', { method: 'POST' }); }
  serverSupportsFeature() { return false; }
  getServerFeature(_name: string, fallback?: unknown) { return fallback; }

  async queuePrompt(number: number, data: { output: unknown; workflow: unknown }, options?: QueuePromptOptions) {
    if (pendingSend) {
      const response = await pendingSend(data as Prompt, number, options);
      sentResponse = response;
      const json = await response.clone().json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(typeof json?.error === 'string' ? json.error : 'Prompt rejected'), { response: json });
      return json;
    }
    const body: Record<string, unknown> = {
      client_id: this.clientId ?? '',
      prompt: data.output,
      ...(options?.partialExecutionTargets && { partial_execution_targets: options.partialExecutionTargets }),
      extra_data: {
        extra_pnginfo: { workflow: data.workflow },
        ...(options?.previewMethod && options.previewMethod !== 'default' && { preview_method: options.previewMethod }),
      },
    };
    if (number === -1) body.front = true; else if (number !== 0) body.number = number;
    const response = await this.fetchApi('/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await response.text());
    return response.json();
  }
}

const apiTarget = new ComfyApiShim();
apiQueueWrapped = wrappable(apiTarget, 'queuePrompt', ComfyApiShim.prototype.queuePrompt);
export const api = tracked(apiTarget, 'api', (key) => recordMissing(`api.${key}`));

// ---- app --------------------------------------------------------------------

const emptyGraph = new LGraph();
let rootGraph: LGraph = emptyGraph;
const canvas = new LGraphCanvas(emptyGraph);

export function setRootGraph(graph: LGraph | null) {
  rootGraph = graph ?? emptyGraph;
  canvas.setGraph(rootGraph);
}

function settingsApi() {
  return {
    getSettingValue: (id: string, fallback?: unknown) => getSetting(id, fallback),
    setSettingValue: (id: string, value: unknown) => { void setSetting(id, value); },
    setSettingValueAsync: (id: string, value: unknown) => setSetting(id, value),
    get: (id: string) => getSetting(id),
    set: (id: string, value: unknown) => setSetting(id, value),
    addSetting: (setting: { id: string; defaultValue?: unknown; onChange?: (value: unknown, previous: unknown) => void }) => {
      if (!setting?.id) return;
      settingDefaults[setting.id] = setting.defaultValue;
      if (setting.onChange) addSettingListener(setting.id, setting.onChange);
      setting.onChange?.(getSetting(setting.id), undefined);
      return { get value() { return getSetting(setting.id); }, set value(v) { void setSetting(setting.id, v); } };
    },
    addEventListener: (type: string, listener: (event: CustomEvent) => void) => {
      if (!type.endsWith('.change')) return;
      addSettingListener(type.slice(0, -'.change'.length), (value, previous) => listener(new CustomEvent(type, { detail: { value, oldValue: previous } })));
    },
    settingsLookup: settingsCache,
  };
}

function addSettingListener(id: string, listener: (value: unknown, previous: unknown) => void) {
  const set = settingListeners.get(id) ?? new Set();
  set.add(listener);
  settingListeners.set(id, set);
}

function registerSettings(extension: ComfyExtension) {
  const settings = extension.settings;
  if (!Array.isArray(settings)) return;
  for (const setting of settings) {
    if (setting?.id) {
      settingDefaults[setting.id] = setting.defaultValue;
      if (typeof setting.onChange === 'function') addSettingListener(setting.id, setting.onChange);
    }
  }
}

const settings = settingsApi();

const appTarget: Record<string, any> = {
  get graph() { return rootGraph; },
  get rootGraph() { return rootGraph; },
  canvas,
  get canvasEl() { return canvas.canvas; },
  api,
  extensions,
  nodeOutputs: {} as Record<string, unknown>,
  nodePreviewImages: {} as Record<string, unknown>,
  configuringGraph: false,
  runningNodeId: null,
  lastNodeErrors: null,
  lastExecutionError: null,
  dragOverNode: null,
  processingQueue: false,
  vueAppReady: true,
  isApiJson: (data: unknown) => !!data && typeof data === 'object' && Object.values(data as object).every((v) => v && typeof v === 'object' && 'class_type' in v),
  ui: {
    settings,
    dialog: { show: (content: unknown) => showDialog(content), close: () => closeDialog() },
    menuContainer: typeof document === 'undefined' ? null : document.createElement('div'),
    lastQueueSize: 0,
  },
  menu: { settingsGroup: { element: typeof document === 'undefined' ? null : document.createElement('div') } },
  extensionManager: {
    setting: settings,
    toast: { add: (message: unknown) => showToast(message), addAlert: (text: string) => showToast({ severity: 'warn', detail: text }), remove() {}, removeAll() {} },
    dialog: {
      confirm: async ({ title, message }: { title?: string; message?: string }) => window.confirm([title, message].filter(Boolean).join('\n\n')),
      prompt: async ({ title, message, defaultValue }: { title?: string; message?: string; defaultValue?: string }) => window.prompt([title, message].filter(Boolean).join('\n\n'), defaultValue ?? ''),
      showExtensionDialog: (content: unknown) => showDialog(content),
    },
    command: { execute: (id: string) => recordMissing(`extensionManager.command.execute(${id})`), commands: [] },
    registerSidebarTab: () => recordMissing('extensionManager.registerSidebarTab'),
    unregisterSidebarTab: () => {},
    registerBottomPanelTab: () => recordMissing('extensionManager.registerBottomPanelTab'),
  },
  /** ComfyApp.widgets: extensions' custom widgets, with the core ones over them. */
  get widgets() {
    return Object.assign({}, customWidgetConstructors, coreWidgetConstructors);
  },
  registerExtension(extension: ComfyExtension) {
    if (!extension?.name) throw new Error("Extensions must have a 'name' property.");
    if (extensions.some((e) => e.name === extension.name)) throw new Error(`Extension named '${extension.name}' already registered.`);
    extensions.push(extension);
    if (runningPack) extensionPacks.set(extension, runningPack);
    registerSettings(extension);
    if (typeof extension.getCustomWidgets === 'function') {
      void Promise.resolve().then(async () => {
        try { Object.assign(customWidgetConstructors, await (extension.getCustomWidgets as any)(app)); } catch (error) { console.warn('[mobile extension host] getCustomWidgets failed', extension.name, error); }
      });
    }
  },
  async queuePrompt(number = 0, batchCount = 1) {
    if (!queueHandlers) { recordMissing('app.queuePrompt'); return false; }
    // A call from a Run that already timed out queues nothing.
    const call = beginChainBottom();
    if (call?.refused) return false;
    insideRun += 1;
    let queued = false;
    try {
      queued = (await queueHandlers.queue(Math.max(1, batchCount), number === -1)) !== false;
      return queued;
    } finally { insideRun -= 1; call?.end(queued); }
  },
  async graphToPrompt() {
    // While the app sends a prompt, the chain's bottom is that prompt.
    if (pendingPrompt) return pendingPrompt;
    if (!queueHandlers) { recordMissing('app.graphToPrompt'); return { output: {}, workflow: {} }; }
    return queueHandlers.graphToPrompt();
  },
  getPreviewFormatParam() {
    const format = getSetting('Comfy.PreviewFormat');
    return format ? `&preview=${format}` : '';
  },
  getRandParam() { return `&rand=${Math.random()}`; },
  refreshComboInNodes: async () => { recordMissing('app.refreshComboInNodes'); },
  loadGraphData: async () => { recordMissing('app.loadGraphData'); },
  loadApiJson: () => { recordMissing('app.loadApiJson'); },
  handleFile: async () => { recordMissing('app.handleFile'); },
  clean() {},
  registerNodeDef: async () => { recordMissing('app.registerNodeDef'); },
  getNodeDefs: () => api.getNodeDefs(),
  showMissingNodesError() {},
  showMissingModelsError() {},
  changeWorkflow: (callback: () => void) => callback(),
};

appQueueWrapped = wrappable(appTarget, 'queuePrompt', appTarget.queuePrompt);
graphToPromptWrapped = wrappable(appTarget, 'graphToPrompt', appTarget.graphToPrompt);
export const app = tracked(appTarget, 'app', (key) => recordMissing(`app.${key}`));

// ---- hook invocation (extensionService.invokeExtensions*) ---------------------

export function invokeSync(method: string, ...args: unknown[]) {
  const results: unknown[] = [];
  for (const extension of extensions) {
    const fn = extension[method];
    if (typeof fn !== 'function') continue;
    try { results.push(callHook(extension, fn as any, args)); } catch (error) { console.error(`[mobile extension host] ${extension.name}.${method} failed`, error); }
  }
  return results;
}

/** Every hook is called in order, then all results are awaited together, as stock does. */
export async function invokeAsync(method: string, ...args: unknown[]) {
  const pending: unknown[] = [];
  for (const extension of extensions) {
    const fn = extension[method];
    if (typeof fn !== 'function') continue;
    try {
      const result = callHook(extension, fn as any, args);
      pending.push(result && typeof (result as Promise<unknown>).then === 'function'
        ? awaitHook(extension, method, Promise.resolve(result).catch((error) => console.error(`[mobile extension host] ${extension.name}.${method} failed`, error)))
        : result);
    } catch (error) {
      console.error(`[mobile extension host] ${extension.name}.${method} failed`, error);
    }
  }
  return Promise.all(pending);
}

/** Runs a hook on only the given extensions (ones loaded after setup). */
export async function invokeOn(subset: ComfyExtension[], method: string, ...args: unknown[]) {
  return Promise.all(subset.map(async (extension) => {
    const fn = extension[method];
    if (typeof fn !== 'function') return undefined;
    try { return await awaitHook(extension, method, Promise.resolve(callHook(extension, fn as any, args))); } catch (error) { console.error(`[mobile extension host] ${extension.name}.${method} failed`, error); return undefined; }
  }));
}

export function registeredExtensions() { return [...extensions]; }

export const extensionRuntime: ExtensionRuntime = {
  invokeSync,
  invokeAsync,
  customWidgets: () => customWidgetConstructors,
  app,
};

// ---- globals ------------------------------------------------------------------

const registeredNodeTypes: Record<string, typeof LGraphNode> = {};

/** A class an extension registered with LiteGraph.registerNodeType. */
export function registeredNodeType(type: string): typeof LGraphNode | undefined { return registeredNodeTypes[type]; }

let serverNodeType: ((type: string) => unknown) | null = null;

/** How a type the server defines is looked up when no extension registered it. */
export function setServerNodeTypeLookup(lookup: ((type: string) => unknown) | null, names: (() => string[]) | null = null) {
  serverNodeType = lookup;
  serverNodeTypeNames = names;
}

let serverNodeTypeNames: (() => string[]) | null = null;

// LiteGraph.registered_node_types as packs read it. Stock registers a class
// for every node the server defines, and packs look a type up there for its
// definition (`registered_node_types[type].nodeData`), for nodes that are not
// theirs too. The host builds a class only for the types it runs, so a lookup
// of any other server type answers with that type's definition. Listing the
// registry names every server type too, as the keyed lookup finds them.
const nodeTypeRegistry = new Proxy(registeredNodeTypes, {
  get(target, key, receiver) {
    if (typeof key !== 'string' || key in target) return Reflect.get(target, key, receiver);
    return serverNodeType?.(key);
  },
  has(target, key) {
    return key in target || (typeof key === 'string' && serverNodeType?.(key) !== undefined);
  },
  ownKeys(target) {
    const keys = new Set<string | symbol>(Reflect.ownKeys(target));
    for (const name of serverNodeTypeNames?.() ?? []) keys.add(name);
    return [...keys];
  },
  getOwnPropertyDescriptor(target, key) {
    const own = Reflect.getOwnPropertyDescriptor(target, key);
    if (own || typeof key !== 'string') return own;
    const value = serverNodeType?.(key);
    return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
  },
});

let nodeFactory: ((type: string) => LGraphNode | null) | null = null;

/** How LiteGraph.createNode builds a node: the controller's node classes. */
export function setNodeFactory(factory: ((type: string) => LGraphNode | null) | null) {
  nodeFactory = factory;
}

class ContextMenu {
  root: HTMLElement | null;
  constructor(values: unknown[], options: Record<string, any> = {}) {
    this.root = showContextMenu(values, options);
  }
  close() { this.root?.remove(); this.root = null; }
  static closeAll() { closeAllContextMenus(); }
  static trigger() {}
  static isCursorOverElement() { return false; }
}

export const LiteGraph = tracked({
  ...LiteGraphConstants,
  LGraph,
  LGraphNode,
  LGraphCanvas,
  LLink,
  ContextMenu,
  registered_node_types: nodeTypeRegistry,
  Nodes: nodeTypeRegistry,
  node_images_path: '',
  searchbox_extras: {},
  slot_types_default_in: {},
  slot_types_default_out: {},
  /** LiteGraphGlobal.registerNodeType. Frontend-only types are built like any node. */
  registerNodeType(type: string, cls: typeof LGraphNode) {
    if (!cls?.prototype) throw 'Cannot register a simple object, it must be a class with a prototype';
    cls.type = type;
    cls.category = type.substring(0, type.lastIndexOf('/'));
    // Our base class carries stock's fallback title; a class without its own takes its name, as in stock.
    if (!Object.prototype.hasOwnProperty.call(cls, 'title') || !cls.title) cls.title = cls.name;
    for (const key of Object.getOwnPropertyNames(LGraphNode.prototype)) {
      if (key === 'constructor' || key in cls.prototype) continue;
      const descriptor = Object.getOwnPropertyDescriptor(LGraphNode.prototype, key);
      if (descriptor) Object.defineProperty(cls.prototype, key, descriptor);
    }
    registeredNodeTypes[type] = cls;
  },
  unregisterNodeType(type: string) { delete registeredNodeTypes[type]; },
  // Through the registry, as stock's does: a server type answers with its definition.
  getNodeType(type: string) { return nodeTypeRegistry[type]; },
  /** LiteGraphGlobal.getNodeTypesCategories. */
  getNodeTypesCategories(filter?: string) {
    const categories: Record<string, 1> = { '': 1 };
    for (const type of Object.values(registeredNodeTypes) as any[]) {
      if (type.category && !type.skip_list) {
        if (type.filter != filter) continue;
        categories[type.category] = 1;
      }
    }
    return Object.keys(categories);
  },
  /**
   * LiteGraphGlobal.createNode: a new node of that type, built as stock
   * builds one, not in any graph (packs build one to read it, as Use
   * Everywhere reads KSampler's localized input names). Adding it to a graph
   * is a graph edit the host does not perform.
   */
  createNode(type: string, title?: string, options?: Record<string, unknown>) {
    const node = nodeFactory?.(type) ?? null;
    if (!node) { recordMissing('LiteGraph.createNode'); return null; }
    if (title) node.title = title;
    if (options) for (const key in options) (node as any)[key] = options[key];
    return node;
  },
  isValidConnection(a: string, b: string) {
    if (!a || !b || a === '*' || b === '*' || a === b) return true;
    const left = String(a).toUpperCase().split(','); const right = String(b).toUpperCase().split(',');
    return left.some((t) => right.includes(t));
  },
  closeAllContextMenus,
  getTime: () => performance.now(),
  pointerListenerAdd(el: EventTarget, event: string, cb: EventListener, capture = false) { el.addEventListener(`pointer${event}`, cb, capture); },
  pointerListenerRemove(el: EventTarget, event: string, cb: EventListener, capture = false) { el.removeEventListener(`pointer${event}`, cb, capture); },
  extendClass(target: any, origin: any) { for (const key in origin) if (!(key in target)) target[key] = origin[key]; },
  uuidv4: () => crypto.randomUUID(),
  distance: (a: number[], b: number[]) => Math.hypot(b[0] - a[0], b[1] - a[1]),
  clamp: (v: number, a: number, b: number) => Math.min(b, Math.max(a, v)),
  colorToString: (c: number[]) => `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${c.length === 4 ? c[3] : 1})`,
  isInsideRectangle: (x: number, y: number, left: number, top: number, w: number, h: number) => left < x && left + w > x && top < y && top + h > y,
  NODE_COLORS,
}, 'LiteGraph', (key) => recordMissing(`LiteGraph.${key}`));

let installed = false;

/** Points the stock shim modules and LiteGraph globals at this runtime. */
export async function installGlobals(modules: Record<string, Record<string, unknown>>) {
  if (installed) return;
  installed = true;
  await loadSettings();
  const w = window as any;
  w.comfyAPI = { ...(w.comfyAPI ?? {}), ...modules };
  w.LiteGraph = LiteGraph;
  w.LGraph = LGraph;
  w.LGraphNode = LGraphNode;
  w.LGraphCanvas = LGraphCanvas;
  w.LLink = LLink;
  // Stock exposes these for extensions that use them as globals.
  w.app = app;
  Object.defineProperty(w, 'graph', { configurable: true, get: () => app.graph });
  // ComfyUI.setup: the hidden file input extensions hook (to accept more
  // file types, or to open the picker).
  if (!document.getElementById('comfy-file-input')) {
    const input = document.createElement('input');
    input.id = 'comfy-file-input';
    input.type = 'file';
    input.accept = FILE_INPUT_ACCEPT;
    input.style.display = 'none';
    document.body.append(input);
  }
  // Packs' own requests the sign-in add-on refuses get its reason in a toast.
  installRefusalWatch();
}

// The workflow file types stock's picker accepts.
const FILE_INPUT_ACCEPT = [
  '.png', '.webp', '.svg', '.avif', '.mp3', '.ogg', '.flac', '.mp4', '.mov', '.m4v', '.webm', '.glb', '.json', '.latent', '.safetensors',
  'image/png', 'image/webp', 'image/svg+xml', 'image/avif', 'audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/x-flac',
  'video/mp4', 'video/quicktime', 'video/x-m4v', 'video/webm', 'model/gltf-binary', 'application/json',
].join(',');
