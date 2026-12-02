import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { buildWorkflowPromptInputs, getNodeWidgetIndexMap } from '@/utils/workflowInputs';

const base = { description: '', category: '', python_module: 'custom_nodes.pack', output: [] };
const nodeTypes = {
  GoogleTranslateTextNode: {
    ...base, name: 'GoogleTranslateTextNode',
    input: { required: { from_translate: [['auto', 'en'], {}], to_translate: [['en', 'fr'], {}], manual_translate: ['BOOLEAN', { default: false }], text: ['STRING', { multiline: true }] } },
    input_order: { required: ['from_translate', 'to_translate', 'manual_translate', 'text'] },
  },
  'Lora Loader (LoraManager)': {
    ...base, name: 'Lora Loader (LoraManager)',
    input: { required: { model: ['MODEL', {}], text: ['AUTOCOMPLETE_TEXT_LORAS', { placeholder: 'x' }], loras: ['LORAS', {}] } },
    input_order: { required: ['model', 'text', 'loras'] },
  },
  'WanVideo Lora Select (LoraManager)': {
    ...base, name: 'WanVideo Lora Select (LoraManager)',
    input: { required: { low_mem_load: ['BOOLEAN', { default: false }], merge_loras: ['BOOLEAN', { default: true }], text: ['AUTOCOMPLETE_TEXT_LORAS', {}], loras: ['LORAS', {}] } },
    input_order: { required: ['low_mem_load', 'merge_loras', 'text', 'loras'] },
  },
} as unknown as NodeTypes;

function added(type: string) {
  useWorkflowStore.setState({ workflow: { nodes: [], links: [], groups: [], config: {}, version: 0.4, last_node_id: 0, last_link_id: 0 } as unknown as Workflow, nodeTypes, activeSessionId: null });
  const id = useWorkflowStore.getState().addNode(type)!;
  const workflow = useWorkflowStore.getState().workflow!;
  return { workflow, node: workflow.nodes.find((n) => n.id === id)! };
}

describe('a node the app adds of a type it draws itself', () => {
  beforeEach(() => useWorkflowStore.setState({ workflow: null }));

  it('saves a Google Translate node with the Manual Trasnlate button in slot 3, as desktop does', () => {
    const { workflow, node } = added('GoogleTranslateTextNode');
    expect(node.widgets_values).toEqual(['auto', 'en', false, 'Manual Trasnlate', '']);
    expect(getNodeWidgetIndexMap(workflow, node)).toMatchObject({ manual_translate: 2, text: 4 });
    node.widgets_values = ['auto', 'en', false, 'Manual Trasnlate', 'a red fox'];
    expect(buildWorkflowPromptInputs(workflow, nodeTypes, node, node.type, new Set([node.id]), getNodeWidgetIndexMap(workflow, node)).text).toBe('a red fox');
  });

  it('saves a LoRA Manager loader with its hidden metadata widget and __lm_widget_ids, as the pack does', () => {
    const { workflow, node } = added('Lora Loader (LoraManager)');
    expect(node.properties?.__lm_widget_ids).toEqual(['__lm_autocomplete_meta_text', 'text', 'loras']);
    const values = node.widgets_values as unknown[];
    // As the stock frontend saves a new Loader.
    expect(values).toEqual([{ version: 1, textWidgetName: 'text' }, '', []]);
    expect(getNodeWidgetIndexMap(workflow, node)).toEqual({ text: 1, loras: 2 });
  });

  it('puts the metadata widget ahead of the text widget, after the pack\'s own widgets', () => {
    const { node } = added('WanVideo Lora Select (LoraManager)');
    expect(node.properties?.__lm_widget_ids).toEqual(['low_mem_load', 'merge_loras', '__lm_autocomplete_meta_text', 'text', 'loras']);
    const values = node.widgets_values as unknown[];
    expect(values.slice(0, 2)).toEqual([false, true]);
    expect(values.slice(2)).toEqual([{ version: 1, textWidgetName: 'text' }, '', []]);
  });
});
