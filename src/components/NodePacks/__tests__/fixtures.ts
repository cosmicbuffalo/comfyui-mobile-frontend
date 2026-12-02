import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import type { CustomNodeMappingsResponse, CustomNodePackageMetadata } from '@/api/customNodesManagerClient';
import { buildCustomNodeRows } from '@/utils/customNodesManager';

/** Invented packs: one that provides two missing nodes, two that both provide
 *  a third, a disabled one, one failing to import, and an installed one. */
export const NODE_PACKS: Record<string, CustomNodePackageMetadata> = {
  'harbor-color-tools': {
    id: 'harbor-color-tools', title: 'Harbor Color Tools', version: '2.4.0', cnr_latest: '2.4.1',
    state: 'not-installed', stars: 1200, repository: 'https://github.com/tidewater/harbor-color-tools',
    author: 'tidewater', pip: ['colour-science'], last_update: '2026-10-10 10:00:00',
  },
  'depth-a': { id: 'depth-a', title: 'Depth A', version: '1.0.0', state: 'not-installed', stars: 900 },
  'depth-b': { id: 'depth-b', title: 'Depth B', version: '1.0.0', state: 'not-installed', stars: 40 },
  'legacy-nodes': { id: 'legacy-nodes', title: 'Legacy Nodes', version: '1.0', state: 'disabled' },
  'old-upscalers': { id: 'old-upscalers', title: 'Old Upscalers', version: '0.3.0', state: 'enabled', 'import-fail': true },
  'kj-nodes': {
    id: 'kj-nodes', title: 'KJ Nodes', version: '1.1.3', cnr_latest: '1.1.5', state: 'enabled',
    'update-state': 'true', author: 'kijai', repository: 'https://github.com/kijai/kj-nodes',
  },
};

export const MAPPINGS: CustomNodeMappingsResponse = {
  'harbor-color-tools': [['HarborColorMatch', 'HarborGrainOverlay'], { title_aux: 'Harbor Color Tools' }],
  'depth-a': [['DepthFlow'], { title_aux: 'Depth A' }],
  'depth-b': [['DepthFlow'], { title_aux: 'Depth B' }],
  'legacy-nodes': [['LegacyBlend'], { title_aux: 'Legacy Nodes' }],
  'old-upscalers': [['OldUpscale'], { title_aux: 'Old Upscalers' }],
  'kj-nodes': [['ImageConcatMulti'], { title_aux: 'KJ Nodes' }],
};

export const ROWS = buildCustomNodeRows(NODE_PACKS, { mappings: MAPPINGS });

export function rowFor(key: string) {
  return ROWS.find((row) => row.key === key)!;
}

function node(id: number, type: string): WorkflowNode {
  return { id, type, pos: [0, 0], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [] } as unknown as WorkflowNode;
}

export function workflowWith(types: string[]): Workflow {
  return {
    id: 'wf', last_node_id: types.length, last_link_id: 0,
    nodes: [node(1, 'KSampler'), ...types.map((type, index) => node(index + 2, type))],
    links: [], groups: [], config: {}, version: 0.4,
  } as unknown as Workflow;
}

/** The server knows core nodes only. */
export const NODE_TYPES = { KSampler: { name: 'KSampler', display_name: 'KSampler', input: { required: {} }, output: [] } } as unknown as NodeTypes;
