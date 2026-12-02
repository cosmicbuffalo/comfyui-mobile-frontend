import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow, WorkflowLink, WorkflowNode } from '@/api/types';
import {
  addUseEverywhereLinks,
  canBroadcast,
  isUseEverywhereNode,
  listUeBroadcasts,
  listUeReceivers,
  resolveUseEverywhereLinks,
  ueSlotKey,
} from '@/utils/useEverywhere';

// --- builders -------------------------------------------------------------

let nextId = 1;

function node(partial: Partial<WorkflowNode> & { type: string }): WorkflowNode {
  return {
    id: partial.id ?? nextId++,
    type: partial.type,
    pos: partial.pos ?? [0, 0],
    size: partial.size ?? [100, 100],
    flags: {},
    order: 0,
    mode: partial.mode ?? 0,
    inputs: partial.inputs ?? [],
    outputs: partial.outputs ?? [],
    properties: partial.properties ?? {},
    ...(partial.title != null ? { title: partial.title } : {}),
    ...(partial.color != null ? { color: partial.color } : {}),
    ...(partial.widgets_values != null ? { widgets_values: partial.widgets_values } : {}),
  };
}

function workflow(nodes: WorkflowNode[], links: WorkflowLink[] = [], groups: Workflow['groups'] = []): Workflow {
  return { nodes, links, groups, last_node_id: 999, last_link_id: 999 } as Workflow;
}

// Every node saved by UE 7.0+ carries ue_properties.version; without one the
// pack converts the node as a pre-7.0 save on load.
function withUeVersion(properties: Record<string, unknown>): Record<string, unknown> {
  const nested = properties.ue_properties as Record<string, unknown> | undefined;
  return nested ? { ...properties, ue_properties: { version: '7.5.2', ...nested } } : properties;
}

/**
 * A source node feeding an Anything Everywhere controller, plus a consumer with
 * one unconnected input — the minimal shape of every UE broadcast.
 */
function broadcastFixture(options: {
  type?: string;
  consumerInputType?: string;
  controllerProps?: Record<string, unknown>;
  consumerMode?: number;
  controllerMode?: number;
} = {}) {
  nextId = 1;
  const type = options.type ?? 'MODEL';
  const source = node({ id: 1, type: 'CheckpointLoader', outputs: [{ name: 'MODEL', type, links: [10] }] });
  const controller = node({
    id: 2,
    type: 'Anything Everywhere',
    mode: options.controllerMode ?? 0,
    inputs: [{ name: 'anything', type: '*', link: 10 }],
    properties: withUeVersion(options.controllerProps ?? {}),
  });
  const consumer = node({
    id: 3,
    type: 'KSampler',
    mode: options.consumerMode ?? 0,
    inputs: [{ name: 'model', type: options.consumerInputType ?? type, link: null }],
  });
  const link: WorkflowLink = [10, 1, 0, 2, 0, type];
  return { source, controller, consumer, wf: workflow([source, controller, consumer], [link]) };
}

// --- classification -------------------------------------------------------

describe('node classification', () => {
  it('recognises every Anything Everywhere variant as a no-op broadcaster', () => {
    for (const type of [
      'Anything Everywhere',
      'Anything Everywhere3',
      'Anything Everywhere?',
      'Prompts Everywhere',
      'Seed Everywhere',
    ]) {
      expect(isUseEverywhereNode(node({ type })), type).toBe(true);
    }
    expect(isUseEverywhereNode(node({ type: 'KSampler' }))).toBe(false);
  });

  // UE rewrites `Seed Everywhere` into a real PrimitiveInt carrying ue_convert.
  // Such a node executes normally, so it must never be dropped from a prompt —
  // only its broadcasting role is extra.
  it('treats a ue_convert node as a broadcaster but not as a no-op UE node', () => {
    const converted = node({ type: 'PrimitiveInt', properties: { ue_convert: true } });
    expect(canBroadcast(converted)).toBe(true);
    expect(isUseEverywhereNode(converted)).toBe(false);
  });

});

// --- core resolution ------------------------------------------------------

describe('resolveUseEverywhereLinks', () => {
  it('routes a broadcast to a matching unconnected input, naming the real source', () => {
    const { wf } = broadcastFixture();
    const resolved = resolveUseEverywhereLinks(wf);
    expect(resolved.get(ueSlotKey(3, 0))).toEqual({
      originId: 1,
      originSlot: 0,
      type: 'MODEL',
      controllerId: 2,
      controllerSlot: 0,
    });
  });

  it('leaves an already-linked input alone', () => {
    const { wf } = broadcastFixture();
    wf.nodes[2].inputs[0].link = 99;
    expect(resolveUseEverywhereLinks(wf).size).toBe(0);
  });

  it('does not cross types', () => {
    const { wf } = broadcastFixture({ type: 'MODEL', consumerInputType: 'VAE' });
    expect(resolveUseEverywhereLinks(wf).size).toBe(0);
  });

  it('feeds an input whose type lists the broadcast type, as UE 8 does by default', () => {
    const { wf } = broadcastFixture({ type: 'INT', consumerInputType: 'FLOAT,INT' });
    expect(resolveUseEverywhereLinks(wf).get(ueSlotKey(3, 0))?.originId).toBe(1);
  });

  it('does not feed a single-type input from a broadcast that lists several types', () => {
    const { wf } = broadcastFixture({ type: 'FLOAT,INT', consumerInputType: 'INT' });
    expect(resolveUseEverywhereLinks(wf).size).toBe(0);
  });

  it('never feeds a node from itself', () => {
    nextId = 1;
    const self = node({
      id: 1,
      type: 'Reroute',
      inputs: [{ name: 'in', type: 'MODEL', link: null }],
      outputs: [{ name: 'out', type: 'MODEL', links: [10] }],
    });
    const controller = node({
      id: 2,
      type: 'Anything Everywhere',
      inputs: [{ name: 'anything', type: '*', link: 10 }],
    });
    const wf = workflow([self, controller], [[10, 1, 0, 2, 0, 'MODEL']]);
    expect(resolveUseEverywhereLinks(wf).get(ueSlotKey(1, 0))).toBeUndefined();
  });

  it('ignores a bypassed controller — a broadcaster must be live', () => {
    const { wf } = broadcastFixture({ controllerMode: 4 });
    expect(resolveUseEverywhereLinks(wf).size).toBe(0);
  });

  // The pack's "Connect to bypassed nodes" setting defaults to on, so a bypassed
  // consumer still reads as fed rather than as missing a required input.
  it('feeds bypassed consumers by default, and not when that is turned off', () => {
    const { wf } = broadcastFixture({ consumerMode: 4 });
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
    expect(
      resolveUseEverywhereLinks(wf, { treatBypassedAsLive: false }).has(ueSlotKey(3, 0)),
    ).toBe(false);
  });

  it('resolves past a bypassed node to the live source that supplies the data', () => {
    nextId = 1;
    const source = node({ id: 1, type: 'CheckpointLoader', outputs: [{ name: 'MODEL', type: 'MODEL', links: [10] }] });
    const bypassed = node({
      id: 2,
      type: 'LoraLoaderModelOnly',
      mode: 4,
      inputs: [{ name: 'model', type: 'MODEL', link: 10 }],
      outputs: [{ name: 'MODEL', type: 'MODEL', links: [11] }],
    });
    const controller = node({ id: 3, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: '*', link: 11 }] });
    const consumer = node({ id: 4, type: 'KSampler', inputs: [{ name: 'model', type: 'MODEL', link: null }] });
    const wf = workflow(
      [source, bypassed, controller, consumer],
      [
        [10, 1, 0, 2, 0, 'MODEL'],
        [11, 2, 0, 3, 0, 'MODEL'],
      ],
    );
    expect(resolveUseEverywhereLinks(wf).get(ueSlotKey(4, 0))?.originId).toBe(1);
  });

  it('publishes one broadcast per connected slot of an Anything Everywhere3', () => {
    nextId = 1;
    const ckpt = node({
      id: 1,
      type: 'CheckpointLoader',
      outputs: [
        { name: 'MODEL', type: 'MODEL', links: [10] },
        { name: 'CLIP', type: 'CLIP', links: [11] },
        { name: 'VAE', type: 'VAE', links: [12] },
      ],
    });
    const triplet = node({
      id: 2,
      type: 'Anything Everywhere3',
      inputs: [
        { name: 'anything', type: '*', link: 10 },
        { name: 'anything2', type: '*', link: 11 },
        { name: 'anything3', type: '*', link: 12 },
      ],
    });
    const consumer = node({
      id: 3,
      type: 'KSampler',
      inputs: [
        { name: 'model', type: 'MODEL', link: null },
        { name: 'clip', type: 'CLIP', link: null },
        { name: 'vae', type: 'VAE', link: null },
      ],
    });
    const wf = workflow(
      [ckpt, triplet, consumer],
      [
        [10, 1, 0, 2, 0, 'MODEL'],
        [11, 1, 1, 2, 1, 'CLIP'],
        [12, 1, 2, 2, 2, 'VAE'],
      ],
    );
    const resolved = resolveUseEverywhereLinks(wf);
    expect(resolved.get(ueSlotKey(3, 0))?.originSlot).toBe(0);
    expect(resolved.get(ueSlotKey(3, 1))?.originSlot).toBe(1);
    expect(resolved.get(ueSlotKey(3, 2))?.originSlot).toBe(2);
  });
});

// --- restrictions and precedence -----------------------------------------

describe('matching rules', () => {
  it('honours an input-name regex, and its inversion', () => {
    const { wf } = broadcastFixture({ controllerProps: { ue_properties: { input_regex: '^model$' } } });
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);

    const { wf: inverted } = broadcastFixture({
      controllerProps: { ue_properties: { input_regex: '^model$', input_regex_invert: true } },
    });
    expect(resolveUseEverywhereLinks(inverted).has(ueSlotKey(3, 0))).toBe(false);
  });

  it('honours a node-title regex', () => {
    const { wf } = broadcastFixture({ controllerProps: { ue_properties: { title_regex: 'Refiner' } } });
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
    wf.nodes[2].title = 'Refiner pass';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
  });

  it('reads pre-7.0 properties stored outside ue_properties', () => {
    // Files saved before pack v7.0 put these directly on `properties`.
    const { wf } = broadcastFixture({ controllerProps: { color_restricted: 1 } });
    wf.nodes[1].color = '#123456';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
  });

  it('restricts to nodes of the controller colour', () => {
    const { wf } = broadcastFixture({ controllerProps: { color_restricted: 1 } });
    wf.nodes[1].color = '#123456';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
    wf.nodes[2].color = '#123456';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
  });

  it('requires widget-backed inputs to opt in, and lets plain inputs opt out', () => {
    const { wf } = broadcastFixture();
    wf.nodes[2].inputs[0].widget = { name: 'model' };
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);

    wf.nodes[2].properties = { ue_properties: { widget_ue_connectable: { model: true } } };
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);

    const { wf: optOut } = broadcastFixture();
    optOut.nodes[2].properties = { ue_properties: { input_ue_unconnectable: { model: true } } };
    expect(resolveUseEverywhereLinks(optOut).has(ueSlotKey(3, 0))).toBe(false);
  });

  it('respects a node that rejects UE entirely', () => {
    const { wf } = broadcastFixture();
    wf.nodes[2].properties = { rejects_ue_links: true };
    expect(resolveUseEverywhereLinks(wf).size).toBe(0);
  });

  it("keeps a broadcast off VideoHelperSuite's vae input, which its JS rejects", () => {
    const { wf } = broadcastFixture({ type: 'VAE' });
    wf.nodes[2].inputs[0].name = 'vae';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
    wf.nodes[2].type = 'VHS_VideoCombine';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
    wf.nodes[2].type = 'VideoCombineV2';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
  });

  it('lets the higher priority win, but leaves an exact tie unresolved', () => {
    nextId = 1;
    const a = node({ id: 1, type: 'LoaderA', outputs: [{ name: 'MODEL', type: 'MODEL', links: [10] }] });
    const b = node({ id: 2, type: 'LoaderB', outputs: [{ name: 'MODEL', type: 'MODEL', links: [11] }] });
    const ueA = node({ id: 3, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: '*', link: 10 }] });
    const ueB = node({ id: 4, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: '*', link: 11 }] });
    const consumer = node({ id: 5, type: 'KSampler', inputs: [{ name: 'model', type: 'MODEL', link: null }] });
    const links: WorkflowLink[] = [
      [10, 1, 0, 3, 0, 'MODEL'],
      [11, 2, 0, 4, 0, 'MODEL'],
    ];

    // Two default-priority broadcasts of the same type is ambiguous: UE refuses
    // to guess and leaves the input unconnected, rather than picking one.
    expect(resolveUseEverywhereLinks(workflow([a, b, ueA, ueB, consumer], links)).size).toBe(0);

    ueB.properties = { ue_properties: { version: '7.5.2', priority: 50 } };
    const resolved = resolveUseEverywhereLinks(workflow([a, b, ueA, ueB, consumer], links));
    expect(resolved.get(ueSlotKey(5, 0))?.originId).toBe(2);
  });
});

// --- scope isolation ------------------------------------------------------

describe('addUseEverywhereLinks', () => {
  // Root: 1 Loader → 2 Anything Everywhere; 3 placeholder of SG with an
  // unconnected MODEL input. Inside SG: 11 KSampler with its own unconnected
  // model input, and 12 a second loader → 13 a UE node of the definition's own.
  const SG = 'sg';
  const build = (withInnerBroadcast: boolean): Workflow => {
    nextId = 1;
    const source = node({ id: 1, type: 'CheckpointLoader', outputs: [{ name: 'MODEL', type: 'MODEL', links: [10] }] });
    const controller = node({ id: 2, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: '*', link: 10 }] });
    const placeholder = node({ id: 3, type: SG, inputs: [{ name: 'model', type: 'MODEL', link: null }] });
    const inner = node({ id: 11, type: 'KSampler', inputs: [{ name: 'model', type: 'MODEL', link: null }] });
    const innerSource = node({ id: 12, type: 'CheckpointLoader', outputs: [{ name: 'MODEL', type: 'MODEL', links: [20] }] });
    const innerController = node({ id: 13, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: '*', link: 20 }] });
    return {
      ...workflow([source, controller, placeholder], [[10, 1, 0, 2, 0, 'MODEL']]),
      last_link_id: 20,
      definitions: {
        subgraphs: [{
          id: SG,
          name: 'SG',
          inputs: [],
          outputs: [],
          nodes: withInnerBroadcast ? [inner, innerSource, innerController] : [inner],
          links: withInnerBroadcast
            ? [{ id: 20, origin_id: 12, origin_slot: 0, target_id: 13, target_slot: 0, type: 'MODEL' }]
            : [],
        }],
      },
    } as Workflow;
  };

  it('links a root broadcast into the placeholder, not into the definition', () => {
    const wired = addUseEverywhereLinks(build(false), null);
    const placeholderLink = wired.nodes.find((n) => n.id === 3)!.inputs[0].link;
    expect(wired.links.find((l) => l[0] === placeholderLink)).toEqual([21, 1, 0, 3, 0, 'MODEL']);
    expect(wired.nodes.find((n) => n.id === 1)!.outputs[0].links).toEqual([10, 21]);
    expect(wired.definitions!.subgraphs![0].nodes[0].inputs[0].link).toBeNull();
    expect(wired.last_link_id).toBe(21);
  });

  it("links a definition's own broadcast inside it", () => {
    const sg = addUseEverywhereLinks(build(true), null).definitions!.subgraphs![0];
    const innerLink = sg.nodes.find((n) => n.id === 11)!.inputs[0].link;
    expect(sg.links.find((l) => l.id === innerLink)).toMatchObject({ origin_id: 12, origin_slot: 0, target_id: 11, target_slot: 0 });
  });

  it('returns the workflow untouched when nothing broadcasts', () => {
    const wf = workflow([node({ id: 1, type: 'KSampler', inputs: [{ name: 'model', type: 'MODEL', link: null }] })]);
    expect(addUseEverywhereLinks(wf, null)).toBe(wf);
  });

  it('feeds an opted-in widget the file never listed among the inputs, as stock gives every widget a slot', () => {
    const types = { Lifter: { input: { required: { prompt: ['STRING', {}], seed: ['INT', {}], limit: ['INT', {}] } } } } as unknown as NodeTypes;
    const wf = workflow([
      node({ id: 1, type: 'PrimitiveInt', outputs: [{ name: 'INT', type: 'INT', links: [10] }] }),
      node({ id: 2, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: 'INT', link: 10 }] }),
      node({ id: 3, type: 'Lifter', inputs: [{ name: 'prompt', type: 'STRING', link: null }],
        properties: { ue_properties: { widget_ue_connectable: { seed: true } } } }),
    ], [[10, 1, 0, 2, 0, 'INT']]);
    const lifter = addUseEverywhereLinks(wf, types).nodes.find((n) => n.id === 3)!;
    expect(lifter.inputs).toEqual([
      { name: 'prompt', type: 'STRING', link: null },
      { name: 'seed', type: 'INT', link: 1000, widget: { name: 'seed' } },
    ]);
  });
});

// --- broadcast listing ----------------------------------------------------

describe('listUeReceivers', () => {
  it('lists every input a controller slot feeds', () => {
    nextId = 1;
    const source = node({ id: 1, type: 'CheckpointLoader', outputs: [{ name: 'VAE', type: 'VAE', links: [10] }] });
    const controller = node({ id: 2, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: '*', link: 10 }] });
    const decodeA = node({
      id: 3,
      type: 'VAEDecode',
      inputs: [
        { name: 'samples', type: 'LATENT', link: null },
        { name: 'vae', type: 'VAE', link: null },
      ],
    });
    const decodeB = node({ id: 4, type: 'VAEDecode', inputs: [{ name: 'vae', type: 'VAE', link: null }] });
    const wf = workflow([source, controller, decodeA, decodeB], [[10, 1, 0, 2, 0, 'VAE']]);

    const receivers = listUeReceivers(resolveUseEverywhereLinks(wf), 2, 0);
    // Slot 1 on node 3, because `samples` is a LATENT and does not match.
    expect(receivers).toEqual([
      { nodeId: 3, slotIndex: 1 },
      { nodeId: 4, slotIndex: 0 },
    ]);
  });

  it('is empty for a slot nothing listens to', () => {
    const { wf } = broadcastFixture({ consumerInputType: 'VAE' });
    expect(listUeReceivers(resolveUseEverywhereLinks(wf), 2, 0)).toEqual([]);
  });

  it('keeps each controller slot separate', () => {
    nextId = 1;
    const ckpt = node({
      id: 1,
      type: 'CheckpointLoader',
      outputs: [
        { name: 'MODEL', type: 'MODEL', links: [10] },
        { name: 'CLIP', type: 'CLIP', links: [11] },
      ],
    });
    const controller = node({
      id: 2,
      type: 'Anything Everywhere3',
      inputs: [
        { name: 'anything', type: '*', link: 10 },
        { name: 'anything2', type: '*', link: 11 },
      ],
    });
    const consumer = node({
      id: 3,
      type: 'KSampler',
      inputs: [
        { name: 'model', type: 'MODEL', link: null },
        { name: 'clip', type: 'CLIP', link: null },
      ],
    });
    const wf = workflow(
      [ckpt, controller, consumer],
      [
        [10, 1, 0, 2, 0, 'MODEL'],
        [11, 1, 1, 2, 1, 'CLIP'],
      ],
    );
    const resolved = resolveUseEverywhereLinks(wf);
    expect(listUeReceivers(resolved, 2, 0)).toEqual([{ nodeId: 3, slotIndex: 0 }]);
    expect(listUeReceivers(resolved, 2, 1)).toEqual([{ nodeId: 3, slotIndex: 1 }]);
  });
});

describe('listUeBroadcasts', () => {
  it('reports each broadcast with its controller and real source', () => {
    const { wf } = broadcastFixture();
    expect(listUeBroadcasts(wf)).toEqual([
      { controllerId: 2, controllerSlot: 0, originId: 1, originSlot: 0, type: 'MODEL' },
    ]);
  });

  it('is empty for a workflow with no broadcasters', () => {
    expect(listUeBroadcasts(workflow([node({ type: 'KSampler' })]))).toEqual([]);
  });
});

// --- pack parity (use_everywhere_classes.js / ue_properties.js) ------------

describe('pack parity', () => {
  it('keeps a converted Seed Everywhere, a real PrimitiveInt, in the prompt whatever its S&R name', () => {
    // UE rewrites the type on load; the S&R property keeps the class it was created as.
    const converted = node({
      type: 'PrimitiveInt',
      properties: { 'Node name for S&R': 'Seed Everywhere', ue_convert: true, ue_properties: { seed_inputs: true } },
    });
    expect(isUseEverywhereNode(converted)).toBe(false);
    expect(canBroadcast(converted)).toBe(true);
  });

  it('matches a repeated type on label or name, never on the localized name', () => {
    nextId = 1;
    const a = node({ id: 1, type: 'LoaderA', outputs: [{ name: 'MODEL', type: 'MODEL', links: [10] }] });
    const b = node({ id: 2, type: 'LoaderB', outputs: [{ name: 'MODEL', type: 'MODEL', links: [11] }] });
    const ue = node({
      id: 3,
      type: 'Anything Everywhere',
      inputs: [
        { name: 'anything', label: 'model', type: 'MODEL', link: 10 },
        { name: 'anything2', label: 'refiner', type: 'MODEL', link: 11 },
      ],
    });
    const consumer = node({ id: 4, type: 'Consumer', inputs: [{ name: 'model', localized_name: 'localised', type: 'MODEL', link: null }] });
    const resolved = resolveUseEverywhereLinks(workflow([a, b, ue, consumer], [[10, 1, 0, 3, 0, 'MODEL'], [11, 2, 0, 3, 1, 'MODEL']]));
    expect(resolved.get(ueSlotKey(4, 0))?.originId).toBe(1);
  });

  it('applies the name rule to an unrepeated type when apply_to_unrepeated is set', () => {
    const { wf } = broadcastFixture({ controllerProps: { ue_properties: { apply_to_unrepeated: 1 } } });
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
    wf.nodes[1].inputs[0].label = 'model';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
  });

  it('reads the source input name as a regex under repeated_type_rule 4', () => {
    const { wf } = broadcastFixture({ controllerProps: { ue_properties: { apply_to_unrepeated: 1, repeated_type_rule: 4 } } });
    wf.nodes[1].inputs[0].label = '^mod';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
    wf.nodes[1].inputs[0].label = '^unet';
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
  });

  it('drops a broadcast whose source is muted, so a lower priority one wins', () => {
    nextId = 1;
    const muted = node({ id: 1, type: 'LoaderA', mode: 2, outputs: [{ name: 'MODEL', type: 'MODEL', links: [10] }] });
    const live = node({ id: 2, type: 'LoaderB', outputs: [{ name: 'MODEL', type: 'MODEL', links: [11] }] });
    const high = node({ id: 3, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: 'MODEL', link: 10 }], properties: { ue_properties: { version: '7.5.2', priority: 50 } } });
    const low = node({ id: 4, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: 'MODEL', link: 11 }] });
    const consumer = node({ id: 5, type: 'Consumer', inputs: [{ name: 'model', type: 'MODEL', link: null }] });
    const resolved = resolveUseEverywhereLinks(workflow([muted, live, high, low, consumer], [[10, 1, 0, 3, 0, 'MODEL'], [11, 2, 0, 4, 0, 'MODEL']]));
    expect(resolved.get(ueSlotKey(5, 0))?.originId).toBe(2);
  });

  it('counts a slot with a dead bypassed source when it looks for repeated types', () => {
    nextId = 1;
    const live = node({ id: 1, type: 'LoaderA', outputs: [{ name: 'MODEL', type: 'MODEL', links: [10] }] });
    const dead = node({ id: 2, type: 'Bypassed', mode: 4, inputs: [{ name: 'model', type: 'MODEL', link: null }], outputs: [{ name: 'MODEL', type: 'MODEL', links: [11] }] });
    const ue = node({
      id: 3,
      type: 'Anything Everywhere',
      inputs: [
        { name: 'anything', label: 'model', type: 'MODEL', link: 10 },
        { name: 'anything2', label: 'refiner', type: 'MODEL', link: 11 },
      ],
    });
    const consumer = node({ id: 4, type: 'Consumer', inputs: [{ name: 'unet', type: 'MODEL', link: null }] });
    const resolved = resolveUseEverywhereLinks(workflow([live, dead, ue, consumer], [[10, 1, 0, 3, 0, 'MODEL'], [11, 2, 0, 3, 1, 'MODEL']]));
    expect(resolved.has(ueSlotKey(4, 0))).toBe(false);
  });

  it('restricts to every group holding the controller, nested ones included', () => {
    const { wf } = broadcastFixture({ controllerProps: { ue_properties: { group_restricted: 1 } } });
    wf.nodes[1].pos = [50, 50]; wf.nodes[1].size = [20, 20];
    wf.nodes[2].pos = [300, 300]; wf.nodes[2].size = [20, 20];
    wf.groups = [
      { id: 1, title: 'Outer', bounding: [0, 0, 500, 500] },
      { id: 2, title: 'Inner', bounding: [10, 10, 100, 100] },
    ] as Workflow['groups'];
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
  });

  it('matches a group regex on any group holding the receiver, not only the innermost', () => {
    const { wf } = broadcastFixture({ controllerProps: { ue_properties: { group_regex: '^Outer$' } } });
    wf.nodes[2].pos = [50, 50]; wf.nodes[2].size = [20, 20];
    wf.groups = [
      { id: 1, title: 'Outer', bounding: [0, 0, 500, 500] },
      { id: 2, title: 'Inner', bounding: [10, 10, 100, 100] },
    ] as Workflow['groups'];
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
  });

  it('reads a pre-7.0 Anything Everywhere? regex from its widgets', () => {
    const { wf } = broadcastFixture();
    wf.nodes[1].type = 'Anything Everywhere?';
    wf.nodes[1].widgets_values = ['', '^clip$', ''];
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(false);
    wf.nodes[1].widgets_values = ['', '^model$', ''];
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
    // A 7.0+ node keeps its regexes in ue_properties; the hidden widgets are stale.
    wf.nodes[1].properties = { ue_properties: { version: '7.5.2' } };
    wf.nodes[1].widgets_values = ['', '^clip$', ''];
    expect(resolveUseEverywhereLinks(wf).has(ueSlotKey(3, 0))).toBe(true);
  });

  it("feeds an unconnected output of the subgraph from the definition's own broadcast", () => {
    const wf = {
      ...workflow([
        node({ id: 1, type: 'sg', outputs: [{ name: 'MODEL', type: 'MODEL', links: [30] }] }),
        node({ id: 2, type: 'Consumer', inputs: [{ name: 'model', type: 'MODEL', link: 30 }] }),
      ], [[30, 1, 0, 2, 0, 'MODEL']]),
      last_link_id: 30,
      definitions: {
        subgraphs: [{
          id: 'sg',
          name: 'SG',
          inputs: [],
          outputs: [{ name: 'MODEL', type: 'MODEL', linkIds: [] }],
          nodes: [
            node({ id: 11, type: 'Source', outputs: [{ name: 'MODEL', type: 'MODEL', links: [20] }] }),
            node({ id: 12, type: 'Anything Everywhere', inputs: [{ name: 'anything', type: 'MODEL', link: 20 }] }),
          ],
          links: [{ id: 20, origin_id: 11, origin_slot: 0, target_id: 12, target_slot: 0, type: 'MODEL' }],
        }],
      },
    } as Workflow;
    const sg = addUseEverywhereLinks(wf, null).definitions!.subgraphs![0];
    expect(sg.links).toContainEqual({ id: 31, origin_id: 11, origin_slot: 0, target_id: -20, target_slot: 0, type: 'MODEL' });
    expect(sg.outputs![0].linkIds).toEqual([31]);
    expect(sg.nodes.find((n) => n.id === 11)!.outputs[0].links).toEqual([20, 31]);
  });
});
