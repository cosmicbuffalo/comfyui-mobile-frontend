import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import core042 from '@/utils/__tests__/fixtures/core042Nodes.json';
import BoundingBoxControls from '../BoundingBoxControls';

const box = { x: 100, y: 100, width: 200, height: 200, metadata: { type: 'obj', desc: '' } };
const node = (width: number, boxes: unknown[]): WorkflowNode => ({
  id: 5, itemKey: 'root/node:5', type: 'CreateBoundingBoxes', pos: [0, 0], size: [300, 300], flags: {}, order: 0, mode: 0,
  inputs: [], outputs: [], properties: {}, widgets_values: [width, 1024, boxes, []],
} as unknown as WorkflowNode);

describe('CreateBoundingBoxes rescale', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onChange = vi.fn();

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onChange.mockReset();
    useWorkflowStore.setState({
      workflow: null, nodeOutputs: {}, nodeBoundingBoxOutputs: {},
      nodeTypes: { CreateBoundingBoxes: core042.CreateBoundingBoxes } as unknown as NodeTypes,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const render = (target: WorkflowNode) => act(async () => root.render(<BoundingBoxControls node={target} onChange={onChange} disabled={false} />));

  it('rescales the boxes once for a width edit, and not again when an undo restores width and boxes together', async () => {
    await render(node(1024, [box]));
    await render(node(512, [box]));
    expect(onChange).toHaveBeenCalledTimes(1);
    const scaled = onChange.mock.calls[0][0][2];
    expect(scaled).toEqual([{ ...box, x: 50, width: 100 }]);

    await render(node(512, scaled));
    // The undo snapshot holds the pre-edit width with the pre-edit boxes.
    await render(node(1024, [box]));
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
