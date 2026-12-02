import { Fragment, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { NumberControl } from '../InputControls/NumberControl';
import { WidgetControl } from '../InputControls/WidgetControl';
import { CheckIcon, ChevronDownIcon, CopyIcon } from '../icons';
import { useI18n } from '@/i18n';

export type SeedAction = {
  key: string;
  label: ReactNode;
  className?: string;
  disabled?: boolean;
  pressed?: boolean;
  ariaLabel?: string;
  mode?: string;
  kind?: 'history' | 'copy';
  chevron?: boolean;
  closeHistory?: boolean;
  run?: () => void;
};
type ActionRow = { unwrapped?: boolean; className?: string; label?: string; actions: Array<SeedAction | ActionRow> };
type SeedField =
  | { kind: 'number'; props: Omit<ComponentProps<typeof NumberControl>, 'value'> }
  | { kind: 'widget'; props: Omit<ComponentProps<typeof WidgetControl>, 'value'> }
  | { kind: 'text'; className: string; inputClassName: string; label: string; disabled: boolean; onChange: (text: string) => void; steps: SeedAction[] };
type SeedHistory = {
  values: Array<string | number>;
  onPick: (value: string | number) => void;
  disabled?: boolean;
  presentation: 'select' | 'list';
  className: string;
  label?: string;
  placeholder?: string;
  itemClassName?: string;
  entryClassName?: string;
  emptyClassName?: string;
  emptyLabel?: string;
  closeOnPick?: boolean;
  summary?: ReactNode;
};
type SeedCopy = {
  write: (value: string) => Promise<boolean>;
  historyClassName?: string;
  statusClassName?: string;
  success?: string;
  failure?: string;
};

/** Shared seed UI. Adapters supply values and actions; no node storage lives here. */
export function SeedControl({ value, field, modeControl, actions = [], history, copy, className, show = true, fallback }: {
  value: unknown;
  field?: SeedField;
  modeControl?: ComponentProps<typeof WidgetControl>;
  actions?: ActionRow[];
  history?: SeedHistory;
  copy?: SeedCopy;
  className?: string;
  show?: boolean;
  fallback?: ReactNode;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const closeHistory = () => { setOpen(false); setStatus(''); };
  const copyValue = async (text: string) => {
    if (!copy) return;
    const success = await copy.write(text);
    if (copy.statusClassName) setStatus((success ? copy.success : copy.failure) ?? '');
    if (!success) return;
    setCopied(text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(null), 900);
  };
  const action = (item: SeedAction) => <button key={item.key} type="button" className={item.className} disabled={item.disabled}
    aria-label={item.ariaLabel} aria-pressed={item.pressed} data-mode={item.mode}
    aria-expanded={item.kind === 'history' ? open : undefined} onClick={() => {
      if (item.kind === 'history') setOpen(!open);
      else if (item.kind === 'copy') void copyValue(String(value));
      else { item.run?.(); if (item.closeHistory) closeHistory(); }
    }}>{item.label}{item.chevron && <ChevronDownIcon className={`w-4 h-4 transition-transform ${open ? 'rotate-180' : ''}`} />}</button>;
  const row = (group: ActionRow, index: number): ReactNode => {
    const buttons = group.actions.map((item, i) => 'actions' in item ? row(item, i) : action(item));
    return group.unwrapped ? <Fragment key={index}>{buttons}</Fragment> : <div key={index} className={group.className} role={group.label ? 'group' : undefined} aria-label={group.label}>{buttons}</div>;
  };
  const pick = (seed: string | number) => { history?.onPick(seed); if (history?.closeOnPick) closeHistory(); };
  const contents = <>
    {field?.kind === 'number' && <NumberControl {...field.props} value={Number(value)} />}
    {field?.kind === 'widget' && <WidgetControl {...field.props} value={value} />}
    {field?.kind === 'text' && <div className={field.className}>
      <input className={field.inputClassName} type="text" inputMode="numeric" value={draft ?? String(value)}
        onChange={event => setDraft(event.target.value)} onBlur={() => {
          if (draft !== null && draft !== String(value)) field.onChange(draft);
          setDraft(null);
        }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
        data-swipe-nav-ignore="true" disabled={field.disabled} aria-label={field.label} />
      {field.steps.map(action)}
    </div>}
    {modeControl && <WidgetControl {...modeControl} />}
    {actions.map(row)}
    {history?.summary}
    {history?.presentation === 'select' && <select aria-label={history.label} className={history.className} value="" disabled={history.disabled}
      onChange={event => { if (event.target.value) pick(event.target.value); event.target.value = ''; }}>
      <option value="">{history.placeholder}</option>
      {history.values.map((seed, index) => <option key={index} value={String(seed)}>{String(seed)}</option>)}
    </select>}
    {history?.presentation === 'list' && open && (history.entryClassName ? <ul className={history.className}>
      {history.values.length === 0 && <li className={history.emptyClassName}>{history.emptyLabel}</li>}
      {history.values.map(seed => <li key={seed} className={history.entryClassName}>
        <button type="button" className={history.itemClassName} disabled={history.disabled} onClick={() => pick(seed)}>{seed}</button>
        {copy?.historyClassName && <button type="button" className={copy.historyClassName} onClick={() => void copyValue(String(seed))} aria-label={copied === String(seed) ? t('Copied') : t('Copy')}>
          {copied === String(seed) ? <CheckIcon className="w-4 h-4" /> : <CopyIcon className="w-4 h-4" />}
        </button>}
      </li>)}
    </ul> : <div className={history.className} role="group" aria-label={history.label}>
      {history.values.map(seed => <button key={seed} type="button" className={history.itemClassName} disabled={history.disabled} aria-pressed={value === seed} onClick={() => pick(seed)}>{seed}</button>)}
    </div>)}
    {copy?.statusClassName && <p role="status" className={copy.statusClassName}>{status}</p>}
  </>;
  if (!show) return fallback ?? null;
  return className ? <div className={className}>{contents}</div> : contents;
}
