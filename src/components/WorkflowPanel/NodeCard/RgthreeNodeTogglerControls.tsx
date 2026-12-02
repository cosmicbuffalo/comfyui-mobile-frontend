// rgthree Fast Bypasser / Fast Muter: one switch per node wired into it
// (through Reroutes and Node Collectors), as base_node_mode_changer.ts draws.
import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { requireHierarchicalKey } from '@/utils/itemKeys';
import { resolveScopeForHierarchicalKey } from '@/utils/canonicalWorkflowOps';
import { planFastGroupToggle, rgthreeLinkedInputNodes, rgthreeSubgraphInteriorModes, rgthreeToggleModeOff } from '@/utils/rgthreeModes';
import { getNodeLabel } from '@/utils/workflowOperations';
import { ModeToggleRows } from './ModeToggleRows';

export function RgthreeNodeTogglerControls({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const workflow = useWorkflowStore((s) => s.workflow);
  const nodeTypes = useWorkflowStore((s) => s.nodeTypes);
  const setNodeModes = useWorkflowStore((s) => s.setNodeModes);
  if (!workflow) return null;
  const itemKey = requireHierarchicalKey(node.itemKey, `node ${node.id}`);
  const subgraphId = resolveScopeForHierarchicalKey(workflow, itemKey).subgraphId ?? null;
  const modeOff = rgthreeToggleModeOff(node.type);
  const linked = rgthreeLinkedInputNodes(workflow, subgraphId, node);
  const rows = linked.map((target) => ({ key: String(target.id), label: getNodeLabel(target, nodeTypes, workflow), on: target.mode === 0, isEngaged: target.mode === 0, itemKey: String(target.id) }));
  if (rows.length === 0) return null;
  const restriction = String((node.properties as Record<string, unknown> | undefined)?.toggleRestriction ?? 'default');
  return (
    <ModeToggleRows rows={rows} disabled={disabled} onToggle={(row) => {
      const pressed = rows.find((candidate) => candidate.key === row.key)!;
      const target = linked.find((candidate) => String(candidate.id) === row.key)!;
      const changes = planFastGroupToggle(rows, pressed, restriction, modeOff, target.mode === modeOff)
        .map((change) => ({ nodeId: Number(change.itemKey), mode: change.mode }));
      setNodeModes(itemKey, [...changes, ...rgthreeSubgraphInteriorModes(workflow, subgraphId, changes)]);
    }} />
  );
}
