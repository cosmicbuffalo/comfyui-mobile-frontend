import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

function graph(nodes: WorkflowNode[], links: WorkflowLink[], extra: Partial<Workflow> = {}): Workflow {
  return { last_node_id: 99, last_link_id: 99, nodes, links, groups: [], config: {}, version: 0.4, ...extra };
}

function def(name: string, required: Record<string, unknown>, output: string[] = []) {
  return {
    name, display_name: name, category: 'test', output_node: output.length === 0, description: '',
    input: { required }, input_order: { required: Object.keys(required), optional: [] },
    output, output_name: output, output_is_list: output.map(() => false),
  };
}

const nodeTypes = {
  PrimitiveInt: def('PrimitiveInt', { value: ['INT', {}] }, ['INT']),
  Consumer: def('Consumer', { seed: ['INT', {}] }),
  Source: def('Source', {}, ['MODEL']),
  ModelConsumer: def('ModelConsumer', { model: ['MODEL', {}] }),
  'Anything Everywhere': def('Anything Everywhere', {}),
} as unknown as NodeTypes;

type Prompt = Record<string, { class_type?: string; inputs: Record<string, unknown> }>;

describe('Use Everywhere in the prompt', () => {
  it('queues a converted Seed Everywhere as the PrimitiveInt it is, feeding the seed it broadcasts', () => {
    const wf = graph([
      node(1, 'PrimitiveInt', {
        widgets_values: [7],
        outputs: [{ name: 'INT', type: 'INT', links: [] }],
        properties: {
          'Node name for S&R': 'Seed Everywhere',
          ue_convert: true,
          ue_properties: { version: '7.5.2', seed_inputs: true, input_regex: 'seed' },
        },
      }),
      node(2, 'Consumer', {
        widgets_values: [3],
        inputs: [{ name: 'seed', type: 'INT', link: null, widget: { name: 'seed' } }],
        properties: { ue_properties: { version: '7.5.2', widget_ue_connectable: { seed: true } } },
      }),
    ], []);
    const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Prompt;
    expect(prompt['1']).toMatchObject({ class_type: 'PrimitiveInt', inputs: { value: 7 } });
    expect(prompt['2'].inputs.seed).toEqual(['1', 0]);
  });

  it('feeds the consumer of a subgraph output that only a broadcast inside the subgraph fills', () => {
    const wf = graph([
      node(1, 'sg', { outputs: [{ name: 'MODEL', type: 'MODEL', links: [30] }] }),
      node(2, 'ModelConsumer', { inputs: [{ name: 'model', type: 'MODEL', link: 30 }] }),
    ], [[30, 1, 0, 2, 0, 'MODEL']], {
      last_link_id: 30,
      definitions: {
        subgraphs: [{
          id: 'sg',
          name: 'SG',
          inputs: [],
          outputs: [{ name: 'MODEL', type: 'MODEL', linkIds: [] }],
          nodes: [
            node(11, 'Source', { outputs: [{ name: 'MODEL', type: 'MODEL', links: [20] }] }),
            node(12, 'Anything Everywhere', { inputs: [{ name: 'anything', type: 'MODEL', link: 20 }] }),
          ],
          links: [{ id: 20, origin_id: 11, origin_slot: 0, target_id: 12, target_slot: 0, type: 'MODEL' }],
        }],
      } as Workflow['definitions'],
    });
    const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Prompt;
    expect(prompt['2'].inputs.model).toEqual(['1:11', 0]);
  });

  it("restricts a subgraph's broadcast by the subgraph's own groups", () => {
    const inner = (id: number, x: number, opts: Partial<WorkflowNode>) => node(id, opts.type ?? 'Source', { pos: [x, 50], size: [20, 20], ...opts });
    const wf = graph([
      node(1, 'sg', { pos: [0, 0] }),
    ], [], {
      groups: [],
      definitions: {
        subgraphs: [{
          id: 'sg',
          name: 'SG',
          inputs: [],
          outputs: [],
          groups: [{ id: 1, title: 'Group', color: '#335', bounding: [0, 0, 400, 200] }],
          nodes: [
            inner(11, 10, { type: 'Source', outputs: [{ name: 'MODEL', type: 'MODEL', links: [20] }] }),
            inner(12, 60, { type: 'Anything Everywhere', inputs: [{ name: 'anything', type: 'MODEL', link: 20 }], properties: { ue_properties: { version: '7.5.2', group_restricted: 1 } } }),
            inner(13, 120, { type: 'ModelConsumer', inputs: [{ name: 'model', type: 'MODEL', link: null }] }),
          ],
          links: [{ id: 20, origin_id: 11, origin_slot: 0, target_id: 12, target_slot: 0, type: 'MODEL' }],
        }],
      } as Workflow['definitions'],
    });
    const prompt = buildPromptFromWorkflow(wf, nodeTypes) as Prompt;
    expect(prompt['1:13'].inputs.model).toEqual(['1:11', 0]);
  });
});
