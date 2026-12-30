import type { NodeTypes, Workflow, WorkflowSubgraphDefinition, WorkflowSubgraphLink } from '@/api/types';
import { normalizeSubgraphPlaceholders } from '@/utils/normalizeSubgraphPlaceholders';
import { reorderInstancePromotedValues } from '@/utils/promotedWidgetForm';
import { getSubgraphBoundaryWidgetSlots, getSubgraphDefinitionsMap } from '@/utils/widgetDefinitions';

/** The boundary inputs that back a widget. */
function widgetInputs(definition: WorkflowSubgraphDefinition, nodeTypes: NodeTypes, definitions: Map<string, WorkflowSubgraphDefinition>) {
  return new Set(getSubgraphBoundaryWidgetSlots(definition, nodeTypes, definitions)
    .map(({ boundarySlot }) => definition.inputs![boundarySlot]));
}

/**
 * Stock's subgraph input order: inputs without a widget before inputs with one,
 * each group keeping its order (sortWidgetlessInputsFirst, run on load, on
 * creation and on relink). Since `previous`, an input that gained its first
 * widget joins the end (sortInputsWhenRelinked). Every instance follows, with
 * its links and values.
 */
export function orderSubgraphInputs(workflow: Workflow, nodeTypes: NodeTypes, previous?: Workflow): Workflow {
  const definitions = getSubgraphDefinitionsMap(workflow);
  const before = previous ? getSubgraphDefinitionsMap(previous) : null;
  let next = workflow;
  let moved = false;

  for (const definition of definitions.values()) {
    const inputs = definition.inputs ?? [];
    const withWidgets = widgetInputs(definition, nodeTypes, definitions);
    const old = before?.get(definition.id);
    const hadWidgets = old ? widgetInputs(old, nodeTypes, before!) : null;
    const gained = new Set(old ? inputs.filter((input) => withWidgets.has(input)
      && !old.inputs?.some((entry) => entry.id === input.id && hadWidgets!.has(entry))) : []);
    const ordered = [
      ...inputs.filter((input) => !withWidgets.has(input)),
      ...inputs.filter((input) => withWidgets.has(input) && !gained.has(input)),
      ...inputs.filter((input) => gained.has(input)),
    ];
    if (ordered.every((input, slot) => input === inputs[slot])) continue;
    moved = true;
    const moveOrigin = (link: WorkflowSubgraphLink) => link.origin_id !== -10
      ? link
      : { ...link, origin_slot: ordered.indexOf(inputs[link.origin_slot]) };

    next = {
      ...next,
      definitions: {
        ...next.definitions,
        subgraphs: next.definitions!.subgraphs!.map((entry) => entry.id !== definition.id ? entry : {
          ...entry,
          inputs: ordered,
          links: (entry.links ?? []).map(moveOrigin),
          ...(entry.floatingLinks ? { floatingLinks: entry.floatingLinks.map(moveOrigin) } : {}),
        }),
      },
    };
    const names = (list: typeof inputs) => list.filter((input) => withWidgets.has(input)).map((input) => String(input.name));
    if (names(inputs).join('\0') !== names(ordered).join('\0')) {
      next = reorderInstancePromotedValues(next, definition.id, {
        oldWidgetNames: names(inputs),
        newWidgetNames: names(ordered),
        newBoundaryNames: ordered.map((input) => String(input.name)),
      });
    }
  }
  // Instances match their slots to the definition's by name, links included.
  return moved ? normalizeSubgraphPlaceholders(next) : workflow;
}
