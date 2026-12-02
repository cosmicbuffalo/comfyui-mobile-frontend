import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, NodeTypes } from '@/api/types';
import { findCompatibleNodeTypesForInput, findCompatibleNodeTypesForOutput } from '../connectionUtils';
import { isNodeTypeShownInSearch } from '../nodeTypeSearch';

function def(name: string, extra: Partial<NodeTypeDefinition> = {}): NodeTypeDefinition {
  return {
    input: { required: { image: ['IMAGE', {}] } },
    output: ['IMAGE'],
    name,
    display_name: name,
    description: '',
    python_module: 'nodes',
    category: 'test',
    ...extra,
  };
}

// Stock node search hides deprecated nodes (Comfy.Node.ShowDeprecated defaults off) and
// dev-only nodes (Comfy.DevMode defaults off); experimental nodes stay listed.
const nodeTypes: NodeTypes = {
  Current: def('Current'),
  Deprecated: def('Deprecated', { deprecated: true }),
  Uncategorized: def('Uncategorized', { category: '' }),
  UncategorizedButCurrent: def('UncategorizedButCurrent', { category: '', deprecated: false }),
  DevOnly: def('DevOnly', { dev_only: true }),
  Experimental: def('Experimental', { experimental: true }),
};

describe('node search visibility', () => {
  it('matches the stock default filters', () => {
    const shown = Object.entries(nodeTypes).filter(([, d]) => isNodeTypeShownInSearch(d)).map(([n]) => n);
    expect(shown).toEqual(['Current', 'UncategorizedButCurrent', 'Experimental']);
  });

  it('leaves hidden types out of the connection pickers', () => {
    expect(findCompatibleNodeTypesForInput(nodeTypes, 'IMAGE').map((r) => r.typeName))
      .toEqual(['Current', 'UncategorizedButCurrent', 'Experimental']);
    expect(findCompatibleNodeTypesForOutput(nodeTypes, 'IMAGE').map((r) => r.typeName))
      .toEqual(['Current', 'UncategorizedButCurrent', 'Experimental']);
  });
});
