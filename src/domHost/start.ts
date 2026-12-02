// Loads the extension host, which stays out of the main bundle. Kept free of
// the workflow store so the queue can ask the host for orders.

import type { NodeTypes, Workflow } from '@/api/types';
import { candidateTypes } from './candidates';
import { useDomHostStore } from './store';

let started: Promise<typeof import('./controller')> | null = null;

export const hostRequested = () => started !== null;

export function loadDomHost() {
  if (!started) {
    useDomHostStore.setState({ hostState: 'started' });
    started = import('./controller')
      .then((m) => { m.startDomHost(); return m; })
      .catch((error) => {
        console.error('[mobile extension host] failed to load', error);
        useDomHostStore.setState({ hostState: 'failed' });
        started = null;
        throw error;
      });
  }
  return started;
}

/**
 * Before a prompt is built from a workflow that is not on screen: has the
 * host read where a save of each of its custom-node types puts its values.
 * If the host cannot, they are read by schema slot.
 */
export async function readHostOrders(workflow: Workflow, nodeTypes: NodeTypes) {
  if (candidateTypes(workflow, nodeTypes).length === 0) return;
  try {
    await (await loadDomHost()).domHost.readTypeOrders(workflow, nodeTypes);
  } catch (error) {
    console.error('[mobile extension host] could not read saved orders', error);
  }
}

