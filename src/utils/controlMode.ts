import type { Workflow } from '@/api/types';
import { getComfySettings } from '@/api/comfySettingsClient';
import { isSubgraphPlaceholder } from '@/utils/canonicalWorkflowOps';
import { mapScopeNodes } from '@/utils/workflowNodes';

// Stock's Comfy.WidgetControlMode (core/graph/widgets/valueControlWidgets.ts):
// 'before' moves each control_after_generate ahead of the run that sends the
// value, except a control's first run; anything else moves it after the queue.

/** Whether controls advance before the run. An unreadable setting is 'after'. */
export async function readControlBefore(settings?: Promise<Record<string, unknown>>): Promise<boolean> {
  try {
    return (await (settings ?? getComfySettings()))['Comfy.WidgetControlMode'] === 'before';
  } catch {
    return false;
  }
}

// Stock keeps HAS_EXECUTED on each control widget, which lives as long as the
// loaded graph. The tab's originalWorkflow object stands in for that graph; a
// save or a definitions refresh swaps it without rebuilding any widget, so
// those hand the state on with carryExecuted. A load starts empty.
const executedByGraph = new WeakMap<object, Set<string>>();
const noGraph = {};

/** Moves the executed state to the baseline that replaces `from`. */
export function carryExecuted(from: object | null | undefined, to: object | null | undefined): void {
  if (!from || !to || from === to) return;
  const executed = executedByGraph.get(from);
  if (executed) executedByGraph.set(to, executed);
}

/** Other state that lives as long as the loaded graph, carried the same way. */
export function noteOnGraph(graph: object | null, key: string): void {
  const noted = executedByGraph.get(graph ?? noGraph) ?? new Set<string>();
  executedByGraph.set(graph ?? noGraph, noted.add(key));
}

export const notedOnGraph = (graph: object | null, key: string): boolean =>
  executedByGraph.get(graph ?? noGraph)?.has(key) ?? false;

const nodeKey = (subgraphId: string | null, nodeId: number) => `${subgraphId ?? ''}|${nodeId}`;

/**
 * The workflow after a before-queue advance: only nodes that have already run
 * once move, as `beforeQueued` skips a control's first execution. Every node of
 * `workflow` then counts as having run.
 */
export function keepFirstRunValues(
  graph: object | null,
  workflow: Workflow,
  advance: (workflow: Workflow) => Workflow,
): Workflow {
  const executed = executedByGraph.get(graph ?? noGraph) ?? new Set<string>();
  executedByGraph.set(graph ?? noGraph, executed);
  const advanced = advance(workflow);
  const before = new Map<string, Workflow['nodes'][number]>();
  mapScopeNodes(workflow, (nodes, subgraphId) => {
    for (const node of nodes) before.set(nodeKey(subgraphId, node.id), node);
    return null;
  });
  const kept = mapScopeNodes(advanced, (nodes, subgraphId) => nodes.map((node) => {
    const key = nodeKey(subgraphId, node.id);
    return executed.has(key) ? node : before.get(key) ?? node;
  }));
  for (const key of before.keys()) executed.add(key);
  return kept;
}

/**
 * Stock marks an ordinary control as executed on every run, whatever the
 * mode; only a promoted control (on a subgraph placeholder) records in
 * before mode alone.
 */
export function recordOrdinaryRun(graph: object | null, workflow: Workflow): void {
  const executed = executedByGraph.get(graph ?? noGraph) ?? new Set<string>();
  executedByGraph.set(graph ?? noGraph, executed);
  mapScopeNodes(workflow, (nodes, subgraphId) => {
    for (const node of nodes) if (!isSubgraphPlaceholder(node, workflow)) executed.add(nodeKey(subgraphId, node.id));
    return null;
  });
}
