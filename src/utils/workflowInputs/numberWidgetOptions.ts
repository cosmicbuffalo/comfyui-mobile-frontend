/**
 * The widget options stock's useIntWidget/useFloatWidget build from a schema
 * INT/FLOAT (default settings): bounds default to 0..2048, a FLOAT step to 0.5,
 * and a FLOAT rounds to its step's decimals unless the input sets `round`.
 * Only for schema-built widgets; pack-drawn controls keep their own options.
 */
export function stockNumberWidgetOptions<T extends Record<string, unknown> | undefined>(
  type: unknown,
  options: T,
): T | Record<string, unknown> {
  const upper = String(type).toUpperCase();
  if (upper !== 'INT' && upper !== 'FLOAT') return options;
  const base = { ...(options ?? {}), min: options?.min ?? 0, max: options?.max ?? 2048 };
  if (upper === 'INT') return base;
  const step = typeof options?.step === 'number' ? options.step : 0.5;
  const precision = Math.max(0, -Math.floor(Math.log10(step)));
  const round = precision && !options?.round ? Math.pow(10, -precision) : options?.round;
  return { ...base, step, round, precision };
}

/** useFloatWidget's onFloatValueChange: round to `round`, then clamp. */
export function roundStockFloat(value: number, options: Record<string, unknown> | undefined): number {
  const round = options?.round;
  if (typeof round !== 'number' || !round) return value;
  const precision = typeof options?.precision === 'number'
    ? options.precision
    : Math.max(0, -Math.floor(Math.log10(round)));
  const rounded = Math.round(value / round) * round;
  const min = typeof options?.min === 'number' ? options.min : -Infinity;
  const max = typeof options?.max === 'number' ? options.max : Infinity;
  return Math.min(max, Math.max(min, Number(rounded.toFixed(precision))));
}

/** useIntWidget's onValueChange, on a grid anchored at min % step. */
export function snapStockInt(value: number, step = 1, min = 0): number {
  step ||= 1;
  if (step === 1) return Math.round(value);
  const offset = min % step;
  return Math.round((value - offset) / step) * step + offset;
}
