// Whether a node's saved widget order is still to be read by the extension
// host. Until it has, the app cannot map the node's saved values to inputs,
// so its card waits and edits and Run hold off. Kept free of the runtime.

import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { subscribeWidgetOrders, widgetOrderRead } from '@/utils/workflowInputs/widgetOrders';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { candidateTest } from './candidates';
import { useDomHostStore } from './store';

/**
 * The host is going to publish this node's order and has not yet. It will not
 * if the host failed, and a node the host cannot build (no class registered,
 * or it errored) is published as schema order, so none waits for ever.
 */
export function widgetOrderPending(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, itemKey: string | undefined = node.itemKey): boolean {
  return useDomHostStore.getState().hostState === 'started' && !!itemKey && !widgetOrderRead(itemKey, node.type) && candidateTest(workflow, nodeTypes)(node);
}

function anyPending(workflow: Workflow | null, nodeTypes: NodeTypes | null): boolean {
  if (!workflow || !nodeTypes || useDomHostStore.getState().hostState !== 'started') return false;
  const isCandidate = candidateTest(workflow, nodeTypes);
  const check = (nodes: WorkflowNode[] | undefined, subgraphId: string | null) => (nodes ?? []).some((node) => (
    isCandidate(node) && !widgetOrderRead(makeLocationPointer({ type: 'node', nodeId: node.id, subgraphId }), node.type)
  ));
  return check(workflow.nodes, null) || (workflow.definitions?.subgraphs ?? []).some((sg) => check(sg.nodes, sg.id));
}

/**
 * The host has done with this load: it is not running, or it has finished its
 * pass over it, and no node is still waiting for its widget order. Cards can
 * still change height for a moment after (a panel mounting), but not for want
 * of anything the host has yet to say.
 */
export function hostSettled(workflow: Workflow | null, nodeTypes: NodeTypes | null, loadedAt: number | null | undefined): boolean {
  const { hostState, settledLoadedAt } = useDomHostStore.getState();
  if (hostState === 'started' && settledLoadedAt !== (loadedAt ?? null)) return false;
  return !anyPending(workflow, nodeTypes);
}

/**
 * Null when the host has nothing left to read for this workflow; else a
 * promise for when it has (or has failed).
 */
export function whenOrdersRead(read: () => { workflow: Workflow | null; nodeTypes: NodeTypes | null }): Promise<void> | null {
  const pending = () => { const { workflow, nodeTypes } = read(); return anyPending(workflow, nodeTypes); };
  if (!pending()) return null;
  return new Promise((resolve) => {
    const stops: Array<() => void> = [];
    const check = () => {
      if (pending()) return;
      for (const stop of stops) stop();
      resolve();
    };
    stops.push(subscribeWidgetOrders(check), useDomHostStore.subscribe(check));
  });
}
