import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { normalizeSubgraphPlaceholders } from '@/utils/normalizeSubgraphPlaceholders';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { isWorkflowModified } from '@/hooks/useWorkflow/signature';
import { collectPromotedWidgetViews, readInstancePromotedValue } from '@/utils/promotedWidgetForm';
import { resolveSubgraphPlaceholderWidgetDefs } from '@/utils/widgetDefinitions';
import { resolvePromotedSeedControls } from '@/utils/promotedSeedControls';
import { restoreExecutedSeedWidgets } from '@/utils/seedRestore';
import { stripNamedWidgetValues } from '@/utils/restoreWidgetValues';
import { dissolveSubgraph } from '@/utils/dissolveSubgraph';
import { replaceSubgraphInstance } from '@/utils/replaceSubgraphInstance';

const SG = 'live-widgets';
function node(id: number, type: string, name: string, value: unknown): WorkflowNode {
  return {
    id, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [{ name, type: 'INT', link: id, widget: { name } }],
    outputs: [], properties: {}, widgets_values: [value],
  };
}
function fixture(renamed: boolean) {
  const types = {
    NumberNode: { input: { required: { value: ['INT', {}] } } },
    ToggleNode: { input: { required: { enabled: ['BOOLEAN', {}] } } },
    SeedNode: { input: { required: { seed: ['INT', { control_after_generate: true }] } } },
    ...(renamed ? { OldNode: { input: { required: { new_name: ['STRING', {}] } } } } : {}),
  } as unknown as NodeTypes;
  const nodes = [node(10, 'OldNode', 'old_name', 'old'), node(11, 'NumberNode', 'value', 7),
    node(12, 'ToggleNode', 'enabled', true), node(13, 'SeedNode', 'seed', 9)];
  nodes[0].inputs[0].type = 'STRING';
  nodes[2].inputs[0].type = 'BOOLEAN';
  nodes[3].widgets_values = [9, 'increment'];
  const definition = {
    id: SG, name: 'Live widgets', nodes, outputs: [], groups: [],
    inputs: nodes.map((entry) => ({ name: entry.inputs[0].name, type: entry.inputs[0].type, linkIds: [entry.id] })),
    links: nodes.map((entry, index) => ({ id: entry.id, origin_id: -10, origin_slot: index,
      target_id: entry.id, target_slot: 0, type: entry.inputs[0].type })),
  } as WorkflowSubgraphDefinition;
  const host = node(1, SG, 'unused', 0);
  host.inputs = definition.inputs!.map((input) => ({ name: input.name!, type: String(input.type), link: null, widget: { name: input.name! } }));
  // Stock skips the stale widget. These first three values are the live values.
  host.widgets_values = [31, false, 88, 999];
  const workflow = { nodes: [host], links: [], groups: [], config: {}, version: 1,
    last_node_id: 13, last_link_id: 13, definitions: { subgraphs: [definition] } } as Workflow;
  return { workflow, types };
}

for (const renamed of [false, true]) {
  describe(renamed ? 'renamed interior widget' : 'missing interior node', () => {
    it('keeps values through boundary edits, replacement and dissolution', () => {
      const { workflow, types } = fixture(renamed);
      useWorkflowStore.setState({ nodeTypes: types, workflow: normalizeSubgraphPlaceholders(workflow),
        scopeStack: [{ type: 'root' }, { type: 'subgraph', id: SG, placeholderNodeId: 1 }],
        itemKeyByPointer: {}, pointerByHierarchicalKey: {} });
      const current = () => useWorkflowStore.getState().workflow!;
      const shown = (value: Workflow) => Object.fromEntries(
        resolveSubgraphPlaceholderWidgetDefs(value.nodes[0], value, types).map((widget) => [widget.name, widget.value]),
      );
      const expected = { value: 31, enabled: false, seed: 88 };
      useWorkflowStore.getState().moveBoundarySlot('input', 1, 3);
      expect(shown(current())).toEqual(expected);
      useWorkflowStore.getState().removeBoundarySlot('input', 0);
      expect(shown(current())).toEqual(expected);
      const nextDefinition = { ...structuredClone(current().definitions!.subgraphs![0]), id: 'replacement' };
      const replacement = replaceSubgraphInstance({ ...current(), definitions: {
        subgraphs: [...current().definitions!.subgraphs!, nextDefinition],
      } }, makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null }), nextDefinition.id, types)!.workflow;
      expect(shown(replacement)).toEqual(expected);
      const dissolved = dissolveSubgraph(replacement, nextDefinition.id, null, types)!.workflow;
      const prompt = buildPromptFromWorkflow(dissolved, types) as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
      for (const [name, value] of Object.entries(expected)) {
        expect(Object.values(prompt).some((entry) => entry.inputs[name] === value)).toBe(true);
      }
    });

    it('opens unmodified, and saves back exactly what was loaded', () => {
      const { workflow, types } = fixture(renamed);
      const loaded = normalizeSubgraphPlaceholders(structuredClone(workflow));
      useWorkflowStore.setState({ nodeTypes: null, workflow: loaded, originalWorkflow: structuredClone(loaded) });
      // object_info arriving after the workflow must not rewrite it.
      useWorkflowStore.getState().setNodeTypes(types);
      const { workflow: open, originalWorkflow } = useWorkflowStore.getState();
      expect(isWorkflowModified(open, originalWorkflow)).toBe(false);
      expect(open!.nodes[0]).toEqual(workflow.nodes[0]);
      // The saved copy adds the name-keyed values, as stock does.
      expect(stripNamedWidgetValues(getWorkflowForPersistence(open!)!, useWorkflowStore.getState().nodeTypes).nodes[0]).toEqual(workflow.nodes[0]);
    });

    it('keeps card values, edits, prompt inputs and a save round trip in agreement', () => {
      const { workflow, types } = fixture(renamed);
      useWorkflowStore.setState({ nodeTypes: types, workflow: normalizeSubgraphPlaceholders(workflow),
        scopeStack: [{ type: 'root' }], itemKeyByPointer: {}, pointerByHierarchicalKey: {} });
      const current = () => useWorkflowStore.getState().workflow!;
      const card = () => resolveSubgraphPlaceholderWidgetDefs(current().nodes[0], current(), types);
      const expected = { value: 31, enabled: false, seed: 88 };
      const assertAgreement = () => {
        expect(Object.fromEntries(card().map((widget) => [widget.name, widget.value]))).toEqual(expected);
        const prompt = buildPromptFromWorkflow(current(), types) as Record<string, { inputs: Record<string, unknown> }>;
        for (const [index, name] of ['value', 'enabled', 'seed'].entries()) {
          expect(prompt[`1:${11 + index}`].inputs[name]).toBe(expected[name as keyof typeof expected]);
          expect(readInstancePromotedValue(current(), SG, 1, index + 1, null, types)).toBe(expected[name as keyof typeof expected]);
          const inner = current().definitions!.subgraphs![0].nodes[index + 1];
          const view = collectPromotedWidgetViews(current(), [{ type: 'root' }, { type: 'subgraph', id: SG, placeholderNodeId: 1 }], inner, types)[0];
          expect(view.value).toBe(expected[name as keyof typeof expected]);
          expect(view.route?.widgetIndex).toBe(index);
        }
        expect(resolvePromotedSeedControls(current(), types, current().nodes[0])[0]).toMatchObject({ valueIndex: 2 });
      };
      assertAgreement();
      for (const [name, value] of Object.entries({ value: 62, enabled: true, seed: 1234 })) {
        const widget = card().find((entry) => entry.name === name)!;
        useWorkflowStore.getState().updateNodeWidget(makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null }), widget.widgetIndex, value, name);
        Object.assign(expected, { [name]: value });
        assertAgreement();
      }
      const saved = getWorkflowForPersistence(current())!;
      const reloaded = normalizeSubgraphPlaceholders(JSON.parse(JSON.stringify(saved)) as Workflow);
      useWorkflowStore.setState({ workflow: reloaded });
      assertAgreement();
      useWorkflowStore.getState().updateNodeWidget(makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null }), 2, -1, 'seed');
      const restored = restoreExecutedSeedWidgets(current(), { '1:13': { class_type: 'SeedNode', inputs: { seed: 5678 } } }, types);
      expect(restored.nodes[0].widgets_values).toEqual([62, true, 5678, 999]);
    });
  });
}

describe('frontend-only interior nodes', () => {
  it('still promote their widgets, though object_info has no entry for them', () => {
    const { workflow, types } = fixture(false);
    const definition = workflow.definitions!.subgraphs![0];
    // An rgthree-style virtual node, absent from object_info but not missing.
    definition.nodes[0].type = 'Fast Groups Bypasser (rgthree)';
    const shown = Object.fromEntries(resolveSubgraphPlaceholderWidgetDefs(workflow.nodes[0], workflow, types).map((widget) => [widget.name, widget.value]));
    expect(shown).toMatchObject({ value: false, enabled: 88 });
  });
});

