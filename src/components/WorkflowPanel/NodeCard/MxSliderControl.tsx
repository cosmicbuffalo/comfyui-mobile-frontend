import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { WidgetControl } from '@/components/InputControls/WidgetControl';
import { requireHierarchicalKey } from '@/utils/itemKeys';
import { mxSliderEdit, readMxSlider } from '@/utils/mxSlider';

/** mxSlider's one slider, in place of its hidden Xi / Xf / isfloatX widgets. */
export function MxSliderControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const applyNodeEdit = useWorkflowStore((s) => s.applyNodeEdit);
  const state = readMxSlider(node);
  const itemKey = requireHierarchicalKey(node.itemKey, `node ${node.id}`);
  return (
    <div className="mx-slider pt-2">
      <WidgetControl name={(node as { title?: string }).title || 'X'} type={state.decimals > 0 ? 'FLOAT' : 'INT'} value={state.value}
        options={{ min: state.min, max: state.max, step: state.snap ? state.step : 10 ** -state.decimals }}
        disabled={disabled}
        onChange={(requested) => {
          const edit = mxSliderEdit(node, Number(requested));
          // One undo step: the property the slider draws from and the widgets Python reads.
          applyNodeEdit(itemKey, edit.widgets, [], { value: edit.value });
        }} />
    </div>
  );
}
