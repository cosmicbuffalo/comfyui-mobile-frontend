/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { buildSchemaWidget } from '../runtime/nodeClasses';

function build(type: string, options: Record<string, unknown>) {
  let seen: any;
  const node = { addWidget: (_t: string, _n: string, _v: unknown, _cb: unknown, opts: any) => (seen = opts) } as any;
  buildSchemaWidget(node, 'n', type, options, undefined, { customWidgets: () => ({}) } as any);
  return seen;
}

describe('schema number widgets in the host', () => {
  it('builds a bare INT like useIntWidget', () => {
    expect(build('INT', {})).toEqual({ min: 0, max: 2048, step: 10, step2: 1, precision: 0, round: undefined });
  });

  it('builds a bare FLOAT like useFloatWidget: step 0.5, shown to its decimals', () => {
    expect(build('FLOAT', {})).toEqual({ min: 0, max: 2048, step: 5, step2: 0.5, precision: 1, round: undefined, float: true });
  });

  it('derives a FLOAT\'s precision from its step, not an input precision, and keeps a declared round', () => {
    expect(build('FLOAT', { step: 0.01, min: -1, max: 1, precision: 5 })).toMatchObject({ min: -1, max: 1, step2: 0.01, precision: 2, round: undefined });
    expect(build('FLOAT', { step: 1 })).toMatchObject({ precision: 0, round: undefined });
    expect(build('FLOAT', { step: 0.1, round: 0.001 })).toMatchObject({ precision: 1, round: 0.001 });
  });
});
