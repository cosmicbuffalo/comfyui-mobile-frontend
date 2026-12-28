import type { Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';

/** An inner widget, as older files list them on the definition. */
interface ExposedWidget { id: number | string }

/** Ids from here up belong to stock's in-app agent; its own counter stays below them. */
const AGENT_NODE_IDS = 2 ** 40;

/**
 * Stock gives every node in a file its own id: one inside a subgraph that is
 * taken, by the root or by a definition before it, gets the next free number.
 * No number any definition holds counts as free (since frontend 1.62).
 * Prompt keys are made of these ids, so mobile has to reissue the same ones.
 * Run on a workflow as it arrives. Returns it unchanged when no id is shared.
 */
export function dedupeSubgraphNodeIds(workflow: Workflow): Workflow {
  const definitions: WorkflowSubgraphDefinition[] = [];
  const collect = (list: WorkflowSubgraphDefinition[] | undefined) => {
    for (const definition of list ?? []) {
      definitions.push(definition);
      collect(definition.definitions?.subgraphs);
    }
  };
  collect(workflow.definitions?.subgraphs);

  const used = new Set((workflow.nodes ?? []).map((node) => node.id));
  const reserved = new Set([...used, ...definitions.flatMap((definition) => (definition.nodes ?? []).map((node) => node.id))]);
  let last = 0;
  const observe = (id: number) => {
    if (Number.isSafeInteger(id) && id > last && id < AGENT_NODE_IDS) last = id;
  };
  observe(workflow.last_node_id ?? 0);
  observe(workflow.state?.lastNodeId ?? 0);
  const mint = () => {
    do last = last + 1 < AGENT_NODE_IDS ? last + 1 : 1; while (reserved.has(last));
    reserved.add(last);
    return last;
  };
  const reissued = new Map<string, Map<number, number>>();
  for (const definition of definitions) {
    const ids = new Map<number, number>();
    const own = new Set<number>();
    for (const { id } of definition.nodes ?? []) {
      // Stock keeps only the first of two nodes with one id in one subgraph.
      if (own.has(id)) continue;
      own.add(id);
      if (used.has(id)) {
        ids.set(id, mint());
      } else {
        used.add(id);
        observe(id);
      }
    }
    if (ids.size) reissued.set(definition.id, ids);
  }
  if (!reissued.size) return workflow;

  const inHost = (node: WorkflowNode): WorkflowNode => {
    const ids = reissued.get(node.type);
    const { proxyWidgets, previewExposures } = node.properties ?? {};
    if (!ids || (!Array.isArray(proxyWidgets) && !Array.isArray(previewExposures))) return node;
    const next = (id: unknown) => {
      const found = ids.get(Number(id));
      return found === undefined ? id : String(found);
    };
    return {
      ...node,
      properties: {
        ...node.properties,
        ...(Array.isArray(proxyWidgets) ? {
          proxyWidgets: proxyWidgets.map((entry) => (Array.isArray(entry) ? [next(entry[0]), ...entry.slice(1)] : entry)),
        } : {}),
        ...(Array.isArray(previewExposures) ? {
          previewExposures: previewExposures.map((entry) => (
            entry?.sourceNodeId === undefined ? entry : { ...entry, sourceNodeId: next(entry.sourceNodeId) })),
        } : {}),
      },
    };
  };
  const inDefinition = (definition: WorkflowSubgraphDefinition): WorkflowSubgraphDefinition => {
    const ids = reissued.get(definition.id);
    const next = <T extends number | string>(id: T) => (ids?.get(Number(id)) ?? id) as T;
    const ends = <T extends { origin_id: number; target_id: number }>(link: T): T =>
      ({ ...link, origin_id: next(link.origin_id), target_id: next(link.target_id) });
    return {
      ...definition,
      nodes: (definition.nodes ?? []).map((node) => {
        const host = inHost(node);
        return ids?.has(node.id) ? { ...host, id: next(node.id) } : host;
      }),
      ...(ids ? {
        links: (definition.links ?? []).map(ends),
        ...(definition.floatingLinks ? { floatingLinks: definition.floatingLinks.map(ends) } : {}),
        ...(definition.widgets ? { widgets: (definition.widgets as ExposedWidget[]).map((widget) => ({ ...widget, id: next(widget.id) })) } : {}),
      } : {}),
      ...(definition.definitions?.subgraphs ? {
        definitions: { ...definition.definitions, subgraphs: definition.definitions.subgraphs.map(inDefinition) },
      } : {}),
    };
  };
  return {
    ...workflow,
    last_node_id: last,
    nodes: workflow.nodes.map(inHost),
    definitions: { ...workflow.definitions, subgraphs: workflow.definitions!.subgraphs!.map(inDefinition) },
  };
}
