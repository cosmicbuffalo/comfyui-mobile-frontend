import { beforeEach, describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphLink } from '@/api/types';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { normalizeConfiguredTopology } from '@/utils/normalizeConfiguredTopology';
import { findIntegrityProblems } from '@/utils/__tests__/helpers/linkIntegrity';
import { useWorkflowStore } from '../useWorkflow';

const def = (name: string, inputs: string[], output: string[] = []) => ({
  name, display_name: name, category: 'test', description: '', output_node: !output.length,
  input: { required: Object.fromEntries(inputs.map((input) => [input, ['INT', { default: 0 }]])) },
  input_order: { required: inputs }, output, output_name: output,
});
const nodeTypes = {
  Source: def('Source', ['value'], ['INT']),
  Sink: def('Sink', ['height']),
  Show: def('Show', ['source']),
} as unknown as NodeTypes;

const node = (id: number, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode =>
  ({ id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, properties: {}, inputs: [], outputs: [], widgets_values: [], ...extra });
const source = (id: number, value: number, links: number[]) =>
  node(id, 'Source', { widgets_values: [value], outputs: [{ name: 'INT', type: 'INT', links }] });
const link = (id: number, origin_id: number, target_id: number, target_slot = 0, origin_slot = 0): WorkflowSubgraphLink =>
  ({ id, origin_id, origin_slot, target_id, target_slot, type: 'INT' });

/** One input of the Sink is targeted twice: by a leftover link and by the boundary link it names. */
const staleInput = (): Workflow => ({
  nodes: [node(50, 'sg', { inputs: [{ name: 'height', type: 'INT', link: null, widget: { name: 'height' } }], widgets_values: [256] })],
  links: [], groups: [], config: {}, version: 0.4, last_node_id: 60, last_link_id: 10,
  definitions: { subgraphs: [{
    id: 'sg', name: 'Sub', outputs: [],
    inputs: [{ id: 'height', name: 'height', type: 'INT', linkIds: [2] }],
    nodes: [source(1, 4, [3]), node(2, 'Sink', { inputs: [{ name: 'height', type: 'INT', link: 2, widget: { name: 'height' } }], widgets_values: [512] })],
    links: [link(3, 1, 2), link(2, -10, 2)],
  }] },
} as unknown as Workflow);

/** Two links into one subgraph output, listed by the output in the other order. */
const doubledOutput = (): Workflow => ({
  nodes: [
    node(3, 'Show', { inputs: [{ name: 'source', type: 'INT', link: 2 }] }),
    node(4, 'sg', { outputs: [{ name: 'INT', type: 'INT', links: [2] }] }),
  ],
  links: [[2, 4, 0, 3, 0, 'INT']], groups: [], config: {}, version: 0.4, last_node_id: 10, last_link_id: 10,
  definitions: { subgraphs: [{
    id: 'sg', name: 'Sub', inputs: [],
    outputs: [{ id: 'o', name: 'INT', type: 'INT', linkIds: [3, 1] }],
    nodes: [source(1, 1, [1]), source(2, 2, [3])],
    links: [link(1, 1, -20), link(3, 2, -20)],
  }] },
} as unknown as Workflow);

type Prompt = Record<string, { inputs: Record<string, unknown> }>;
const store = () => useWorkflowStore.getState();
const inner = () => store().workflow!.definitions!.subgraphs![0]!;

beforeEach(() => {
  useWorkflowStore.setState({ workflow: null, originalWorkflow: null, sessions: [], activeSessionId: null, nodeTypes, savedWorkflowStates: {}, scopeStack: [{ type: 'root' }] });
});

describe('an input targeted by two links', () => {
  it('keeps the link the input names, from a file and after a load', () => {
    const sent = (workflow: Workflow) => (buildPromptFromWorkflow(workflow, nodeTypes) as Prompt)['50:2'].inputs.height;
    expect(sent(staleInput())).toBe(256);
    store().loadWorkflow(staleInput(), 'file.json', { fresh: true, replaceActive: true });
    expect(sent(store().workflow!)).toBe(256);
    expect(inner().links.map((entry) => entry.id)).toEqual([2]);
    expect(inner().nodes[0].outputs[0].links).toEqual([]);
    expect(findIntegrityProblems(store().workflow!)).toEqual([]);
    expect(store().workflow).toEqual(store().originalWorkflow);
  });

  it('keeps the first link in the table for an output, whatever order the output lists them in', () => {
    const sent = (workflow: Workflow) => (buildPromptFromWorkflow(workflow, nodeTypes) as Prompt)['3'].inputs.source;
    expect(sent(doubledOutput())).toEqual(['4:1', 0]);
    store().loadWorkflow(doubledOutput(), 'file.json', { fresh: true, replaceActive: true });
    expect(sent(store().workflow!)).toEqual(['4:1', 0]);
    expect(inner().links.map((entry) => entry.id)).toEqual([1]);
    expect(inner().outputs![0].linkIds).toEqual([1]);
    expect(inner().nodes[1].outputs[0].links).toEqual([]);
    expect(findIntegrityProblems(store().workflow!)).toEqual([]);
  });

  it('leaves unnumbered output links to the pruning, and an ordinary graph untouched', () => {
    const workflow = doubledOutput();
    workflow.definitions!.subgraphs![0]!.links = [link(1, 1, -20, -1), link(3, 2, -20, -1)];
    expect(normalizeConfiguredTopology(workflow)).toBe(workflow);
  });
});
