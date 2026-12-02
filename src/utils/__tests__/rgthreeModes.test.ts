import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import { followRgthreeModeChanges, planFastGroupToggle, rgthreeLinkedInputNodes, rgthreeToggleModeOff, setRgthreeModes } from '../rgthreeModes';

function node(id: number, type: string, opts: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, type, pos: [0, 0], size: [100, 60], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: [], ...opts };
}

// Wire `from` output 0 into `to` input `slot`, keeping both sides in sync.
function wire(nodes: WorkflowNode[], links: WorkflowLink[], fromId: number, toId: number, slot: number) {
  const id = links.length + 1;
  links.push([id, fromId, 0, toId, slot, '*']);
  const from = nodes.find((n) => n.id === fromId)!;
  if (!from.outputs[0]) from.outputs[0] = { name: 'out', type: '*', links: [] };
  from.outputs[0].links!.push(id);
  const to = nodes.find((n) => n.id === toId)!;
  to.inputs[slot] = { name: `in${slot}`, type: '*', link: id };
}

function workflowOf(nodes: WorkflowNode[], links: WorkflowLink[], groups: Workflow['groups'] = []): Workflow {
  return { last_node_id: 99, last_link_id: links.length, nodes, links, groups, config: {}, version: 0.4 } as Workflow;
}

const modes = (wf: Workflow) => Object.fromEntries(wf.nodes.map((n) => [n.id, n.mode]));

describe('rgthreeLinkedInputNodes', () => {
  it('walks through Reroutes and Node Collectors in slot order and drops them', () => {
    const nodes = [node(1, 'KSampler'), node(2, 'VAEDecode'), node(3, 'Reroute'), node(4, 'Node Collector (rgthree)'), node(5, 'SaveImage'), node(9, 'Fast Bypasser (rgthree)')];
    const links: WorkflowLink[] = [];
    wire(nodes, links, 1, 3, 0);
    wire(nodes, links, 3, 4, 0);
    wire(nodes, links, 2, 4, 1);
    wire(nodes, links, 4, 9, 0);
    wire(nodes, links, 5, 9, 1);
    const workflow = workflowOf(nodes, links);
    expect(rgthreeLinkedInputNodes(workflow, null, nodes[5]).map((n) => n.id)).toEqual([1, 2, 5]);
  });
});

describe('Repeater and Relay reactions', () => {
  it('repeats a Repeater mode change onto its wired nodes but not a Relay', () => {
    const nodes = [node(1, 'KSampler'), node(2, 'VAEDecode'), node(3, 'Mute / Bypass Relay (rgthree)'), node(4, 'Mute / Bypass Repeater (rgthree)')];
    const links: WorkflowLink[] = [];
    wire(nodes, links, 1, 4, 0);
    wire(nodes, links, 2, 4, 1);
    const previous = workflowOf(nodes, links);
    const next = { ...previous, nodes: previous.nodes.map((n) => (n.id === 4 ? { ...n, mode: 4 } : n)) };
    expect(modes(followRgthreeModeChanges(previous, next))).toEqual({ 1: 4, 2: 4, 3: 0, 4: 4 });
  });

  it('repeats onto the nodes of its group when nothing is wired in', () => {
    const nodes = [
      node(1, 'KSampler', { pos: [10, 40] }),
      node(2, 'Mute / Bypass Repeater (rgthree)', { pos: [150, 40] }),
      node(3, 'SaveImage', { pos: [900, 900] }),
    ];
    const workflow = workflowOf(nodes, [], [{ id: 7, title: 'Hires', bounding: [0, 0, 400, 300], color: '#fff' }] as Workflow['groups']);
    expect(modes(setRgthreeModes(workflow, null, [{ nodeId: 2, mode: 2 }]))).toEqual({ 1: 2, 2: 2, 3: 0 });
  });

  it('settles a Relay: all inputs muted mutes its Repeater, which mutes its own inputs', () => {
    const nodes = [
      node(1, 'LoraLoader'), node(2, 'LoraLoader'),
      node(3, 'Mute / Bypass Relay (rgthree)', { properties: { on_muted_inputs: 'MUTE', on_bypassed_inputs: 'BYPASS', on_any_active_inputs: 'ACTIVE' } }),
      node(4, 'Mute / Bypass Repeater (rgthree)'), node(5, 'UpscaleModelLoader'),
    ];
    const links: WorkflowLink[] = [];
    wire(nodes, links, 1, 3, 0);
    wire(nodes, links, 2, 3, 1);
    wire(nodes, links, 3, 4, 0);
    wire(nodes, links, 5, 4, 1);
    const workflow = workflowOf(nodes, links);
    const oneMuted = setRgthreeModes(workflow, null, [{ nodeId: 1, mode: 2 }]);
    expect(modes(oneMuted)).toEqual({ 1: 2, 2: 0, 3: 0, 4: 0, 5: 0 });
    const bothMuted = setRgthreeModes(oneMuted, null, [{ nodeId: 2, mode: 2 }]);
    expect(modes(bothMuted)).toEqual({ 1: 2, 2: 2, 3: 0, 4: 2, 5: 2 });
  });

  it('leaves a workflow without rgthree mode nodes untouched', () => {
    const previous = workflowOf([node(1, 'KSampler')], []);
    const next = { ...previous, nodes: [{ ...previous.nodes[0], mode: 4 }] };
    expect(followRgthreeModeChanges(previous, next)).toBe(next);
  });
});

const rows = (...engaged: boolean[]) =>
  engaged.map((isEngaged, index) => ({ itemKey: `group-${index}`, isEngaged }));

describe('rgthreeToggleModeOff', () => {
  it('mutes for the Muter and bypasses for the Bypasser', () => {
    expect(rgthreeToggleModeOff('Fast Groups Muter (rgthree)')).toBe(2);
    expect(rgthreeToggleModeOff('Fast Groups Bypasser (rgthree)')).toBe(4);
  });
});

describe('planFastGroupToggle', () => {
  it('flips only the pressed row by default', () => {
    const list = rows(true, false);
    expect(planFastGroupToggle(list, list[1], 'default', 2)).toEqual([
      { itemKey: 'group-1', mode: 0 },
    ]);
    expect(planFastGroupToggle(list, list[0], 'default', 2)).toEqual([
      { itemKey: 'group-0', mode: 2 },
    ]);
  });

  it('turns every other row off when one turns on under "max one"', () => {
    const list = rows(true, false, true);
    expect(planFastGroupToggle(list, list[1], 'max one', 4)).toEqual([
      { itemKey: 'group-0', mode: 4 },
      { itemKey: 'group-2', mode: 4 },
      { itemKey: 'group-1', mode: 0 },
    ]);
  });

  it('keeps the last row that is on on under "always one"', () => {
    const lastOn = rows(true, false);
    expect(planFastGroupToggle(lastOn, lastOn[0], 'always one', 2)).toEqual([
      { itemKey: 'group-0', mode: 0 },
    ]);
    const bothOn = rows(true, true);
    expect(planFastGroupToggle(bothOn, bothOn[0], 'always one', 2)).toEqual([
      { itemKey: 'group-0', mode: 2 },
    ]);
  });
});
