import type { NodeTypeDefinition, WorkflowNode } from '@/api/types';
import { NATIVE_NODE_TYPES } from '@/domHost/nativeNodeTypes.generated';
import { getActiveNodeInputDefinitions } from './dynamicComboRebuild';
import { withoutWidgetOrders } from './widgetOrders';
import { GOOGLE_TRANSLATE_BUTTON, GOOGLE_TRANSLATE_TYPES } from './widgetSlots';

/**
 * A new node of a type the app draws itself, saved as desktop's pack saves
 * one (the extension host builds the others). The app reads these in that
 * order too (see widgetSlots.ts).
 *
 * - Google Translate: the "Manual Trasnlate" button splices into slot 3.
 * - LoRA Manager's autocomplete nodes: a hidden metadata widget ahead of each
 *   autocomplete text widget (holding `{ version: 1, textWidgetName }`), an
 *   empty text and an empty LoRA list, and the widget names saved as
 *   `__lm_widget_ids`, which is how the app finds each value.
 */
export function nativeNewNode(type: string, typeDef: NodeTypeDefinition, schemaValues: unknown[]): { widgets_values: unknown[]; properties: Record<string, unknown> } {
  if (GOOGLE_TRANSLATE_TYPES.includes(type)) {
    return { widgets_values: [...schemaValues.slice(0, 3), GOOGLE_TRANSLATE_BUTTON, ...schemaValues.slice(3)], properties: {} };
  }
  if (!NATIVE_NODE_TYPES.has(type)) return { widgets_values: schemaValues, properties: {} };
  const draft = { id: -1, type, inputs: [], outputs: [], widgets_values: schemaValues } as unknown as WorkflowNode;
  const inputs = withoutWidgetOrders(() => getActiveNodeInputDefinitions(typeDef, draft, null))
    .filter((d) => d.widgetIndex !== null)
    .sort((a, b) => (a.widgetIndex as number) - (b.widgetIndex as number));
  const autocomplete = (name: string) => {
    const spec = typeDef.input?.required?.[name] ?? typeDef.input?.optional?.[name];
    return typeof spec?.[0] === 'string' && spec[0].toUpperCase().startsWith('AUTOCOMPLETE_TEXT_');
  };
  if (!inputs.some((d) => autocomplete(d.qualifiedName))) return { widgets_values: schemaValues, properties: {} };
  const ids: string[] = [];
  const values: unknown[] = [];
  for (const input of inputs) {
    const isText = autocomplete(input.qualifiedName);
    if (isText) { ids.push(`__lm_autocomplete_meta_${input.qualifiedName}`); values.push({ version: 1, textWidgetName: input.qualifiedName }); }
    ids.push(input.qualifiedName);
    const value = schemaValues[input.widgetIndex as number] ?? null;
    values.push(value !== null ? value : isText ? '' : input.inputDef[0] === 'LORAS' ? [] : null);
  }
  return { widgets_values: values, properties: { __lm_widget_ids: ids } };
}
