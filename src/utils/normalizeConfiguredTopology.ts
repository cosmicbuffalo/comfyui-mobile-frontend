import type { Workflow, WorkflowLink, WorkflowNode, WorkflowSubgraphDefinition, WorkflowSubgraphLink } from '@/api/types';

type AnyLink = WorkflowLink | WorkflowSubgraphLink;
type Topology = {
  nodes?: WorkflowNode[];
  links?: AnyLink[];
  inputs?: Array<{ linkIds?: number[] }>;
  outputs?: Array<{ linkIds?: number[] }>;
  reroutes?: Array<{ linkIds?: number[] }>;
  extra?: Record<string, unknown>;
};

const fields = (link: AnyLink): WorkflowSubgraphLink => Array.isArray(link)
  ? { id: link[0], origin_id: link[1], origin_slot: link[2], target_id: link[3], target_slot: link[4], type: link[5] }
  : link;

/**
 * Stock's `normalizeConfiguredTopology` (linkDeduplication.ts, 1.61.21): an
 * input takes one link. The first in table order stays, unless only a later one
 * is named by a node's input; every reference to a dropped link moves to the
 * one that stayed. Run on a workflow as it arrives, before anything reads it.
 *
 * Returns the workflow it was given when no input has two links.
 */
export function normalizeConfiguredTopology(workflow: Workflow): Workflow {
  const root = normalizeGraph(workflow as unknown as Topology) as unknown as Workflow;
  const definitions = workflow.definitions?.subgraphs;
  if (!definitions) return root;
  const next = definitions.map((definition) =>
    normalizeGraph(definition as unknown as Topology) as unknown as WorkflowSubgraphDefinition);
  if (next.every((definition, index) => definition === definitions[index])) return root;
  return { ...root, definitions: { ...root.definitions, subgraphs: next } };
}

function normalizeGraph(graph: Topology): Topology {
  if (!graph.links?.length) return graph;
  const referenced = new Set((graph.nodes ?? []).flatMap((node) =>
    (node.inputs ?? []).flatMap((input) => (input.link == null ? [] : [input.link]))));
  const survivorIndex = new Map<string, number>();
  const survivorOf = new Map<number, number>();
  const links: AnyLink[] = [];
  for (const link of graph.links) {
    const entry = fields(link);
    const key = `${entry.target_id}:${entry.target_slot}`;
    // A negative slot names no input, so nothing competes for it. Stock drops
    // such links anyway; the ones this app repairs (see
    // pruneDanglingSubgraphLinks) must not be merged with another output's.
    const index = entry.target_slot < 0 ? undefined : survivorIndex.get(key);
    if (index === undefined) {
      survivorIndex.set(key, links.length);
      links.push(link);
      continue;
    }
    const survivor = fields(links[index]);
    const exact = survivor.origin_id === entry.origin_id && survivor.origin_slot === entry.origin_slot;
    if (!exact && referenced.has(entry.id) && !referenced.has(survivor.id)) {
      links[index] = link;
      for (const [dropped, kept] of survivorOf) if (kept === survivor.id) survivorOf.set(dropped, entry.id);
      survivorOf.set(survivor.id, entry.id);
    } else {
      survivorOf.set(entry.id, survivor.id);
    }
  }
  if (links.length === graph.links.length) return graph;

  const byId = new Map(links.map((link) => [fields(link).id, fields(link)]));
  const originOf = new Map(graph.links.map((link) => {
    const entry = fields(link);
    return [entry.id, `${entry.origin_id}:${entry.origin_slot}`];
  }));
  const remap = (id: number) => survivorOf.get(id) ?? id;
  const merged = (ids: number[]) => [...new Set(ids.map(remap))];
  // A list at the origin end keeps a dropped link's replacement only if that
  // starts from the same slot, as the lists stock writes back do.
  const fromOrigin = (ids: number[]) => merged(ids.filter((id) => {
    const kept = byId.get(remap(id));
    return !survivorOf.has(id) || originOf.get(id) === `${kept?.origin_id}:${kept?.origin_slot}`;
  }));
  const withIds = <T extends { linkIds?: number[] }>(slots: T[] | undefined, change: (ids: number[]) => number[]) =>
    slots?.map((slot) => (slot.linkIds ? { ...slot, linkIds: change(slot.linkIds) } : slot));
  const extensions = graph.extra?.linkExtensions as Array<{ id: number }> | undefined;

  return {
    ...graph,
    links,
    ...(graph.nodes ? {
      nodes: graph.nodes.map((node) => ({
        ...node,
        ...(node.inputs ? {
          inputs: node.inputs.map((input) => (input.link == null ? input : { ...input, link: remap(input.link) })),
        } : {}),
        ...(node.outputs ? {
          outputs: node.outputs.map((output) => (output.links ? { ...output, links: fromOrigin(output.links) } : output)),
        } : {}),
      })),
    } : {}),
    ...(graph.inputs ? { inputs: withIds(graph.inputs, fromOrigin) } : {}),
    ...(graph.outputs ? { outputs: withIds(graph.outputs, merged) } : {}),
    ...(graph.reroutes ? { reroutes: withIds(graph.reroutes, merged) } : {}),
    ...(extensions ? {
      extra: { ...graph.extra, linkExtensions: extensions.map((entry) => ({ ...entry, id: remap(entry.id) })) },
    } : {}),
  };
}
