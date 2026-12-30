// Nodes with no server definition: stock's own notes and reroute, and the ones
// packs register from their scripts. Kept free of the runtime so the Add node
// menu can list them without loading the extension host.

import type { WorkflowNode } from '@/api/types';
import { loadDomHost } from './start';

/** A new node as its class builds it, before it has an id and a place. */
export type NewNodeState = Pick<WorkflowNode, 'size' | 'flags' | 'inputs' | 'outputs' | 'properties'>
  & Partial<Pick<WorkflowNode, 'widgets_values' | 'title' | 'color' | 'bgcolor'>> & { shape?: number };

export interface FrontendNodeType {
  type: string;
  displayName: string;
  category: string;
  /** The web key of the pack that registers it; null for ComfyUI's own. */
  pack: string | null;
}

const NOTE: NewNodeState = {
  size: [140, 60], flags: {}, inputs: [], outputs: [], properties: {}, widgets_values: [''], color: '#432', bgcolor: '#653',
};

/** Stock's SYSTEM_NODE_DEFS, as LiteGraph.createNode builds them there. */
const CORE: Record<string, { displayName: string; state: NewNodeState }> = {
  Note: { displayName: 'Note', state: NOTE },
  MarkdownNote: { displayName: 'Markdown Note', state: NOTE },
  PrimitiveNode: {
    displayName: 'Primitive',
    state: {
      size: [172, 60], flags: {}, properties: { 'Run widget replace on values': false },
      inputs: [], outputs: [{ name: 'connect to widget input', type: '*', links: null }],
    },
  },
  Reroute: {
    displayName: 'Reroute',
    state: {
      size: [75, 26], flags: {}, properties: { showOutputText: false, horizontal: false },
      inputs: [{ name: '', type: '*', link: null }], outputs: [{ name: '', type: '*', links: null }],
    },
  },
};

export const CORE_FRONTEND_TYPES: readonly FrontendNodeType[] = Object.entries(CORE)
  .map(([type, { displayName }]) => ({ type, displayName, category: 'utilities', pack: null }));

let packTypes: Promise<FrontendNodeType[]> | null = null;

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

/**
 * Every pack's own, named by type as stock's search does. Packs whose scripts
 * this account is not served are left out, as nothing could build their nodes.
 * A failed read gives none and is asked again next time.
 */
export function listFrontendNodeTypes(): Promise<FrontendNodeType[]> {
  packTypes ??= Promise.all([
    getJson<{ types?: Record<string, string> }>('/mobile/api/node-packs'),
    getJson<string[]>('/api/extensions'),
  ])
    .then(([{ types }, scripts]) => {
      const served = new Set(scripts.map((path) => path.split('/')[2]));
      return [...CORE_FRONTEND_TYPES, ...Object.entries(types ?? {})
        .filter(([, pack]) => served.has(pack) || served.has(encodeURIComponent(pack)))
        .map(([type, pack]) => ({ type, displayName: type, category: pack, pack }))];
    })
    .catch(() => {
      packTypes = null;
      return [...CORE_FRONTEND_TYPES];
    });
  return packTypes;
}

/** Builds a new node from its class, running its pack's scripts first. Null when they do not register it. */
export async function newFrontendNode({ type, pack }: FrontendNodeType): Promise<NewNodeState | null> {
  if (pack === null) return CORE[type] ? structuredClone(CORE[type].state) : null;
  return (await loadDomHost()).domHost.newNodeState(type, pack);
}
