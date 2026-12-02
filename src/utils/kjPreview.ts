import type { Workflow } from '@/api/types';
import type { KjPreview } from '@/hooks/useWorkflow/state';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { findSubgraph } from '@/utils/canonicalWorkflowOps';

/** KJ's sigma schedule resets each sample, including optional boundary-0 noise.
 * Retain received boundaries only: the asynchronous encoder can skip steps. */
export function updateKjPreview(previous: KjPreview | undefined, data: Record<string, unknown>): KjPreview | null {
  const step = data.step;
  if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) return null;
  const total = typeof data.total === 'number' && Number.isSafeInteger(data.total) && data.total >= 0
    ? data.total : previous?.total ?? 0;
  const reset = Array.isArray(data.sigmas) && data.sigmas.length > 1;
  const sample = (previous?.sample ?? 0) + (reset ? 1 : 0);
  const frames = reset ? [] : previous?.frames ?? [];
  if (typeof data.image !== 'string' || !data.image) return reset ? { sample, total, frames } : null;
  const mime = typeof data.mime === 'string' ? data.mime : 'image/jpeg';
  if (!['image/jpeg', 'image/png', 'image/webp', 'video/mp4'].includes(mime)) return null;
  const frame = { step, mime, src: `data:${mime};base64,${data.image}` };
  return { sample, total, frames: [...frames.filter(item => item.step !== step), frame].sort((a, b) => a.step - b.step) };
}

/** The pack reports display paths (placeholder ids followed by the leaf id). */
export function kjPreviewNodeKey(workflow: Workflow, path: string): string | null {
  const segments = path.split(':');
  let nodes = workflow.nodes;
  let subgraphId: string | null = null;
  for (const segment of segments.slice(0, -1)) {
    const host = nodes.find(node => String(node.id) === segment);
    const definition = findSubgraph(workflow, host?.type);
    if (!definition) return null;
    nodes = definition.nodes;
    subgraphId = definition.id;
  }
  const node = nodes.find(candidate => String(candidate.id) === segments.at(-1));
  return node?.type === 'ModelPreviewOverrideKJ'
    ? node.itemKey ?? makeLocationPointer({ type: 'node', nodeId: node.id, subgraphId })
    : null;
}
