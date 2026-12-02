import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { materializePromotedValues } from '@/utils/promotedSeedControls';
import { nodeTypeStripsSeedControl } from '@/utils/seedUtils';
import { buildDefaultWidgetValues, getDefaultWidgetValue } from '@/utils/workflowInputs/defaultInputs';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { defaultValueControlValues, hasSeedControlSlot } from '@/utils/workflowInputs/widgetSlots';

export interface WidgetValueGapContext {
  workflow: Workflow;
  nodeTypes: NodeTypes | null;
}

const HELD_NULL = Symbol('held-null');
// useIntWidget: a declared mode starts the control; anything else is a name.
const CONTROL_MODES = new Set(['fixed', 'increment', 'decrement', 'randomize', 'increment-wrap']);

/**
 * Extend a short `widgets_values` array to `length` with the values its
 * missing slots currently hold, so a write at `length` does not leave a gap.
 *
 * Stock reads every index inside the array as a value, null included, and
 * keeps the widget's own value only for an index past the end. Desktop
 * serializes every widget once any is edited, so the gap it would write is the
 * schema default for an ordinary node and the interior value for a subgraph
 * placeholder. A slot that cannot be resolved stays null.
 */
export function fillWidgetValueGap(
  node: WorkflowNode,
  length: number,
  context?: WidgetValueGapContext,
): WorkflowNode {
  const held = Array.isArray(node.widgets_values)
    ? node.widgets_values
    : node.widgets_values == null ? [] : null;
  if (!held || held.length >= length) return node;
  const gap = (context && resolveGap(node, held, length, context)) ?? [];
  const values = [...held];
  for (let index = held.length; index < length; index += 1) {
    values[index] = gap[index] === undefined ? null : gap[index];
  }
  return { ...node, widgets_values: values };
}

function resolveGap(
  node: WorkflowNode,
  held: unknown[],
  length: number,
  { workflow, nodeTypes }: WidgetValueGapContext,
): unknown[] | null {
  if (!nodeTypes) return null;
  if ((workflow.definitions?.subgraphs ?? []).some((definition) => definition.id === node.type)) {
    // Only the slots past the end are wanted; a null already in the array is
    // the file's own value and must not make the whole lookup fail.
    const probe = { ...node, widgets_values: held.map((value) => (value === null ? HELD_NULL : value)) };
    return materializePromotedValues(workflow, nodeTypes, probe, length);
  }
  const typeDef = nodeTypes[node.type];
  if (!typeDef) return null;
  const stripsControl = nodeTypeStripsSeedControl(node.type);
  const values = [...held];
  const guess = buildDefaultWidgetValues(typeDef, { emitSeedControl: !stripsControl });
  for (let index = held.length; index < length; index += 1) values[index] = guess[index];
  // The default layout is only a first guess: a branch chosen in the held part
  // moves the slots after it, and a control slot is only seen once something
  // occupies it. Re-walk the schema over the filled array until it settles.
  for (let pass = 0; pass < 4; pass += 1) {
    const probe = { ...node, widgets_values: values };
    const definitions = getActiveNodeInputDefinitions(typeDef, probe);
    let changed = false;
    for (let index = held.length; index < length; index += 1) {
      const own = definitions.find((definition) => definition.widgetIndex === index);
      let next: unknown = values[index];
      if (own) {
        next = getDefaultWidgetValue(own.inputDef[0], own.inputDef[1]);
      } else {
        const owner = definitions.find((definition) => definition.widgetIndex === index - 1);
        const [ownerType, ownerOptions] = owner?.inputDef ?? [];
        if (owner && !stripsControl && hasSeedControlSlot(probe, owner.name, ownerType, ownerOptions, index)) {
          const declared = ownerOptions?.control_after_generate;
          next = typeof declared === 'string' && CONTROL_MODES.has(declared) ? declared : 'randomize';
        } else {
          // A FLOAT's or COMBO's value-control widgets.
          for (const candidate of definitions) {
            const offset = index - (candidate.widgetIndex ?? Infinity);
            if (!(offset >= 1 && offset <= 2)) continue;
            const controls = defaultValueControlValues(candidate.inputDef[0], candidate.inputDef[1]);
            if (offset <= controls.length) { next = controls[offset - 1]; break; }
          }
        }
      }
      if (next !== values[index]) {
        values[index] = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return values;
}
