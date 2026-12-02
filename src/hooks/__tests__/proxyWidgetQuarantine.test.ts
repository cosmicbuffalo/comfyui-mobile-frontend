import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import { createEmptyMobileLayout } from '@/utils/mobileLayout';
import { useWorkflowStore } from '../useWorkflow';
import { queueAndGetPromptRequest } from './helpers/queueAndGetEmbeddedWorkflow';

const SG = 'settings-subgraph';
const TYPES = {
  LoraLoader: {
    name: 'LoraLoader', display_name: 'LoraLoader', description: '', python_module: '', category: 'test',
    input: { required: { lora_name: [['a.safetensors', 'b.safetensors'], {}], strength: ['FLOAT', {}] } },
    input_order: { required: ['lora_name', 'strength'] }, output: ['MODEL'], output_name: ['MODEL'], output_node: true,
  },
} as unknown as NodeTypes;

function workflow(quarantine: unknown[]): Workflow {
  const definition = {
    id: SG, name: 'Settings', groups: [], outputs: [],
    inputs: [{ name: 'lora_name', type: 'COMBO', linkIds: [1] }, { name: 'strength', type: 'FLOAT', linkIds: [2] }],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 5, target_slot: 0, type: 'COMBO' },
      { id: 2, origin_id: -10, origin_slot: 1, target_id: 5, target_slot: 1, type: 'FLOAT' },
    ],
    nodes: [{
      id: 5, type: 'LoraLoader', pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {},
      inputs: [{ name: 'lora_name', type: 'COMBO', link: 1, widget: { name: 'lora_name' } }, { name: 'strength', type: 'FLOAT', link: 2, widget: { name: 'strength' } }],
      outputs: [], widgets_values: ['a.safetensors', 1],
    }],
  } as unknown as WorkflowSubgraphDefinition;
  const host = {
    id: 1, type: SG, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
    inputs: [{ name: 'lora_name', type: 'COMBO', link: null, widget: { name: 'lora_name' } }, { name: 'strength', type: 'FLOAT', link: null, widget: { name: 'strength' } }],
    outputs: [], properties: { proxyWidgetErrorQuarantine: quarantine }, widgets_values: ['a.safetensors', 0.5],
  };
  return { last_node_id: 5, last_link_id: 2, nodes: [host], links: [], groups: [], config: {}, version: 0.4, definitions: { subgraphs: [definition] } } as unknown as Workflow;
}

beforeEach(() => {
  useWorkflowStore.setState({
    workflow: null, originalWorkflow: null, nodeTypes: null, hiddenItems: {}, collapsedItems: {},
    mobileLayout: createEmptyMobileLayout(), itemKeyByPointer: {}, pointerByHierarchicalKey: {},
    scopeStack: [{ type: 'root' }], currentWorkflowKey: null, sessions: [], activeSessionId: null,
    parkedSessions: {}, promptToSession: {}, isLoadingBySession: {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('quarantined promoted widget values', () => {
  it('runs the quarantined host value over widgets_values, as stock does on load', async () => {
    useWorkflowStore.getState().setNodeTypes(TYPES);
    useWorkflowStore.getState().loadWorkflow(workflow([
      { originalEntry: ['-1', 'lora_name'], reason: 'missingSourceNode', hostValue: 'b.safetensors', attemptedAtVersion: 1 },
      { originalEntry: ['-1', 'lora_name'], reason: 'missingSourceNode', hostValue: 'later.safetensors', attemptedAtVersion: 1 },
      { originalEntry: ['3', 'strength'], reason: 'missingSourceNode', hostValue: 2, attemptedAtVersion: 1 },
    ]), 'quarantine.json', { fresh: true });

    const request = await queueAndGetPromptRequest();
    expect((request.prompt['1:5'] as { inputs: Record<string, unknown> }).inputs).toMatchObject({ lora_name: 'b.safetensors', strength: 0.5 });
  });
});
