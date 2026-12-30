/**
 * What a host owns for its promoted DynamicCombos, derived as stock derives it
 * on load: from the interior combo and the branch the host has selected
 * (SubgraphNode binds the group, then applies values to the widgets it now
 * has). The saved input list cannot say: stock's embedded copy of a workflow
 * leaves out every unlinked widget input (compressWidgetInputSlots).
 */
import type { HostGroupNode } from '@/utils/hostGroups';
import type { NodeTypes, Workflow, WorkflowInput, WorkflowSubgraphDefinition } from '@/api/types';
import { DYNAMIC_COMBO_V3, getDynamicComboSubInputs } from '@/utils/workflowInputs/comboValues';
import { getDefaultWidgetValue, isWidgetBackedInput } from '@/utils/workflowInputs/defaultInputs';
import { upperTypeName } from '@/utils/workflowInputs/typeName';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { namedValuesRestoreEnabled } from '@/utils/stockSettings';
import {
  getSubgraphBoundaryWidgetIndexForSlot,
  resolveInnerBoundaryValue,
  resolveInnerWidgetForBoundaryName,
} from '@/utils/widgetDefinitions';

type InputSpec = [string | unknown[], Record<string, unknown>?];
type Definitions = Map<string, WorkflowSubgraphDefinition>;

export interface HostGroupChild {
  name: string;
  spec: InputSpec;
  widget: boolean;
  value: unknown;
}

export interface HostGroupLayout {
  /** Every child of every group the host owns, in stock's order. */
  children: HostGroupChild[];
  /** The boundary inputs whose children these are. */
  owners: Set<string>;
  /** The host's values for its boundary widgets, in boundary order. */
  own: unknown[];
}

/** The DynamicCombo spec a boundary input is bound to, through any nesting. */
function boundaryComboSpec(
  definition: WorkflowSubgraphDefinition,
  name: string,
  nodeTypes: NodeTypes,
  definitions: Definitions,
): InputSpec | null {
  const target = resolveInnerWidgetForBoundaryName(definition, name);
  if (!target) return null;
  const { innerNode, widgetName } = target;
  // Stock does not bind a group whose interior node has a linked child.
  if (innerNode.inputs.some((input) => input.name.startsWith(`${widgetName}.`) && input.link != null)) return null;
  const nested = definitions.get(innerNode.type);
  if (nested) {
    const input = innerNode.inputs.find((entry) => entry.widget?.name === widgetName);
    return input ? boundaryComboSpec(nested, input.name, nodeTypes, definitions) : null;
  }
  const typeDef = nodeTypes[innerNode.type];
  const spec = typeDef?.input?.required?.[widgetName] ?? typeDef?.input?.optional?.[widgetName]
    ?? (typeDef && getActiveNodeInputDefinitions(typeDef, innerNode).find((entry) => entry.qualifiedName === widgetName)?.inputDef);
  return spec && upperTypeName(spec[0]) === DYNAMIC_COMBO_V3 ? spec as InputSpec : null;
}

export function hostGroupLayout(
  node: HostGroupNode,
  definition: WorkflowSubgraphDefinition,
  nodeTypes: NodeTypes,
  definitions: Definitions,
): HostGroupLayout | null {
  const inputs = node.inputs ?? [];
  const boundary = definition.inputs ?? [];
  const linked = (name: string) => inputs.some((input) => input.name === name && input.link != null);
  const widgetSlots = boundary.flatMap((input, slot) =>
    getSubgraphBoundaryWidgetIndexForSlot(definition, slot, nodeTypes, definitions) === null ? [] : [String(input.name)]);
  const specs = new Map<string, InputSpec>();
  for (const name of widgetSlots) {
    // A selector fed from outside owns children only while one of them is linked.
    if (linked(name) && !inputs.some((input) => input.name.startsWith(`${name}.`) && input.link != null)) continue;
    const spec = boundaryComboSpec(definition, name, nodeTypes, definitions);
    if (spec) specs.set(name, spec);
  }
  if (!specs.size) return null;

  const values = Array.isArray(node.widgets_values) ? node.widgets_values : [];
  const split = node.host_group_values;
  const named = !split && namedValuesRestoreEnabled()
    ? (node as unknown as { widgets_values_named?: Record<string, unknown> }).widgets_values_named
    : undefined;
  // Stock writes a value per widget, children included, and reads a shorter
  // array the same way. Released versions of this app wrote the boundary's own
  // values alone, and never listed a child among the inputs.
  const boundaryOnly = values.length <= widgetSlots.length
    && !inputs.some((input) => [...specs.keys()].some((name) => input.name.startsWith(`${name}.`)));
  const canonical = { nodes: [], links: [], definitions: { subgraphs: [...definitions.values()] } } as unknown as Workflow;

  const own: unknown[] = [];
  const children: HostGroupChild[] = [];
  let position = 0;
  const take = (name: string) => {
    if (split) return split[name];
    const at = boundaryOnly ? undefined : values[position++];
    return named && name in named ? named[name] : at;
  };
  const walk = (parent: string, spec: InputSpec, selected: unknown) => {
    for (const sub of getDynamicComboSubInputs(spec[0], spec[1], selected, parent)) {
      const [type, options] = sub.inputDef;
      const widget = isWidgetBackedInput(type, options);
      const value = widget ? take(sub.qualifiedName) : undefined;
      children.push({ name: sub.qualifiedName, spec: sub.inputDef, widget, value });
      if (upperTypeName(type) === DYNAMIC_COMBO_V3) {
        walk(sub.qualifiedName, sub.inputDef, value ?? getDefaultWidgetValue(type, options));
      }
    }
  };
  widgetSlots.forEach((name, index) => {
    const at = boundaryOnly ? values[index] : values[position++];
    if (at !== undefined) own.push(at);
    const spec = specs.get(name);
    if (!spec) return;
    const selected = (named && name in named ? named[name] : at)
      ?? resolveInnerBoundaryValue(node, name, canonical, nodeTypes)
      ?? getDefaultWidgetValue(spec[0], spec[1]);
    walk(name, spec, selected);
  });
  // Values past the last widget belong to one that cannot be seen; keep them.
  if (!boundaryOnly) own.push(...values.slice(position));
  return { children, owners: new Set(specs.keys()), own };
}

/** The input stock creates on the host for a child the file does not list. */
export function createChildInput(child: HostGroupChild): WorkflowInput {
  const type = child.spec[0];
  return {
    name: child.name,
    type: Array.isArray(type) ? 'COMBO' : type,
    link: null,
    ...(child.widget ? { widget: { name: child.name } } : {}),
  };
}
