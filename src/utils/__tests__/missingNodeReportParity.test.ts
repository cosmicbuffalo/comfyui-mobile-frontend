import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { collectMissingNodeTypes } from '@/utils/missingNodes';

// Stock app.loadGraphData reports an unregistered type only for an active node
// (not mode 2/4), walks subgraph definitions only through the placeholders
// that use them, and drops entries under an inactive container
// (isAncestorPathActive).
const types = { Source: { name: 'Source', input: {}, output: [] } } as unknown as NodeTypes;
const node = (id: number, type: string, mode = 0): WorkflowNode => ({
  id, type, mode, pos: [0, 0], size: [1, 1], flags: {}, order: 0, inputs: [], outputs: [], properties: {}, widgets_values: [],
} as WorkflowNode);
const def = (id: string, nodes: WorkflowNode[]) => ({ id, name: id, nodes, links: [], inputs: [], outputs: [] } as unknown as WorkflowSubgraphDefinition);
const SG_A = 'aa000000-0000-0000-0000-00000000000a';
const SG_B = 'aa000000-0000-0000-0000-00000000000b';
const SG_C = 'aa000000-0000-0000-0000-00000000000c';
const SG_D = 'aa000000-0000-0000-0000-00000000000d';

describe('missing-node report parity', () => {
  it('reports only types stock reports', () => {
    const workflow = {
      nodes: [
        node(1, 'Source'), node(2, 'ActiveMissing'), node(3, 'MutedMissing', 2), node(4, 'BypassedMissing', 4),
        node(5, SG_A), node(6, SG_B, 4),
      ],
      links: [], groups: [], config: {}, version: 0.4, last_node_id: 6, last_link_id: 0,
      definitions: { subgraphs: [
        def(SG_A, [node(1, 'InnerMissing'), node(2, 'InnerMuted', 2), node(3, SG_D)]),
        def(SG_B, [node(1, 'UnderBypassedPlaceholder')]),
        def(SG_C, [node(1, 'UnusedDefinitionMissing')]),
        def(SG_D, [node(1, 'NestedMissing')]),
      ] },
    } as unknown as Workflow;
    expect(collectMissingNodeTypes(workflow, types)).toEqual(['ActiveMissing', 'InnerMissing', 'NestedMissing']);
  });
});
