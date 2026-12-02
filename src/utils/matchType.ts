import type { NodeInputEntry } from '@/api/types';

export function matchTypeTemplate(input: NodeInputEntry): { id: string; type: string } | null {
  if (input[0] !== 'COMFY_MATCHTYPE_V3') return null;
  const template = input[1]?.template as { template_id?: string; allowed_types?: string } | undefined;
  return typeof template?.template_id === 'string' && typeof template.allowed_types === 'string'
    ? { id: template.template_id, type: template.allowed_types } : { id: '', type: '*' };
}

export function initialSocketType(input: NodeInputEntry): string {
  return matchTypeTemplate(input)?.type ?? String(input[0]);
}

// Stock litegraph utils/type.ts: wildcard-neutral intersection, in source order.
export function commonMatchType(types: string[]): string | undefined {
  const concrete = types.filter(type => type !== '*').map(type => type.split(','));
  if (!concrete.length) return '*';
  return [...new Set(concrete.flat())].filter(type => concrete.every(list => list.includes(type))).join(',') || undefined;
}

type InputsSpec = { required?: Record<string, unknown>; optional?: Record<string, unknown> };
const isRecordValue = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const splitTypes = (type: unknown) => typeof type === 'string' ? type.split(',').map(part => part.trim()).filter(Boolean) : [];

// Stock inputSpecTree.ts: the input groups a dynamic control wraps.
function nestedInputGroups(type: unknown, options: Record<string, unknown>): InputsSpec[] {
  if (type === 'COMFY_DYNAMICGROUP_V3') return isRecordValue(options.template) ? [options.template] : [];
  if (type === 'COMFY_AUTOGROW_V3') {
    const input = isRecordValue(options.template) ? options.template.input : undefined;
    return isRecordValue(input) ? [input] : [];
  }
  if (type === 'COMFY_DYNAMICCOMBO_V3') {
    return (Array.isArray(options.options) ? options.options : [])
      .map(option => isRecordValue(option) ? option.inputs : undefined)
      .filter(isRecordValue);
  }
  return [];
}

function collectTemplates(inputs: InputsSpec, out: Map<string, string[]>, depth = 0): void {
  if (depth > 16) return;
  for (const group of [inputs.required, inputs.optional]) {
    for (const spec of Object.values(group ?? {})) {
      if (!Array.isArray(spec)) continue;
      const options = isRecordValue(spec[1]) ? spec[1] : {};
      const template = isRecordValue(options.template) ? options.template : undefined;
      if (spec[0] === 'COMFY_MATCHTYPE_V3') {
        if (typeof template?.template_id !== 'string' || typeof template.allowed_types !== 'string') continue;
        const seen = out.get(template.template_id) ?? [];
        out.set(template.template_id, [...new Set([...seen, ...splitTypes(template.allowed_types)])]);
        continue;
      }
      for (const nested of nestedInputGroups(spec[0], options)) collectTemplates(nested, out, depth + 1);
    }
  }
}

/**
 * What a MatchType output can produce, for finding its node by type, as a
 * comma list ('' for nothing), or null for an output that is not MatchType.
 * Stock searchableSlotTypes.ts: the allowed types of the inputs in its
 * template group, unioned, nested dynamic controls included.
 */
export function matchTypeOutputSearchTypes(
  def: { input?: InputsSpec; output?: unknown[]; output_matchtypes?: (string | null)[] },
): Array<string | null> {
  const outputs = def.output ?? [];
  if (!outputs.some((type) => type === 'COMFY_MATCHTYPE_V3')) return outputs.map(() => null);
  const templates = new Map<string, string[]>();
  collectTemplates(def.input ?? {}, templates);
  return outputs.map((type, index) => {
    if (type !== 'COMFY_MATCHTYPE_V3') return null;
    const templateId = def.output_matchtypes?.[index];
    return (templateId ? templates.get(templateId) ?? [] : []).join(',');
  });
}
