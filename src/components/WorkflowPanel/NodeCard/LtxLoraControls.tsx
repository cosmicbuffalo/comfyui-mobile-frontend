import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { rowStack } from '@/utils/rowStack';
import { requireHierarchicalKey } from '@/utils/itemKeys';
import { getWidgetDefinitions, getInputWidgetDefinitions } from '@/utils/widgetDefinitions';
import { LoraAddButton, LoraRow } from '@/components/InputControls/LoraRow';
import { WidgetControl } from '@/components/InputControls/WidgetControl';

type Row = { on: boolean; lora: string; str: number; v: number; a: number; t: number };
const freshRow = (): Row => ({ on: true, lora: 'None', str: 1, v: 1, a: 1, t: 1 });
// Desktop presents each numeric field with two decimal places, and serializes
// those displayed values when any row changes.
const round = (value: unknown) => Number.isFinite(Number(value)) ? Number(Number(value).toFixed(2)) : 0;
function parseRows(raw: unknown): Row[] {
  try {
    const data: unknown = JSON.parse(String(raw));
    if (!Array.isArray(data)) return [];
    return data.slice(0, 10).map(entry => {
      const row = { ...freshRow(), ...entry };
      return { on: Boolean(row.on), lora: String(row.lora), str: round(row.str), v: round(row.v), a: round(row.a), t: round(row.t) };
    });
  } catch { return []; }
}

export function LtxLoraControls({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const nodeTypes = useWorkflowStore(s => s.nodeTypes);
  const definitions = [...getWidgetDefinitions(nodeTypes, node), ...getInputWidgetDefinitions(nodeTypes, node)];
  const stack = definitions.find(w => w.name === 'stack_data');
  const mode = definitions.find(w => w.name === 'mode')?.value;
  const rows = parseRows(node.properties?.stack_data || stack?.value || '[]');
  const entry: unknown = nodeTypes?.[node.type]?.input.hidden?.available_loras;
  const fallback = nodeTypes?.[node.type]?.input.required?.lora_name?.[0];
  const list = Array.isArray(entry) ? entry[0] : fallback;
  const choices = [...new Set(['None', ...(Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string') : [])])];
  const locked = disabled || !stack || node.inputs.some(input => input.name === 'stack_data' && input.link != null);
  const commit = (next: Row[]) => {
    if (locked || !stack) return;
    const json = JSON.stringify(next.map(row => ({ ...row, str: round(row.str), v: round(row.v), a: round(row.a), t: round(row.t) })));
    useWorkflowStore.getState().applyNodeEdit(requireHierarchicalKey(node.itemKey, `node ${node.id}`), { [stack.widgetIndex]: json }, [], { stack_data: json });
  };
  const { patch, move, remove, add } = rowStack(rows, commit);
  return <div className="ltx-lora-controls space-y-3 pt-2 [&_button]:min-h-11 [&_button]:min-w-11">
    {rows.map((row, index) => <LoraRow key={index} index={index} disabled={locked}
      enabled={{ value: row.on, onChange: on => patch(index, { on }) }}
      onRemove={() => remove(index)} removeDisabled={!row.on}
      move={{ up: row.on && index ? () => move(index, -1) : undefined, down: row.on && index < rows.length - 1 ? () => move(index, 1) : undefined }}
      lora={{ value: row.lora, options: choices, disabled: !row.on, onChange: lora => patch(index, { lora }) }}
      strength={{ value: row.str, options: { step: 0.01 }, disabled: !row.on, onChange: str => patch(index, { str }) }}>
      {row.lora !== 'None' && !choices.some(choice => choice.replaceAll('\\', '/').toLowerCase() === row.lora.replaceAll('\\', '/').toLowerCase()) && <p role="status" className="text-xs text-amber-400">File missing from environment: {row.lora}</p>}
      {(mode === 'ltx' ? ['v', 'a'] as const : mode === 'minimax' ? ['t'] as const : []).map(field => <WidgetControl key={field}
        name={field === 'v' ? 'Video multiplier' : field === 'a' ? 'Audio multiplier' : 'Text multiplier'} type="FLOAT" value={row[field]}
        options={{ step: 0.01 }} disabled={locked || !row.on} onChange={value => patch(index, { [field]: Number(value) })} />)}
    </LoraRow>)}
    <LoraAddButton disabled={locked || rows.length >= 10} onClick={() => add(freshRow())} />
  </div>;
}
