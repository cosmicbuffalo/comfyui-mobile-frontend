import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveComboOption } from '@/utils/workflowInputs/comboValues';

/** Which installed option a saved combo value resolves to; the fixture holds the answers. */
const FIXTURE = path.resolve(__dirname, '../../../tests/fixtures/combo_resolution_cases.json');

interface ResolutionCase { name: string; value: string; options: string[]; expected: string | null }

const { cases } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { cases: ResolutionCase[] };

describe('combo resolution parity fixture', () => {
  it.each(cases.map((entry) => [entry.name, entry] as const))('%s', (_name, entry) => {
    expect(resolveComboOption(entry.value, entry.options) ?? null).toBe(entry.expected);
  });
});
