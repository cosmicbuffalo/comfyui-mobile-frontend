// Stock's Comfy.DisableFloatRounding (default true) and
// Comfy.FloatRoundingPrecision (default 0 = from the step).
let floatRounding = { disabled: true, precision: 0 };

/** Takes the user's stored settings; an unset one has stock's default. */
export function applyFloatRoundingSettings(settings: Record<string, unknown>): void {
  floatRounding = {
    disabled: Boolean(settings['Comfy.DisableFloatRounding'] ?? true),
    precision: Number(settings['Comfy.FloatRoundingPrecision']) || 0,
  };
}

/**
 * The widget options stock's useIntWidget/useFloatWidget build from a schema
 * INT/FLOAT: bounds default to 0..2048 and a FLOAT step to 0.5. A FLOAT rounds
 * only by its own `round`, unless the user turned default rounding back on:
 * then one without a `round` (or with a false one) rounds to its precision.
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
  const precision = floatRounding.precision || Math.max(0, -Math.floor(Math.log10(step)));
  const round = !floatRounding.disabled && precision && !options?.round
    ? Math.pow(10, -precision)
    : options?.round;
  return { ...base, step, round, precision };
}

/** useFloatWidget's onFloatValueChange: round to `round` if any, then clamp. */
export function roundStockFloat(value: number, options: Record<string, unknown> | undefined): number {
  const round = options?.round;
  let rounded = value;
  if (typeof round === 'number' && round) {
    const precision = typeof options?.precision === 'number'
      ? options.precision
      : Math.max(0, -Math.floor(Math.log10(round)));
    rounded = Number((Math.round(value / round) * round).toFixed(precision));
  }
  const min = typeof options?.min === 'number' ? options.min : -Infinity;
  const max = typeof options?.max === 'number' ? options.max : Infinity;
  return Math.min(max, Math.max(min, rounded));
}

/** useIntWidget's onValueChange, on a grid anchored at min % step. */
export function snapStockInt(value: number, step = 1, min = 0): number {
  step ||= 1;
  if (step === 1) return Math.round(value);
  const offset = min % step;
  return Math.round((value - offset) / step) * step + offset;
}

/** How many decimals a number is written with. */
function decimalsOf(value: number): number {
  let decimals = 0;
  while (decimals < 100 && Number(value.toFixed(decimals)) !== value) decimals += 1;
  return decimals;
}

/**
 * Stock's FLOAT value after a step (frontend 1.62): on the input's own `round`
 * grid if it has one, else with no more decimals than its step.
 */
export function snapStockFloatStep(value: number, inputOptions: Record<string, unknown> | undefined): number {
  const declared = (name: string) => {
    const option = inputOptions?.[name];
    return typeof option === 'number' && Number.isFinite(option) && option > 0 ? option : undefined;
  };
  const round = declared('round');
  const onGrid = round === undefined ? value : Math.round(value / round) * round;
  return Number(onGrid.toFixed(decimalsOf(round ?? declared('step') ?? 0.5)));
}
