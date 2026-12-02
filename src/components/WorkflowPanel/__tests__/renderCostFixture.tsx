import { act } from 'react';
import { cardRenders } from './countingItemKeys';
import { createRoot, type Root } from 'react-dom/client';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { NodeCard } from '@/components/WorkflowPanel/NodeCard';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { resetCardBodies } from '@/utils/cardBodies';
import { FakeIntersectionObserver } from './fakeIntersectionObserver';

/**
 * Generated workflows for render-cost tests: a catalogue of thousands of node
 * types and a few hundred nodes wired source -> Set relay ... Get relay ->
 * consumer, so edits can be checked against how many cards re-render.
 */

export const CATALOGUE_SIZE = 4000;

const slot = (name: string, type: string) => ({ name, type });

export function makeNodeTypes(): NodeTypes {
  const types: Record<string, unknown> = {};
  for (let i = 0; i < CATALOGUE_SIZE; i += 1) {
    types[`FillerType${i}`] = {
      input: { required: {} }, output: [], output_name: [], name: `FillerType${i}`,
      display_name: `Filler ${i}`, description: '', python_module: 'nodes', category: 'filler',
    };
  }
  types.TestSource = {
    input: { required: { value: ['INT', { default: 0 }] } }, input_order: { required: ['value'] },
    output: ['INT'], output_name: ['value'], name: 'TestSource', display_name: 'Source',
    description: '', python_module: 'nodes', category: 'test',
  };
  types.TestConsumer = {
    input: { required: { amount: ['INT', { forceInput: true }], strength: ['INT', { default: 1 }] } },
    input_order: { required: ['amount', 'strength'] }, output: ['INT'], output_name: ['out'],
    name: 'TestConsumer', display_name: 'Consumer', description: '', python_module: 'nodes', category: 'test',
  };
  return types as unknown as NodeTypes;
}

function node(id: number, type: string, extra: Partial<WorkflowNode>): WorkflowNode {
  return {
    id, type, pos: [0, id * 10], size: [300, 120], flags: {}, order: id, mode: 0,
    inputs: [], outputs: [], properties: {}, widgets_values: [], ...extra,
  } as WorkflowNode;
}

export interface Chain { source: number; set: number; get: number; consumer: number; name: string }

/**
 * `chains` groups of Source -> SetNode, GetNode -> Consumer (4 nodes each),
 * the Get and Set paired by name only, as the relay nodes do.
 */
export function makeWorkflow(chains: number, options: { relays?: boolean; subgraph?: boolean } = {}): { workflow: Workflow; chains: Chain[] } {
  const relays = options.relays !== false;
  const nodes: WorkflowNode[] = [];
  const links: Workflow['links'] = [];
  const list: Chain[] = [];
  let linkId = 1;
  for (let c = 0; c < chains; c += 1) {
    const base = c * 4 + 1;
    const name = `channel${c}`;
    const [source, set, get, consumer] = [base, base + 1, base + 2, base + 3];
    list.push({ source, set, get, consumer, name });
    const toSet = linkId++;
    const toConsumer = linkId++;
    nodes.push(node(source, 'TestSource', {
      outputs: [{ ...slot('value', 'INT'), links: [relays ? toSet : toConsumer] }] as WorkflowNode['outputs'],
      widgets_values: [c],
    }));
    if (relays) {
      nodes.push(
        node(set, 'SetNode', {
          inputs: [{ ...slot('INT', '*'), link: toSet }] as WorkflowNode['inputs'],
          outputs: [{ ...slot('*', '*'), links: [] }] as WorkflowNode['outputs'],
          widgets_values: [name],
        }),
        node(get, 'GetNode', {
          outputs: [{ ...slot('INT', 'INT'), links: [toConsumer] }] as WorkflowNode['outputs'],
          widgets_values: [name],
        }),
      );
      links.push([toSet, source, 0, set, 0, 'INT'], [toConsumer, get, 0, consumer, 0, 'INT']);
    } else {
      links.push([toConsumer, source, 0, consumer, 0, 'INT']);
    }
    nodes.push(node(consumer, 'TestConsumer', {
      inputs: [{ ...slot('amount', 'INT'), link: toConsumer, widget: { name: 'amount' } }, { ...slot('strength', 'INT'), link: null, widget: { name: 'strength' } }] as WorkflowNode['inputs'],
      outputs: [{ ...slot('out', 'INT'), links: [] }] as WorkflowNode['outputs'],
      widgets_values: [0, 1],
    }));
  }
  const workflow = {
    last_node_id: chains * 4, last_link_id: linkId, nodes, links, groups: [], config: {}, version: 0.4,
  } as unknown as Workflow;
  if (options.subgraph) {
    // An unused definition is enough: any subgraph makes cards read the whole graph.
    (workflow as { definitions?: unknown }).definitions = {
      subgraphs: [{ id: '11111111-2222-3333-4444-555555555555', name: 'Group', nodes: [], links: [], inputs: [], outputs: [], widgets: [] }],
    };
  }
  return { workflow, chains: list };
}

export interface Mounted {
  renders: Record<number, number>;
  reset: () => void;
  /** Cards that rendered since the last reset. */
  rendered: () => number[];
  unmount: () => Promise<void>;
}

/** Loads the workflow into the real store and mounts a real NodeCard per node, each under its own Profiler. */
export async function mountCards(
  workflow: Workflow,
  nodeTypes = makeNodeTypes(),
  options: { startsNear?: (element: Element) => boolean } = {},
): Promise<Mounted> {
  window.matchMedia = window.matchMedia ?? (((query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia);
  class Observer { observe() {} unobserve() {} disconnect() {} }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= Observer;
  // Card bodies are built when their card is near the list; by default every card is.
  FakeIntersectionObserver.install(options.startsNear);
  resetCardBodies();
  useWorkflowStore.setState({ workflow: null, nodeTypes, sessions: [], activeSessionId: null, parkedSessions: {}, collapsedItems: {} });
  await useWorkflowStore.getState().loadWorkflow(workflow, 'generated.json');
  const loaded = useWorkflowStore.getState().workflow!;
  const renders = cardRenders();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const onImageClick = () => {};
  const Cards = () => {
    const nodes = useWorkflowStore((s) => s.workflow!.nodes);
    return <>{nodes.map((n) => <NodeCard key={n.id} node={n} isExecuting={false} onImageClick={onImageClick} />)}</>;
  };
  void loaded;
  await act(async () => { root.render(<Cards />); });
  return {
    renders,
    reset: () => { for (const k of Object.keys(renders)) delete renders[Number(k)]; },
    rendered: () => Object.keys(renders).map(Number).sort((a, b) => a - b),
    unmount: async () => { await act(async () => root.unmount()); container.remove(); FakeIntersectionObserver.uninstall(); },
  };
}
