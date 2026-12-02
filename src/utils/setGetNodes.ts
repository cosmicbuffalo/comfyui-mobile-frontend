import type { Workflow, WorkflowNode } from "@/api/types";
import { BOUNDARY_VALUE_NODE } from "@/utils/boundaryLinkTypes";

// KJNodes-style "wireless" relay nodes: a SetNode stores its single input under a
// name (its first widget value); a GetNode with the same name re-emits that value
// elsewhere. They carry no drawn link between the pair — they match by name — so
// they exist purely to declutter desktop wiring. On mobile we render them like
// reroutes and resolve the Set<->Get hop by name.

// Virtual nodes resolved by LGraphNode's default getInputLink (output N reads
// input N): core and pack reroutes, and VHS Select Latest, whose only output
// feeds a widget its applyToGraph fills.
export const PASS_THROUGH_VIRTUAL_NODES = new Set([
  "Reroute",
  "Reroute (rgthree)",
  "mxReroute",
  "VHS_SelectLatest",
]);

// comfyui-easy-use ships its own pair, which only reads its own setters.
export const EASY_SET_NODE = "easy setNode";
export const EASY_GET_NODE = "easy getNode";

export function isSetNode(node: WorkflowNode): boolean {
  return node.type === "SetNode" || node.type === EASY_SET_NODE;
}

export function isGetNode(node: WorkflowNode): boolean {
  return node.type === "GetNode" || node.type === EASY_GET_NODE;
}

export function isSetGetNode(node: WorkflowNode): boolean {
  return isSetNode(node) || isGetNode(node);
}

/**
 * Every frontend-only node, kept out of the prompt: relays, which consumers
 * resolve through, and virtual nodes nothing reads.
 */
export function isRelayNode(node: WorkflowNode): boolean {
  return isSetGetNode(node)
    || PASS_THROUGH_VIRTUAL_NODES.has(node.type)
    || node.type === BOUNDARY_VALUE_NODE
    || node.type === EASY_SET_NODE
    || node.type === EASY_GET_NODE;
}

// The shared name linking a Set/Get pair — the node's first widget value (array
// form `["name"]` or record form `{0|value|name: "name"}`).
export function getSetGetName(node: WorkflowNode): string | null {
  const values = node.widgets_values;
  if (Array.isArray(values)) {
    const value = values[0];
    return typeof value === "string" && value ? value : null;
  }
  if (values && typeof values === "object") {
    const record = values as Record<string, unknown>;
    const value = record[0] ?? record.value ?? record.name;
    return typeof value === "string" && value ? value : null;
  }
  return null;
}

// All SetNode names present in a workflow (deduped, in document order) — used to
// offer a GetNode the set of relays it can read from.
export function relayFamiliesMatch(setter: WorkflowNode, getter: WorkflowNode): boolean {
  return (setter.type === EASY_SET_NODE) === (getter.type === EASY_GET_NODE);
}

export function collectSetNodeNames(workflow: Workflow, getterType = 'GetNode'): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const node of workflow.nodes ?? []) {
    if (!isSetNode(node) || !relayFamiliesMatch(node, { type: getterType } as WorkflowNode)) continue;
    const name = getSetGetName(node);
    if (name && !seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}
