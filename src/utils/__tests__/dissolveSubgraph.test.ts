import { describe, expect, it } from 'vitest';
import { dissolveSubgraph } from '../dissolveSubgraph';
import type {
  NodeTypes,
  Workflow,
  WorkflowLink,
  WorkflowNode,
  WorkflowSubgraphDefinition,
} from '@/api/types';
import {
  getLinkId,
  getLinkOriginId,
  getLinkOriginSlot,
  getLinkTargetId,
  getLinkTargetSlot,
} from '@/utils/canonicalWorkflowOps';

function makeNode(id: number, type: string, overrides?: Partial<WorkflowNode>): WorkflowNode {
  return {
    id,
    type,
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
    ...overrides,
  };
}

function makeWorkflow(
  rootNodes: WorkflowNode[],
  rootLinks: WorkflowLink[],
  subgraphs: WorkflowSubgraphDefinition[],
): Workflow {
  return {
    nodes: rootNodes,
    links: rootLinks,
    groups: [],
    last_node_id: Math.max(0, ...rootNodes.map((n) => n.id)),
    last_link_id: Math.max(0, ...rootLinks.map((l) => l[0])),
    version: 1,
    config: {},
    extra: {},
    definitions: { subgraphs },
  } as unknown as Workflow;
}

const SG_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/**
 * Definition: inner chain 10 → 20 (MODEL), with a boundary input feeding
 * 10's input 0 and a boundary output from 20's output 0.
 */
function makeChainDef(): WorkflowSubgraphDefinition {
  return {
    id: SG_ID,
    name: 'Chain',
    inputs: [{ name: 'model_in', type: 'MODEL' }],
    outputs: [{ name: 'model_out', type: 'MODEL' }],
    nodes: [
      makeNode(10, 'InnerA', {
        inputs: [{ name: 'model', type: 'MODEL', link: 1 }],
        outputs: [{ name: 'out', type: 'MODEL', links: [2] }],
      }),
      makeNode(20, 'InnerB', {
        inputs: [{ name: 'model', type: 'MODEL', link: 2 }],
        outputs: [{ name: 'out', type: 'MODEL', links: [3] }],
      }),
    ],
    links: [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'MODEL' },
      { id: 2, origin_id: 10, origin_slot: 0, target_id: 20, target_slot: 0, type: 'MODEL' },
      { id: 3, origin_id: 20, origin_slot: 0, target_id: -20, target_slot: 0, type: 'MODEL' },
    ],
    groups: [],
  } as unknown as WorkflowSubgraphDefinition;
}

function makeRootFixture() {
  const source = makeNode(1, 'Loader', {
    outputs: [{ name: 'out', type: 'MODEL', links: [100] }],
  });
  const sink = makeNode(2, 'Saver', {
    inputs: [{ name: 'model', type: 'MODEL', link: 101 }],
  });
  const placeholder = makeNode(5, SG_ID, {
    inputs: [{ name: 'model_in', type: 'MODEL', link: 100 }],
    outputs: [{ name: 'model_out', type: 'MODEL', links: [101] }],
  });
  const links: WorkflowLink[] = [
    [100, 1, 0, 5, 0, 'MODEL'],
    [101, 5, 0, 2, 0, 'MODEL'],
  ];
  return makeWorkflow([source, sink, placeholder], links, [makeChainDef()]);
}

describe('dissolveSubgraph', () => {
  it('promotes inner nodes with fresh IDs and preserves all wiring', () => {
    const wf = makeRootFixture();
    const result = dissolveSubgraph(wf, SG_ID, null, null);
    expect(result).not.toBeNull();
    const next = result!.workflow;

    // Placeholder gone, two promoted nodes with fresh non-colliding IDs.
    expect(next.nodes.map((n) => n.type).sort()).toEqual(['InnerA', 'InnerB', 'Loader', 'Saver']);
    const innerA = next.nodes.find((n) => n.type === 'InnerA')!;
    const innerB = next.nodes.find((n) => n.type === 'InnerB')!;
    expect(innerA.id).toBeGreaterThan(5);
    expect(innerB.id).toBeGreaterThan(5);

    // All links unique, tuple format, no reference to the placeholder.
    const ids = next.links.map((l) => getLinkId(l));
    expect(new Set(ids).size).toBe(ids.length);
    for (const link of next.links) {
      expect(Array.isArray(link)).toBe(true);
      expect(getLinkOriginId(link)).not.toBe(5);
      expect(getLinkTargetId(link)).not.toBe(5);
    }

    // Wiring: 1 → innerA → innerB → 2.
    const byEndpoints = next.links.map((l) => [
      getLinkOriginId(l),
      getLinkOriginSlot(l),
      getLinkTargetId(l),
      getLinkTargetSlot(l),
    ]);
    expect(byEndpoints).toContainEqual([1, 0, innerA.id, 0]);
    expect(byEndpoints).toContainEqual([innerA.id, 0, innerB.id, 0]);
    expect(byEndpoints).toContainEqual([innerB.id, 0, 2, 0]);

    // Node link references rebuilt consistently.
    const linkInto = (nodeId: number, slot: number) =>
      next.links.find((l) => getLinkTargetId(l) === nodeId && getLinkTargetSlot(l) === slot);
    expect(innerA.inputs[0]?.link).toBe(getLinkId(linkInto(innerA.id, 0)!));
    expect(innerB.inputs[0]?.link).toBe(getLinkId(linkInto(innerB.id, 0)!));
    expect(next.nodes.find((n) => n.id === 2)?.inputs[0]?.link).toBe(
      getLinkId(linkInto(2, 0)!),
    );

    // Definition removed; counters advanced.
    expect(next.definitions?.subgraphs ?? []).toHaveLength(0);
    expect(next.last_node_id).toBeGreaterThanOrEqual(innerB.id);
    expect(next.last_link_id).toBeGreaterThanOrEqual(Math.max(...ids));
  });

  it('bakes promoted widget values into the promoted nodes', () => {
    const nodeTypes: NodeTypes = {
      InnerA: {
        input: { required: { text: ['STRING', {}] } },
        output: ['MODEL'],
        output_name: ['MODEL'],
        name: 'InnerA',
        display_name: 'Inner A',
        description: '',
        python_module: '',
        category: 'test',
      },
    };
    const def: WorkflowSubgraphDefinition = {
      id: SG_ID,
      name: 'Promoted',
      inputs: [{ name: 'text', type: 'STRING' }],
      outputs: [],
      nodes: [
        makeNode(10, 'InnerA', {
          inputs: [{ name: 'text', type: 'STRING', link: 1, widget: { name: 'text' } }],
          widgets_values: ['stale'],
        }),
      ],
      links: [
        { id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'STRING' },
      ],
      groups: [],
    } as unknown as WorkflowSubgraphDefinition;
    const placeholder = makeNode(5, SG_ID, {
      inputs: [{ name: 'text', type: 'STRING', link: null, widget: { name: 'text' } }],
      widgets_values: ['fresh'],
    });
    const wf = makeWorkflow([placeholder], [], [def]);

    const next = dissolveSubgraph(wf, SG_ID, null, nodeTypes)!.workflow;
    expect(next.nodes.find((n) => n.type === 'InnerA')?.widgets_values).toEqual(['fresh']);
    // Definition untouched (immutability).
    expect(def.nodes[0]?.widgets_values).toEqual(['stale']);
  });

  it('bakes boundary-only values that precede visible promoted inputs', () => {
    const nodeTypes: NodeTypes = {
      InnerA: {
        input: {
          required: {
            prompt: ['STRING', {}],
            strength: ['FLOAT', { default: 1 }],
          },
        },
        output: [],
        output_name: [],
        name: 'InnerA',
        display_name: 'Inner A',
        description: '',
        python_module: '',
        category: 'test',
      },
    };
    const def: WorkflowSubgraphDefinition = {
      id: SG_ID,
      name: 'Hidden boundary widget',
      inputs: [
        { name: 'prompt', type: 'STRING' },
        { name: 'strength', type: 'FLOAT' },
      ],
      outputs: [],
      nodes: [
        makeNode(10, 'InnerA', {
          inputs: [
            { name: 'prompt', type: 'STRING', link: 1, widget: { name: 'prompt' } },
            { name: 'strength', type: 'FLOAT', link: 2, widget: { name: 'strength' } },
          ],
          widgets_values: ['stale prompt', 0.5],
        }),
      ],
      links: [
        { id: 1, origin_id: -10, origin_slot: 0, target_id: 10, target_slot: 0, type: 'STRING' },
        { id: 2, origin_id: -10, origin_slot: 1, target_id: 10, target_slot: 1, type: 'FLOAT' },
      ],
      groups: [],
    } as unknown as WorkflowSubgraphDefinition;
    const placeholder = makeNode(5, SG_ID, {
      inputs: [
        { name: 'strength', type: 'FLOAT', link: null, widget: { name: 'strength' } },
      ],
      widgets_values: ['fresh prompt', 0.8],
    });

    const next = dissolveSubgraph(
      makeWorkflow([placeholder], [], [def]),
      SG_ID,
      null,
      nodeTypes,
    )!.workflow;

    expect(next.nodes.find((node) => node.type === 'InnerA')?.widgets_values).toEqual([
      'fresh prompt',
      0.8,
    ]);
  });

  it('dissolves multiple instances independently and keeps IDs distinct', () => {
    const wf = makeRootFixture();
    const placeholderB = makeNode(6, SG_ID, { inputs: [], outputs: [] });
    wf.nodes.push(placeholderB);
    wf.last_node_id = 6;

    const next = dissolveSubgraph(wf, SG_ID, null, null)!.workflow;

    // 2 root + 2 inner per instance × 2 instances.
    expect(next.nodes).toHaveLength(6);
    const allIds = next.nodes.map((n) => n.id);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(next.definitions?.subgraphs ?? []).toHaveLength(0);
  });

  it('keeps the definition when another scope still references it', () => {
    const wf = makeRootFixture();
    const otherSgId = 'ffffffff-1111-2222-3333-444444444444';
    wf.definitions!.subgraphs!.push({
      id: otherSgId,
      name: 'Other',
      inputs: [],
      outputs: [],
      nodes: [makeNode(30, SG_ID)], // nested placeholder of SG_ID
      links: [],
      groups: [],
    } as unknown as WorkflowSubgraphDefinition);

    const next = dissolveSubgraph(wf, SG_ID, null, null)!.workflow;
    expect(next.definitions?.subgraphs?.map((sg) => sg.id)).toContain(SG_ID);
  });

  it('dissolves inside a parent subgraph using object-format links', () => {
    const parentId = 'bbbbbbbb-2222-3333-4444-555555555555';
    const chain = makeChainDef();
    const parentDef: WorkflowSubgraphDefinition = {
      id: parentId,
      name: 'Parent',
      inputs: [],
      outputs: [],
      nodes: [
        makeNode(40, 'Loader', { outputs: [{ name: 'out', type: 'MODEL', links: [7] }] }),
        makeNode(41, SG_ID, {
          inputs: [{ name: 'model_in', type: 'MODEL', link: 7 }],
          outputs: [{ name: 'model_out', type: 'MODEL', links: [8] }],
        }),
        makeNode(42, 'Saver', { inputs: [{ name: 'model', type: 'MODEL', link: 8 }] }),
      ],
      links: [
        { id: 7, origin_id: 40, origin_slot: 0, target_id: 41, target_slot: 0, type: 'MODEL' },
        { id: 8, origin_id: 41, origin_slot: 0, target_id: 42, target_slot: 0, type: 'MODEL' },
      ],
      groups: [],
    } as unknown as WorkflowSubgraphDefinition;
    const rootPlaceholder = makeNode(1, parentId);
    const wf = makeWorkflow([rootPlaceholder], [], [chain, parentDef]);

    const next = dissolveSubgraph(wf, SG_ID, parentId, null)!.workflow;
    const parent = next.definitions?.subgraphs?.find((sg) => sg.id === parentId);
    expect(parent).toBeDefined();
    expect(parent!.nodes.map((n) => n.type).sort()).toEqual([
      'InnerA',
      'InnerB',
      'Loader',
      'Saver',
    ]);
    // Object format, unique IDs, no placeholder references.
    const ids = parent!.links.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const link of parent!.links) {
      expect(Array.isArray(link)).toBe(false);
      expect(link.origin_id).not.toBe(41);
      expect(link.target_id).not.toBe(41);
    }
    const innerA = parent!.nodes.find((n) => n.type === 'InnerA')!;
    const innerB = parent!.nodes.find((n) => n.type === 'InnerB')!;
    const byEndpoints = parent!.links.map((l) => [l.origin_id, l.target_id]);
    expect(byEndpoints).toContainEqual([40, innerA.id]);
    expect(byEndpoints).toContainEqual([innerA.id, innerB.id]);
    expect(byEndpoints).toContainEqual([innerB.id, 42]);
    // SG_ID definition removed, parent kept.
    expect(next.definitions?.subgraphs?.map((sg) => sg.id)).toEqual([parentId]);
  });

  it('promotes groups with fresh IDs and reports the mapping', () => {
    const wf = makeRootFixture();
    (wf.definitions!.subgraphs![0] as WorkflowSubgraphDefinition).groups = [
      { id: 1, title: 'Inner group', color: '#fff', bounding: [0, 0, 100, 100] },
    ];
    wf.groups = [{ id: 3, title: 'Root group', color: '#fff', bounding: [0, 0, 50, 50] }];

    const result = dissolveSubgraph(wf, SG_ID, null, null)!;
    const promoted = result.workflow.groups.find((g) => g.title === 'Inner group');
    expect(promoted).toBeDefined();
    expect(promoted!.id).toBeGreaterThan(3);
    expect(result.groupIdMap.get(1)).toBe(promoted!.id);
  });

  it('returns null for an unknown subgraph or missing placeholder', () => {
    const wf = makeRootFixture();
    expect(dissolveSubgraph(wf, 'nope', null, null)).toBeNull();
    wf.nodes = wf.nodes.filter((n) => n.type !== SG_ID);
    expect(dissolveSubgraph(wf, SG_ID, null, null)).toBeNull();
  });
  it('migrates native reroutes with fresh ids and keeps the chain on bridged links', () => {
    const wf = makeRootFixture();
    const def = wf.definitions!.subgraphs![0] as WorkflowSubgraphDefinition & {
      reroutes?: unknown[];
    };
    // Inner wire 10 → 20 runs through reroute 7; the boundary input wire
    // runs through reroute 8 inside the subgraph.
    (def.links[1] as unknown as Record<string, unknown>).parentId = 7;
    (def.links[0] as unknown as Record<string, unknown>).parentId = 8;
    def.reroutes = [
      { id: 7, pos: [10, 20], linkIds: [2] },
      { id: 8, pos: [30, 40], linkIds: [1] },
    ];
    // The outer wire into the placeholder runs through root reroute 3.
    wf.extra = {
      reroutes: [{ id: 3, pos: [5, 6], linkIds: [100] }],
      linkExtensions: [{ id: 100, parentId: 3 }],
    };

    const next = dissolveSubgraph(wf, SG_ID, null, null)!.workflow;
    const extra = next.extra as {
      reroutes: Array<{ id: number; pos: number[]; linkIds: number[]; parentId?: number }>;
      linkExtensions: Array<{ id: number; parentId: number }>;
    };
    const innerA = next.nodes.find((n) => n.type === 'InnerA')!;
    const innerB = next.nodes.find((n) => n.type === 'InnerB')!;
    const linkId = (from: number, to: number) =>
      getLinkId(next.links.find((l) => getLinkOriginId(l) === from && getLinkTargetId(l) === to)!);
    const parentOf = (id: number) => extra.linkExtensions.find((e) => e.id === id)?.parentId;

    // Root reroute 3 stays; the two inner reroutes arrive under fresh ids.
    expect(extra.reroutes.map((r) => r.id)).toContain(3);
    const migrated = extra.reroutes.filter((r) => r.id !== 3);
    expect(migrated).toHaveLength(2);
    expect(new Set(extra.reroutes.map((r) => r.id)).size).toBe(3);
    expect(migrated.map((r) => r.id)).not.toContain(7);
    expect(migrated.map((r) => r.id)).not.toContain(8);
    expect(migrated.map((r) => r.pos).sort()).toEqual([[10, 20], [30, 40]]);

    // Inner wire keeps its reroute.
    const innerWire = linkId(innerA.id, innerB.id);
    const innerReroute = extra.reroutes.find((r) => r.id === parentOf(innerWire))!;
    expect(innerReroute.pos).toEqual([10, 20]);
    expect(innerReroute.linkIds).toEqual([innerWire]);

    // Bridged wire: inner segment (nearest the target) then the outer reroute.
    const bridged = linkId(1, innerA.id);
    const first = extra.reroutes.find((r) => r.id === parentOf(bridged))!;
    expect(first.pos).toEqual([30, 40]);
    expect(first.parentId).toBe(3);
    expect(extra.reroutes.find((r) => r.id === 3)!.linkIds).toEqual([bridged]);
    // No stale link extension for the dissolved placeholder's old wire.
    expect(extra.linkExtensions.map((e) => e.id).sort()).toEqual([bridged, innerWire].sort());
  });

  it('reconnects the outer source to the outer consumer through a pass-through boundary wire', () => {
    const wf = makeRootFixture();
    const def = wf.definitions!.subgraphs![0] as WorkflowSubgraphDefinition & { reroutes?: unknown[] };
    def.nodes = [];
    def.links = [
      { id: 1, origin_id: -10, origin_slot: 0, target_id: -20, target_slot: 0, type: 'MODEL', parentId: 7 },
    ] as unknown as WorkflowSubgraphDefinition['links'];
    def.reroutes = [{ id: 7, pos: [10, 20], linkIds: [1] }];

    const next = dissolveSubgraph(wf, SG_ID, null, null)!.workflow;
    expect(next.links).toHaveLength(1);
    const link = next.links[0];
    expect([getLinkOriginId(link), getLinkOriginSlot(link), getLinkTargetId(link), getLinkTargetSlot(link)]).toEqual([1, 0, 2, 0]);
    const extra = next.extra as { reroutes: Array<{ id: number; linkIds: number[] }>; linkExtensions: Array<{ id: number; parentId: number }> };
    expect(extra.linkExtensions).toHaveLength(1);
    expect(extra.reroutes.find((r) => r.id === extra.linkExtensions[0].parentId)!.linkIds).toEqual([getLinkId(link)]);
    expect(next.nodes.find((n) => n.id === 2)!.inputs[0].link).toBe(getLinkId(link));
  });

  it('translates promoted nodes, groups and reroutes to the placeholder location', () => {
    const wf = makeRootFixture();
    const def = wf.definitions!.subgraphs![0] as WorkflowSubgraphDefinition & { reroutes?: unknown[] };
    def.nodes[0].pos = [0, 0];
    def.nodes[1].pos = [400, 0];
    def.groups = [{ id: 1, title: 'Inner group', color: '#fff', bounding: [0, 0, 600, 100] }];
    def.reroutes = [{ id: 7, pos: [50, 30], linkIds: [2] }];
    (def.links[1] as unknown as Record<string, unknown>).parentId = 7;
    const placeholder = wf.nodes.find((n) => n.id === 5)!;
    placeholder.pos = [1000, 2000];
    placeholder.size = [200, 100];

    const next = dissolveSubgraph(wf, SG_ID, null, null)!.workflow;
    // Interior bounds are [0,0]-[600,100] (centre [300,50]); offset = [1000,2000] - [300,50] + [100,50].
    expect(next.nodes.find((n) => n.type === 'InnerA')!.pos).toEqual([800, 2000]);
    expect(next.nodes.find((n) => n.type === 'InnerB')!.pos).toEqual([1200, 2000]);
    expect(next.groups[0].bounding).toEqual([800, 2000, 600, 100]);
    const extra = next.extra as { reroutes: Array<{ pos: number[] }> };
    expect(extra.reroutes[0].pos).toEqual([850, 2030]);
  });
});

describe('dissolveSubgraph with boundary links that carry no slot index', () => {
  const nodeType = (name: string, required: Record<string, unknown[]>, output: string[] = []) => ({
    name, display_name: name, description: '', python_module: '', category: 'test',
    input: { required, optional: {} }, input_order: { required: Object.keys(required), optional: [] },
    output, output_name: output, output_node: true,
  });
  const types = {
    Producer: nodeType('Producer', { text: ['STRING', {}] }, ['CONDITIONING']),
    Consumer: nodeType('Consumer', { conditioning: ['CONDITIONING', {}] }),
  } as unknown as NodeTypes;

  function fixture(): Workflow {
    const inner = makeNode(3, 'Producer', {
      outputs: [{ name: 'CONDITIONING', type: 'CONDITIONING', links: [10] }],
      widgets_values: ['prompt'],
    });
    const host = makeNode(4, SG_ID, { outputs: [{ name: 'conditioning', type: 'CONDITIONING', links: [1] }] });
    const sink = makeNode(5, 'Consumer', { inputs: [{ name: 'conditioning', type: 'CONDITIONING', link: 1 }] });
    const def = {
      id: SG_ID, name: 'Group', nodes: [inner], groups: [],
      inputs: [],
      outputs: [{ name: 'conditioning', type: 'CONDITIONING', linkIds: [10] }],
      links: [{ id: 10, origin_id: 3, origin_slot: 0, target_id: -20, target_slot: -1, type: 'CONDITIONING' }],
    } as unknown as WorkflowSubgraphDefinition;
    return makeWorkflow([host, sink], [[1, 4, 0, 5, 0, 'CONDITIONING']], [def]);
  }

  it('keeps the consumer wired to an output saved with target_slot -1', async () => {
    const { buildPromptFromWorkflow } = await import('@/utils/buildPromptFromWorkflow');
    const build = (workflow: Workflow) => buildPromptFromWorkflow(workflow, types) as Record<string, { inputs: Record<string, unknown> }>;
    const wf = fixture();
    expect(build(wf)['5'].inputs.conditioning).toEqual(['4:3', 0]);

    const next = dissolveSubgraph(wf, SG_ID, null, types)!.workflow;
    const producer = next.nodes.find((n) => n.type === 'Producer')!;
    const sink = next.nodes.find((n) => n.type === 'Consumer')!;
    expect(sink.inputs[0].link).not.toBeNull();
    expect(build(next)[String(sink.id)].inputs.conditioning).toEqual([String(producer.id), 0]);
  });

  it('trusts a valid saved slot over a stale linkIds claim on another output', () => {
    const wf = fixture();
    const def = wf.definitions!.subgraphs![0] as unknown as { outputs: Array<{ name: string; type: string; linkIds: number[] }>; links: Array<Record<string, unknown>> };
    def.outputs = [{ name: 'spare', type: 'CONDITIONING', linkIds: [10] }, { name: 'conditioning', type: 'CONDITIONING', linkIds: [] }];
    def.links[0].target_slot = 1;
    wf.nodes[0].outputs = [{ name: 'spare', type: 'CONDITIONING', links: [] }, { name: 'conditioning', type: 'CONDITIONING', links: [1] }];
    wf.links = [[1, 4, 1, 5, 0, 'CONDITIONING']];
    const next = dissolveSubgraph(wf, SG_ID, null, types)!.workflow;
    const producer = next.nodes.find((n) => n.type === 'Producer')!;
    const sink = next.nodes.find((n) => n.type === 'Consumer')!;
    expect(next.links.map((l) => [getLinkOriginId(l), getLinkTargetId(l)])).toContainEqual([producer.id, sink.id]);
  });

  it('routes an output on a later slot by its linkIds, not by the saved slot index', () => {
    const wf = fixture();
    const def = wf.definitions!.subgraphs![0] as unknown as { outputs: unknown[]; links: Array<Record<string, unknown>> };
    def.outputs = [{ name: 'spare', type: 'CONDITIONING', linkIds: [] }, ...def.outputs];
    wf.nodes[0].outputs = [{ name: 'spare', type: 'CONDITIONING', links: [] }, ...wf.nodes[0].outputs];
    wf.links = [[1, 4, 1, 5, 0, 'CONDITIONING']];
    const next = dissolveSubgraph(wf, SG_ID, null, types)!.workflow;
    const producer = next.nodes.find((n) => n.type === 'Producer')!;
    const sink = next.nodes.find((n) => n.type === 'Consumer')!;
    expect(next.links.map((l) => [getLinkOriginId(l), getLinkTargetId(l)])).toContainEqual([producer.id, sink.id]);
  });

  it('follows a boundary input wired straight to an output saved with -1 slots', () => {
    const upstream = makeNode(1, 'Producer', { outputs: [{ name: 'c', type: 'CONDITIONING', links: [100] }] });
    const host = makeNode(4, SG_ID, {
      inputs: [{ name: 'c_in', type: 'CONDITIONING', link: 100 }],
      outputs: [{ name: 'c_out', type: 'CONDITIONING', links: [1] }],
    });
    const sink = makeNode(5, 'Consumer', { inputs: [{ name: 'conditioning', type: 'CONDITIONING', link: 1 }] });
    const def = {
      id: SG_ID, name: 'Pass', nodes: [], groups: [],
      inputs: [{ name: 'c_in', type: 'CONDITIONING', linkIds: [10] }],
      outputs: [{ name: 'c_out', type: 'CONDITIONING', linkIds: [10] }],
      links: [{ id: 10, origin_id: -10, origin_slot: -1, target_id: -20, target_slot: -1, type: 'CONDITIONING' }],
    } as unknown as WorkflowSubgraphDefinition;
    const wf = makeWorkflow([upstream, host, sink], [[100, 1, 0, 4, 0, 'CONDITIONING'], [1, 4, 0, 5, 0, 'CONDITIONING']], [def]);
    const next = dissolveSubgraph(wf, SG_ID, null, types)!.workflow;
    expect(next.links.map((l) => [getLinkOriginId(l), getLinkTargetId(l)])).toContainEqual([1, 5]);
  });
});
