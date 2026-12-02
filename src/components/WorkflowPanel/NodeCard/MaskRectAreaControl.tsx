import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { WidgetControl } from '@/components/InputControls/WidgetControl';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs';
import { useI18n } from '@/i18n';

const WIDGET_NAMES = ['x', 'y', 'width', 'height', 'blur_radius'] as const;
type WidgetName = (typeof WIDGET_NAMES)[number];

/**
 * Desktop's canvas preview is pure chrome (a rectangle redrawn from the same
 * five widgets, skipped here), but its `onNodeCreated` hook does something
 * that matters: it mirrors every edit to `x`/`y`/`width`/`height`/
 * `blur_radius` into `node.properties` under `x`/`y`/`w`/`h`/`blur_radius`.
 * `MaskRectArea.create_mask` on the Python side then PREFERS those
 * properties over the widget values it was actually called with, as a
 * backward-compat fallback. A node a desktop user already positioned once
 * carries matching properties; editing only the widgets here (as generic
 * rendering would) leaves those properties stale, so the server silently
 * re-applies the old rectangle at execution time no matter what the mobile
 * card shows. Keep both in sync on every edit, like desktop does.
 */
const PROPERTY_KEYS: Record<WidgetName, string> = { x: 'x', y: 'y', width: 'w', height: 'h', blur_radius: 'blur_radius' };

export function MaskRectAreaControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const { t } = useI18n();
  const type = useWorkflowStore(s => s.nodeTypes?.[node.type]);
  const apply = useWorkflowStore(s => s.applyNodeEdit);
  const definitions = type ? getActiveNodeInputDefinitions(type, node) : [];
  const widgets = WIDGET_NAMES
    .map(name => definitions.find(d => d.name === name))
    .filter((d): d is NonNullable<typeof d> => d != null && d.widgetIndex != null);
  if (widgets.length === 0) return null;
  const valueOf = (name: WidgetName) => Number(widgets.find(w => w.name === name)?.value ?? 0);
  const box = { x: valueOf('x'), y: valueOf('y'), width: valueOf('width'), height: valueOf('height') };

  const edit = (name: WidgetName, value: number) => {
    if (!node.itemKey) return;
    const target = widgets.find(w => w.name === name);
    if (!target || target.widgetIndex == null) return;
    const properties: Record<string, number> = {};
    for (const widgetName of WIDGET_NAMES) {
      properties[PROPERTY_KEYS[widgetName]] = widgetName === name ? value : valueOf(widgetName);
    }
    apply(node.itemKey, { [target.widgetIndex]: value }, [], properties);
  };

  return <section className="mask-rect-area-control space-y-2 py-2" aria-label={t('Rectangle area')}>
    <svg viewBox="0 0 100 100" aria-hidden="true" className="mask-rect-area-preview block w-full max-w-[200px] rounded-lg border border-white/20 bg-slate-950">
      <rect x={Math.min(100, Math.max(0, box.x))} y={Math.min(100, Math.max(0, box.y))}
        width={Math.max(1, Math.min(100, box.width))} height={Math.max(1, Math.min(100, box.height))}
        fill="#22d3ee" fillOpacity={0.25} stroke="#22d3ee" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
    {widgets.map(widget => <WidgetControl key={widget.name} name={widget.name} type={String(widget.inputDef[0])}
      value={widget.value} disabled={disabled || widget.connected} options={widget.inputDef[1]}
      onChange={value => edit(widget.name as WidgetName, Number(value))} />)}
  </section>;
}
