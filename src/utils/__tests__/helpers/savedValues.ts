import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { isWorkflowModified, useWorkflowStore } from '@/hooks/useWorkflow';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';

type Spec = [string | unknown[], Record<string, unknown>?];

const type = (name: string, required: Record<string, Spec>, module = 'nodes') => ({
  name,
  display_name: name,
  category: 'test',
  python_module: module,
  input: { required },
  input_order: { required: Object.keys(required) },
  output: ['INT'],
  output_name: ['INT'],
});

export const TYPES = {
  Sampler: type('Sampler', {
    seed: ['INT', { default: 0, control_after_generate: true }],
    steps: ['INT', { default: 20, min: 1, max: 100 }],
    cfg: ['FLOAT', { default: 8 }],
    name: [['euler', 'heun']],
    add_noise: ['BOOLEAN', { default: true }],
  }),
  Branching: type('Branching', {
    mode: ['COMFY_DYNAMICCOMBO_V3', {
      options: [
        { key: 'simple', inputs: { required: { amount: ['INT', { default: 1 }] } } },
        { key: 'seeded', inputs: { required: { seed: ['INT', { default: 5, control_after_generate: true }], flag: ['BOOLEAN', { default: false }] } } },
      ],
    }],
    label: ['STRING', { default: '' }],
  }),
  Stranding: type('Stranding', {
    mode: ['COMFY_DYNAMICCOMBO_V3', {
      options: [{ key: 'seeded', inputs: { required: { seed: ['INT', { default: 5, control_after_generate: true }] } } }],
    }],
    label: ['STRING', { default: '' }],
  }),
  Beside: type('Beside', {
    seed: ['INT', { default: 0, control_after_generate: true }],
    mode: ['COMFY_DYNAMICCOMBO_V3', {
      options: [{ key: 'seeded', inputs: { required: { seed: ['INT', { default: 5, control_after_generate: true }] } } }],
    }],
  }),
  Later: type('Later', {
    seed: ['INT', { default: 0, control_after_generate: true }],
    mode: ['COMFY_DYNAMICCOMBO_V3', {
      options: [
        { key: 'plain', inputs: { required: {} } },
        { key: 'seeded', inputs: { required: { seed: ['INT', { default: 5, control_after_generate: true }] } } },
      ],
    }],
  }),
  Record: type('Record', { save: ['BOOLEAN', { default: true }], rate: ['INT', { default: 8 }] }),
  Color: type('Color', { tint: ['INT', { default: 0, display: 'color' }], tone: ['COLOR', { default: 0, format: 'int' }], text: ['STRING', { default: '' }] }),
  Packed: type('Packed', { first: ['INT', { default: 1 }], second: ['INT', { default: 2 }] }, 'custom_nodes.some-pack'),
} as unknown as NodeTypes;

export function node(id: number, nodeType: string, values: unknown, named?: Record<string, unknown>): WorkflowNode {
  return {
    id, type: nodeType, pos: [0, id * 100], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {},
    widgets_values: values,
    ...(named ? { widgets_values_named: named } : {}),
  } as unknown as WorkflowNode;
}

export function workflow(nodes: WorkflowNode[], subgraphs?: WorkflowSubgraphDefinition[]): Workflow {
  return {
    last_node_id: 100, last_link_id: 100, nodes, links: [], groups: [], config: {}, version: 0.4,
    ...(subgraphs ? { definitions: { subgraphs } } : {}),
  };
}

/** A definition whose one interior Sampler has `steps` and `cfg` on its boundary. */
export function promoting(): WorkflowSubgraphDefinition {
  const interior = node(7, 'Sampler', [3, 'fixed', 20, 8, 'euler', true]);
  interior.inputs = [
    { name: 'steps', type: 'INT', link: 1, widget: { name: 'steps' } },
    { name: 'cfg', type: 'FLOAT', link: 2, widget: { name: 'cfg' } },
  ];
  return {
    id: 'definition', name: 'definition', nodes: [interior], groups: [],
    inputs: [{ id: 'a', name: 'steps', type: 'INT', linkIds: [1] }, { id: 'b', name: 'cfg', type: 'FLOAT', linkIds: [2] }],
    outputs: [],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 7, target_slot: 0, type: 'INT' },
      { id: 2, origin_id: -10, origin_slot: 1, target_id: 7, target_slot: 1, type: 'FLOAT' },
    ],
  } as unknown as WorkflowSubgraphDefinition;
}

export function instance(id: number, values: unknown[], named?: Record<string, unknown>): WorkflowNode {
  const placeholder = node(id, 'definition', values, named);
  placeholder.inputs = [
    { name: 'steps', type: 'INT', link: null, widget: { name: 'steps' } },
    { name: 'cfg', type: 'FLOAT', link: null, widget: { name: 'cfg' } },
  ];
  return placeholder;
}

export const store = () => useWorkflowStore.getState();

export function open(file: Workflow, types: NodeTypes | null = TYPES) {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], parkedSessions: {}, activeSessionId: null, savedWorkflowStates: {}, nodeTypes: null });
  if (types) store().setNodeTypes(types);
  store().loadWorkflow(structuredClone(file), 'values.json', { fresh: true });
}

export const current = () => store().workflow!;
export const values = (id: number) => current().nodes.find((n) => n.id === id)!.widgets_values;
export const modified = () => isWorkflowModified(store().workflow, store().originalWorkflow!);
export const saved = () => getWorkflowForPersistence(current())!;
export const savedNode = (id: number) => saved().nodes.find((n) => n.id === id) as WorkflowNode & { widgets_values_named?: Record<string, unknown> };
export const prompt = (file: Workflow = current()) =>
  buildPromptFromWorkflow(file, TYPES) as Record<string, { inputs: Record<string, unknown> }>;

export function edit(id: number, next: unknown) {
  useWorkflowStore.setState({ workflow: { ...current(), nodes: current().nodes.map((n) => n.id === id ? { ...n, widgets_values: next as unknown[] } : n) } });
}

/**
 * LGraphNode.configure's widget restore (1.61.21), over the widget names a
 * stock node of the type would have: by name where the file has a map and the
 * setting is on, otherwise by position; a widget neither supplies keeps what
 * it was created with.
 */
export function stockRestore(saved: WorkflowNode, widgets: Array<[string, unknown]>, byName = true): Record<string, unknown> {
  const named = (saved as { widgets_values_named?: Record<string, unknown> }).widgets_values_named;
  const positional = (saved.widgets_values ?? []) as unknown[];
  return Object.fromEntries(widgets.map(([name, created], index) => {
    if (byName && named) return [name, Object.hasOwn(named, name) ? named[name] : created];
    return [name, index < positional.length ? positional[index] : created];
  }));
}
