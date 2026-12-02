import { useState, type ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { ControlLabelRow } from './ControlLabelRow';
import { controlInputBaseClassName, controlInputDarkClassName, controlInputFocusClassName } from './controlStyles';

const HEX = /^#[0-9a-fA-F]{6}$/;

/** utils/colorUtil.ts intToHex: clamp to 0..0xffffff and round. */
function intToHex(value: number): string {
  const normalized = Number.isFinite(value) ? Math.max(0, Math.min(0xffffff, Math.round(value))) : 0;
  return `#${normalized.toString(16).padStart(6, '0')}`;
}

/**
 * A `#rrggbb` colour: core's COLOR widget and widgets like RMBG's COLORCODE,
 * which both draw a native colour picker. With `format="int"` the value is an
 * INT with display "color" (core EmptyImage), held as packed RGB as stock's
 * WidgetColorPicker does (intToHex / hexToInt).
 */
export function ColorControl({ name, displayLabel, value, onChange, disabled, hideLabel, containerClass, isPromoted, labelAccessory, boundaryAnnotation, onBoundaryJump, format = 'hex' }: {
  name: string;
  displayLabel?: string;
  value: unknown;
  onChange: (value: string | number) => void;
  format?: 'hex' | 'int';
  disabled?: boolean;
  hideLabel?: boolean;
  containerClass?: string;
  isPromoted?: boolean;
  labelAccessory?: ReactNode;
  boundaryAnnotation?: string;
  onBoundaryJump?: () => void;
}) {
  const { t } = useI18n();
  const current = format === 'int'
    ? (typeof value === 'number' ? intToHex(value) : '#000000')
    : (typeof value === 'string' ? value : '');
  const emit = (hex: string) => onChange(format === 'int' ? parseInt(hex.slice(1), 16) : hex);
  // The text being typed; null shows the widget's value.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const next = draft?.trim();
    if (next && HEX.test(next) && next.toLowerCase() !== current.toLowerCase()) emit(next);
    setDraft(null);
  };
  return (
    <div className={`color-control ${containerClass ?? ''} ${!hideLabel ? 'pt-2' : ''}`}>
      {!hideLabel && (
        <ControlLabelRow name={name} displayLabel={displayLabel} isPromoted={isPromoted}
          boundaryAnnotation={boundaryAnnotation} onBoundaryJump={onBoundaryJump} labelAccessory={labelAccessory} />
      )}
      <div className="flex items-center gap-2">
        <input type="color" className="color-control-swatch h-10 w-12 shrink-0 cursor-pointer rounded-md border border-white/10 bg-transparent disabled:opacity-60"
          value={HEX.test(current) ? current : '#000000'} disabled={disabled} aria-label={displayLabel ?? name}
          onChange={(event) => emit(event.target.value)} />
        <input type="text" className={`color-control-hex ${controlInputBaseClassName} ${controlInputDarkClassName} ${controlInputFocusClassName} min-w-0 font-mono`}
          value={draft ?? current} disabled={disabled} aria-label={t('{name} hex value', { name: displayLabel ?? name })} spellCheck={false} data-swipe-nav-ignore="true"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
      </div>
    </div>
  );
}
