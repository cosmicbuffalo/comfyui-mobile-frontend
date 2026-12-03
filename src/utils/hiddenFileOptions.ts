type InputSpecs = Record<string, readonly unknown[]>;

function withoutHidden(spec: readonly unknown[]): readonly unknown[] {
  const config = spec[1];
  if (typeof config !== 'object' || config === null) return spec;
  const { mobile_hidden_options: hidden, options } = config as Record<string, unknown>;
  if (!Array.isArray(hidden)) return spec;
  const visible = (list: unknown[]) => list.filter((option) => !hidden.includes(option));
  if (Array.isArray(spec[0])) return [visible(spec[0]), config, ...spec.slice(2)];
  if (Array.isArray(options)) return [spec[0], { ...config, options: visible(options) }, ...spec.slice(2)];
  return spec;
}

/**
 * The node definition with each dropdown missing the options the server named
 * as hidden files (`mobile_hidden_options`), which is the list the stock
 * frontend is given while Show hidden is off.
 */
export function withoutHiddenFileOptions<T extends { input?: { required?: object; optional?: object } }>(typeDef: T): T {
  const input = typeDef.input;
  if (!input) return typeDef;
  const section = (specs: object | undefined) => specs && Object.fromEntries(
    Object.entries(specs as InputSpecs).map(([name, spec]) => [name, Array.isArray(spec) ? withoutHidden(spec) : spec]),
  );
  return { ...typeDef, input: { ...input, required: section(input.required), optional: section(input.optional) } };
}
