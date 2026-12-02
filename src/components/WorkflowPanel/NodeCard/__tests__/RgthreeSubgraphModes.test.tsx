import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { setRgthreeModes } from '@/utils/rgthreeModes';
import { FastGroupsBypasserControls } from '../FastGroupsBypasserControls';
import { RgthreeNodeTogglerControls } from '../RgthreeNodeTogglerControls';

// rgthree sets every mode through changeModeOfNodes, which walks into a
// subgraph node's definition: a subgraph switched off on desktop is saved with
// its inner nodes off too, and switching it back on has to bring them back.
const SG = 'sg-inner';
const OUTER = 'sg-outer';

const node = (id: number, type: string, patch: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id, itemKey: `root/node:${id}`, type, pos: [0, 0], size: [100, 40], flags: {}, order: 0, mode: 0,
  inputs: [], outputs: [], properties: {}, widgets_values: [], ...patch,
});

function build(controller: WorkflowNode, placeholderMode: number, links: WorkflowLink[] = []): Workflow {
  return {
    last_node_id: 3, last_link_id: links.length, links, config: {}, version: 0.4,
    nodes: [controller, node(2, OUTER, { pos: [60, 60], mode: placeholderMode, outputs: [{ name: 'out', type: '*', links: links.map((l) => l[0]) }] })],
    groups: [{ id: 7, title: 'Section', bounding: [50, 50, 300, 200], itemKey: 'root/group:7' }],
    definitions: {
      subgraphs: [
        { id: OUTER, name: 'Outer', inputs: [], outputs: [], groups: [], links: [], nodes: [node(10, 'Source', { mode: placeholderMode }), node(11, SG, { mode: placeholderMode })] },
        { id: SG, name: 'Inner', inputs: [], outputs: [], groups: [], links: [], nodes: [node(20, 'Consumer', { mode: placeholderMode })] },
      ],
    },
  } as unknown as Workflow;
}

const modes = (wf: Workflow) => ({
  placeholder: wf.nodes.find((n) => n.id === 2)!.mode,
  outer: wf.definitions!.subgraphs!.find((sg) => sg.id === OUTER)!.nodes.map((n) => n.mode),
  inner: wf.definitions!.subgraphs!.find((sg) => sg.id === SG)!.nodes.map((n) => n.mode),
});

describe('rgthree mode nodes and subgraph interiors', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const load = (workflow: Workflow) => useWorkflowStore.setState({
    workflow, scopeStack: [{ type: 'root' }], nodeTypes: {},
    itemKeyByPointer: { 'root/node:1': 'root/node:1', 'root/group:7': 'root/group:7' },
    pointerByHierarchicalKey: { 'root/node:1': 'root/node:1', 'root/group:7': 'root/group:7' },
  });
  const current = () => useWorkflowStore.getState().workflow!;
  const theSwitch = () => container.querySelector<HTMLButtonElement>('button[role="switch"]')!;

  it('a Fast Bypasser row turns a subgraph and everything inside it back on, and off again', async () => {
    const bypasser = node(1, 'Fast Bypasser (rgthree)', { inputs: [{ name: 'in', type: '*', link: 1 }] });
    load(build(bypasser, 4, [[1, 2, 0, 1, 0, '*']]));
    await act(async () => root.render(<RgthreeNodeTogglerControls node={bypasser} disabled={false} />));
    await act(async () => theSwitch().click());
    expect(modes(current())).toEqual({ placeholder: 0, outer: [0, 0], inner: [0] });
    await act(async () => theSwitch().click());
    expect(modes(current())).toEqual({ placeholder: 4, outer: [4, 4], inner: [4] });
  });

  it('a Fast Groups Muter row turns a contained subgraph and everything inside it back on', async () => {
    const muter = node(1, 'Fast Groups Muter (rgthree)', { pos: [900, 900] });
    load(build(muter, 2));
    await act(async () => root.render(
      <FastGroupsBypasserControls node={muter} isBypassed={false} showFastGroupConfig={false} setShowFastGroupConfig={() => {}} />,
    ));
    await act(async () => theSwitch().click());
    expect(modes(current())).toEqual({ placeholder: 0, outer: [0, 0], inner: [0] });
  });

  it('a Repeater passes its mode into a wired subgraph', () => {
    const repeater = node(1, 'Mute / Bypass Repeater (rgthree)', { inputs: [{ name: 'in', type: '*', link: 1 }] });
    const workflow = build(repeater, 0, [[1, 2, 0, 1, 0, '*']]);
    expect(modes(setRgthreeModes(workflow, null, [{ nodeId: 1, mode: 2 }]))).toEqual({ placeholder: 2, outer: [2, 2], inner: [2] });
  });
});
