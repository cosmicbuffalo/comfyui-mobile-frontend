import { beforeEach, describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { useWorkflowStore } from '../useWorkflow';
import { buildLayoutForWorkflow } from '../useWorkflow/layoutOps';

const OUTER = 'sg-outer';
const INNER = 'sg-inner';

function makeNode(id: number, type: string, overrides?: Partial<WorkflowNode>): WorkflowNode {
  return {
    id,
    type,
    pos: [0, id * 120],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
    ...overrides,
  };
}

function definition(id: string, name: string, nodes: WorkflowNode[]): WorkflowSubgraphDefinition {
  return {
    id,
    name,
    inputs: [{ id: 'i1', name: 'prompt', type: 'STRING', linkIds: [] }],
    outputs: [{ id: 'o1', name: 'image', type: 'IMAGE', linkIds: [] }],
    nodes,
    links: [],
    groups: [],
  };
}

// OUTER holds an instance of INNER; root holds one OUTER instance.
function workflow(): Workflow {
  return {
    last_node_id: 200,
    last_link_id: 0,
    nodes: [makeNode(1, 'Loader'), makeNode(2, OUTER, { properties: { mobileInstanceNumber: 1 } })],
    links: [],
    groups: [],
    config: {},
    version: 1,
    definitions: {
      subgraphs: [
        definition(OUTER, 'Outer', [makeNode(100, INNER)]),
        definition(INNER, 'Inner', [makeNode(200, 'TestNode')]),
      ],
    },
  };
}

function load(scope: 'root' | 'inner') {
  const wf = workflow();
  useWorkflowStore.setState({
    workflow: wf,
    nodeTypes: {},
    mobileLayout: buildLayoutForWorkflow(wf, {}),
    hiddenItems: {},
    collapsedItems: {},
    itemKeyByPointer: {},
    pointerByHierarchicalKey: {},
    scopeStack: scope === 'root'
      ? [{ type: 'root' }]
      : [{ type: 'root' }, { type: 'subgraph', id: OUTER, placeholderNodeId: 2 }, { type: 'subgraph', id: INNER, placeholderNodeId: 100 }],
  });
}

const store = () => useWorkflowStore.getState();
const definitions = () => store().workflow!.definitions!.subgraphs!;

describe('addSubgraphInstance', () => {
  beforeEach(() => load('root'));

  it('adds another numbered instance of the type at the bottom of the scope, sharing its definition', () => {
    const id = store().addSubgraphInstance(OUTER);
    expect(id).not.toBeNull();
    const added = store().workflow!.nodes.find((node) => node.id === id)!;
    expect(added.type).toBe(OUTER);
    expect(added.properties?.mobileInstanceNumber).toBe(2);
    expect(added.inputs.map((input) => input.name)).toEqual(['prompt']);
    expect(added.outputs.map((output) => output.name)).toEqual(['image']);
    expect(added.pos[1]).toBeGreaterThan(2 * 120);
    expect(definitions()).toHaveLength(2);
    expect(added.itemKey).toBeTruthy();
  });

  it('adds into the subgraph on screen, but never a type that would hold itself', () => {
    load('inner');
    expect(store().addSubgraphInstance(INNER)).toBeNull();
    expect(store().addSubgraphInstance(OUTER)).toBeNull();
    expect(definitions().find((sg) => sg.id === INNER)!.nodes).toHaveLength(1);
  });
});
