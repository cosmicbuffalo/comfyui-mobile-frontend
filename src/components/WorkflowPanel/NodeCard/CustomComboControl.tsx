import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { WidgetControl } from '@/components/InputControls/WidgetControl';

export function CustomComboControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const edit = useWorkflowStore(s => s.applyNodeEdit);
  const values = Array.isArray(node.widgets_values) ? node.widgets_values : ['', -1, ''];
  const options = values.slice(2).map(String);
  const choice = String(values[0] ?? '');

  const apply = (nextOptions: string[], selected: string) => {
    // Stock keeps one empty tail and removes it when the penultimate row empties.
    if (nextOptions.at(-1)) nextOptions.push('');
    else if (nextOptions.length > 1 && !nextOptions.at(-2)) nextOptions.pop();
    edit(node.itemKey!, {}, [], {}, [selected, nextOptions.findIndex(o => o === selected), ...nextOptions]);
  };

  const selectIndex = (value: unknown) => {
    const selected = options[Number(value)];
    if (selected) apply([...options], selected);
  };

  const renameOption = (index: number, value: unknown) => {
    const next = [...options];
    next[index] = String(value);
    apply(next, next.includes(choice) ? choice : next.find(Boolean) ?? '');
  };

  return (
    <div className="custom-combo-control space-y-2">
      <WidgetControl
        name="Choice"
        type="COMBO"
        value={choice}
        options={{ options: options.filter(Boolean) }}
        disabled={disabled}
        onChange={value => apply([...options], String(value))}
      />
      <WidgetControl
        name="Index"
        type="INT"
        value={Number(values[1])}
        options={{ min: 0, max: Math.max(0, options.length - 2), step: 1 }}
        disabled={disabled}
        onChange={selectIndex}
      />
      {options.map((option, index) => (
        <WidgetControl
          key={index}
          name={`Option ${index + 1}`}
          type="STRING"
          value={option}
          disabled={disabled}
          onChange={value => renameOption(index, value)}
        />
      ))}
    </div>
  );
}
