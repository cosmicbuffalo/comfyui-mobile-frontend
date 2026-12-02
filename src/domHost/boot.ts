// Loads the extension host the first time the active workflow could use it.
// Most workflows never need it, so it stays out of the main bundle. It loads
// whatever the panel preference says: the app reads saved values through it.

import { useWorkflowStore } from '@/hooks/useWorkflow';
import { candidateTypes } from './candidates';
import { hostRequested, loadDomHost } from './start';

function maybeStart() {
  if (hostRequested()) return;
  const { workflow, nodeTypes } = useWorkflowStore.getState();
  // A custom node's type, or one no server definition covers that some
  // pack's scripts may register client-side (the host asks the server).
  if (!workflow || !nodeTypes || candidateTypes(workflow, nodeTypes).length === 0) return;
  loadDomHost().catch(() => {});
}

let installed = false;

export function installDomHostBoot() {
  if (installed) return;
  installed = true;
  useWorkflowStore.subscribe((s, p) => { if (s.workflow !== p.workflow || s.nodeTypes !== p.nodeTypes) maybeStart(); });
  maybeStart();
}
