import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';

// Stock builds every widget at its default, then copies saved positions over
// them: an index inside the array is a value even when it is null, an index
// past the end leaves the default standing (LGraphNode.configure,
// SubgraphNode._applyPromotedWidgetValues).
function stockReload(saved: unknown, names: string[], defaults: Record<string, unknown>) {
  const values = Array.isArray(saved) ? saved : [];
  return Object.fromEntries(names.map((name, index) => [name, index < values.length ? values[index] : defaults[name]]));
}

const SAMPLER_TYPES = {
  Sampler: {
    input: {
      required: {
        seed: ['INT', { default: 0, control_after_generate: true }],
        steps: ['INT', { default: 20 }],
        cfg: ['FLOAT', { default: 8 }],
        sampler_name: [['euler', 'heun'], {}],
        scheduler: [['normal', 'karras'], {}],
        denoise: ['FLOAT', { default: 1 }],
      },
    },
    input_order: { required: ['seed', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'] },
    output: [],
  },
} as unknown as NodeTypes;
const SAMPLER_SLOTS = ['seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'];
const SAMPLER_DEFAULTS = {
  seed: 0, control_after_generate: 'randomize', steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
};

function makeNode(id: number, type: string, widgetsValues: unknown, inputs: WorkflowNode['inputs'] = []): WorkflowNode {
  return {
    id, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs, outputs: [], properties: {}, widgets_values: widgetsValues,
  } as WorkflowNode;
}

function load(workflow: Workflow, nodeTypes: NodeTypes) {
  useWorkflowStore.setState({
    nodeTypes, workflow, scopeStack: [{ type: 'root' }], itemKeyByPointer: {}, pointerByHierarchicalKey: {},
  });
}
const rootKey = (nodeId: number) => makeLocationPointer({ type: 'node', nodeId, subgraphId: null });
const saved = () => getWorkflowForPersistence(useWorkflowStore.getState().workflow!)!;

describe('a widget edit past the end of a short widgets_values', () => {
  it('fills the gap on an ordinary node with the defaults its widgets show', () => {
    load({
      nodes: [makeNode(1, 'Sampler', [5, 'fixed'])], links: [], groups: [], config: {}, version: 0.4,
      last_node_id: 1, last_link_id: 0,
    } as unknown as Workflow, SAMPLER_TYPES);
    useWorkflowStore.getState().updateNodeWidget(rootKey(1), 5, 'karras', 'scheduler');
    const node = saved().nodes[0];
    expect(stockReload(node.widgets_values, SAMPLER_SLOTS, SAMPLER_DEFAULTS)).toEqual({
      ...SAMPLER_DEFAULTS, seed: 5, control_after_generate: 'fixed', scheduler: 'karras',
    });
  });

  it('fills a seed node gap with its control slot as well', () => {
    load({
      nodes: [makeNode(1, 'Sampler', [5])], links: [], groups: [], config: {}, version: 0.4,
      last_node_id: 1, last_link_id: 0,
    } as unknown as Workflow, SAMPLER_TYPES);
    useWorkflowStore.getState().updateNodeWidget(rootKey(1), 3, 4.5, 'cfg');
    expect(stockReload(saved().nodes[0].widgets_values, SAMPLER_SLOTS, SAMPLER_DEFAULTS)).toEqual({
      ...SAMPLER_DEFAULTS, seed: 5, cfg: 4.5,
    });
  });

  it('fills the gap on a subgraph placeholder with the interior values it runs', () => {
    const SG = 'gap-subgraph';
    const inner = makeNode(10, 'Sampler', [7, 'fixed', 30, 6.5, 'heun', 'normal', 1], [
      { name: 'steps', type: 'INT', link: 1, widget: { name: 'steps' } },
      { name: 'cfg', type: 'FLOAT', link: 2, widget: { name: 'cfg' } },
    ]);
    const definition = {
      id: SG, name: 'Gap', nodes: [inner], groups: [], outputs: [],
      inputs: [
        { id: 'in-steps', name: 'steps', type: 'INT', linkIds: [1] },
        { id: 'in-cfg', name: 'cfg', type: 'FLOAT', linkIds: [2] },
      ],
      links: [
        { id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'INT' },
        { id: 2, origin_id: -10, origin_slot: 1, target_id: 10, target_slot: 1, type: 'FLOAT' },
      ],
    } as unknown as WorkflowSubgraphDefinition;
    const host = makeNode(1, SG, [], [
      { name: 'steps', type: 'INT', link: null, widget: { name: 'steps' } },
      { name: 'cfg', type: 'FLOAT', link: null, widget: { name: 'cfg' } },
    ]);
    load({
      nodes: [host], links: [], groups: [], config: {}, version: 0.4, last_node_id: 10, last_link_id: 2,
      definitions: { subgraphs: [definition] },
    } as unknown as Workflow, SAMPLER_TYPES);
    useWorkflowStore.getState().updateNodeWidget(rootKey(1), 1, 3, 'cfg');
    expect(stockReload(saved().nodes[0].widgets_values, ['steps', 'cfg'], { steps: 30, cfg: 6.5 }))
      .toEqual({ steps: 30, cfg: 3 });
  });

  it('fills the gap an edited primitive writes its value past', () => {
    const primitive = { ...makeNode(2, 'PrimitiveNode', [8, 'fixed']), outputs: [{ name: 'FLOAT', type: 'FLOAT', links: [1] }] };
    const sampler = makeNode(1, 'Sampler', [5, 'fixed'], [{ name: 'cfg', type: 'FLOAT', link: 1, widget: { name: 'cfg' } }]);
    load({
      nodes: [sampler, primitive], links: [[1, 2, 0, 1, 0, 'FLOAT']], groups: [], config: {}, version: 0.4,
      last_node_id: 2, last_link_id: 1,
    } as unknown as Workflow, SAMPLER_TYPES);
    useWorkflowStore.getState().updateNodeWidget(rootKey(2), 0, 4.5, 'value');
    expect(stockReload(saved().nodes[0].widgets_values, SAMPLER_SLOTS, SAMPLER_DEFAULTS)).toEqual({
      ...SAMPLER_DEFAULTS, seed: 5, control_after_generate: 'fixed', cfg: 4.5,
    });
  });

  it('writes an array, not a record, on a node that saved no widgets_values', () => {
    const node = makeNode(1, 'Sampler', undefined);
    delete (node as Partial<WorkflowNode>).widgets_values;
    load({
      nodes: [node], links: [], groups: [], config: {}, version: 0.4, last_node_id: 1, last_link_id: 0,
    } as unknown as Workflow, SAMPLER_TYPES);
    useWorkflowStore.getState().updateNodeWidget(rootKey(1), 2, 30, 'steps');
    const values = saved().nodes[0].widgets_values;
    expect(Array.isArray(values)).toBe(true);
    expect(stockReload(values, SAMPLER_SLOTS, SAMPLER_DEFAULTS)).toEqual({ ...SAMPLER_DEFAULTS, steps: 30 });
  });
});

describe('promoting a widget onto a placeholder with a short widgets_values', () => {
  const SG = 'promote-gap';
  function fixture() {
    const inner = makeNode(10, 'Sampler', [7, 'fixed', 30, 6.5, 'heun', 'normal', 1], [
      { name: 'steps', type: 'INT', link: 1, widget: { name: 'steps' } },
    ]);
    const definition = {
      id: SG, name: 'Promote', nodes: [inner], groups: [], outputs: [],
      inputs: [{ id: 'in-steps', name: 'steps', type: 'INT', linkIds: [1] }],
      links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'INT' }],
    } as unknown as WorkflowSubgraphDefinition;
    const host = makeNode(1, SG, [], [{ name: 'steps', type: 'INT', link: null, widget: { name: 'steps' } }]);
    useWorkflowStore.setState({
      nodeTypes: SAMPLER_TYPES,
      workflow: {
        nodes: [host], links: [], groups: [], config: {}, version: 0.4, last_node_id: 10, last_link_id: 1,
        definitions: { subgraphs: [definition] },
      } as unknown as Workflow,
      scopeStack: [{ type: 'root' }, { type: 'subgraph', id: SG, placeholderNodeId: 1 }],
      itemKeyByPointer: {}, pointerByHierarchicalKey: {},
    });
  }
  const innerKey = makeLocationPointer({ type: 'node', nodeId: 10, subgraphId: SG });

  it('keeps the earlier promoted widget at its interior value', () => {
    fixture();
    expect(useWorkflowStore.getState().promoteWidget({ nodeKey: innerKey, inputName: 'cfg', inputType: 'FLOAT', value: 2.5 })).toBe(true);
    expect(stockReload(saved().nodes[0].widgets_values, ['steps', 'cfg'], { steps: 30, cfg: 6.5 }))
      .toEqual({ steps: 30, cfg: 2.5 });
  });

  it('fills the inner node gap when a promoted widget goes back to a socket', () => {
    fixture();
    const workflow = useWorkflowStore.getState().workflow!;
    const definition = workflow.definitions!.subgraphs![0];
    definition.inputs![0] = { ...definition.inputs![0], name: 'cfg', type: 'FLOAT' };
    definition.links![0] = { ...definition.links![0], type: 'FLOAT' };
    definition.nodes[0].inputs = [{ name: 'cfg', type: 'FLOAT', link: 1, widget: { name: 'cfg' } }];
    definition.nodes[0].widgets_values = [7, 'fixed'];
    workflow.nodes[0].inputs = [{ name: 'cfg', type: 'FLOAT', link: null, widget: { name: 'cfg' } }];
    workflow.nodes[0].widgets_values = [2.5];
    expect(useWorkflowStore.getState().setPromotedWidgetForm({ nodeKey: innerKey, inputName: 'cfg' }, 'input')).toBe(true);
    const inner = saved().definitions!.subgraphs![0].nodes[0];
    expect(stockReload(inner.widgets_values, SAMPLER_SLOTS, SAMPLER_DEFAULTS)).toEqual({
      ...SAMPLER_DEFAULTS, seed: 7, control_after_generate: 'fixed', cfg: 2.5,
    });
  });
});
