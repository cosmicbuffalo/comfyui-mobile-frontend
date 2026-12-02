import { afterEach, describe, expect, it } from 'vitest';
import type { WorkflowNode } from '@/api/types';
import { getNodePropertyWidgetIndexMap } from '../widgetSlots';
import { clearLiveWidgetOrder, setLiveWidgetOrder } from '../widgetOrders';

const node = {
  id: 4, itemKey: 'root/node:4', type: 'Lora Loader (LoraManager)', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [],
  properties: { __lm_widget_ids: ['__lm_autocomplete_meta_text', 'text', 'loras'] },
  widgets_values: [{ version: 1, textWidgetName: 'text' }, '', []],
} as unknown as WorkflowNode;

describe('a save that records its own widget names', () => {
  afterEach(() => clearLiveWidgetOrder());

  it('is read by those names when the extension host built no node for it', () => {
    // What the host publishes for every node it does not build.
    setLiveWidgetOrder('root/node:4', node.type, null);
    expect(getNodePropertyWidgetIndexMap(node)).toEqual({ text: 1, loras: 2 });
  });

  it('is read in the order the host read off the node when it has one', () => {
    setLiveWidgetOrder('root/node:4', node.type, ['loras', 'text']);
    expect(getNodePropertyWidgetIndexMap(node)).toEqual({ loras: 0, text: 1 });
  });
});
