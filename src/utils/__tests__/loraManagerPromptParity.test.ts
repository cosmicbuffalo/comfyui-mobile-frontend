import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { applyLoraValuesToText } from '../loraSyntax';

const NODE_TYPES = {
  Source: { input: { required: {} }, output: ['STRING'], output_name: ['STRING'], name: 'Source' },
  'Prompt (LoraManager)': {
    input: { required: { text: ['AUTOCOMPLETE_TEXT_PROMPT,STRING', {}], clip: ['CLIP'] }, optional: { seed: ['INT', { forceInput: true }], trigger_words1: ['STRING', { forceInput: true }] } },
    output: ['CONDITIONING'], output_name: ['CONDITIONING'], output_node: true, name: 'Prompt (LoraManager)',
  },
} as unknown as NodeTypes;

function node(id: number, type: string, extra: Partial<WorkflowNode>): WorkflowNode {
  return { id, type, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...extra };
}

function promptWorkflow(meta: unknown) {
  return {
    last_node_id: 2, last_link_id: 32, groups: [], config: {}, version: 1,
    nodes: [
      node(1, 'Source', { outputs: [{ name: 'STRING', type: 'STRING', links: [32] }] }),
      // LoRA Manager inserted `seed` after the link was drawn, so the link's
      // target_slot (1) is stale and inputs[] says it feeds trigger_words1.
      node(2, 'Prompt (LoraManager)', {
        inputs: [{ name: 'clip', type: 'CLIP', link: null }, { name: 'seed', type: 'INT', link: null }, { name: 'trigger_words1', type: 'STRING', link: 32 }],
        properties: { __lm_widget_ids: ['__lm_autocomplete_meta_text', 'text'] },
        widgets_values: [meta, 'a prompt'],
      }),
    ],
    links: [[32, 1, 0, 2, 1, 'STRING']],
  } as unknown as Workflow;
}

describe('LoRA Manager prompt parity', () => {
  it('follows inputs[] over a link\'s stale target_slot, as stock reads it', () => {
    const prompt = buildPromptFromWorkflow(promptWorkflow({ version: 1, textWidgetName: 'text' }), NODE_TYPES) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['2'].inputs.trigger_words1).toEqual(['1', 0]);
    expect(prompt['2'].inputs).not.toHaveProperty('seed');
  });

  it('sends the autocomplete metadata widget, without the session-only lastAccepted', () => {
    const saved = { version: 1, textWidgetName: 'text', lastAccepted: { start: 0, end: 4 } };
    const prompt = buildPromptFromWorkflow(promptWorkflow(saved), NODE_TYPES) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['2'].inputs.__lm_autocomplete_meta_text).toEqual({ version: 1, textWidgetName: 'text' });
  });

  it('finds the saved metadata record by its name in the node\'s saved widget ids, as the desktop pack restores it', () => {
    const saved = { version: 1, textWidgetName: 'text', note: 'kept', lastAccepted: { start: 0, end: 4 } };
    const prompt = buildPromptFromWorkflow(promptWorkflow(saved), NODE_TYPES) as Record<string, { inputs: Record<string, unknown> }>;
    expect(prompt['2'].inputs.__lm_autocomplete_meta_text).toEqual({ version: 1, textWidgetName: 'text', note: 'kept' });
  });

  it('rewrites a loader\'s LoRA tags from its list, as the desktop widget does', () => {
    const loras = [{ name: 'a', strength: 1 }, { name: 'b', strength: 0.5, clipStrength: 0.25 }, { name: 'c', strength: 1 }];
    expect(applyLoraValuesToText('x <lora:a:1>, <lora:b:1> <lora:gone:1>', loras)).toBe('x <lora:a:1.00>, <lora:b:0.50:0.25> <lora:c:1.00>');
  });
});
