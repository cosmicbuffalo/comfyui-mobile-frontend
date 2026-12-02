import { forwardRef, useEffect, useRef, type KeyboardEvent } from 'react';
import { ChevronRightIcon, InfoCircleOutlineIcon, UndoIcon } from '@/components/icons';
import { useI18n } from '@/i18n';

export interface LinkDestinationRow {
  nodeId: number;
  title: string;
  /** The slot this connection reaches on that node, when there is exactly one. */
  slotLabel: string | null;
  /** Reached through a bypassed node rather than directly. */
  bypassed: boolean;
  /** The connection the last jump left from: listed first, as the way back. */
  isOrigin: boolean;
}

interface LinkDestinationsPopoverProps {
  slotLabel: string;
  typeClass: string;
  direction: 'input' | 'output';
  rows: LinkDestinationRow[];
  showRewireHint: boolean;
  onSelect: (nodeId: number) => void;
}

/**
 * Where a connection goes, as one popover whether it has one destination or
 * many: tapping a bubble never jumps on its own, so a stray tap costs nothing
 * and a one-link bubble behaves like every other. Each row is the jump button.
 */
export const LinkDestinationsPopover = forwardRef<HTMLDivElement, LinkDestinationsPopoverProps>(
  function LinkDestinationsPopover(
    { slotLabel, typeClass, direction, rows, showRewireHint, onSelect },
    ref,
  ) {
    const { t } = useI18n();
    const listRef = useRef<HTMLDivElement | null>(null);
    const menuItems = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    // Opening puts focus on the first row, so the keys work straight away.
    useEffect(() => {
      menuItems()[0]?.focus({ preventScroll: true });
    }, []);
    // Arrow keys, Home and End move between the rows, as in any menu.
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      const items = menuItems();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      let next: number | null = null;
      if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length;
      else if (event.key === 'ArrowUp') next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      if (next === null) return;
      event.preventDefault();
      items[next].focus();
    };
    // The way back leads, wherever it is reached from; the rest split into
    // direct and bypassed destinations.
    const origin = rows.find((row) => row.isOrigin) ?? null;
    const direct = rows.filter((row) => !row.bypassed && row !== origin);
    const bypassed = rows.filter((row) => row.bypassed && row !== origin);
    const renderRow = (row: LinkDestinationRow) => (
      <button
        key={`${row.bypassed ? 'bypassed' : 'direct'}-${row.nodeId}`}
        type="button"
        role="menuitem"
        tabIndex={-1}
        data-link-destination={row.nodeId}
        data-link-origin={row.isOrigin ? 'true' : undefined}
        onClick={(event) => {
          event.stopPropagation();
          onSelect(row.nodeId);
        }}
        className={`link-destination-row flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left hover:bg-white/5 ${
          row.isOrigin ? 'border-l-2 border-cyan-400 bg-cyan-500/10' : ''
        }`}
      >
        <span className="min-w-0 flex-1">
          {row.isOrigin && (
            <span className="flex items-center gap-1 text-xs font-semibold text-cyan-300">
              <UndoIcon className="h-3.5 w-3.5" />
              {t('Back to where you came from')}
              {row.bypassed && <span className="font-normal text-slate-400">{t('(via bypassed)')}</span>}
            </span>
          )}
          <span className="block truncate text-sm font-semibold text-slate-100">
            {row.title} <span className="font-normal text-slate-500">#{row.nodeId}</span>
          </span>
          {row.slotLabel && (
            <span className="block truncate text-xs text-slate-400">
              {direction === 'input' ? '←' : '→'} {row.slotLabel}
            </span>
          )}
        </span>
        <ChevronRightIcon className="h-4 w-4 shrink-0 text-slate-500" />
      </button>
    );

    return (
      <div
        ref={ref}
        role="menu"
        aria-label={t('Connections from {label}', { label: slotLabel })}
        onKeyDown={onKeyDown}
        className="link-destinations-popover w-72 max-w-[calc(100vw-16px)] overflow-hidden rounded-xl border border-white/10 bg-slate-900 shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${typeClass}`} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-100">{slotLabel}</span>
          <span className="shrink-0 text-xs text-slate-400">
            {rows.length === 1 ? t('1 link') : t('{count} links', { count: rows.length })}
          </span>
        </div>
        <div ref={listRef} className="max-h-[50vh] divide-y divide-white/10 overflow-y-auto">
          {origin && renderRow(origin)}
          {direct.map(renderRow)}
          {bypassed.length > 0 && (
            <div className="px-3 py-1 text-center text-[10px] text-slate-400">{t('(via bypassed)')}</div>
          )}
          {bypassed.map(renderRow)}
        </div>
        {showRewireHint && (
          <div className="flex items-center gap-1.5 border-t border-white/10 px-3 py-2 text-xs text-slate-400">
            <InfoCircleOutlineIcon className="h-3.5 w-3.5" />
            {t('Hold the bubble to rewire')}
          </div>
        )}
      </div>
    );
  },
);
