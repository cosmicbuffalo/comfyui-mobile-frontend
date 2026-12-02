import { useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs';
import { controlInlineButtonClassName as button } from '@/components/InputControls/controlStyles';
import { CloseButton } from '@/components/buttons/CloseButton';
import { Z_LAYERS } from '@/components/zLayers';
import { useModalKeyboard } from '@/hooks/useModalKeyboard';
import { useIsDesktopViewport } from '@/hooks/useIsDesktop';
import { useI18n } from '@/i18n';
import { parseLocationPointer } from '@/utils/mobileLayout';

/**
 * Desktop adds a "pick" button beside the normal `picks` textbox (it does not
 * replace it: typing a raw index list directly still works, same as here).
 * The button opens a gallery of thumbnails backed by
 * `impact.impact_server.segs_picker_map`, which is populated as a side
 * effect of this node's own last run (`SEGSPicker.doit`) and keyed by its
 * prompt "unique_id". At root scope that id is always the node's own numeric
 * id, which is what this control uses; inside a subgraph ComfyUI expands it
 * to a different hierarchical string that can't be known without capturing
 * it from a live run, so a SEGS Picker nested in a subgraph isn't supported
 * here: the button is not rendered there, and the always-available `picks`
 * text field stays.
 */
export function ImpactSegsPickerControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const { t } = useI18n();
  const type = useWorkflowStore(s => s.nodeTypes?.[node.type]);
  const apply = useWorkflowStore(s => s.updateNodeWidget);
  const definitions = type ? getActiveNodeInputDefinitions(type, node) : [];
  const picks = definitions.find(d => d.name === 'picks');
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const overlay = useRef<HTMLDivElement>(null);
  const desktop = useIsDesktopViewport();
  useModalKeyboard(open, () => setOpen(false), overlay);
  const blocked = disabled || picks?.connected || picks?.widgetIndex == null;
  const id = String(node.id);

  const openPicker = async () => {
    // Seed selection from the widget's current value, matching desktop's
    // `prev_selected` read when the dialog opens.
    const current = String(picks?.value ?? '').split(',')
      .map(entry => parseInt(entry, 10) - 1)
      .filter(index => Number.isInteger(index) && index >= 0);
    setSelected(new Set(current));
    setCount(null); setFailed(false); setOpen(true);
    try {
      const response = await fetch(`/impact/segs/picker/count?id=${encodeURIComponent(id)}`);
      const parsed = parseInt(await response.text(), 10);
      if (!response.ok || !Number.isFinite(parsed)) throw new Error('No candidates');
      setCount(parsed);
    } catch {
      setFailed(true);
      setCount(0);
    }
  };
  const toggle = (index: number) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(index)) next.delete(index); else next.add(index);
    return next;
  });
  const commit = () => {
    if (node.itemKey && picks?.widgetIndex != null) {
      // Desktop always writes indices in ascending order, not click order.
      const result = Array.from(selected).sort((a, b) => a - b).map(index => index + 1).join(', ');
      apply(node.itemKey, picks.widgetIndex, result, 'picks');
    }
    setOpen(false);
  };

  // The candidates are keyed by the expanded id, so the root node that shares
  // this numeric id would answer instead.
  const nested = node.itemKey != null && parseLocationPointer(node.itemKey)?.subgraphId != null;
  if (nested) return null;

  return <section className="impact-segs-picker-control py-2" aria-label={t('SEGS picker')}>
    <button type="button" className={`impact-segs-picker-open ${button}`} disabled={blocked} onClick={() => void openPicker()}>{t('Pick segments')}</button>
    {open && createPortal(<Backdrop desktop={desktop} onClose={() => setOpen(false)}><div ref={overlay} role="dialog" aria-modal="true" aria-label={t('Pick segments')} data-swipe-nav-ignore="true"
      // Desktop: a centred window, like Settings, rather than a whole page.
      className={desktop
        ? 'flex max-h-full w-[min(880px,92vw)] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0a101d] shadow-2xl'
        : 'fixed inset-0 flex flex-col bg-slate-950'}
      style={desktop ? undefined : { zIndex: Z_LAYERS.fullscreenPanel }}>
      <div className="flex min-h-[52px] shrink-0 items-center justify-between border-b border-white/10 bg-slate-900/95 px-3 py-1.5">
        <span className="truncate pr-2 font-semibold text-slate-200">{t('Pick segments')}</span>
        <CloseButton onClick={() => setOpen(false)} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <p className="text-xs text-slate-400">{t('Tap a thumbnail to toggle it.')}</p>
        {failed && <p role="alert">{t('Run the workflow once first so this node has candidate segments to show.')}</p>}
        {count === null && !failed && <p role="status">{t('Loading…')}</p>}
        {count !== null && count === 0 && !failed && <p>{t('No candidate segments. Run the workflow first.')}</p>}
        {count !== null && count > 0 && <div className={`grid gap-2 ${desktop ? 'grid-cols-5' : 'grid-cols-3'}`} aria-label={t('Candidate segments')}>
          {Array.from({ length: count }, (_, index) => <button type="button" key={index} aria-pressed={selected.has(index)}
            aria-label={t('Segment {number}', { number: index + 1 })}
            className="impact-segs-picker-thumb relative overflow-hidden rounded-lg border-2 border-white/10 aria-pressed:border-cyan-400"
            onClick={() => toggle(index)}>
            <img src={`/impact/segs/picker/view?id=${encodeURIComponent(id)}&idx=${index}`} alt="" className="block h-full w-full object-cover" />
            <span className="absolute left-1 top-1 rounded bg-black/70 px-1 text-xs text-white">{index + 1}</span>
          </button>)}
        </div>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={failed} onClick={commit}>{t('Done')}</button>
          <button type="button" className={button} onClick={() => setOpen(false)}>{t('Cancel')}</button>
        </div>
      </div>
    </div></Backdrop>, document.body)}
  </section>;
}

function Backdrop({ desktop, onClose, children }: { desktop: boolean; onClose: () => void; children: ReactNode }) {
  if (!desktop) return children;
  return <div className="fixed inset-0 flex items-center justify-center bg-black/55 p-6" style={{ zIndex: Z_LAYERS.fullscreenPanel }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>{children}</div>;
}
