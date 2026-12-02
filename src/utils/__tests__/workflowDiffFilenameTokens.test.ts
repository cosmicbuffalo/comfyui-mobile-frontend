import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode, WorkflowSubgraphDefinition } from '@/api/types';
import { computeQueueWorkflowDiff, nonSeedWidgetsDiffer, selectDiffBase } from '../workflowDiff';

const nodeType = (name: string, required: Record<string, unknown[]>, output: string[] = []) => ({
  name, display_name: name, description: '', python_module: '', category: 'test',
  input: { required, optional: {} }, input_order: { required: Object.keys(required), optional: [] },
  output, output_name: output, output_node: true,
});
const types = {
  SaveImage: nodeType('SaveImage', { filename_prefix: ['STRING', { default: 'ComfyUI' }] }),
  Seeder: nodeType('Seeder', { seed: ['INT', { default: 0, min: 0, max: 100000 }] }, ['INT']),
} as unknown as NodeTypes;
const node = (id: number, type: string, widgets_values: unknown[] = [], extra: Partial<WorkflowNode> = {}) =>
  ({ id, type, pos: [0, 0], size: [200, 100], flags: {}, order: id, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values, ...extra }) as unknown as WorkflowNode;
const makeSparse = (prefix: string) => ({
  last_node_id: 100, last_link_id: 20, links: [], groups: [], config: {}, version: 0.4,
  nodes: [node(4, 'g', [prefix], { inputs: [{ name: 'filename_prefix', type: 'STRING', link: null, widget: { name: 'filename_prefix' } }] })],
  definitions: { subgraphs: [{ id: 'g', name: 'g', groups: [],
    links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 3, target_slot: 0, type: 'STRING' }],
    inputs: [{ id: 'i1', name: 'filename_prefix', type: 'STRING', linkIds: [1] }], outputs: [],
    nodes: [node(3, 'SaveImage', [], { inputs: [{ name: 'filename_prefix', type: 'STRING', link: 1, widget: { name: 'filename_prefix' } }] })] } as unknown as WorkflowSubgraphDefinition] },
}) as unknown as Workflow;
const make = (prefix: string, seed = 1) => ({
  last_node_id: 100, last_link_id: 20, links: [], groups: [], config: {}, version: 0.4,
  nodes: [node(4, 'g')],
  definitions: { subgraphs: [{ id: 'g', name: 'g', groups: [], inputs: [], outputs: [], links: [],
    nodes: [node(3, 'SaveImage', [prefix]), node(5, 'Seeder', [seed, 'fixed'], { properties: { 'Node name for S&R': 'Seeder' } })] } as unknown as WorkflowSubgraphDefinition] },
}) as unknown as Workflow;

describe('queue preview with filename tokens on a save node inside a subgraph', () => {
  afterEach(() => { vi.useRealTimers(); });
  it('identical workflows read at different seconds do not differ', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 0));
    const lastEnqueued = make('%date:hh-mm-ss%/img');
    nonSeedWidgetsDiffer(lastEnqueued, lastEnqueued, types); // a preview/dirty pass reads it once
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 5));
    const current = make('%date:hh-mm-ss%/img');
    const diff = computeQueueWorkflowDiff(lastEnqueued, current, types);
    expect(nonSeedWidgetsDiffer(current, lastEnqueued, types)).toBe(false);
    expect(diff.nodeChanges).toEqual([]);
  });
  it('a seed-only change does not count as a non-seed change', () => {
    const last = make('run_%Seeder.seed%', 1);
    const current = make('run_%Seeder.seed%', 2);
    const original = make('run_%Seeder.seed%', 0);
    const { base } = selectDiffBase(current, last, original, original, types);
    const diff = computeQueueWorkflowDiff(base, current, types);
    expect(nonSeedWidgetsDiffer(current, last, types)).toBe(false);
    expect(base).toBe(original);
    expect(diff.nodeChanges.some((c) => JSON.stringify(c).includes('filename_prefix'))).toBe(false);
  });
  it('a promoted prefix on an inner node with an empty widget array keeps its saved tokens', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 0));
    const lastEnqueued = makeSparse('%date:hh-mm-ss%/img');
    nonSeedWidgetsDiffer(lastEnqueued, lastEnqueued, types);
    vi.setSystemTime(new Date(2026, 11, 1, 10, 0, 5));
    const current = makeSparse('%date:hh-mm-ss%/img');
    expect(nonSeedWidgetsDiffer(current, lastEnqueued, types)).toBe(false);
    expect(computeQueueWorkflowDiff(lastEnqueued, current, types).nodeChanges).toEqual([]);
  });
});
