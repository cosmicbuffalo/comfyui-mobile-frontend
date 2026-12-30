import type { NodeTypeDefinition } from '@/api/types';
import type { DynamicComboSubInput } from './comboValues';

export const DYNAMIC_GROUP_V3 = 'COMFY_DYNAMICGROUP_V3';
export const isDynamicGroup = (type: string | unknown[]) => type === DYNAMIC_GROUP_V3;
export type GroupRow = Record<string, unknown>;
export interface DynamicGroupEdit { rows: GroupRow[]; order: number[] }

export function groupLimits(options?: Record<string, unknown>) {
  return { min: Number(options?.min ?? 0), max: Number(options?.max ?? 20) };
}

export function groupRowCount(value: unknown, options?: Record<string, unknown>): number | null {
  const { min } = groupLimits(options);
  const count = Math.max(min, typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : min);
  // Stock's max limits editing. Restoration budgets 256 rows and 4096
  // resources, one header and three resources per field in each row.
  const fields = Object.keys(groupFields(options)).length;
  return count <= 256 && count * (1 + 3 * fields) <= 4096 ? count : null;
}

export function groupFields(options?: Record<string, unknown>) {
  const template = options?.template as NodeTypeDefinition['input'] | undefined;
  return { ...template?.required, ...template?.optional };
}

export function getDynamicGroupSubInputs(options: Record<string, unknown> | undefined, prefix: string, count: number): DynamicComboSubInput[] {
  return Array.from({ length: count }, (_, row) => Object.entries(groupFields(options)).map(([name, inputDef]) => ({
    name, qualifiedName: `${prefix}.${row}.${name}`, inputDef,
  }))).flat();
}

// Kept here for callers that read persisted group rows.
export { readGroupRows } from './dynamicComboRebuild';
