import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { useParameterSectionFoldsStore } from '@/hooks/useParameterSectionFolds';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { NodeCardParameters } from '../Parameters';

vi.mock('@/components/InputControls/WidgetControl', () => ({
  WidgetControl: ({ name, value, options, onChange, hasError, isPromoted, isPinned, onTogglePin, disabled }: {
    name: string; value: unknown; options?: unknown; onChange: (v: unknown) => void; hasError?: boolean;
    isPromoted?: boolean; isPinned?: boolean; onTogglePin?: () => void; disabled?: boolean;
  }) => (
    <div data-widget-control={name} data-options={JSON.stringify(options)} data-error={hasError || undefined}
      data-promoted={isPromoted || undefined} data-pinned={isPinned || undefined} data-disabled={disabled || undefined}>
      <input aria-label={name} value={String(value)} onChange={(e) => onChange(e.target.value)} />
      {onTogglePin && <button type="button" aria-label={`pin ${name}`} onClick={onTogglePin} />}
    </div>
  ),
}));

const LORAS = ['a.safetensors', 'b.safetensors'];
const widget = (widgetIndex: number, name: string, type: string, value: unknown, options?: unknown) => ({ widgetIndex, name, type, value, options: options as never });
const values = ['On', 'a.safetensors', 0.8, 0.6, 0, 'b.safetensors', 1, 0.5, 'plain'];
const visibleWidgets = [
  widget(0, 'switch_1', 'COMBO', 'On', ['Off', 'On']),
  widget(1, 'lora_name_1', 'COMBO', 'a.safetensors', LORAS),
  widget(2, 'model_weight_1', 'FLOAT', 0.8, { min: -10, max: 10, step: 0.01 }),
  widget(3, 'clip_weight_1', 'FLOAT', 0.6, { min: -10, max: 10, step: 0.01 }),
  widget(4, 'switch_2', 'COMBO', 0, ['Off', 'On']),
  widget(5, 'lora_name_2', 'COMBO', 'b.safetensors', { values: LORAS }),
  widget(7, 'clip_weight_2', 'FLOAT', 0.5, { min: -10, max: 10, step: 0.01 }),
  widget(8, 'note', 'STRING', 'plain'),
];
const visibleInputWidgets = [widget(6, 'model_weight_2', 'FLOAT', 1, { min: -10, max: 10, step: 0.01 })];

const node: WorkflowNode = { id: 5, itemKey: 'root/node:5', type: 'CR LoRA Stack', pos: [0, 0], size: [320, 200], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: values };

describe('CR LoRA Stack controls', () => {
  let container: HTMLDivElement;
  let root: Root;
  const onUpdateNodeWidget = vi.fn();
  const toggleWidgetPin = vi.fn();
  const mount = async (props: { errors?: string[]; pinned?: number[]; bypassed?: boolean; subgraph?: boolean } = {}) => {
    const edited = props.subgraph
      ? { ...node, itemKey: 'sg1/node:5' }
      : node;
    const workflow = {
      last_node_id: 40, last_link_id: 0, nodes: props.subgraph ? [{ ...node, id: 40, itemKey: 'root/node:40', type: 'sg1', properties: { proxyWidgets: [['5', 'lora_name_2']] } }] : [node],
      links: [], groups: [], config: {}, version: 0.4,
      ...(props.subgraph ? { definitions: { subgraphs: [{ id: 'sg1', name: 'sg', nodes: [edited], links: [], groups: [], inputs: [], outputs: [], widgets: [] }] } } : {}),
    } as unknown as Workflow;
    useWorkflowStore.setState({
      workflow, nodeTypes: {},
      scopeStack: props.subgraph ? [{ type: 'root' }, { type: 'subgraph', id: 'sg1', placeholderNodeId: 40 }] : [{ type: 'root' }],
    } as never);
    await act(async () => root.render(
      <NodeCardParameters node={edited} isBypassed={props.bypassed ?? false} isKSampler={false} workflowExists nodeTypesExists
        visibleInputWidgets={visibleInputWidgets} visibleWidgets={visibleWidgets} errorInputNames={new Set(props.errors ?? [])}
        onUpdateNodeWidget={onUpdateNodeWidget} onUpdateNodeWidgets={vi.fn()} getWidgetIndexForInput={() => null} findSeedWidgetIndex={() => null}
        setSeedMode={vi.fn()} isWidgetPinned={(index) => (props.pinned ?? []).includes(index)} toggleWidgetPin={toggleWidgetPin}
        showFastGroupConfig={false} setShowFastGroupConfig={vi.fn()} />,
    ));
  };
  const control = (name: string) => container.querySelector<HTMLElement>(`[data-widget-control="${name}"]`)!;
  const options = (name: string) => JSON.parse(control(name).getAttribute('data-options')!);
  const toggles = () => [...container.querySelectorAll<HTMLButtonElement>('[data-lora-row] button[aria-pressed]')];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useParameterSectionFoldsStore.setState({ collapsedItemKeys: [] });
    onUpdateNodeWidget.mockClear();
    toggleWidgetPin.mockClear();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('draws one row per LoRA with the extra widget below it, and the ungrouped widget after', async () => {
    await mount();
    expect(container.querySelectorAll('[data-lora-row]')).toHaveLength(2);
    const rows = [...container.querySelectorAll('[data-lora-row]')];
    expect(rows[0].querySelector('[data-widget-control]')?.getAttribute('data-widget-control')).toBe('lora_name_1');
    expect([...rows[1].querySelectorAll('[data-widget-control]')].map((el) => el.getAttribute('data-widget-control'))).toEqual(['lora_name_2', 'model_weight_2', 'clip_weight_2']);
    expect(control('note').closest('[data-lora-row]')).toBeNull();
    expect(container.querySelector('.parameters-section-content')?.classList).not.toContain('-mt-2');
  });

  it('writes the switch back in the form it holds', async () => {
    await mount();
    expect(toggles().map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    await act(async () => toggles()[0].click());
    expect(onUpdateNodeWidget).toHaveBeenLastCalledWith(0, 'Off', 'switch_1');
    await act(async () => toggles()[1].click());
    expect(onUpdateNodeWidget).toHaveBeenLastCalledWith(4, 1, 'switch_2');
  });

  it('routes edits of every widget to its own index', async () => {
    await mount();
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('input[aria-label="model_weight_2"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '2');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onUpdateNodeWidget).toHaveBeenLastCalledWith(6, 2, 'model_weight_2');
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('input[aria-label="lora_name_1"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'b.safetensors');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onUpdateNodeWidget).toHaveBeenLastCalledWith(1, 'b.safetensors', 'lora_name_1');
  });

  it('strips the safetensors suffix on the LoRA pickers only', async () => {
    await mount();
    expect(options('lora_name_1')).toEqual({ options: LORAS, stripSafetensorsSuffix: true });
    expect(options('lora_name_2')).toEqual({ values: LORAS, stripSafetensorsSuffix: true });
    expect(options('note')).toBeNull();
    expect(options('clip_weight_2')).toEqual({ min: -10, max: 10, step: 0.01 });
  });

  it('gives each widget its error, pin and promotion state', async () => {
    await mount({ errors: ['lora_name_2', 'note'], pinned: [2, 8] });
    expect(control('lora_name_2').getAttribute('data-error')).toBe('true');
    expect(control('note').getAttribute('data-error')).toBe('true');
    expect(control('lora_name_1').getAttribute('data-error')).toBeNull();
    expect(control('model_weight_1').getAttribute('data-pinned')).toBe('true');
    expect(control('note').getAttribute('data-pinned')).toBe('true');
    expect(control('clip_weight_1').getAttribute('data-pinned')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="pin lora_name_1"]')!.click());
    expect(toggleWidgetPin).toHaveBeenLastCalledWith(1, 'lora_name_1', 'COMBO', { options: LORAS, stripSafetensorsSuffix: true }, undefined);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="pin note"]')!.click());
    expect(toggleWidgetPin).toHaveBeenLastCalledWith(8, 'note', 'STRING', undefined, undefined);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="pin model_weight_2"]')!.click());
    expect(toggleWidgetPin).toHaveBeenLastCalledWith(6, 'model_weight_2', 'FLOAT', { min: -10, max: 10, step: 0.01 }, undefined);
  });

  it('saves the edited values into widgets_values', async () => {
    await mount();
    onUpdateNodeWidget.mockImplementation((index: number, value: unknown) => useWorkflowStore.getState().applyNodeEdit('root/node:5', { [index]: value }, []));
    await act(async () => toggles()[0].click());
    await act(async () => toggles()[1].click());
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('input[aria-label="lora_name_2"]')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'a.safetensors');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(useWorkflowStore.getState().workflow!.nodes[0].widgets_values).toEqual(['Off', 'a.safetensors', 0.8, 0.6, 1, 'a.safetensors', 1, 0.5, 'plain']);
  });

  it('marks promoted widgets inside a subgraph', async () => {
    await mount({ subgraph: true });
    expect(control('lora_name_2').getAttribute('data-promoted')).toBe('true');
    expect(control('lora_name_1').getAttribute('data-promoted')).toBeNull();
  });

  it('locks every control while the node is bypassed', async () => {
    await mount({ bypassed: true });
    expect(control('lora_name_1').getAttribute('data-disabled')).toBe('true');
    expect(control('note').getAttribute('data-disabled')).toBe('true');
    expect(toggles().every((button) => button.disabled)).toBe(true);
  });
});
