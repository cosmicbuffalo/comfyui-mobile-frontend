import { controlNestedSurfaceClassName, controlToggleButtonClassName } from '@/components/InputControls/controlStyles';

interface ModeToggleRow {
  key: string;
  label: string;
  on: boolean;
}

/** On/off rows for a node that switches other nodes or groups between active and bypassed/muted. */
export function ModeToggleRows({ rows, onToggle, disabled }: { rows: ModeToggleRow[]; onToggle: (row: ModeToggleRow) => void; disabled: boolean }) {
  return (
    <div className="mode-toggle-rows space-y-2 pt-2">
      {rows.map((row) => (
        <div key={row.key} className={`mode-toggle-row flex items-center justify-between gap-3 px-3 py-2 ${controlNestedSurfaceClassName} ${row.on ? 'border-cyan-400/60 bg-cyan-500/10' : 'bg-slate-950/45'}`}>
          <span className={`text-sm font-medium truncate ${row.on ? 'text-slate-100' : 'text-slate-400'}`}>{row.label}</span>
          <button
            type="button"
            role="switch"
            aria-checked={row.on}
            aria-label={row.label}
            onClick={() => onToggle(row)}
            disabled={disabled}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center ${controlToggleButtonClassName({ active: row.on, disabled })}`}
          >
            <span className={`inline-block h-5 w-5 transform rounded-full bg-white transition ${row.on ? 'translate-x-5' : 'translate-x-1'}`} />
          </button>
        </div>
      ))}
    </div>
  );
}
