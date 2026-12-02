import type { WorkflowLink } from '@/api/types';

// Subgraph expansion joins an outer source straight to an inner consumer. When
// stock resolves that consumer it re-enters the outer graph through the
// SubgraphNode's input (ExecutableNodeDTO.resolveInput), and from there on the
// type it matches a bypassed or virtual source against is that input's type.
// Expansion records it here per rewritten link; nothing is saved.
const boundaryTypes = new WeakMap<WorkflowLink, string>();

export function setBoundaryLinkType(link: WorkflowLink, type: string): void {
  boundaryTypes.set(link, type);
}

export function getBoundaryLinkType(link: WorkflowLink): string | undefined {
  return boundaryTypes.get(link);
}

// An unlinked subgraph input whose host widget holds a value: stock resolves
// every inner input it feeds to that value (ExecutableNodeDTO.resolveInput,
// `widgetInfo`), socket inputs and bypass pass-through included. Expansion
// stands a node of this type in for it; it is never sent or saved.
export const BOUNDARY_VALUE_NODE = '__boundary_value__';
