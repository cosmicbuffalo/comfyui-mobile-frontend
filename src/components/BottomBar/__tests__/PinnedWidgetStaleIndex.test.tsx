import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { usePinnedWidgetStore } from '@/hooks/usePinnedWidget';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { PinnedWidgetOverlayModal } from '../PinnedWidgetOverlayModal';

// The real control needs a modal and a pointer; the overlay's job under test is
// which widget it reads and writes.
vi.mock('../../InputControls/WidgetControl', () => ({
  WidgetControl: ({ value, onChange }: { value: unknown; onChange: (v: unknown) => void }) => (
    <button className="stub-pinned-control" onClick={() => onChange('area')}>{String(value)}</button>
  ),
}));

const pointer = makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null });

const nodeTypes = {
  Resize: {
    input: {
      required: {
        resize_type: ['COMFY_DYNAMICCOMBO_V3', {
          options: [
            { key: 'by size', inputs: { required: {
              width: ['INT', { default: 512 }],
              crop: ['COMBO', { default: 'center', options: ['disabled', 'center'] }],
            } } },
            { key: 'by factor', inputs: { required: { factor: ['FLOAT', { default: 2.0 }] } } },
            { key: 'none', inputs: { required: {} } },
          ],
        }],
        scale_method: ['COMBO', { default: 'area', options: ['nearest', 'area'] }],
      },
    },
    input_order: { required: ['resize_type', 'scale_method'] },
    output: [], output_name: [], name: 'Resize', display_name: 'Resize',
    description: '', python_module: '', category: 'test',
  },
} as unknown as NodeTypes;

function workflowWith(values: unknown[]): Workflow {
  return {
    last_node_id: 1, last_link_id: 0,
    nodes: [{
      id: 1, itemKey: pointer, type: 'Resize', pos: [0, 0], size: [200, 100], flags: {},
      order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: values,
    }],
    links: [], groups: [], config: {}, version: 1,
  };
}

describe('pinned widget after the DynamicCombo branch changed under it', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useWorkflowStore.setState({
      nodeTypes,
      itemKeyByPointer: { [pointer]: pointer },
      pointerByHierarchicalKey: { [pointer]: pointer },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    usePinnedWidgetStore.setState({ pinnedWidget: null, pinnedWidgets: {}, pinOverlayOpen: false });
  });

  const pin = (widgetName: string, inputName: string) => ({
    nodeId: 1, widgetIndex: 2, widgetName, inputName, widgetType: 'COMBO',
    options: ['nearest', 'area'],
  });

  it('reads and writes the named widget, not the slot it used to occupy', async () => {
    // Undo restored the four-widget branch, but the pin still says slot 2.
    useWorkflowStore.setState({ workflow: workflowWith(['by size', 768, 'disabled', 'nearest']) });
    usePinnedWidgetStore.setState({ pinnedWidget: pin('scale_method', 'scale_method'), pinOverlayOpen: true });
    await act(async () => root.render(<PinnedWidgetOverlayModal />));

    const control = container.querySelector<HTMLButtonElement>('.stub-pinned-control')!;
    expect(control.textContent).toBe('nearest');
    await act(async () => control.click());

    expect(useWorkflowStore.getState().workflow?.nodes[0].widgets_values)
      .toEqual(['by size', 768, 'disabled', 'area']);
  });

  it('drops the pin when the named widget is not on the active branch', async () => {
    useWorkflowStore.setState({ workflow: workflowWith(['by factor', 2, 'nearest']) });
    usePinnedWidgetStore.setState({ pinnedWidget: pin('width', 'resize_type.width'), pinOverlayOpen: true });
    await act(async () => root.render(<PinnedWidgetOverlayModal />));

    expect(usePinnedWidgetStore.getState().pinnedWidget).toBeNull();
    expect(container.querySelector('.stub-pinned-control')).toBeNull();
  });

  it('drops the pin when the active branch has no child inputs and another widget took the slot', async () => {
    useWorkflowStore.setState({ workflow: workflowWith(['none', 'area']) });
    usePinnedWidgetStore.setState({ pinnedWidget: pin('width', 'resize_type.width'), pinOverlayOpen: true });
    await act(async () => root.render(<PinnedWidgetOverlayModal />));

    expect(usePinnedWidgetStore.getState().pinnedWidget).toBeNull();
    expect(container.querySelector('.stub-pinned-control')).toBeNull();
  });

  it('keeps a pin on a synthesized control whose label differs from its input name', async () => {
    useWorkflowStore.setState({ workflow: workflowWith(['none', 'area']) });
    usePinnedWidgetStore.setState({
      pinnedWidget: { ...pin('Control mode', 'control_after_generate'), widgetIndex: 1 },
      pinOverlayOpen: true,
    });
    await act(async () => root.render(<PinnedWidgetOverlayModal />));

    expect(usePinnedWidgetStore.getState().pinnedWidget?.widgetIndex).toBe(1);
    expect(container.querySelector('.stub-pinned-control')).not.toBeNull();
  });
});
