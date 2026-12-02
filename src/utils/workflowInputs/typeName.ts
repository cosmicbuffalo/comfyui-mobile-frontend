/**
 * An input's type name in upper case, or '' for a combo's option list.
 * `String(options)` would join every option (thousands, for a model list)
 * on each check, on the paths every card render and every edit runs.
 */
export function upperTypeName(typeOrOptions: unknown): string {
  return typeof typeOrOptions === 'string' ? typeOrOptions.toUpperCase() : '';
}
