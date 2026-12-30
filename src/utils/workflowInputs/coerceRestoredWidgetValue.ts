import { upperTypeName } from './typeName';

/**
 * Stock's lib/litegraph/src/utils/restoredWidgetValue.ts (1.61.21), keyed by
 * schema type: an INT or FLOAT is its number, slider, knob, gradientslider or
 * integer colour widget, and a BOOLEAN its toggle.
 */
function coerceNumericString(value: string): number | string {
  if (!/^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*$/i.test(value)) return value;
  const parsed = Number(value);
  const representable = Number.isInteger(parsed) ? Number.isSafeInteger(parsed) : Number.isFinite(parsed);
  return representable ? parsed : value;
}

function coerceBooleanString(value: string): boolean | string {
  switch (value.trim().toLowerCase()) {
    case 'true': return true;
    case 'false': return false;
    default: return value;
  }
}

export function coerceRestoredWidgetValue(
  type: unknown,
  options: Record<string, unknown> | undefined,
  value: unknown,
): unknown {
  if (typeof value !== 'string') return value;
  switch (upperTypeName(type)) {
    case 'BOOLEAN': return coerceBooleanString(value);
    case 'INT':
    case 'FLOAT': return coerceNumericString(value);
    case 'COLOR': return options?.format === 'int' ? coerceNumericString(value) : value;
    default: return value;
  }
}
