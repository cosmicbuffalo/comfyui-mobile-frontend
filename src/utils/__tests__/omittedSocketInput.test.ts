import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import type { LGraphNode } from '@/domHost/runtime/litegraph';
import { app, extensionRuntime } from '@/domHost/runtime/app';
import { createNodeClass, instantiate } from '@/domHost/runtime/nodeClasses';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { getInputWidgetDefinitions, getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { buildWorkflowPromptInputs, getActiveNodeInputDefinitions, rebuildDynamicComboWidgetValues } from '@/utils/workflowInputs';
import { registerNodeOutputTypes } from '@/utils/workflowInputs/socketTypes';

type Spec = [string | unknown[], Record<string, unknown>?];

const def = (required: Record<string, Spec>, optional: Record<string, Spec> = {}, output: unknown[] = []) => ({
  input: { required, optional },
  input_order: { required: Object.keys(required), optional: Object.keys(optional) },
  output, output_name: [], name: 'n', display_name: 'n', description: '', python_module: '', category: 'test',
});

const PRODUCER = def({}, {}, ['CUSTOM_STATE', ['a', 'b']]);
const INT: Spec = ['INT', { default: 0 }];
const STATE: Spec = ['CUSTOM_STATE'];

const typesFor = (subject: ReturnType<typeof def>) =>
  ({ Subject: subject, Producer: PRODUCER }) as unknown as NodeTypes;

const savedNode = (widgets_values: unknown[]): WorkflowNode => ({
  id: 1, type: 'Subject', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
  inputs: [], outputs: [], properties: {}, widgets_values,
});

/** name -> value as the cards read them, and the inputs the prompt sends. */
function read(nodeTypes: NodeTypes, node: WorkflowNode) {
  const workflow = { last_node_id: 1, last_link_id: 0, nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as unknown as Workflow;
  return {
    shown: Object.fromEntries([...getInputWidgetDefinitions(nodeTypes, node), ...getWidgetDefinitions(nodeTypes, node)]
      .map((widget) => [widget.inputName, widget.value])),
    sent: buildWorkflowPromptInputs(workflow, nodeTypes, node, 'Subject', new Set([1]), null),
  };
}

afterEach(() => registerNodeOutputTypes({}));

describe('a socket input the saved node leaves out', () => {
  it.each([
    ['before the widgets', { state: STATE, a: INT, b: INT }],
    ['between the widgets', { a: INT, state: STATE, b: INT }],
    ['after the widgets', { a: INT, b: INT, state: STATE }],
  ] as [string, Record<string, Spec>][])('takes no value slot %s', (_, inputs) => {
    for (const subject of [def(inputs), def({}, inputs)]) {
      const nodeTypes = typesFor(subject);
      registerNodeOutputTypes(nodeTypes);
      const { shown, sent } = read(nodeTypes, savedNode([11, 22]));
      expect(shown).toEqual({ a: 11, b: 22 });
      expect(sent).toEqual({ a: 11, b: 22 });
    }
  });

  it('takes no value slot inside a DynamicCombo branch, on read or on a branch switch', () => {
    const mode: Spec = ['COMFY_DYNAMICCOMBO_V3', { options: [
      { key: 'x', inputs: { required: { state: STATE, amount: INT } } },
      { key: 'y', inputs: { required: { other: INT } } },
    ] }];
    const nodeTypes = typesFor(def({ mode, tail: INT }));
    registerNodeOutputTypes(nodeTypes);
    const node = savedNode(['x', 11, 22]);
    const { shown, sent } = read(nodeTypes, node);
    expect(shown).toEqual({ mode: 'x', 'mode.amount': 11, tail: 22 });
    expect(sent).toEqual({ mode: 'x', 'mode.amount': 11, tail: 22 });
    expect(rebuildDynamicComboWidgetValues(node, 'mode', mode, 0, 'y')).toEqual(['y', 0, 22]);
  });

  it.each(['*', 'FIRST,SECOND', 'COMFY_MATCHTYPE_V3'])('treats %s as a socket whatever is installed', (type) => {
    const nodeTypes = typesFor(def({ source: [type], a: INT }));
    const { shown, sent } = read(nodeTypes, savedNode([11]));
    expect(shown).toEqual({ a: 11 });
    expect(sent).toEqual({ a: 11 });
  });

  it.each(['CUSTOM_PICKER', 'PREVIEW_3D'])('keeps the slot of a %s widget', (type) => {
    const subject = def({ picker: [type], a: INT });
    // A stock widget type stays a widget even when a node outputs it.
    const nodeTypes = { ...typesFor(subject), Out: def({}, {}, ['PREVIEW_3D']) } as unknown as NodeTypes;
    registerNodeOutputTypes(nodeTypes);
    const { shown, sent } = read(nodeTypes, savedNode(['picked', 11]));
    expect(shown).toEqual({ picker: 'picked', a: 11 });
    expect(sent).toEqual({ picker: 'picked', a: 11 });
  });

  it('keeps a socketless widget registered by an extension even when its type is also an output', async () => {
    const types = typesFor(def({ picker: ['CUSTOM_PICKER'], amount: INT }));
    types.Producer = { ...types.Producer, output: ['CUSTOM_PICKER'] };
    registerNodeOutputTypes(types);
    app.registerExtension({
      name: 'test.socketless',
      getCustomWidgets: () => ({
        CUSTOM_PICKER: (node: LGraphNode, name: string) =>
          ({ widget: node.addWidget('text', name, '', () => {}, { socketless: true }) }),
      }),
    });
    await vi.waitFor(() => expect(extensionRuntime.customWidgets().CUSTOM_PICKER).toBeTypeOf('function'));
    registerNodeOutputTypes(types);
    const saved = savedNode(['picked', 11]);
    const cls = createNodeClass('Subject', types.Subject, extensionRuntime);
    const built = instantiate(cls, saved, { nodes: [saved] } as Workflow, {
      widgetAdded() {}, widgetRemoved() {}, markDirty() {}, unsupported() {},
    });
    expect(built.widgets.map(w => w.name)).toEqual(['picker', 'amount']);
    expect(read(types, saved).sent).toEqual({ picker: 'picked', amount: 11 });
  });

  it('learns the output types when the definitions load into the store', () => {
    const nodeTypes = typesFor(def({ state: STATE, a: INT }));
    useWorkflowStore.getState().setNodeTypes(nodeTypes);
    const [state, a] = getActiveNodeInputDefinitions(nodeTypes.Subject, savedNode([11]));
    expect([state.widgetIndex, a.widgetIndex, a.value]).toEqual([null, 0, 11]);
  });
});
