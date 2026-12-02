/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { LGraph, LGraphNode, LLink } from '../runtime/litegraph';

function graphWith(...nodes: Array<[number, string[], string[]]>) {
  const graph = new LGraph();
  for (const [id, inputs, outputs] of nodes) {
    const node: any = new LGraphNode('t');
    node.id = id;
    node.inputs = inputs.map((name) => ({ name, type: name, link: null }));
    node.outputs = outputs.map((name) => ({ name, type: name, links: null }));
    graph.attach(node);
  }
  return graph;
}

describe('LLink.resolve', () => {
  it('gives the nodes and slots at both ends of a link', () => {
    const graph = graphWith([1, [], ['IMAGE', 'MASK']], [2, ['LATENT', 'MASK'], []]);
    const link = new LLink(7, 'MASK', 1, 1, 2, 1);
    graph.setLinks([link]);
    const resolved = link.resolve(graph);
    expect(resolved.output?.type).toBe('MASK');
    expect(resolved.input?.name).toBe('MASK');
    expect(resolved.outputNode).toBe(graph.getNodeById(1));
    expect(resolved.inputNode).toBe(graph.getNodeById(2));
    expect(LLink.resolve(7, graph)?.link).toBe(link);
    expect(LLink.resolve(8, graph)).toBeUndefined();
  });

  it('gives the boundary slot for a link from a subgraph input or to a subgraph output', () => {
    const graph = graphWith([2, ['x'], ['y']]);
    graph.inputNode = { slots: [{ name: 'in0', type: 'MODEL' }] };
    graph.outputNode = { slots: [{ name: 'out0', type: 'IMAGE' }] };
    const fromBoundary = new LLink(1, 'MODEL', -10, 0, 2, 0);
    const toBoundary = new LLink(2, 'IMAGE', 2, 0, -20, 0);
    expect(fromBoundary.resolve(graph)).toMatchObject({ subgraphInput: { type: 'MODEL' }, input: { name: 'x' } });
    expect(fromBoundary.resolve(graph).output).toBeUndefined();
    expect(toBoundary.resolve(graph)).toMatchObject({ subgraphOutput: { type: 'IMAGE' }, output: { name: 'y' } });
  });
});
