import type { ReactNode } from 'react';

type FolderBrowserItem = { key: string; label: string; onPick: () => void; disabled?: boolean };

/** Shared browser surface; adapters retain their labels, layout and pick semantics. */
export function FolderBrowserList({ className, label, role, path, pathClassName, status, actions, actionsClassName, items, itemsClassName, itemClassName, after }: {
  className: string;
  label?: string;
  role?: 'group';
  path: string;
  pathClassName: string;
  status?: ReactNode;
  actions: ReactNode;
  actionsClassName?: string;
  items: FolderBrowserItem[];
  itemsClassName?: string;
  itemClassName: string;
  after?: ReactNode;
}) {
  const buttons = items.map(item => <button type="button" key={item.key} className={itemClassName} disabled={item.disabled} onClick={item.onPick}>{item.label}</button>);
  return <div className={className} aria-label={label} role={role}>
    <p className={pathClassName}>{path}</p>
    {status}
    {actionsClassName && <div className={actionsClassName}>{actions}</div>}
    {itemsClassName ? <div className={itemsClassName}>{!actionsClassName && actions}{buttons}{after}</div> : <>{!actionsClassName && actions}{buttons}{after}</>}
  </div>;
}
