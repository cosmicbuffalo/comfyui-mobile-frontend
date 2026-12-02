import { useEffect, useRef, useState } from 'react';
import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { getInputWidgetDefinitions, getWidgetDefinitions } from '@/utils/widgetDefinitions';
import { resolveNodeByHierarchicalKey, resolveScopeForHierarchicalKey } from '@/utils/canonicalWorkflowOps';
import { useI18n } from '@/i18n';

/** The pack translates on the local server and replaces only its text widget. */
export function GoogleTranslateControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const { t } = useI18n();
  const nodeTypes = useWorkflowStore(s => s.nodeTypes);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [node.itemKey]);
  const widgets = [...getWidgetDefinitions(nodeTypes, node), ...getInputWidgetDefinitions(nodeTypes, node)];
  const field = (name: string) => widgets.find(w => w.name === name);
  const enabled = !disabled && Boolean(node.itemKey) && field('manual_translate')?.value === true
    && ['text', 'from_translate', 'to_translate', 'manual_translate'].every(name => field(name) && !field(name)?.connected)
    && !(node.inputs ?? []).some(input => ['text', 'from_translate', 'to_translate', 'manual_translate'].includes(input.name) && input.link != null);

  const translate = async () => {
    if (!enabled || pending) return;
    const workflow = useWorkflowStore.getState().workflow;
    if (!workflow) return;
    const snapshot = JSON.stringify(node.widgets_values);
    const controller = new AbortController(); request.current = controller;
    setPending(true); setError('');
    try {
      const response = await fetch('/alekpet/translate_manual', {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({ prompt: field('text')?.value, srcTrans: field('from_translate')?.value, toTrans: field('to_translate')?.value }),
      });
      if (!response.ok) throw new Error('Translation failed');
      const result = await response.json();
      if (typeof result.translate_prompt !== 'string') throw new Error('Translation failed');
      const current = useWorkflowStore.getState().workflow;
      if (!current || current.id !== workflow.id || controller.signal.aborted) return;
      const latest = resolveNodeByHierarchicalKey(resolveScopeForHierarchicalKey(current, node.itemKey!).nodes, node.itemKey!);
      // A late answer must not erase typing or an edit made in another workflow.
      if (!latest || latest.type !== node.type || JSON.stringify(latest.widgets_values) !== snapshot) return;
      useWorkflowStore.getState().applyNodeEdit(node.itemKey!, { [field('text')!.widgetIndex]: result.translate_prompt });
    } catch {
      if (!controller.signal.aborted) setError(t('Translation failed. Try again.'));
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  };
  return <div className="google-translate-control mb-3">
    <button type="button" className="min-h-11 w-full rounded-lg border border-cyan-500/30 bg-slate-900 px-3 text-sm text-cyan-300 disabled:opacity-40"
      disabled={!enabled || pending} onClick={translate}>{pending ? t('Translating…') : t('Manual translate')}</button>
    {!enabled && <p className="mt-1 text-xs text-slate-400">{t('Enable manual_translate and disconnect translation inputs to translate in place.')}</p>}
    {error && <p role="alert" className="mt-1 text-xs text-amber-400">{error}</p>}
  </div>;
}
