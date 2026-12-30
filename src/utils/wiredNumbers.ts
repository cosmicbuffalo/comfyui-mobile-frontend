import type { NodeInputEntry, NodeTypes, Workflow, WorkflowInput, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { getLinkId, getLinkTargetId, getLinkTargetSlot } from './canonicalWorkflowOps';
import { getPlaceholderWidgetIndexForInput, getWidgetDefinitions } from './widgetDefinitions';
import { getActiveNodeInputDefinitions } from './workflowInputs/dynamicComboRebuild';
import { roundStockFloat, snapStockInt, stockNumberWidgetOptions } from './workflowInputs/numberWidgetOptions';
import { getComboOptions, isComboType, isMultiSelectCombo } from './workflowInputs/comboValues';
import { defaultValueControlValues, getNodeWidgetIndexMap, getWidgetValue } from './workflowInputs/widgetSlots';

const PRIMITIVE = 'PrimitiveNode';
const OUTPUT_WIDGET = 'value';

const isNumber = (type: unknown) => type === 'INT' || type === 'FLOAT';
type Graph = Workflow | WorkflowSubgraphDefinition;
type Range = { min: number; max: number };
type Target = { spec: NodeInputEntry; value: unknown; linkId: number; name?: string; widget?: false };

function widgetTargets(workflow: Workflow, node: WorkflowNode, types: NodeTypes, graph?: Graph) {
  const subgraphs = workflow.definitions?.subgraphs ?? [];
  const scope = graph ?? [workflow, ...subgraphs].find(g => g.nodes?.some(n => n === node || (n.itemKey && n.itemKey === node.itemKey)));
  const targets: Target[] = [];
  const primitive = node.type === PRIMITIVE;
  const visited = new Map<Graph, Set<number>>();
  function follow(g: Graph, id: number, depth: number): Target | undefined {
    if (depth > 64) return;
    const seen = visited.get(g) ?? new Set<number>();
    if (seen.has(id)) return;
    seen.add(id);
    visited.set(g, seen);
    const link = g.links?.find(l => getLinkId(l) === id);
    if (!link) return;
    const target = g.nodes?.find(n => n.id === getLinkTargetId(link));
    if (!target) return;
    const slot = getLinkTargetSlot(link);
    const input = target.inputs[slot];
    const name = input?.widget?.name;
    const subgraph = subgraphs.find(sg => sg.id === target.type);
    const innerLinks = subgraph?.inputs?.[slot]?.linkIds ?? [];
    if (primitive) {
      const def = types[target.type];
      const field = def && name && getActiveNodeInputDefinitions(def, target, getNodeWidgetIndexMap(workflow, target))
        .find(d => d.qualifiedName === name);
      if (field) return { spec: field.inputDef, value: field.value ?? field.inputDef[1]?.default, linkId: id, name };
      // Stock SubgraphNode promotes the first linked widget and inherits its GET_CONFIG.
      if (subgraph && name) {
        const index = getPlaceholderWidgetIndexForInput(target, slot, workflow, types);
        for (const innerId of innerLinks) {
          const inner = follow(subgraph, innerId, depth + 1);
          if (inner) return { ...inner, value: getWidgetValue(target, name, index ?? undefined) ?? inner.value, linkId: id, name };
        }
      }
      if (!depth && !name && input && primitiveCanFeed(input)) return { spec: [input.type, {}], value: undefined, linkId: id, name: input.name, widget: false };
      return;
    }
    if (target.type === 'Reroute') {
      collect(g, target.outputs[0]?.links ?? [], depth + 1);
      return;
    }
    const widget = name && getWidgetDefinitions(types, target).find(w => (w.inputName ?? w.name) === name);
    if (widget && isNumber(widget.type)) {
      const { min, max } = bounds(widget.options);
      if (Number.isFinite(min) || Number.isFinite(max)) {
        return { spec: [widget.type, widget.options], value: widget.value, linkId: id };
      }
    }
    if (subgraph) collect(subgraph, innerLinks, depth + 1);
  }
  function collect(graph: Graph, ids: number[], depth: number) {
    for (const id of ids) {
      if (primitive) visited.clear();
      const target = follow(graph, id, depth);
      if (target) targets.push(target);
    }
  }
  if (scope) collect(scope, node.outputs[0]?.links ?? [], 0);
  return targets;
}

function bounds(options?: Record<string, unknown>): Range {
  return { min: Number(options?.min ?? -Infinity), max: Number(options?.max ?? Infinity) };
}

function intersect(a: Range, b: Range): Range | null {
  const min = Math.max(a.min, b.min), max = Math.min(a.max, b.max);
  return min <= max ? { min, max } : null;
}

// Stock nodeDefUtil.mergeNumericInputSpec and mergeCommonInputSpec.
const IGNORE_KEYS = new Set(['default', 'forceInput', 'defaultInput', 'control_after_generate', 'multiline', 'tooltip', 'dynamicPrompts']);
function mergeNumericInputSpec(a: NodeInputEntry, b: NodeInputEntry): NodeInputEntry | null {
  if (a[0] !== b[0]) return null;
  const o1 = a[1] ?? {}, o2 = b[1] ?? {};
  const range = intersect(bounds(o1), bounds(o2));
  if (!range) return null;
  const step1 = Number(o1.step ?? 1), step2 = Number(o2.step ?? 1);
  let x = Math.abs(step1), y = Math.abs(step2);
  if (x === 0) [x, y] = [y, x];
  for (let i = 0; i < 100 && y > 1e-10; i++) [x, y] = [y, x % y];
  const merged = { ...range, step: Math.abs(step1 * step2) / x };
  const left: Record<string, unknown> = { ...o1, ...merged };
  const right: Record<string, unknown> = { ...o2, ...merged };
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!IGNORE_KEYS.has(key) && left[key] !== right[key] && !(left[key] == null && right[key] == null)) return null;
  }
  return [a[0], { ...left, ...right }];
}

function primitiveWidgetConfigs(targets: Target[]): NodeInputEntry[] {
  let spec = targets[0]?.spec;
  if (!spec) return [];
  if (!isNumber(spec[0])) return [spec];
  // widgetInputs._mergeWidgetConfig starts from the first widget's GET_CONFIG.
  // Each successful merge recreates the widget and runs its callback.
  const configs: NodeInputEntry[] = [];
  for (const target of targets) {
    const merged = target.widget !== false && mergeNumericInputSpec(spec, target.spec);
    if (merged) {
      spec = merged;
      configs.push(spec);
    }
  }
  return configs.length ? configs : [spec];
}

export function primitiveWidgetSpec(workflow: Workflow, node: WorkflowNode, types: NodeTypes): NodeInputEntry | undefined {
  const targets = widgetTargets(workflow, node, types);
  return targets.length < 2 ? targets[0]?.spec : primitiveWidgetConfigs(targets).at(-1);
}

// widgetInputs.canDriveFromPrimitive: these stay with the node that shows them.
// A dynamic combo's choice also decides which inputs its node has.
const HOST_BOUND_WIDGET_TYPES = new Set(['AUDIOUPLOAD', 'IMAGEUPLOAD', 'WEBCAM', 'COMFY_DYNAMICCOMBO_V3']);
/** The defaults ComfyWidgets gives a value whose input has no widget to copy from. */
const SOCKET_DEFAULTS: Record<string, unknown> = { INT: 0, FLOAT: 0, STRING: '', BOOLEAN: false };

/** PrimitiveNode.onConnectOutput: it feeds widgets, and plain sockets of a widget's type. */
export function primitiveCanFeed(input: Pick<WorkflowInput, 'type' | 'widget'> | undefined): boolean {
  if (!input) return false;
  const type = String(input.type);
  return input.widget ? !HOST_BOUND_WIDGET_TYPES.has(type) : Object.hasOwn(SOCKET_DEFAULTS, type);
}

/** _isValidConnection: a second menu must share a choice with the first. */
function menusShareChoice(a: NodeInputEntry, b: NodeInputEntry): boolean {
  const choices = new Set(getComboOptions(a[0], a[1]));
  return getComboOptions(b[0], b[1]).some(choice => choices.has(choice));
}

const isMenu = (spec: NodeInputEntry) => isComboType(spec[0]);

/** Whether a Primitive already feeding one menu can also feed this one. */
export function primitiveMenuAccepts(workflow: Workflow, node: WorkflowNode, spec: NodeInputEntry | undefined, types: NodeTypes): boolean {
  const current = spec && isMenu(spec) && node.type === PRIMITIVE ? primitiveWidgetSpec(workflow, node, types) : undefined;
  return !current || !isMenu(current) || menusShareChoice(current, spec!);
}

/** _onFirstConnection: the output and widgets take the type, name and value of what it feeds. */
function configurePrimitive(node: WorkflowNode, target: Target): WorkflowNode {
  const [typeOrOptions, input] = target.spec;
  const type = Array.isArray(typeOrOptions) ? 'COMBO' : String(typeOrOptions);
  const control = input?.control_after_generate;
  let controls: unknown[] = [];
  if (isNumber(type)) controls = [type === 'INT' && control ? (typeof control === 'string' ? control : 'randomize') : 'fixed'];
  else if (type === 'COMBO' && !isMultiSelectCombo(input)) controls = control ? defaultValueControlValues(type, input) : ['fixed', ''];
  const value = target.value ?? input?.default ?? (type === 'COMBO' ? getComboOptions(typeOrOptions, input)[0] : SOCKET_DEFAULTS[type] ?? null);
  const outputs = [...node.outputs];
  outputs[0] = { ...outputs[0], type, name: type, ...(target.name && { widget: { name: target.name } }) };
  return { ...node, outputs, widgets_values: [value, ...controls] };
}

/** The Primitive after gaining a link, or null when stock refuses the link. */
export function updatePrimitiveConnection(before: WorkflowNode, after: WorkflowNode, workflow: Workflow, types: NodeTypes | null): WorkflowNode | null {
  const links = after.outputs[0]?.links;
  if (before.type !== PRIMITIVE || !types || !links?.length) return after;
  const targets = widgetTargets(workflow, after, types);
  const target = targets.find(t => t.linkId === links.at(-1));
  const output = before.outputs[0];
  const typed = output?.links?.length && output.type !== '*';
  if (typed && (!target || target.widget === false)) return null;
  if (!target) return after;
  if (!typed) return configurePrimitive(after, target);
  const first = targets.find(t => t !== target);
  if (first && isMenu(first.spec) && isMenu(target.spec) && !menusShareChoice(first.spec, target.spec)) return null;
  if (links.length > 1 && isNumber(target.spec[0])) {
    const current = primitiveWidgetConfigs(targets.filter(t => t !== target)).at(-1);
    const merged = current && mergeNumericInputSpec(current, target.spec);
    if (!merged || !Array.isArray(after.widgets_values)) return after;
    const [value, ...controls] = after.widgets_values;
    return { ...after, widgets_values: [clampPrimitiveValue(value, merged), ...controls] };
  }
  return after;
}

/** onLastDisconnect: it is untyped again, ready to take another. */
export function resetDisconnectedPrimitive(node: WorkflowNode): WorkflowNode {
  const output = node.outputs[0];
  if (node.type !== PRIMITIVE || !output || output.type === '*' || output.links?.length) return node;
  const untyped = { ...output, type: '*', name: 'connect to widget input' };
  delete untyped.widget;
  return { ...node, outputs: [untyped, ...node.outputs.slice(1)], widgets_values: [] };
}

function clampPrimitiveValue(value: unknown, [type, config]: NodeInputEntry): unknown {
  if (!isNumber(type) || typeof value !== 'number') return value;
  const options = stockNumberWidgetOptions(type, config);
  const { min, max } = bounds(options);
  // widgetInputs.mergeIfValid clamps before calling the recreated widget.
  const clamped = Math.min(max, Math.max(min, value));
  return type === 'INT' ? snapStockInt(clamped, Number(options?.step), min) : roundStockFloat(clamped, options);
}

export function syncWiredNumberValues(workflow: Workflow, types: NodeTypes | null, include?: (node: WorkflowNode) => boolean): Workflow {
  if (!types) return workflow;
  const syncNodes = (scope: Graph) => {
    const next = scope.nodes?.map(node => {
      if (node.type !== PRIMITIVE || !node.outputs[0]?.links?.length || (include && !include(node))) return node;
      const targets = widgetTargets(workflow, node, types, scope);
      let current = getWidgetValue(node, OUTPUT_WIDGET, 0);
      let value = current;
      if (targets[0] && (current === undefined || node.outputs[0].type === '*')) {
        node = configurePrimitive(node, targets[0]);
        value = current = getWidgetValue(node, OUTPUT_WIDGET, 0);
      }
      for (const spec of primitiveWidgetConfigs(targets)) value = clampPrimitiveValue(value, spec);
      if (Object.is(value, current)) return node;
      const saved = node.widgets_values;
      const widgets_values = Array.isArray(saved) ? [value, ...saved.slice(1)] : { ...saved, [OUTPUT_WIDGET]: value };
      return { ...node, widgets_values };
    });
    return next?.every((node, i) => node === scope.nodes?.[i]) ? scope.nodes : next;
  };
  const nodes = syncNodes(workflow) ?? workflow.nodes;
  const subgraphs = workflow.definitions?.subgraphs?.map(sg => {
    const nodes = syncNodes(sg);
    return nodes === sg.nodes ? sg : { ...sg, nodes };
  });
  if (nodes === workflow.nodes && subgraphs?.every((sg, i) => sg === workflow.definitions!.subgraphs![i]) !== false) return workflow;
  return { ...workflow, nodes, ...(subgraphs ? { definitions: { ...workflow.definitions, subgraphs } } : {}) };
}
