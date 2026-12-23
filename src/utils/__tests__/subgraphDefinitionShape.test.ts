import { describe, expect, it } from 'vitest';
import type { WorkflowSubgraphDefinition } from '@/api/types';
import { ensureSubgraphDefinitionEnvelope } from '@/utils/subgraphDefinitionShape';

const node = (id: number, x: number, y: number, width: number) =>
  ({ id, type: 'Any', pos: [x, y], size: [width, 50] });

const definition = (extra: Partial<WorkflowSubgraphDefinition> = {}) =>
  ({ id: 'a', nodes: [node(1, 200, 300, 210), node(2, 600, 100, 320)], links: [], ...extra }) as unknown as WorkflowSubgraphDefinition;

describe('missing subgraph IO nodes', () => {
  it('places them either side of the interior nodes, as stock does', () => {
    const result = ensureSubgraphDefinitionEnvelope(definition());

    expect(result.inputNode).toEqual({ id: -10, bounding: [200 - 100 - 75, 100, 75, 100] });
    expect(result.outputNode).toEqual({ id: -20, bounding: [920 + 100, 100, 75, 100] });
  });

  it('measures from the origin when no node has a position', () => {
    const result = ensureSubgraphDefinitionEnvelope(definition({ nodes: [] }));

    expect(result.inputNode?.bounding).toEqual([-175, 0, 75, 100]);
    expect(result.outputNode?.bounding).toEqual([100, 0, 75, 100]);
  });

  it('replaces only an unusable bounding, keeping the rest of the record', () => {
    const result = ensureSubgraphDefinitionEnvelope(definition({
      inputNode: { id: -10, pinned: true },
      outputNode: { id: -20, bounding: [1, 2, 3, 4] },
    }));

    expect(result.inputNode).toEqual({ id: -10, pinned: true, bounding: [25, 100, 75, 100] });
    expect(result.outputNode).toEqual({ id: -20, bounding: [1, 2, 3, 4] });
  });
});
