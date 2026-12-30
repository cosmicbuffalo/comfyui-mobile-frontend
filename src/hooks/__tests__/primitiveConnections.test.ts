import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { CORE_FRONTEND_TYPES, newFrontendNode } from '@/domHost/frontendNodes';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { findCompatibleNodeTypesForOutput, findCompatibleSourceNodes, findCompatibleTargetNodesForOutput } from '@/utils/connectionUtils';
import { getWidgetDefinitions } from '@/utils/widgetDefinitions';

const CHOICES = ['euler', 'ddim', 'heun'];
const nodeTypes = {
  Sampler: {
    name: 'Sampler', display_name: 'Sampler', output: ['LATENT'],
    input: { required: {
      model: ['MODEL', {}], seed: ['INT', { default: 0, min: 0, max: 99, control_after_generate: true }],
      steps: ['INT', { default: 20, min: 1, max: 100 }], cfg: ['FLOAT', { default: 8, min: 0, max: 30, step: 0.1 }],
      sampler: [CHOICES, {}], preview: ['BOOLEAN', { default: true }], text: ['STRING', { default: 'hello', multiline: true }],
      note: ['STRING', { forceInput: true }],
    } },
  },
  Menus: {
    name: 'Menus', display_name: 'Menus', output: [],
    input: { required: { sampler: [CHOICES, {}], scheduler: [['karras', 'normal'], {}], partly: [['heun', 'lcm'], {}] } },
  },
  ModelOnly: { name: 'ModelOnly', display_name: 'Model only', output: [], input: { required: { model: ['MODEL', {}] } } },
} as unknown as NodeTypes;

const store = () => useWorkflowStore.getState();
const node = (id: number) => store().workflow!.nodes.find((candidate) => candidate.id === id)!;
const slot = (id: number, name: string) => node(id).inputs.findIndex((input) => input.name === name);
// As the connection picker does: a menu has no socket until it is wired.
const connect = (target: number, name: string) => {
  const index = slot(target, name) >= 0 ? slot(target, name) : store().ensureWidgetInputSlot(node(target).itemKey!, name, 'COMBO')!;
  store().connectNodes(node(1).itemKey!, 0, node(target).itemKey!, index, '*');
};

// Expected values are what stock's PrimitiveNode serializes after the same steps.
describe('a new Primitive', () => {
  beforeEach(async () => {
    useWorkflowStore.setState({
      nodeTypes, scopeStack: [{ type: 'root' }], itemKeyByPointer: {}, pointerByHierarchicalKey: {},
      workflow: { version: 0.4, last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {} } as unknown as Workflow,
    });
    const type = CORE_FRONTEND_TYPES.find((entry) => entry.type === 'PrimitiveNode')!;
    store().addNode('PrimitiveNode', { newNodeState: (await newFrontendNode(type))! });
    store().addNode('Sampler');
    store().addNode('Sampler');
  });

  it('keeps the text of an unconnected copy when another node is deleted', () => {
    connect(2, 'text');
    store().duplicateNode(node(1).itemKey!);
    const copy = store().workflow!.nodes.find((candidate) => candidate.type === 'PrimitiveNode' && candidate.id !== 1)!;
    expect(copy.widgets_values).toContain('hello');
    store().deleteNode(node(3).itemKey!, false);
    expect(node(copy.id).widgets_values).toEqual(copy.widgets_values);
    // The connected one still becomes free again with the node it fed.
    store().deleteNode(node(2).itemKey!, false);
    expect(node(1).widgets_values).toEqual([]);
  });

  it('feeds a second menu only when the two share a choice, as stock does', () => {
    store().deleteNode(node(3).itemKey!, false);
    store().addNode('Menus');
    const menus = store().workflow!.nodes.find((entry) => entry.type === 'Menus')!.id;
    connect(2, 'sampler');
    const offered = () => findCompatibleTargetNodesForOutput(store().workflow!, 1, 0, nodeTypes)
      .filter((match) => match.node.id === menus).map((match) => match.widgetInputName ?? node(menus).inputs[match.inputIndex].name);
    expect(offered()).toEqual(['sampler', 'partly']);
    connect(menus, 'scheduler');
    expect(offered()).toEqual(['sampler', 'partly']);
    expect(node(1).outputs[0].links).toHaveLength(1);
    expect(node(1).widgets_values![0 as never]).toBe('euler');
    connect(menus, 'partly');
    expect(node(1).outputs[0].links).toHaveLength(2);
  });

  it('starts untyped, with nothing to edit', () => {
    expect(node(1)).toMatchObject({
      type: 'PrimitiveNode', properties: { 'Run widget replace on values': false },
      outputs: [{ name: 'connect to widget input', type: '*', links: null }],
    });
    expect(getWidgetDefinitions(nodeTypes, node(1), store().workflow)).toEqual([]);
  });

  it.each([
    ['seed', 'INT', [0, 'randomize']],
    ['steps', 'INT', [20, 'fixed']],
    ['cfg', 'FLOAT', [8, 'fixed']],
    ['sampler', 'COMBO', ['euler', 'fixed', '']],
    ['preview', 'BOOLEAN', [true]],
    ['text', 'STRING', ['hello']],
    ['note', 'STRING', ['']],
  ])('takes the type and value of the %s input it feeds', (name, type, values) => {
    connect(2, name);
    expect(node(1).outputs[0]).toMatchObject({ name: type, type, widget: { name } });
    expect(node(1).outputs[0].links).toHaveLength(1);
    expect(node(1).widgets_values).toEqual(values);
    expect(store().workflow!.links[0][5]).toBe(type);
  });

  it('offers the choices of the menu it feeds and writes its value there', () => {
    connect(2, 'sampler');
    const [widget] = getWidgetDefinitions(nodeTypes, node(1), store().workflow);
    expect(widget.type).toBe('COMBO');
    expect(JSON.stringify(widget.options)).toContain('heun');
    store().updateNodeWidget(node(1).itemKey!, 0, 'heun');
    expect(node(2).widgets_values).toContain('heun');
  });

  it('gives its value to a second input of the same type and refuses other types', () => {
    connect(2, 'text');
    store().updateNodeWidget(node(1).itemKey!, 0, 'shared');
    connect(3, 'text');
    expect(node(1).outputs[0].links).toHaveLength(2);
    expect(node(3).widgets_values).toContain('shared');
    connect(3, 'steps');
    expect(node(1).outputs[0].links).toHaveLength(2);
    expect(node(3).inputs[slot(3, 'steps')].link).toBeNull();
  });

  it('is untyped again after its last link goes, and can take another type', () => {
    connect(2, 'text');
    store().disconnectInput(node(2).itemKey!, slot(2, 'text'));
    expect(node(1).outputs[0]).toMatchObject({ name: 'connect to widget input', type: '*', links: null });
    expect(node(1).outputs[0]).not.toHaveProperty('widget');
    expect(node(1).widgets_values).toEqual([]);
    connect(2, 'cfg');
    expect(node(1).widgets_values).toEqual([8, 'fixed']);
  });

  it('never feeds an input without a widget, such as a model', () => {
    connect(2, 'model');
    expect(store().workflow!.links).toHaveLength(0);
    const workflow = store().workflow!;
    const offered = findCompatibleTargetNodesForOutput(workflow, 1, 0, nodeTypes).filter((match) => match.node.id === 2);
    expect(offered.map((match) => match.widgetInputName ?? node(2).inputs[match.inputIndex].name).sort())
      .toEqual(['cfg', 'note', 'preview', 'sampler', 'seed', 'steps', 'text']);
    expect(findCompatibleNodeTypesForOutput(nodeTypes, '*', 'PrimitiveNode').map((match) => match.typeName)).toEqual(['Sampler']);
    expect(findCompatibleSourceNodes(workflow, 2, slot(2, 'model')).map((match) => match.node.id)).not.toContain(1);
    expect(findCompatibleSourceNodes(workflow, 2, slot(2, 'text')).map((match) => match.node.id)).toContain(1);
  });
});
