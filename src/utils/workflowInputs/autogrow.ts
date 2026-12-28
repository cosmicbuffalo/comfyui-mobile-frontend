import type { NodeTypeDefinition, WorkflowInput, WorkflowNode } from '@/api/types';
import { initialSocketType } from '../matchType';
import type { DynamicComboSubInput } from './comboValues';

export const isAutogrow = (type: string | unknown[]) => type === 'COMFY_AUTOGROW_V3';

/**
 * A group has a controller socket, named for the group, that only a subgraph
 * input can connect to, and one socket per member. None of them saves a widget.
 */
export function autogrowTemplate(options?: Record<string, unknown>) {
  const template = options?.template as { input?: NodeTypeDefinition['input']; names?: string[]; prefix?: string; min?: number; max?: number } | undefined;
  const field = Object.values({ ...template?.input?.required, ...template?.input?.optional })[0];
  const names = template?.names?.filter((name): name is string => typeof name === 'string')
    ?? Array.from({ length: Math.max(0, Math.min(100, Number(template?.max ?? 100))) }, (_, i) => `${template?.prefix ?? 'input'}${i}`);
  return { names: names.slice(0, 100), min: Math.max(0, Math.min(names.length, Number(template?.min ?? 1))), field };
}

export function autogrowInputs(options: Record<string, unknown> | undefined, prefix: string, node?: Pick<WorkflowNode, 'inputs'>): DynamicComboSubInput[] {
  const { names, min, field } = autogrowTemplate(options);
  if (!field) return [];
  // New nodes get min + 1 sockets like applyAutogrow: the required ones plus one to grow into.
  // Saved groups retain their exact materialized names, including gaps.
  const active = node ? new Set(node.inputs.map(input => input.name)) : null;
  return names.filter((name, i) => active ? active.has(`${prefix}.${name}`) : i < min + 1).map(name => ({
    name, qualifiedName: `${prefix}.${name}`, inputDef: [field[0], { ...field[1], forceInput: true }],
  }));
}

/**
 * Stock's `dynamicWidgets.ts` (1.61.21) Autogrow bookkeeping. Each link travels
 * on `input.link`; the caller re-points the link table's target slots after.
 */
function groupTools(node: Pick<WorkflowNode, 'inputs'>, prefix: string, options: Record<string, unknown> | undefined) {
  const { names, min, field } = autogrowTemplate(options);
  if (!field) return null;
  const max = names.length;
  const nameAt = (ordinal: number) => `${prefix}.${names[ordinal]}`;
  const ordinalOf = (name: string) => {
    if (!name.startsWith(`${prefix}.`)) return undefined;
    const ordinal = names.indexOf(name.slice(prefix.length + 1));
    return ordinal === -1 ? undefined : ordinal;
  };
  const inputs = [...node.inputs];
  const inputAt = (ordinal: number) => inputs.find(input => input.name === nameAt(ordinal));
  /** addAutogrowGroup: a new member sits after the one before it, else after the controller. */
  const add = (ordinal: number) => {
    if (ordinal >= max || inputAt(ordinal)) return;
    let after = -1;
    for (let i = inputs.length - 1; i >= 0 && after < 0; i--) {
      if (inputs[i].name === prefix || (ordinal > 0 && inputs[i].name === nameAt(ordinal - 1))) after = i;
    }
    inputs.splice(after < 0 ? inputs.length : after + 1, 0, {
      name: nameAt(ordinal), type: Array.isArray(field[0]) ? 'COMBO' : initialSocketType(field), link: null,
    });
  };
  return { min, max, nameAt, ordinalOf, inputs, inputAt, add };
}

const unchanged = (node: WorkflowNode, inputs: WorkflowInput[]) =>
  inputs.length === node.inputs.length && inputs.every((input, index) => input === node.inputs[index]);
const withInputs = (node: WorkflowNode, inputs: WorkflowInput[]) => (unchanged(node, inputs) ? node : { ...node, inputs });

/**
 * reconcileAutogrowGroup: links at `compactFrom` and above pack forward, there
 * is one free member past the last linked one (and at least min + 1), and,
 * when compacting, the members past that are dropped.
 */
export function reconcileAutogrowGroup(
  node: WorkflowNode, prefix: string, options: Record<string, unknown> | undefined,
  { atLeast = -1, compactFrom = Infinity }: { atLeast?: number; compactFrom?: number } = {},
): WorkflowNode {
  const group = groupTools(node, prefix, options);
  if (!group) return node;
  const { min, max, inputs, inputAt, ordinalOf, add } = group;
  const start = Math.min(compactFrom, max);
  const ordinals = Array.from({ length: max }, (_, ordinal) => ordinal);
  const packed = ordinals.slice(start).flatMap(ordinal => inputAt(ordinal)?.link ?? []);
  const highestLinked = Math.max(
    -1,
    ...ordinals.slice(0, start).filter(ordinal => inputAt(ordinal)?.link != null),
    ...(packed.length ? [start + packed.length - 1] : []),
  );
  const last = Math.min(max - 1, Math.max(min, highestLinked + 1, atLeast));
  for (let ordinal = 0; ordinal <= last; ordinal++) add(ordinal);
  for (let ordinal = start; ordinal <= last; ordinal++) {
    const input = inputAt(ordinal)!;
    const link = packed[ordinal - start] ?? null;
    if (input.link !== link) inputs[inputs.indexOf(input)] = { ...input, link };
  }
  return withInputs(node, compactFrom === Infinity
    ? inputs
    : inputs.filter(input => (ordinalOf(input.name) ?? -1) <= last));
}

/**
 * What stock does to a group while a node configures: add the controller, fill
 * the gaps up to the highest saved member (one past it when linked), trim the
 * spare members, then drop them all if the group itself is connected.
 */
export function restoreAutogrowGroup(
  node: WorkflowNode, prefix: string, options: Record<string, unknown> | undefined,
  { connected, insertAt }: { connected: boolean; insertAt: number },
): WorkflowNode {
  const { names, min, field } = autogrowTemplate(options);
  if (!field) return node;
  let next = node;
  if (!next.inputs.some(input => input.name === prefix)) {
    const inputs = [...next.inputs];
    const firstMember = inputs.findIndex(input => input.name.startsWith(`${prefix}.`));
    inputs.splice(firstMember >= 0 ? firstMember : insertAt, 0, { name: prefix, type: 'COMFY_AUTOGROW_V3', link: null });
    next = { ...next, inputs };
  }
  if (connected) {
    return withInputs(next, next.inputs.filter(input => !input.name.startsWith(`${prefix}.`)));
  }
  const group = groupTools(next, prefix, options)!;
  const required = next.inputs.flatMap(input => {
    const ordinal = group.ordinalOf(input.name);
    return ordinal === undefined ? [] : [input.link == null ? ordinal : ordinal + 1];
  });
  const last = Math.min(Math.max(min, ...required), names.length - 1);
  // Members keep their links and labels, in ordinal order after the controller.
  const members = Array.from({ length: names.length }, (_, ordinal) => group.inputAt(ordinal))
    .filter((input): input is WorkflowInput => Boolean(input));
  const rest = group.inputs.filter(input => !members.includes(input));
  const controller = rest.findIndex(input => input.name === prefix);
  rest.splice(controller + 1, 0, ...members);
  group.inputs.splice(0, group.inputs.length, ...rest);
  for (let ordinal = 0; ordinal <= last; ordinal++) group.add(ordinal);
  return reconcileAutogrowGroup(withInputs(next, group.inputs), prefix, options, { compactFrom: names.length });
}

export interface AutogrowEdit { add?: boolean; remove?: string }

export function editAutogrow(node: WorkflowNode, prefix: string, options: Record<string, unknown> | undefined, edit: AutogrowEdit) {
  const { names, min, field } = autogrowTemplate(options);
  if (!field) return null;
  const current = autogrowInputs(options, prefix, node);
  if (edit.remove) {
    if (current.length <= min || !current.some(input => input.qualifiedName === edit.remove)) return null;
    const ordinal = names.indexOf(edit.remove.slice(prefix.length + 1));
    const removedLinkIds: number[] = [];
    const unlinked = {
      ...node,
      inputs: node.inputs.map(input => {
        if (input.name !== edit.remove || input.link == null) return input;
        removedLinkIds.push(input.link);
        return { ...input, link: null };
      }),
    };
    // Removing a member is disconnecting it: stock packs from there, except
    // among the required members before the last of them.
    const next = ordinal + 1 < min ? unlinked : reconcileAutogrowGroup(unlinked, prefix, options, { compactFrom: ordinal });
    return { node: next, removedLinkIds };
  }
  if (!edit.add) return null;
  const free = names.findIndex(name => !node.inputs.some(input => input.name === `${prefix}.${name}`));
  if (free === -1) return null;
  const group = groupTools(node, prefix, options)!;
  group.add(free);
  return { node: withInputs(node, group.inputs), removedLinkIds: [] as number[] };
}
