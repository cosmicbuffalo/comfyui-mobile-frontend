import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useParameterSectionFoldsStore } from '@/hooks/useParameterSectionFolds';
import { NodeCardParameters } from '../Parameters';
import { getActiveNodeInputDefinitions, buildWorkflowPromptInputs } from '@/utils/workflowInputs';

vi.mock('@/components/InputControls/WidgetControl', () => ({
  WidgetControl: ({ name, value, onChange, disabled, type }: { name: string; value: unknown; onChange: (v: unknown) => void; disabled?: boolean; type: string }) =>
    <input aria-label={name} disabled={disabled} value={String(value)} onChange={e => onChange(type === 'INT' || type === 'FLOAT' ? Number(e.target.value) : e.target.value)} />,
}));

export function packNode(type: string, values: unknown[], properties = {}): WorkflowNode {
  return { id: 7, itemKey: 'root/node:7', type, pos: [0, 0], size: [240, 200], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties, widgets_values: values };
}
export function packType(name: string, required: Record<string, unknown>, optional: Record<string, unknown> = {}): NodeTypeDefinition {
  return { name, input: { required, optional }, input_order: { required: Object.keys(required), optional: Object.keys(optional) }, output: [], output_name: [], display_name: name, description: '', python_module: '', category: 'test' } as unknown as NodeTypeDefinition;
}
export async function mountPack(node: WorkflowNode, type: NodeTypeDefinition) {
  useParameterSectionFoldsStore.setState({ collapsedItemKeys: [] });
  useWorkflowStore.setState({ workflow: { last_node_id: 7, last_link_id: 0, nodes: [node], links: [], groups: [], config: {}, version: 0.4 } as Workflow, nodeTypes: { [node.type]: type }, scopeStack: [] });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  let disabled = false;
  const current = () => useWorkflowStore.getState().workflow!.nodes[0];
  function Harness() {
    const workflow = useWorkflowStore(s => s.workflow)!;
    const n = workflow.nodes[0];
    const widgets = getActiveNodeInputDefinitions(type, n).filter(d => d.widgetIndex != null).map(d => ({ ...d, type: String(d.inputDef[0]), options: d.inputDef[1], widgetIndex: d.widgetIndex!, connected: Boolean(d.connected) }));
    return <NodeCardParameters node={n} isBypassed={disabled} isKSampler={false} workflowExists nodeTypesExists
      visibleInputWidgets={[]} visibleWidgets={widgets} errorInputNames={new Set()}
      onUpdateNodeWidget={(index, value) => useWorkflowStore.getState().applyNodeEdit(n.itemKey!, { [index]: value }, [])}
      onUpdateNodeWidgets={values => useWorkflowStore.getState().applyNodeEdit(n.itemKey!, values, [])}
      getWidgetIndexForInput={name => widgets.find(w => w.name === name)?.widgetIndex ?? null} findSeedWidgetIndex={() => null}
      setSeedMode={() => {}} isWidgetPinned={() => false} toggleWidgetPin={() => {}} showFastGroupConfig={false} setShowFastGroupConfig={() => {}} />;
  }
  await act(async () => root.render(<Harness />));
  return {
    host, current,
    async disabled(value: boolean) { disabled = value; await act(async () => root.render(<Harness />)); },
    async close() { await act(async () => root.unmount()); host.remove(); },
    async click(label: string) { await act(async () => {
      // `document`, not `host`: a full-screen editor (e.g. the SEGS picker)
      // portals its dialog onto `document.body`, beside the card.
      const button = [...document.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label);
      if (!button) throw new Error(`Missing button: ${label}`);
      button.click();
    }); },
    async edit(name: string, value: string) { await act(async () => {
      const input = host.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
      if (!input) throw new Error(`Missing input: ${name}`);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }); },
    roundTrip() {
      const workflow = JSON.parse(JSON.stringify(useWorkflowStore.getState().workflow)) as Workflow;
      const saved = workflow.nodes[0];
      return { saved, prompt: buildWorkflowPromptInputs(workflow, { [saved.type]: type }, saved, saved.type, new Set([7]), null) };
    },
  };
}
