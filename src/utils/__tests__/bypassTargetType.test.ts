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
  Source: def('Source', {}, ['IMAGE']),
  ModelSource: def('ModelSource', {}, ['MODEL']),
  IntSource: def('IntSource', {}, ['INT']),
  Consumer: def('Consumer', { x: ['*', {}] }),
  Bypassed: def('Bypassed', {}, ['IMAGE']),
} as unknown as NodeTypes;

type Prompt = Record<string, { class_type?: string; inputs: Record<string, unknown> }>;
const build = (wf: Workflow) => buildPromptFromWorkflow(wf, nodeTypes) as Prompt;

describe('bypass pass-through matches on the consuming input type', () => {
  it('a `*` input takes the bypassed node\'s same-index input, whatever type the link was saved with', () => {
    const wf = graph([
      node(1, 'ModelSource', { outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }] }),
      node(2, 'Bypassed', {
        mode: 4,
        inputs: [{ name: 'model', type: 'MODEL', link: 1 }, { name: 'image', type: 'IMAGE', link: 3 }],
        outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [2] }],
      }),
      node(3, 'Consumer', { inputs: [{ name: 'x', type: '*', link: 2 }] }),
      node(4, 'Source', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [3] }] }),
    ], [[1, 1, 0, 2, 0, 'MODEL'], [2, 2, 0, 3, 0, 'IMAGE'], [3, 4, 0, 2, 1, 'IMAGE']]);
    expect(build(wf)['3'].inputs.x).toEqual(['1', 0]);
  });

  it('keeps the type across a reroute and resets it to the chosen input on each bypass hop', () => {
    // Consumer(*) <- Reroute <- B1(bypassed: a INT, b IMAGE -> IMAGE) slot 0
    // a <- B2(bypassed: p IMAGE, q INT -> INT): matched as INT, so q.
    const wf = graph([
      node(1, 'Source', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [1] }] }),
      node(2, 'IntSource', { outputs: [{ name: 'INT', type: 'INT', links: [2] }] }),
      node(3, 'Bypassed', {
        mode: 4,
        inputs: [{ name: 'p', type: 'IMAGE', link: 1 }, { name: 'q', type: 'INT', link: 2 }],
        outputs: [{ name: 'INT', type: 'INT', links: [3] }],
      }),
      node(4, 'Bypassed', {
        mode: 4,
        inputs: [{ name: 'a', type: 'INT', link: 3 }, { name: 'b', type: 'IMAGE', link: null }],
        outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [4] }],
      }),
      node(5, 'Reroute', { inputs: [{ name: '', type: '*', link: 4 }], outputs: [{ name: '', type: 'IMAGE', links: [5] }] }),
      node(6, 'Consumer', { inputs: [{ name: 'x', type: '*', link: 5 }] }),
    ], [[1, 1, 0, 3, 0, 'IMAGE'], [2, 2, 0, 3, 1, 'INT'], [3, 3, 0, 4, 0, 'INT'], [4, 4, 0, 5, 0, 'IMAGE'], [5, 5, 0, 6, 0, 'IMAGE']]);
    expect(build(wf)['6'].inputs.x).toEqual(['2', 0]);
  });

  it('matches a source outside a subgraph against the subgraph input type, not the inner input type', () => {
    const wf = graph([
      node(1, 'ModelSource', { outputs: [{ name: 'MODEL', type: 'MODEL', links: [1] }] }),
      node(2, 'Source', { outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [2] }] }),
      node(3, 'Bypassed', {
        mode: 4,
        inputs: [{ name: 'model', type: 'MODEL', link: 1 }, { name: 'image', type: 'IMAGE', link: 2 }],
        outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [3] }],
      }),
      node(4, 'sg', { inputs: [{ name: 'image', type: 'IMAGE', link: 3 }] }),
    ], [[1, 1, 0, 3, 0, 'MODEL'], [2, 2, 0, 3, 1, 'IMAGE'], [3, 3, 0, 4, 0, 'IMAGE']], {
      definitions: { subgraphs: [{
        id: 'sg', name: 'Inner',
        inputs: [{ id: 'a', name: 'image', type: 'IMAGE', linkIds: [5] }], outputs: [],
        nodes: [node(11, 'Consumer', { inputs: [{ name: 'x', type: '*', link: 5 }] })],
        links: [{ id: 5, origin_id: -10, origin_slot: 0, target_id: 11, target_slot: 0, type: '*' }],
      }] },
    } as Partial<Workflow>);
    expect(build(wf)['4:11'].inputs.x).toEqual(['2', 0]);
  });
});
