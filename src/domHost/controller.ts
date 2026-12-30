/* eslint-disable @typescript-eslint/no-explicit-any */
// Runs desktop extensions against the active workflow and keeps the two in step.
//
// The workflow store stays the source of truth. Each node of the active
// workflow gets a LiteGraph-shaped stand-in that extensions decorate exactly
// as they would on desktop (constructor → nodeCreated → onNodeCreated →
// onAdded → configure → onConfigure → loadedGraphNode). Edits made through an
// extension's panel are diffed slot by slot against what the store last held
// and written back; edits made anywhere else (the card's own controls, undo)
// are applied to the stand-in, or the stand-in is rebuilt when a panel's own
// state changed underneath it.

import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { buildDefaultWidgetValues } from '@/utils/workflowInputs';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { resolveScopeForHierarchicalKey, resolveNodeByHierarchicalKey, updateNodeInScope, findSubgraph } from '@/utils/canonicalWorkflowOps';
import { registerDomHostBridge, takeAddedNode, takeRunArgs, type ResolvedPrompt } from './bridge';
import { candidateTypes, packOfType, workflowNodeTypes, type NodePackMap } from './candidates';
import { discoveryReadFailed, importPack, listExtensions, packsToRun, resolveNodePacks } from './loader';
import type { NewNodeState } from './frontendNodes';
import { STOCK_MODULES, textReplacementSource } from './runtime/modules';
import { api, app, extensionRuntime, installGlobals, invokeAsync, invokeOn, invokeSync, passPromptThrough, queueThrough, registeredNodeType, setNodeFactory, setQueueHandlers, setRootGraph, setHookLimitHandler, setServerNodeTypeLookup, type ComfyExtension } from './runtime/app';
import { LGraph, LGraphNode, LLink, setWidgetValueQuietly, type NodeHostHooks } from './runtime/litegraph';
import { createNodeClass, instantiate, setExtensionRuntime } from './runtime/nodeClasses';
import { recordMissing } from './runtime/tracking';
import { useDomHostStore, type DomHostEntry } from './store';
import { desktopSizeOf, isHiddenWidget, isPanelWidget } from './layout';
import { NATIVE_NODE_TYPES } from './nativeNodeTypes.generated';
import { planSlots, snapshotSlots, type SlotEdit, type SlotSnapshot } from './slots';
import { appDrawn, inSchemaOrder, savedOrder, savedSlots } from './savedOrder';
import { clearLiveWidgetOrder, setLiveWidgetOrder, setTypeWidgetOrder, typeWidgetOrderRead, type WidgetOrder } from '@/utils/workflowInputs/widgetOrders';
import { runUndoTransaction } from '@/utils/undoTransaction';
import { runRecord } from '@/utils/seedBump';
import { applyNodeSlotEdit } from '@/utils/nodeSlotEdit';

const FLUSH_DELAY_MS = 250;
/** Waits between repeats of a discovery read the server did not answer: a minute in all, about what a restart takes. */
const DISCOVERY_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

interface NodeHost {
  itemKey: string;
  sessionId: string | null;
  /** The workflowLoadedAt of the workflow this node was built from. */
  loadedAt: number;
  scopeId: string | null;
  node: LGraphNode;
  graph: LGraph;
  pack: string | null;
  storeNode: WorkflowNode;
  /** JSON of each widgets_values slot as the store last held it. */
  baselineValues: string[];
  /** For name-keyed widgets_values (stock's other format): JSON of each key as the store last held it. */
  baselineKeyed?: Record<string, string>;
  /** JSON of each property as the store last held it. */
  baselineProps: Record<string, string>;
  /**
   * The widget name at each position of baselineValues (savedOrder), once
   * the node is built: edits are matched by name, so a panel that reorders
   * its widgets neither loses nor misplaces one made meanwhile.
   */
  baselineOrder?: WidgetOrder | null;
  unsupported: Set<string>;
  error?: string;
  version: number;
  build: number;
  /**
   * Added by the app rather than loaded: built as stock builds a new node,
   * and saved whole once, size included, as desktop would save it.
   */
  fresh?: boolean;
  /** Which store slot each stand-in slot came from; see slots.ts. */
  slots?: SlotSnapshot;
}

let builds = 0;

const json = (value: unknown) => { try { return JSON.stringify(value === undefined ? null : value) ?? 'null'; } catch { return '"[unserializable]"'; } };
const isKeyed = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keyedJson = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).map(([key, v]) => [key, json(v)]));
/** A name-keyed widgets_values change: keys set, keys gone, and the whole dictionary for a node saved as a list. */
interface KeyedEdit { set: Record<string, unknown>; remove: string[]; whole: Record<string, unknown> }

export function hostedWidgets(node: LGraphNode) {
  return node.widgets.filter((w) => isPanelWidget(w) && !isHiddenWidget(w));
}

function hiddenWidgetNames(node: LGraphNode): string[] {
  const names = new Set<string>();
  const panelNames = new Set(node.widgets.filter(isPanelWidget).map((w) => w.name));
  for (const widget of node.widgets) {
    if (!widget.__schema) continue;
    if (isHiddenWidget(widget) || panelNames.has(widget.name)) names.add(widget.__schema.inputName);
  }
  return [...names].sort();
}


function scopesOf(workflow: Workflow) {
  return [
    { scopeId: null as string | null, nodes: workflow.nodes ?? [], links: (workflow.links ?? []).map((l) => new LLink(l[0], l[5], l[1], l[2], l[3], l[4])) },
    ...(workflow.definitions?.subgraphs ?? []).map((sg) => ({
      scopeId: sg.id,
      nodes: sg.nodes ?? [],
      links: (sg.links ?? []).map((l) => new LLink(l.id, l.type, l.origin_id, l.origin_slot, l.target_id, l.target_slot)),
      inputs: sg.inputs ?? [],
      outputs: sg.outputs ?? [],
    })),
  ];
}

/** Slot names in order: the app reshaping a node (its own dynamic inputs) changes it. */
const slotShape = (node: WorkflowNode) => json([(node.inputs ?? []).map((i) => i.name), (node.outputs ?? []).map((o) => o.name)]);

const sameOrder = (a: WidgetOrder, b: WidgetOrder) => a.length === b.length && a.every((name, i) => name === b[i]);

const keyFor = (nodeId: number, scopeId: string | null) => makeLocationPointer({ type: 'node', nodeId, subgraphId: scopeId });

class DomHostController {
  hosts = new Map<string, NodeHost>();
  graphs = new Map<string, LGraph>();
  classes = new Map<string, typeof LGraphNode>();
  definitions = new Map<string, { def: unknown; entry: unknown }>();
  sessionId: string | null = null;
  loadedAt: number | null = null;
  booted = false;
  running: Promise<void> | null = null;
  rerun = false;
  dirty = new Set<NodeHost>();
  flushTimer: ReturnType<typeof setTimeout> | null = null;
  unsubscribe: (() => void) | null = null;
  lastWorkflow: Workflow | null = null;

  start() {
    if (this.unsubscribe) return;
    setExtensionRuntime(extensionRuntime);
    registerDomHostBridge({
      // Queue and save take everything an extension decorated, including
      // values it normalized while loading (stock saves those too).
      flush: () => this.flushAll(true),
      message: (type, data) => this.dispatchMessage(type, data),
      binary: (type, data) => this.dispatchBinary(type, data),
      nodeFor: (itemKey) => this.nodeFor(itemKey),
      touched: (itemKey) => this.touched(itemKey),
      queueThrough: (count, front) => queueThrough(count, front),
      applyVirtualNodes: () => this.applyVirtualNodes(),
      runQueueHook: (name) => this.runQueueHook(name),
      serializePrompt: (output, queued, resolved) => this.serializePrompt(output, queued, resolved),
      passPromptThrough: (prompt, number, send) => passPromptThrough(prompt, number, send),
    });
    setNodeFactory((type) => this.detachedNode(type));
    // A hook that never settles is a load error of its pack, shown where load errors are.
    setHookLimitHandler((pack, message) => { if (pack) useDomHostStore.setState((s) => ({ loadErrors: { ...s.loadErrors, [pack]: message } })); });
    setServerNodeTypeLookup((type) => this.serverNodeType(type), () => Object.keys(useWorkflowStore.getState().nodeTypes ?? {}));
    setQueueHandlers({
      // The bottom of app.queuePrompt: the Run that went in, or an extension's own call.
      // Neither goes through the wrappers again (an extension's own call came through them already).
      queue: (count, front) => {
        const { sessionId, isInfiniteReEnqueue, preparing } = takeRunArgs();
        return useWorkflowStore.getState().queueWorkflow(count, sessionId, isInfiniteReEnqueue ?? false, front, undefined, preparing ?? true);
      },
      graphToPrompt: async () => {
        this.flushAll(true);
        const { workflow, nodeTypes } = useWorkflowStore.getState();
        if (!workflow || !nodeTypes) return { output: {}, workflow: {} };
        return { output: buildPromptFromWorkflow(workflow, nodeTypes), workflow };
      },
    });
    const schedule = () => queueMicrotask(() => this.reconcile());
    this.unsubscribe = useWorkflowStore.subscribe((state, prev) => {
      if (state.workflow !== prev.workflow || state.activeSessionId !== prev.activeSessionId || state.nodeTypes !== prev.nodeTypes) schedule();
    });
    schedule();
  }

  /** Serializes reconciles: one runs at a time, and the last change always gets a pass. */
  reconcile() {
    if (this.running) { this.rerun = true; return; }
    void this.exclusive(() => this.reconcileOnce()
      // A pass that found the workflow had moved on has another one queued.
      .then(() => useDomHostStore.setState(this.rerun ? { hostState: 'started' } : { hostState: 'started', settledLoadedAt: this.loadedAt ?? null }))
      .catch((error) => {
        console.error('[mobile extension host] reconcile failed', error);
        useDomHostStore.setState({ hostState: 'failed' });
      }));
  }

  exclusive(work: () => Promise<void>): Promise<void> {
    const done = work().finally(() => {
      this.running = null;
      if (this.rerun) { this.rerun = false; this.reconcile(); }
    });
    this.running = done;
    return done;
  }

  /**
   * For a workflow that is not on screen: the order a save of a new node of
   * each of its custom-node types has, read off a detached build, so its
   * prompt reads saved values as desktop saved them.
   */
  async readTypeOrders(workflow: Workflow, nodeTypes: NodeTypes) {
    const types = candidateTypes(workflow, nodeTypes).filter((type) => nodeTypes[type] && !typeWidgetOrderRead(type));
    if (!types.length) return;
    while (this.running) await this.running.catch(() => {});
    await this.exclusive(async () => {
      const [paths, packMap] = await Promise.all([listExtensions(), resolveNodePacks(workflow, nodeTypes)]);
      Object.assign(this.packMap, packMap);
      await this.ensurePacks(packsToRun(workflow, nodeTypes, paths, packMap), paths, workflow, nodeTypes);
      for (const type of types) {
        const node = this.detachedNode(type);
        try {
          const order = node ? savedOrder(node) : null;
          setTypeWidgetOrder(type, !node || !order || inSchemaOrder(node, order) ? null : order);
        } finally {
          // The probe is never shown: packs that subscribed in onNodeCreated unsubscribe in their removal hooks.
          if (node) disposeProbe(node);
        }
      }
    });
  }

  /** A node of a type a pack registers in its scripts, as LiteGraph.createNode builds it on desktop. */
  async newNodeState(type: string, pack: string): Promise<NewNodeState | null> {
    let state: NewNodeState | null = null;
    while (this.running) await this.running.catch(() => {});
    await this.exclusive(async () => {
      const { workflow, nodeTypes } = useWorkflowStore.getState();
      if (!workflow || !nodeTypes) return;
      await this.ensurePacks([pack], await listExtensions(), workflow, nodeTypes);
      if (!registeredNodeType(type)) return;
      const node = this.detachedNode(type);
      if (!node) return;
      try {
        const { size, flags, inputs, outputs, properties, widgets_values, title, color, bgcolor, shape } = node.serialize();
        state = { size, flags, inputs, outputs, properties, ...(widgets_values?.length && { widgets_values }), ...(title && { title }), ...(color && { color }), ...(bgcolor && { bgcolor }), ...(shape && { shape }) };
        if (node.isVirtualNode) useDomHostStore.setState((s) => ({ virtualTypes: { ...s.virtualTypes, [type]: true } }));
      } finally {
        disposeProbe(node);
      }
    });
    return state;
  }

  async reconcileOnce() {
    const state = useWorkflowStore.getState();
    if (state.activeSessionId !== this.sessionId) {
      this.flushAll(true);
      this.teardown();
      this.sessionId = state.activeSessionId;
      this.loadedAt = state.workflowLoadedAt;
    } else if (state.workflowLoadedAt !== this.loadedAt) {
      // The tab loaded another workflow (a reload or revert): as loadGraphData
      // does, the old nodes go and every node is built again. Edits still
      // pending belonged to the workflow that was replaced.
      this.teardown();
      this.loadedAt = state.workflowLoadedAt;
    }
    const { workflow, nodeTypes } = state;
    if (!workflow || !nodeTypes) return;
    if (workflow === this.lastWorkflow) return;
    let [paths, packMap] = await Promise.all([listExtensions(), resolveNodePacks(workflow, nodeTypes)]);
    // A server that is still starting refuses these reads. Ask again before
    // deciding anything from an empty answer: until then this pass is still
    // running, so nothing calls a pack-registered node missing.
    for (const delay of DISCOVERY_RETRY_DELAYS_MS) {
      if (!discoveryReadFailed()) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      [paths, packMap] = await Promise.all([listExtensions(), resolveNodePacks(workflow, nodeTypes)]);
    }
    // Still unanswered: go on with what there is, and leave the workflow
    // unmarked so the next change to it or to the node types asks again.
    const complete = !discoveryReadFailed();
    this.packMap = packMap;
    const packs = packsToRun(workflow, nodeTypes, paths, packMap);
    if (!packs.length && !this.hosts.size) { this.settleOrders(workflow); if (complete) this.lastWorkflow = workflow; return; }
    await this.ensurePacks(packs, paths, workflow, nodeTypes);
    // The workflow may have moved on while scripts loaded; work on the latest.
    const latest = useWorkflowStore.getState();
    if (latest.activeSessionId !== this.sessionId || !latest.workflow || !latest.nodeTypes) { this.rerun = true; return; }
    await this.ensureClasses(latest.workflow, latest.nodeTypes);
    this.syncWorkflow(latest.workflow, latest.nodeTypes);
    this.settleOrders(latest.workflow);
    if (complete) this.lastWorkflow = latest.workflow;
  }

  /** A node with no host (its class never registered) is read by schema slot; say so, so its card stops waiting. */
  settleOrders(workflow: Workflow) {
    for (const scope of scopesOf(workflow)) {
      for (const node of scope.nodes) {
        const itemKey = keyFor(node.id, scope.scopeId);
        if (!this.hosts.has(itemKey)) setLiveWidgetOrder(itemKey, node.type, null);
      }
    }
  }

  loadedPacks = new Set<string>();
  packMap: NodePackMap = {};

  async ensurePacks(packs: string[], paths: string[], workflow: Workflow, nodeTypes: NodeTypes) {
    const missing = packs.filter((p) => !this.loadedPacks.has(p));
    if (!missing.length) return;
    useDomHostStore.setState({ loading: true });
    try {
      if (!this.booted) await installGlobals(STOCK_MODULES);
      const fresh: ComfyExtension[] = [];
      for (const pack of missing) {
        // One pack at a time, so each extension is attributed to its pack.
        const { extensions, error } = await importPack(pack, paths);
        this.loadedPacks.add(pack);
        fresh.push(...extensions);
        if (error) useDomHostStore.setState((s) => ({ loadErrors: { ...s.loadErrors, [pack]: error } }));
      }
      if (!this.booted) {
        // app.setup: init, node registration, registerCustomNodes, setup.
        this.booted = true;
        await invokeAsync('init');
        await this.ensureClasses(workflow, nodeTypes);
        await invokeAsync('registerCustomNodes');
        await invokeAsync('setup');
      } else if (fresh.length) {
        // A pack needed by a later workflow: give its extensions the same
        // start the first ones had, against classes that already exist.
        await invokeOn(fresh, 'init');
        for (const [, cls] of this.classes) await invokeOn(fresh, 'beforeRegisterNodeDef', cls, (cls as any).nodeData);
        await invokeOn(fresh, 'registerCustomNodes');
        await invokeOn(fresh, 'setup');
        // Built nodes predate these extensions' prototype patches.
        for (const host of [...this.hosts.values()]) this.rebuild(host, host.storeNode);
      }
    } finally {
      useDomHostStore.setState({ loading: false });
    }
  }

  async ensureClasses(workflow: Workflow, nodeTypes: NodeTypes) {
    for (const type of workflowNodeTypes(workflow)) {
      if (this.classes.has(type)) continue;
      if (!nodeTypes[type]) {
        // A frontend-only type: the class an extension registered is the node,
        // as LiteGraph.createNode builds it on desktop.
        const registered = registeredNodeType(type);
        if (registered && !NATIVE_NODE_TYPES.has(type)) this.classes.set(type, registered);
        continue;
      }
      const cls = createNodeClass(type, nodeTypes[type], extensionRuntime);
      this.classes.set(type, cls);
      await invokeAsync('beforeRegisterNodeDef', cls, (cls as any).nodeData);
    }
  }

  syncWorkflow(workflow: Workflow, nodeTypes: NodeTypes) {
    const seen = new Set<string>();
    const firstBuild = this.graphs.size === 0;
    if (firstBuild) invokeSync('beforeConfigureGraph', structuredClone(workflow), []);
    for (const scope of scopesOf(workflow)) {
      const graphKey = scope.scopeId ?? 'root';
      let graph = this.graphs.get(graphKey);
      if (!graph) {
        graph = new LGraph();
        graph.id = scope.scopeId ?? 'root';
        graph.__host = { unsupported: (feature) => recordMissing(feature), markGraphDirty: () => {} };
        if (scope.scopeId) {
          // A subgraph's graph is not the root: packs branch on that.
          const root = this.graphs.get('root');
          if (root) {
            graph.isRootGraph = false;
            graph.rootGraph = root;
            root.subgraphs.set(scope.scopeId, graph);
          }
        }
        this.graphs.set(graphKey, graph);
      }
      graph.setLinks(scope.links);
      if ('inputs' in scope) {
        graph.inputNode = { slots: scope.inputs };
        graph.outputNode = { slots: scope.outputs };
      }
      const created: NodeHost[] = [];
      for (const storeNode of scope.nodes) {
        const itemKey = keyFor(storeNode.id, scope.scopeId);
        seen.add(itemKey);
        const host = this.hosts.get(itemKey);
        if (!host) {
          const made = this.create(storeNode, scope.scopeId, graph, workflow, nodeTypes);
          if (made) created.push(made);
        } else if (host.node.type !== storeNode.type) {
          this.detach(host);
          const made = this.create(storeNode, scope.scopeId, graph, workflow, nodeTypes);
          if (made) created.push(made);
        } else if (host.storeNode !== storeNode) {
          this.reconcileNode(host, storeNode);
        }
      }
      graph.setStandIns(scope.nodes.filter((storeNode) => !this.hosts.has(keyFor(storeNode.id, scope.scopeId))));
      // A node the app just added is not configured from the store: stock
      // builds a new node (constructor, onNodeCreated, graph.add) and keeps
      // the size and values it got there. Its first write saves them.
      const loaded = created.filter((host) => !host.fresh);
      for (const host of created) {
        if (!host.fresh) continue;
        this.publish(host);
        this.markDirty(host);
      }
      // LGraph.configure: every node is added before any is configured.
      for (const host of loaded) this.configure(host);
      for (const host of loaded) this.guard(host, () => host.node.onGraphConfigured?.());
      for (const host of loaded) this.guard(host, () => host.node.onAfterGraphConfigured?.());
      for (const host of loaded) {
        this.guard(host, () => {
          const [w, h] = host.node.computeSize();
          host.node.setSize([Math.max(w, host.node.size[0]), Math.max(h, host.node.size[1])]);
          invokeSync('loadedGraphNode', host.node);
        });
        host.node.__restoreValues = null;
        host.slots = snapshotSlots(host.node, host.storeNode);
        // The saved values are in the order a save of the loaded node has.
        host.baselineOrder = savedOrder(host.node);
        // Loading is not an edit: configure's own writes do not count.
        this.dirty.delete(host);
        this.publish(host);
      }
    }
    for (const [itemKey, host] of this.hosts) if (!seen.has(itemKey)) this.detach(host);
    // As stock drops a definition nothing references: the registry follows the workflow.
    const live = new Set(scopesOf(workflow).map((scope) => scope.scopeId).filter((id): id is string => !!id));
    for (const key of [...this.graphs.keys()]) if (key !== 'root' && !live.has(key)) this.graphs.delete(key);
    const root = this.graphs.get('root');
    if (root) for (const id of [...root.subgraphs.keys()]) if (!live.has(id)) root.subgraphs.delete(id);
    setRootGraph(this.graphs.get('root') ?? null);
    if (firstBuild) void invokeAsync('afterConfigureGraph', []);
  }

  /**
   * A server-defined type as LiteGraph.registered_node_types gives it: the
   * class the host built, or the type's definition alone for one it does not
   * run. One object per type and definition, so a script reads the same one.
   */
  serverNodeType(type: string): unknown {
    const built = this.classes.get(type);
    if (built) return built;
    const def = useWorkflowStore.getState().nodeTypes?.[type];
    if (!def) return undefined;
    const known = this.definitions.get(type);
    if (known?.def === def) return known.entry;
    const entry = { type, comfyClass: type, title: def.display_name || type, category: def.category, nodeData: structuredClone(def) };
    this.definitions.set(type, { def, entry });
    return entry;
  }

  create(storeNode: WorkflowNode, scopeId: string | null, graph: LGraph, workflow: Workflow, nodeTypes: NodeTypes): NodeHost | null {
    const cls = this.classes.get(storeNode.type);
    if (!cls) return null;
    const itemKey = keyFor(storeNode.id, scopeId);
    const host = {
      itemKey,
      sessionId: this.sessionId,
      loadedAt: useWorkflowStore.getState().workflowLoadedAt,
      scopeId,
      graph,
      pack: packOfType(storeNode.type, nodeTypes, this.packMap),
      storeNode,
      baselineValues: (Array.isArray(storeNode.widgets_values) ? storeNode.widgets_values : []).map(json),
      baselineKeyed: isKeyed(storeNode.widgets_values) ? keyedJson(storeNode.widgets_values) : undefined,
      baselineProps: Object.fromEntries(Object.entries(storeNode.properties ?? {}).map(([k, v]) => [k, json(v)])),
      unsupported: new Set<string>(),
      version: 0,
      build: ++builds,
      fresh: takeAddedNode(itemKey, storeNode),
    } as unknown as NodeHost;
    const hooks: NodeHostHooks = {
      markDirty: () => this.markDirty(host),
      widgetAdded: () => this.widgetsChanged(host),
      widgetRemoved: () => this.widgetsChanged(host),
      unsupported: (_node, feature) => {
        recordMissing(feature);
        if (!host.unsupported.has(feature)) { host.unsupported.add(feature); this.publishSoon(host); }
      },
    };
    try {
      host.node = instantiate(cls, storeNode, workflow, hooks);
    } catch (error) {
      console.error(`[mobile extension host] ${storeNode.type} #${storeNode.id} failed to build`, error);
      host.node = new LGraphNode(storeNode.title);
      host.node.id = storeNode.id;
      host.error = String((error as Error)?.message ?? error);
    }
    this.guard(host, () => graph.attach(host.node));
    this.hosts.set(itemKey, host);
    if (!host.error && host.node.isVirtualNode && !useDomHostStore.getState().virtualTypes[storeNode.type]) {
      useDomHostStore.setState((s) => ({ virtualTypes: { ...s.virtualTypes, [storeNode.type]: true } }));
    }
    return host;
  }

  configure(host: NodeHost) {
    if (host.error) return;
    this.guard(host, () => host.node.configure(structuredClone(host.storeNode) as any));
  }

  /** Runs extension code for one node; a throw marks only that node broken. */
  guard(host: NodeHost, fn: () => void) {
    try { fn(); } catch (error) {
      console.error(`[mobile extension host] ${host.node?.type} #${host.storeNode.id}`, error);
      host.error ??= String((error as Error)?.message ?? error);
    }
  }

  detach(host: NodeHost) {
    this.dirty.delete(host);
    host.graph.detach(host.node);
    this.hosts.delete(host.itemKey);
    clearLiveWidgetOrder(host.itemKey);
    useDomHostStore.setState((s) => {
      if (!(host.itemKey in s.entries)) return s;
      const entries = { ...s.entries };
      delete entries[host.itemKey];
      return { entries, fullViewKey: s.fullViewKey === host.itemKey ? null : s.fullViewKey };
    });
  }

  rebuild(host: NodeHost, storeNode: WorkflowNode) {
    const state = useWorkflowStore.getState();
    if (!state.workflow || !state.nodeTypes) return;
    const fullView = useDomHostStore.getState().fullViewKey === host.itemKey;
    // A panel edit still pending is written first, so the rebuild keeps it
    // beside the app's edit.
    if (this.dirty.has(host)) {
      runUndoTransaction(() => this.flush(host));
      storeNode = this.liveNode(host) ?? storeNode;
    }
    this.detach(host);
    const fresh = this.create(storeNode, host.scopeId, host.graph, state.workflow, state.nodeTypes);
    if (!fresh) return;
    this.configure(fresh);
    this.guard(fresh, () => invokeSync('loadedGraphNode', fresh.node));
    fresh.node.__restoreValues = null;
    fresh.slots = snapshotSlots(fresh.node, fresh.storeNode);
    fresh.baselineOrder = savedOrder(fresh.node);
    this.dirty.delete(fresh);
    this.publish(fresh);
    if (fullView) useDomHostStore.getState().openFullView(fresh.itemKey);
  }

  teardown() {
    for (const host of [...this.hosts.values()]) this.detach(host);
    this.graphs.clear();
    this.lastWorkflow = null;
    setRootGraph(null);
    clearLiveWidgetOrder();
    useDomHostStore.setState({ entries: {}, fullViewKey: null });
  }

  // ---- store → stand-in ------------------------------------------------------

  /** Applies an edit made outside the panel, or rebuilds when it cannot be applied. */
  reconcileNode(host: NodeHost, storeNode: WorkflowNode) {
    // Name-keyed values: a key the app changed is read by a rebuild, which configures from the store.
    if (isKeyed(storeNode.widgets_values) || host.baselineKeyed) {
      const was = host.baselineKeyed ?? {};
      const now = isKeyed(storeNode.widgets_values) ? keyedJson(storeNode.widgets_values) : {};
      if (json(was) !== json(now)) { this.rebuild(host, storeNode); return; }
    }
    const values = Array.isArray(storeNode.widgets_values) ? storeNode.widgets_values : [];
    const changed: number[] = [];
    for (let i = 0; i < Math.max(values.length, host.baselineValues.length); i++) {
      if (json(values[i]) !== (host.baselineValues[i] ?? 'null')) changed.push(i);
    }
    const props = storeNode.properties ?? {};
    const propKeys = new Set([...Object.keys(props), ...Object.keys(host.baselineProps)]);
    const propsChanged = [...propKeys].some((k) => (k in props ? json(props[k]) : undefined) !== host.baselineProps[k]);
    const node = host.node;
    // The stand-in's slots would be stale, and a later slot write would undo the app's change.
    if (slotShape(storeNode) !== slotShape(host.storeNode)) { this.rebuild(host, storeNode); return; }
    // Title, mode and links never need a rebuild.
    node.title = storeNode.title ?? node.title;
    node.mode = storeNode.mode;
    this.syncLinks(host, storeNode);
    if (!changed.length && !propsChanged) { host.storeNode = storeNode; return; }
    // Position i of the store's values is the widget the baseline order names
    // there: a panel may have moved its widgets since (the next flush saves
    // the new order), and the edit belongs to the widget, not the position.
    const slots = savedSlots(node);
    const widgetAt = (i: number) => {
      const name = host.baselineOrder?.[i];
      // A position no name was read for belongs to the widget at that index
      // only when that widget saves under no name. A named one sitting there
      // is a widget whose saved position could not be read (the pack refused
      // the probe value), and the save may put it anywhere.
      if (host.baselineOrder && name == null) return slots[i]?.options?.serialize === false ? slots[i] : undefined;
      if (slots[i]?.name === name) return slots[i];
      return node.widgets.find((w: any) => w.name === name && w.serialize !== false) ?? slots[i];
    };
    const targets = changed.map(widgetAt);
    const applicable = !propsChanged && targets.every((w) => w && (w.__schema || w.__control) && (!w.__dom || appDrawn(w)));
    if (!applicable || host.error) { this.rebuild(host, storeNode); return; }
    host.storeNode = storeNode;
    for (const [n, i] of changed.entries()) {
      const widget = targets[n];
      const previous = widget.value;
      setWidgetValueQuietly(widget, values[i]);
      host.baselineValues[i] = json(values[i]);
      // The card's control is the user editing this widget, so its callback
      // and onWidgetChanged run as they would for a canvas edit.
      this.guard(host, () => {
        widget.callback?.(widget.value, app.canvas, node, [0, 0], undefined);
        node.onWidgetChanged?.(widget.name, widget.value, previous, widget);
      });
    }
    this.publishSoon(host);
  }

  syncLinks(host: NodeHost, storeNode: WorkflowNode) {
    const node = host.node;
    (storeNode.inputs ?? []).forEach((input, index) => {
      const own = node.inputs[index];
      if (!own || own.name !== input.name || own.link === input.link) return;
      const was = own.link;
      own.link = input.link;
      this.guard(host, () => node.onConnectionsChange?.(1, index, input.link != null, input.link != null ? host.graph.getLink(input.link) : host.graph.getLink(was), own));
    });
    (storeNode.outputs ?? []).forEach((output, index) => {
      const own = node.outputs[index];
      if (!own || json(own.links ?? []) === json(output.links ?? [])) return;
      own.links = output.links ? [...output.links] : null;
      this.guard(host, () => node.onConnectionsChange?.(2, index, !!output.links?.length, null, own));
    });
  }

  // ---- stand-in → store ------------------------------------------------------

  markDirty(host: NodeHost) {
    if (!this.hosts.has(host.itemKey)) return;
    this.dirty.add(host);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flushAll(); }, FLUSH_DELAY_MS);
  }

  /**
   * Writes pending panel edits. `all` also covers nodes nobody touched since
   * loading, limited to packs whose extensions ran: their load-time
   * normalizations belong in what is saved and queued, as on desktop, but a
   * node no extension decorated has nothing of its own to add.
   */
  /**
   * graphToPrompt's first step on desktop: every frontend-only node pushes
   * what it sends into the graph (PresetText sets its target's widget). A
   * throw (a preset that no longer exists) stops the queue, as stock's does.
   */
  applyVirtualNodes() {
    for (const host of [...this.hosts.values()]) {
      const node = host.node as any;
      if (host.error || !node.isVirtualNode || typeof node.applyToGraph !== 'function') continue;
      if (host.sessionId !== useWorkflowStore.getState().activeSessionId) continue;
      node.applyToGraph();
    }
  }

  /** app.queuePrompt's widget callbacks, for the nodes built for the tab on screen. */
  runQueueHook(name: 'beforeQueued' | 'afterQueued') {
    const active = useWorkflowStore.getState().activeSessionId;
    for (const host of [...this.hosts.values()]) {
      if (host.error || host.sessionId !== active) continue;
      for (const widget of [...host.node.widgets] as any[]) widget[name]?.({ isPartialExecution: false });
    }
  }

  /**
   * graphToPrompt's per-widget step: serializeValue replaces the value a
   * widget sends, for widgets that are sent at all. A prompt key is an
   * execution id ("10:3" for node 3 in subgraph instance 10).
   */
  async serializePrompt(output: Record<string, unknown>, queued?: unknown, resolved?: ResolvedPrompt) {
    const state = useWorkflowStore.getState();
    const active = state.activeSessionId;
    // utils.applyTextReplacements resolves against the workflow being queued.
    // Nodes are looked up in the canonical workflow, as stock does (a subgraph
    // placeholder included); seeds read what the run resolved, not the saved sentinels.
    textReplacementSource.current = () => ({ workflow: ((queued as Workflow | undefined) ?? useWorkflowStore.getState().workflow), nodeTypes: useWorkflowStore.getState().nodeTypes, scopedSeedOverrides: resolved?.seedOverrides });
    try {
      for (const [key, entry] of Object.entries(output) as [string, any][]) {
        const host = this.hostForExecutionId(key);
        if (!host || host.error || host.sessionId !== active || !entry?.inputs) continue;
        // The app draws and serializes these itself; their stand-ins are never
        // drawn, so a serializer that depends on draw() would drop values.
        if (NATIVE_NODE_TYPES.has(host.storeNode.type)) continue;
        // A variation run applies its value to the iteration's copy only: the
        // stand-in still holds the user's, which must not replace it.
        if (queued && this.variedInQueued(host, queued as Workflow)) continue;
        const widgets = host.node.widgets as any[];
        for (const [index, widget] of widgets.entries()) {
          if (!widget.name || widget.options?.serialize === false || typeof widget.serializeValue !== 'function' || !(widget.name in entry.inputs)) continue;
          // A bare array is a link ([node, slot]; a literal array is wrapped),
          // and stock's links replace what the widget of that input sent.
          if (Array.isArray(entry.inputs[widget.name])) continue;
          const value = await widget.serializeValue(host.node, index);
          entry.inputs[widget.name] = widget.type === 'curve' && value != null
            ? { __type__: 'CURVE', __value__: value }
            : Array.isArray(value) ? { __value__: value } : value;
        }
      }
    } finally {
      textReplacementSource.current = null;
    }
  }

  /** The queued copy holds other widget values for this node than the workflow on screen. */
  private variedInQueued(host: NodeHost, queued: Workflow) {
    const nodes = host.scopeId == null ? queued.nodes : queued.definitions?.subgraphs?.find((sg) => sg.id === host.scopeId)?.nodes;
    const copy = nodes?.find((n) => n.id === host.storeNode.id);
    return !!copy && JSON.stringify(copy.widgets_values) !== JSON.stringify(host.storeNode.widgets_values);
  }

  flushAll(all = false) {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    const edited = new Set(this.dirty);
    this.dirty.clear();
    const pending = new Set(edited);
    if (all) for (const host of this.hosts.values()) if (host.pack && this.loadedPacks.has(host.pack)) pending.add(host);
    const live = [...pending].filter((host) => this.hosts.get(host.itemKey) === host);
    // Everything one flush writes (the panel edits of one gesture, or of one
    // 250 ms window) is one undo step, whichever nodes and slots it touched.
    runUndoTransaction(() => {
      // A node nobody edited only has what its extensions normalized while
      // it loaded: that is saved and queued, as desktop does, but it is part
      // of the workflow as loaded, not an edit.
      for (const host of live) this.flush(host, !edited.has(host));
      this.writeModes(live);
    });
  }

  /**
   * Modes extensions set (a panel's bypass or mute toggle, on its own node or
   * others), in one undo step. Compared with the store as each host last saw
   * it, so an app-side toggle the host has not caught up with is not undone.
   */
  writeModes(hosts: NodeHost[]) {
    const store = useWorkflowStore.getState();
    const changed = hosts.filter((host) => !host.error && !this.scopeGone(host) && !NATIVE_NODE_TYPES.has(host.storeNode.type)
      && host.sessionId === store.activeSessionId && host.loadedAt === store.workflowLoadedAt
      && host.node.mode !== (host.storeNode.mode ?? 0));
    if (!changed.length) return;
    store.setNodeModes(changed[0].itemKey, changed.map((host) => ({ nodeId: host.storeNode.id, mode: host.node.mode, subgraphId: host.scopeId })));
    for (const host of changed) host.storeNode = { ...host.storeNode, mode: host.node.mode };
  }

  /**
   * `loadTime`: the node has no edit pending, so what differs is what its
   * extensions normalized while loading; it is written without an undo step
   * and into the saved baseline, so it does not mark the tab modified.
   */
  flush(host: NodeHost, loadTime = false) {
    // A type the app draws itself keeps its stand-in only for other nodes'
    // extensions to read; nothing an extension does to it is written back.
    if (host.error || NATIVE_NODE_TYPES.has(host.storeNode.type) || this.scopeGone(host)) return;
    let serialized: Record<string, any>;
    try { serialized = host.node.serialize(); } catch (error) {
      console.error('[mobile extension host] serialize failed', error);
      return;
    }
    const next: unknown[] = Array.isArray(serialized.widgets_values) ? serialized.widgets_values : [];
    // Name-keyed values, as an onSerialize may write them: compared and written by name.
    const keyed = isKeyed(serialized.widgets_values) ? serialized.widgets_values : null;
    if (host.fresh) {
      this.saveFresh(host, serialized.widgets_values, serialized.properties ?? {});
      return;
    }
    const slotEdit = host.slots ? planSlots(host.node, host.storeNode, host.slots) : null;
    const stored = Array.isArray(host.storeNode.widgets_values) ? host.storeNode.widgets_values : null;
    const order = savedOrder(host.node);
    const reordered = !!(order && host.baselineOrder && Array.isArray(serialized.widgets_values) && !sameOrder(order, host.baselineOrder));
    // Every position, as desktop saves it: the app reads this node in that
    // order too (its saved order, published with the node).
    const changes = new Map<number, unknown>();
    if (reordered) {
      // The panel moved its widgets: the whole list is saved in the new
      // order. A value the store holds that this host has not applied yet (a
      // card edit made meanwhile) is that widget's, wherever it now sits.
      const live = this.liveNode(host);
      const liveValues = Array.isArray(live?.widgets_values) ? live!.widgets_values : [];
      next.forEach((value, index) => {
        const name = order![index];
        const was = name == null ? -1 : host.baselineOrder!.indexOf(name);
        if (was !== -1 && was < liveValues.length && json(liveValues[was]) !== (host.baselineValues[was] ?? 'null')) {
          const widget = host.node.widgets.find((w: any) => w.name === name && w.serialize !== false);
          if (widget) setWidgetValueQuietly(widget, liveValues[was]);
          value = liveValues[was];
        }
        changes.set(index, value);
      });
    } else {
      next.forEach((value, index) => {
        if (json(value) === (host.baselineValues[index] ?? (index < (stored?.length ?? 0) ? 'null' : undefined))) return;
        changes.set(index, value);
      });
    }
    let keyedEdit: KeyedEdit | undefined;
    if (keyed) {
      const was = host.baselineKeyed ?? {};
      const set = Object.fromEntries(Object.entries(keyed).filter(([key, value]) => json(value) !== was[key]));
      const remove = Object.keys(was).filter((key) => !(key in keyed));
      if (Object.keys(set).length || remove.length) keyedEdit = { set, remove, whole: keyed };
    }
    const properties = serialized.properties ?? {};
    const setProps: Record<string, unknown> = {};
    const removeProps: string[] = [];
    for (const [key, value] of Object.entries(properties)) if (json(value) !== host.baselineProps[key]) setProps[key] = value;
    for (const key of Object.keys(host.baselineProps)) if (!(key in properties)) removeProps.push(key);
    if (!changes.size && !keyedEdit && !Object.keys(setProps).length && !removeProps.length && !slotEdit) return;
    if (changes.size || keyedEdit || Object.keys(setProps).length || removeProps.length) this.write(host, changes, setProps, removeProps, undefined, { loadTime, replace: reordered, keyed: keyedEdit, positional: !keyed && !!host.baselineKeyed && Array.isArray(serialized.widgets_values) });
    if (!keyed && host.baselineKeyed && Array.isArray(serialized.widgets_values)) host.baselineKeyed = undefined;
    if (keyed) { host.baselineKeyed = keyedJson(keyed); host.baselineValues = []; }
    if (slotEdit) this.writeSlots(host, slotEdit, loadTime);
    if (reordered) {
      host.baselineValues = next.map((_, index) => json(changes.get(index)));
      host.baselineOrder = order;
      // The values now sit in the new order; say so before anything reads them.
      this.publishOrder(host);
    } else {
      for (const [index, value] of changes) host.baselineValues[index] = json(value);
    }
    for (const [key, value] of Object.entries(setProps)) host.baselineProps[key] = json(value);
    for (const key of removeProps) delete host.baselineProps[key];
    this.publishSoon(host);
  }

  /**
   * The host's subgraph definition is no longer in its workflow. A lookup by
   * key would fall back to the root scope and write the edit into a root node
   * with the same id, so the edit is dropped until the host detaches.
   */
  scopeGone(host: NodeHost): boolean {
    if (host.scopeId == null) return false;
    const store = useWorkflowStore.getState();
    const workflow = host.sessionId === store.activeSessionId
      ? store.workflow
      : (host.sessionId ? store.parkedSessions[host.sessionId]?.workflow : null);
    return !!workflow && !workflow.definitions?.subgraphs?.some((sg) => sg.id === host.scopeId);
  }

  /** The node as the workflow (or the host's parked tab) holds it now. */
  liveNode(host: NodeHost): WorkflowNode | null {
    const store = useWorkflowStore.getState();
    const workflow = host.sessionId === store.activeSessionId
      ? store.workflow
      : (host.sessionId ? store.parkedSessions[host.sessionId]?.workflow : null);
    if (!workflow) return null;
    return resolveNodeByHierarchicalKey(resolveScopeForHierarchicalKey(workflow, host.itemKey).nodes, host.itemKey) ?? null;
  }

  /** First save of a node the app added: its values, properties and size as built. */
  saveFresh(host: NodeHost, serializedValues: unknown, properties: Record<string, unknown>) {
    host.fresh = false;
    // Dict-form widgets_values (VHS) is the app's to keep.
    const values = Array.isArray(serializedValues) ? serializedValues : [];
    const keyed = isKeyed(serializedValues) ? serializedValues : null;
    const changes = new Map(values.map((value, index) => [index, value] as const));
    // Properties the app gave the new node stay; the extension's are added.
    const [w, h] = desktopSizeOf(host.node);
    this.write(host, changes, properties, [], [Math.round(w), Math.round(h)], { keyed: keyed ? { set: keyed, remove: [], whole: keyed } : undefined });
    if (keyed) host.baselineKeyed = keyedJson(keyed);
    // Slots onNodeCreated added or removed, against the ones the app gave the node.
    const slotEdit = planSlots(host.node, host.storeNode, snapshotSlots(host.node, host.storeNode));
    if (slotEdit) this.writeSlots(host, slotEdit);
    else host.slots = snapshotSlots(host.node, host.storeNode);
    host.baselineValues = values.map(json);
    host.baselineProps = Object.fromEntries(Object.entries({ ...(host.storeNode.properties ?? {}), ...properties }).map(([k, v]) => [k, json(v)]));
    host.baselineOrder = savedOrder(host.node);
    this.publishSoon(host);
  }

  /**
   * Writes slot edits (adds, removals, renames, disconnects) and takes a new
   * snapshot: the stand-in's slots now are the store's, index for index.
   */
  writeSlots(host: NodeHost, edit: SlotEdit, loadTime = false) {
    const store = useWorkflowStore.getState();
    let after: WorkflowNode | null = null;
    // Slots an extension grew while loading go into the baseline too, when
    // that changed no link (a link change is a real change to the graph).
    const foldSlots = (original: Workflow | null | undefined, before: Workflow, written: Workflow) => {
      if (!loadTime || !original || before.links !== written.links) return original;
      const node = resolveNodeByHierarchicalKey(resolveScopeForHierarchicalKey(written, host.itemKey).nodes, host.itemKey);
      const scope = resolveScopeForHierarchicalKey(original, host.itemKey);
      if (!node || !resolveNodeByHierarchicalKey(scope.nodes, host.itemKey)) return original;
      return updateNodeInScope(original, scope, host.storeNode.id, (n) => ({ ...n, inputs: node.inputs, outputs: node.outputs }));
    };
    if (host.sessionId === store.activeSessionId) {
      if (host.loadedAt !== store.workflowLoadedAt) return;
      const before = store.workflow;
      const apply = () => store.editNodeSlots(host.itemKey, edit.inputs, edit.outputs, edit.disconnect);
      if (loadTime) runRecord(apply); else apply();
      const workflow = useWorkflowStore.getState().workflow;
      after = workflow ? resolveNodeByHierarchicalKey(resolveScopeForHierarchicalKey(workflow, host.itemKey).nodes, host.itemKey) : null;
      if (loadTime && before && workflow && workflow !== before) {
        useWorkflowStore.setState((s) => {
          const originalWorkflow = foldSlots(s.originalWorkflow, before, workflow);
          return originalWorkflow === s.originalWorkflow ? s : { originalWorkflow };
        });
      }
    } else {
      useWorkflowStore.setState((s) => {
        const parked = host.sessionId ? s.parkedSessions[host.sessionId] : null;
        if (!parked?.workflow || parked.workflowLoadedAt !== host.loadedAt) return s;
        const workflow = applyNodeSlotEdit(parked.workflow, resolveScopeForHierarchicalKey(parked.workflow, host.itemKey), host.storeNode.id, edit.inputs, edit.outputs, edit.disconnect);
        after = resolveNodeByHierarchicalKey(resolveScopeForHierarchicalKey(workflow, host.itemKey).nodes, host.itemKey);
        const originalWorkflow = foldSlots(parked.originalWorkflow, parked.workflow, workflow) ?? parked.originalWorkflow;
        return { parkedSessions: { ...s.parkedSessions, [host.sessionId!]: { ...parked, workflow, originalWorkflow } } };
      });
    }
    const written = after as WorkflowNode | null;
    if (!written) return;
    // Only the slots: other fields the host has not caught up with yet are still reconciled.
    host.storeNode = { ...host.storeNode, inputs: written.inputs, outputs: written.outputs };
    host.slots = snapshotSlots(host.node, host.storeNode);
  }

  /**
   * Writes the changed slots onto the node as the workflow holds it now: the
   * store may have moved on (a card edit) before this host caught up with it.
   * `size` is written only for a node the app added (saveFresh).
   */
  write(host: NodeHost, changes: Map<number, unknown>, setProps: Record<string, unknown>, removeProps: string[], size?: [number, number], options: { loadTime?: boolean; replace?: boolean; keyed?: KeyedEdit; positional?: boolean } = {}) {
    const merge = (current: unknown): unknown[] | Record<string, unknown> | null => {
      // Name-keyed values change by name; a node saved as a list takes the whole dictionary.
      if (options.keyed) {
        if (!isKeyed(current)) return { ...options.keyed.whole };
        const merged = { ...current, ...options.keyed.set };
        for (const key of options.keyed.remove) delete merged[key];
        return merged;
      }
      // A pack that moved from a dictionary to a list saves the whole list.
      if (options.positional && changes.size && isKeyed(current)) return Array.from({ length: Math.max(...changes.keys()) + 1 }, (_, i) => (changes.has(i) ? changes.get(i) : null));
      if (!Array.isArray(current)) return null;
      // A reordered save replaces the list; `changes` then holds all of it.
      const merged = options.replace ? [] as unknown[] : [...current];
      for (const [index, value] of changes) { while (merged.length < index) merged.push(null); merged[index] = value; }
      return merged;
    };
    // The same values and properties on the node as the tab was loaded or
    // last saved, so a load-time normalization alone leaves it unmodified.
    const fold = (original: Workflow | null | undefined) => {
      if (!options.loadTime || !original) return original;
      const scope = resolveScopeForHierarchicalKey(original, host.itemKey);
      if (!resolveNodeByHierarchicalKey(scope.nodes, host.itemKey)) return original;
      return updateNodeInScope(original, scope, host.storeNode.id, (n) => {
        const properties = { ...(n.properties ?? {}), ...setProps };
        for (const key of removeProps) delete properties[key];
        const values = merge(n.widgets_values);
        return { ...n, ...(values ? { widgets_values: values } : {}), properties };
      });
    };
    const store = useWorkflowStore.getState();
    if (host.sessionId === store.activeSessionId) {
      // Edits made in a workflow the tab has since replaced are dropped.
      if (host.loadedAt !== store.workflowLoadedAt) return;
      const live = store.workflow ? resolveNodeByHierarchicalKey(resolveScopeForHierarchicalKey(store.workflow, host.itemKey).nodes, host.itemKey) : null;
      const values = merge((live ?? host.storeNode).widgets_values);
      const apply = () => store.applyNodeEdit(host.itemKey, {}, removeProps, setProps, values ?? undefined);
      // Not an edit: no undo step for it.
      if (options.loadTime) runRecord(apply); else apply();
      if (options.loadTime) {
        useWorkflowStore.setState((s) => {
          const originalWorkflow = fold(s.originalWorkflow);
          return originalWorkflow === s.originalWorkflow ? s : { originalWorkflow };
        });
      }
      if (size) {
        useWorkflowStore.setState((s) => {
          if (!s.workflow) return s;
          const scope = resolveScopeForHierarchicalKey(s.workflow, host.itemKey);
          return { workflow: updateNodeInScope(s.workflow, scope, host.storeNode.id, (n) => ({ ...n, size })) };
        });
      }
      const workflow = useWorkflowStore.getState().workflow;
      // A store edit this host has not applied yet is still reconciled later.
      if (workflow && live === host.storeNode) {
        const scope = resolveScopeForHierarchicalKey(workflow, host.itemKey);
        host.storeNode = resolveNodeByHierarchicalKey(scope.nodes, host.itemKey) ?? host.storeNode;
      }
      return;
    }
    // The panel's session was parked while an edit was pending.
    useWorkflowStore.setState((s) => {
      const parked = host.sessionId ? s.parkedSessions[host.sessionId] : null;
      if (!parked?.workflow || parked.workflowLoadedAt !== host.loadedAt) return s;
      const scope = resolveScopeForHierarchicalKey(parked.workflow, host.itemKey);
      const workflow = updateNodeInScope(parked.workflow, scope, host.storeNode.id, (n) => {
        const properties = { ...(n.properties ?? {}), ...setProps };
        for (const key of removeProps) delete properties[key];
        const values = merge(n.widgets_values);
        return { ...n, ...(values ? { widgets_values: values } : {}), ...(size ? { size } : {}), properties };
      });
      const originalWorkflow = fold(parked.originalWorkflow) ?? parked.originalWorkflow;
      return { parkedSessions: { ...s.parkedSessions, [host.sessionId!]: { ...parked, workflow, originalWorkflow } } };
    });
  }

  // ---- UI --------------------------------------------------------------------

  widgetsChanged(host: NodeHost) {
    if (this.hosts.get(host.itemKey) !== host) return;
    this.publishSoon(host);
  }

  publishQueued = new Set<NodeHost>();

  publishSoon(host: NodeHost) {
    if (this.publishQueued.has(host)) return;
    this.publishQueued.add(host);
    queueMicrotask(() => { this.publishQueued.delete(host); if (this.hosts.get(host.itemKey) === host) this.publish(host); });
  }

  publish(host: NodeHost) {
    this.publishOrder(host);
    const hosted = !NATIVE_NODE_TYPES.has(host.storeNode.type) && (!!host.error || hostedWidgets(host.node).length > 0);
    if (!hosted) {
      if (useDomHostStore.getState().entries[host.itemKey]) {
        useDomHostStore.setState((s) => { const entries = { ...s.entries }; delete entries[host.itemKey]; return { entries }; });
      }
      return;
    }
    host.version += 1;
    const entry: DomHostEntry = {
      itemKey: host.itemKey,
      nodeId: host.storeNode.id,
      pack: host.pack,
      status: host.error ? 'error' : 'ready',
      error: host.error,
      hiddenWidgetNames: host.error ? [] : hiddenWidgetNames(host.node),
      unsupported: [...host.unsupported].sort(),
      version: host.version,
      build: host.build,
    };
    useDomHostStore.setState((s) => ({ entries: { ...s.entries, [host.itemKey]: entry } }));
  }

  /**
   * Where a save of this node puts each value, for the app to read and write
   * it there (see widgetOrders.ts); schema order is published as null.
   */
  publishOrder(host: NodeHost) {
    if (host.error) { setLiveWidgetOrder(host.itemKey, host.storeNode.type, null); return; }
    const order = savedOrder(host.node);
    // The extension moved its widgets (in a callback the card's edit ran,
    // say): save the values in the new order first, so the order published
    // always matches the values the store holds.
    if (order && host.baselineOrder && !host.fresh && !NATIVE_NODE_TYPES.has(host.storeNode.type) && !sameOrder(order, host.baselineOrder)) {
      this.flush(host);
      // The flush published the order it saved; if it saved nothing, go on.
      if (host.baselineOrder && sameOrder(order, host.baselineOrder)) return;
      host.baselineOrder = order;
    }
    setLiveWidgetOrder(host.itemKey, host.storeNode.type, !order || inSchemaOrder(host.node, order) ? null : order);
  }

  nodeFor(itemKey: string): LGraphNode | null {
    return this.hosts.get(itemKey)?.node ?? null;
  }

  /** A panel's DOM saw input: mark it dirty even if the extension did not say so. */
  touched(itemKey: string) {
    const host = this.hosts.get(itemKey);
    if (host) this.markDirty(host);
  }

  // ---- websocket ---------------------------------------------------------------

  dispatchMessage(type: string, data: any) {
    if (!this.booted) return;
    // A run another tab owns is not for the nodes of the tab on screen, which
    // may share ids with it. A run with no known owner stays with this tab.
    const store = useWorkflowStore.getState();
    const owner = typeof data?.prompt_id === 'string' ? store.promptToSession[data.prompt_id] : undefined;
    if (owner && owner !== store.activeSessionId) return;
    if (type === 'executing') (app as any).runningNodeId = data?.node ?? null;
    if (type === 'execution_start') for (const host of this.hosts.values()) this.guard(host, () => host.node.onExecutionStart?.());
    if (type === 'executed' && data) {
      const key = String(data.display_node || data.node || '');
      (app as any).nodeOutputs[key] = data.output;
      const host = this.hostForExecutionId(key);
      if (host) this.guard(host, () => host.node.onExecuted?.(data.output));
    }
    // As stock's socket hands them on: the queue info alone, and the running node's id.
    if (type === 'status') api.dispatchCustomEvent(type, data?.status ?? null);
    else if (type === 'executing') api.dispatchCustomEvent(type, data?.display_node || data?.node);
    else api.dispatchCustomEvent(type, data);
  }

  /**
   * A new node of this type outside the graph, for LiteGraph.createNode: the
   * class (registered as stock registers every type at startup, if this
   * workflow had none of it yet), then the constructor and onNodeCreated,
   * with a new node's values.
   */
  detachedNode(type: string): LGraphNode | null {
    const def = useWorkflowStore.getState().nodeTypes?.[type];
    let cls = this.classes.get(type) ?? registeredNodeType(type);
    if (!cls && def) {
      cls = createNodeClass(type, def, extensionRuntime);
      this.classes.set(type, cls);
      void invokeAsync('beforeRegisterNodeDef', cls, (cls as any).nodeData);
    }
    if (!cls) return null;
    const draft = {
      id: -1, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {},
      widgets_values: def ? buildDefaultWidgetValues(def) : [],
    } as unknown as WorkflowNode;
    const hooks: NodeHostHooks = { markDirty() {}, widgetAdded() {}, widgetRemoved() {}, unsupported: (_node, feature) => recordMissing(feature) };
    try {
      return instantiate(cls, draft, { nodes: [], links: [] } as unknown as Workflow, hooks);
    } catch (error) {
      console.error(`[mobile extension host] createNode ${type} failed`, error);
      return null;
    }
  }

  /** getNodeByExecutionId: "10:3" is node 3 inside the subgraph instance 10. */
  hostForExecutionId(executionId: string): NodeHost | null {
    const workflow = useWorkflowStore.getState().workflow;
    const parts = executionId.split(':');
    if (!workflow || !parts.length) return null;
    let scopeId: string | null = null;
    let nodes = workflow.nodes ?? [];
    for (const part of parts.slice(0, -1)) {
      const instance = nodes.find((n) => String(n.id) === part);
      const subgraph = findSubgraph(workflow, instance?.type);
      if (!subgraph) return null;
      scopeId = subgraph.id;
      nodes = subgraph.nodes ?? [];
    }
    return this.hosts.get(keyFor(Number(parts[parts.length - 1]), scopeId)) ?? null;
  }

  dispatchBinary(type: string, data: unknown) {
    if (!this.booted) return;
    api.dispatchCustomEvent(type, data);
  }
}

/** Runs a discarded node's removal hooks, each isolated as graph.detach isolates them. */
function disposeProbe(node: LGraphNode) {
  const isolate = (fn: () => void) => {
    try { fn(); } catch (error) { console.error('[mobile extension host] removal hook failed', error); }
  };
  isolate(() => node.onRemoved?.());
  for (const widget of [...node.widgets]) isolate(() => widget.onRemove?.());
}

export const domHost = new DomHostController();

export function startDomHost() {
  domHost.start();
}
