import { describe, it, expect } from 'vitest';
import {
  findSeedWidgetIndex,
  findSeedControlWidgetIndex,
  hasSeedControlWidget,
  isSpecialSeedValue,
  getSpecialSeedMode,
  getSpecialSeedValueForMode,
  getSeedRandomBounds,
  generateSeedFromNode,
  clampSeedToNodeBounds,
  RGTHREE_SEED_NODE_TYPE,
  SPECIAL_SEED_RANDOM,
  SPECIAL_SEED_INCREMENT,
  SPECIAL_SEED_DECREMENT,
  DEFAULT_SPECIAL_SEED_RANGE
} from '../seedUtils';
import type { NodeTypes, WorkflowNode } from '@/api/types';
import { isSeedInputName, mentionsSeed } from '@/utils/seedUtils';

function makeSeedNode(type: string, widgetsValues: unknown[]): WorkflowNode {
  return {
    id: 1,
    type,
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: widgetsValues,
  } as unknown as WorkflowNode;
}

// A node whose seed input caps at 2^32-1 (like SeedVR2), vs the default 2^50 range.
const cappedSeedNodeTypes: NodeTypes = {
  CappedSeedNode: {
    input: { required: { seed: ['INT', { min: 0, max: 4294967295 }] } },
    output: [],
    output_name: [],
    name: 'CappedSeedNode', display_name: 'CappedSeedNode',
    description: '', python_module: '', category: 'test',
  },
} as unknown as NodeTypes;

describe('seed bounds respect the node input max', () => {
  it('generateSeedFromNode never exceeds the node-declared seed max', () => {
    const node = makeSeedNode('CappedSeedNode', [0, 'randomize']);
    for (let i = 0; i < 200; i += 1) {
      const seed = generateSeedFromNode(cappedSeedNodeTypes, node);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThanOrEqual(4294967295);
    }
  });

  it('clampSeedToNodeBounds clamps an out-of-range seed to the node max', () => {
    const node = makeSeedNode('CappedSeedNode', [0, 'increment']);
    expect(clampSeedToNodeBounds(283905968141975, cappedSeedNodeTypes, node)).toBe(4294967295);
    expect(clampSeedToNodeBounds(-5, cappedSeedNodeTypes, node)).toBe(0);
    expect(clampSeedToNodeBounds(123, cappedSeedNodeTypes, node)).toBe(123);
  });

  it('applies the universal 2^32-1 ceiling under a huge declared max', () => {
    // A seed PROVIDER with a huge (or absent) declared max still feeds
    // consumers that may cap at 2^32-1; a legacy over-max seed on increment
    // must converge into the safe range instead of staying over-max forever.
    const noBoundsTypes = {
      FreeSeedNode: {
        input: { required: { seed: ['INT', { min: 0, max: 2 ** 64 }] } },
        output: [], output_name: [], name: 'FreeSeedNode', display_name: 'FreeSeedNode',
        description: '', python_module: '', category: 'test',
      },
    } as unknown as NodeTypes;
    const node = makeSeedNode('FreeSeedNode', [0, 'increment']);
    expect(clampSeedToNodeBounds(283905968141975, noBoundsTypes, node)).toBe(4294967295);
    expect(clampSeedToNodeBounds(123, noBoundsTypes, node)).toBe(123);
  });

  it('caps a generated seed at the universal 2^32-1 ceiling under a huge declared max', () => {
    // A seed provider (Seed (rgthree) / primitive) feeds its value to consumers
    // by connection, where the consumer's max isn't known. Generating must stay
    // within the safe universal ceiling so a 2^32-capped consumer (e.g. Qwen-VL)
    // doesn't get rejected at validation.
    const noBoundsTypes = {
      FreeSeedNode: {
        input: { required: { seed: ['INT', { min: 0, max: 2 ** 64 }] } },
        output: [], output_name: [], name: 'FreeSeedNode', display_name: 'FreeSeedNode',
        description: '', python_module: '', category: 'test',
      },
    } as unknown as NodeTypes;
    const node = makeSeedNode('FreeSeedNode', [0, 'randomize']);
    for (let i = 0; i < 200; i += 1) {
      const seed = generateSeedFromNode(noBoundsTypes, node);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThanOrEqual(4294967295);
    }
  });

  it('keeps a seed with no declared bounds inside the widget default 0..2048, as stock does', () => {
    const types = {
      Source: { input: { required: { seed: ['INT', {}] } }, output: [], output_name: [], name: 'Source', display_name: 'Source', description: '', python_module: '', category: 'test' },
    } as unknown as NodeTypes;
    const node = makeSeedNode('Source', [0, 'randomize']);
    for (let i = 0; i < 200; i += 1) expect(generateSeedFromNode(types, node)).toBeLessThanOrEqual(2048);
    expect(clampSeedToNodeBounds(5000, types, node)).toBe(2048);
    expect(clampSeedToNodeBounds(-5, types, node)).toBe(0);
  });

  it('generates whole-number seeds', () => {
    // object_info carries the input's real step (default 1); the old /10
    // scaling snapped randomized seeds to multiples of 0.1 and queued values
    // like 1370518175.6 — hidden by the server's int() coercion, but shown in
    // the widget and kept forever by increment.
    const node = makeSeedNode('CappedSeedNode', [0, 'randomize']);
    for (let i = 0; i < 200; i += 1) {
      expect(Number.isInteger(generateSeedFromNode(cappedSeedNodeTypes, node))).toBe(true);
    }
  });

  it('snaps generated seeds to a declared whole-number step', () => {
    const steppedTypes = {
      SteppedSeedNode: {
        input: { required: { seed: ['INT', { min: 0, max: 4294967295, step: 8 }] } },
        output: [], output_name: [], name: 'SteppedSeedNode', display_name: 'SteppedSeedNode',
        description: '', python_module: '', category: 'test',
      },
    } as unknown as NodeTypes;
    const node = makeSeedNode('SteppedSeedNode', [0, 'randomize']);
    for (let i = 0; i < 200; i += 1) {
      expect(generateSeedFromNode(steppedTypes, node) % 8).toBe(0);
    }
  });
});

describe('isSpecialSeedValue', () => {
  it('returns true for -1, -2, -3', () => {
    expect(isSpecialSeedValue(-1)).toBe(true);
    expect(isSpecialSeedValue(-2)).toBe(true);
    expect(isSpecialSeedValue(-3)).toBe(true);
  });

  it('returns false for other values', () => {
    expect(isSpecialSeedValue(0)).toBe(false);
    expect(isSpecialSeedValue(1)).toBe(false);
    expect(isSpecialSeedValue(-4)).toBe(false);
    expect(isSpecialSeedValue(42)).toBe(false);
  });
});

describe('getSpecialSeedMode', () => {
  it('maps special seed values to modes', () => {
    expect(getSpecialSeedMode(SPECIAL_SEED_RANDOM)).toBe('randomize');
    expect(getSpecialSeedMode(SPECIAL_SEED_INCREMENT)).toBe('increment');
    expect(getSpecialSeedMode(SPECIAL_SEED_DECREMENT)).toBe('decrement');
  });

  it('returns null for non-special values', () => {
    expect(getSpecialSeedMode(0)).toBeNull();
    expect(getSpecialSeedMode(42)).toBeNull();
  });
});

describe('getSpecialSeedValueForMode', () => {
  it('maps modes to special seed values', () => {
    expect(getSpecialSeedValueForMode('randomize')).toBe(SPECIAL_SEED_RANDOM);
    expect(getSpecialSeedValueForMode('increment')).toBe(SPECIAL_SEED_INCREMENT);
    expect(getSpecialSeedValueForMode('decrement')).toBe(SPECIAL_SEED_DECREMENT);
  });

  it('returns null for fixed mode', () => {
    expect(getSpecialSeedValueForMode('fixed')).toBeNull();
  });

  it('round-trips with getSpecialSeedMode', () => {
    for (const mode of ['randomize', 'increment', 'decrement'] as const) {
      const value = getSpecialSeedValueForMode(mode);
      expect(value).not.toBeNull();
      expect(getSpecialSeedMode(value!)).toBe(mode);
    }
  });
});

describe('getSeedRandomBounds', () => {
  const makeNode = (props?: Record<string, unknown>) =>
    ({ properties: props } as Parameters<typeof getSeedRandomBounds>[0]);

  it('uses defaults when no properties set', () => {
    const result = getSeedRandomBounds(makeNode());
    expect(result).toEqual({ min: 0, max: DEFAULT_SPECIAL_SEED_RANGE });
  });

  it('uses custom min/max from properties', () => {
    const result = getSeedRandomBounds(makeNode({ randomMin: 10, randomMax: 100 }));
    expect(result).toEqual({ min: 10, max: 100 });
  });

  it('clamps to DEFAULT_SPECIAL_SEED_RANGE bounds', () => {
    const result = getSeedRandomBounds(makeNode({
      randomMin: -DEFAULT_SPECIAL_SEED_RANGE * 2,
      randomMax: DEFAULT_SPECIAL_SEED_RANGE * 2
    }));
    expect(result.min).toBe(-DEFAULT_SPECIAL_SEED_RANGE);
    expect(result.max).toBe(DEFAULT_SPECIAL_SEED_RANGE);
  });

  it('swaps min and max when min > max', () => {
    const result = getSeedRandomBounds(makeNode({ randomMin: 100, randomMax: 10 }));
    expect(result).toEqual({ min: 10, max: 100 });
  });

  it('handles non-finite values gracefully', () => {
    const result = getSeedRandomBounds(makeNode({ randomMin: NaN, randomMax: Infinity }));
    expect(result).toEqual({ min: 0, max: DEFAULT_SPECIAL_SEED_RANGE });
  });
});

describe('hasSeedControlWidget', () => {
  it('returns false for rgthree Seed regardless of widget value', () => {
    const node = makeSeedNode(RGTHREE_SEED_NODE_TYPE, [-1]);
    expect(hasSeedControlWidget(node, undefined)).toBe(false);
    expect(hasSeedControlWidget(node, '')).toBe(false);
    expect(hasSeedControlWidget(node, 'randomize')).toBe(false);
  });

  it('returns false for blank/missing values on other node types', () => {
    const node = makeSeedNode('KSampler', [123]);
    expect(hasSeedControlWidget(node, undefined)).toBe(false);
    expect(hasSeedControlWidget(node, null)).toBe(false);
    expect(hasSeedControlWidget(node, '')).toBe(false);
  });

  it('returns true when a non-empty control mode string is present', () => {
    const node = makeSeedNode('KSampler', [123, 'fixed']);
    expect(hasSeedControlWidget(node, 'fixed')).toBe(true);
    expect(hasSeedControlWidget(node, 'randomize')).toBe(true);
  });

  it("returns false when the next slot is another widget's string", () => {
    // A node's own JSON state can follow its seed, and is not a control.
    const state = '{"mode":"random","last_seed":"1","recent":["1"]}';
    const node = makeSeedNode('KSampler', [1, state, '']);
    expect(hasSeedControlWidget(node, state)).toBe(false);
    expect(hasSeedControlWidget(node, 'bilinear')).toBe(false);
  });

  it('returns false for non-string control values', () => {
    const node = makeSeedNode('KSampler', [123, 0]);
    expect(hasSeedControlWidget(node, 0)).toBe(false);
    expect(hasSeedControlWidget(node, 42)).toBe(false);
    expect(hasSeedControlWidget(node, true)).toBe(false);
  });
});

describe('findSeedControlWidgetIndex', () => {
  it('returns null when no control_after_generate descriptor is present', () => {
    // Regression for issue #69: a subgraph placeholder's widget descriptor
    // list for [noise_seed, unet_name, clip_name, ...] has no control widget
    // at all -- the naive "next widget" guess must not be used as a fallback.
    const descriptors = [
      { name: 'noise_seed', type: 'INT', widgetIndex: 4 },
      { name: 'unet_name', type: 'COMBO', widgetIndex: 5 },
      { name: 'clip_name', type: 'COMBO', widgetIndex: 6 },
    ];
    expect(findSeedControlWidgetIndex(descriptors)).toBeNull();
  });

  it('finds a genuinely promoted control_after_generate descriptor by name', () => {
    const descriptors = [
      { name: 'seed', type: 'INT', widgetIndex: 0 },
      { name: 'control_after_generate', type: 'COMBO', widgetIndex: 10000 },
    ];
    expect(findSeedControlWidgetIndex(descriptors)).toBe(10000);
  });

  it('matches a titled proxy descriptor via its base name after ": "', () => {
    const descriptors = [
      { name: 'RandomNoise: noise_seed', type: 'INT', widgetIndex: 10000 },
      { name: 'RandomNoise: control_after_generate', type: 'COMBO', widgetIndex: 10001 },
    ];
    expect(findSeedControlWidgetIndex(descriptors)).toBe(10001);
  });

  it('returns null for an undefined or empty descriptor list', () => {
    expect(findSeedControlWidgetIndex(undefined)).toBeNull();
    expect(findSeedControlWidgetIndex([])).toBeNull();
  });
});

describe('findSeedWidgetIndex', () => {
  it('resolves seed index from provided widget descriptors when node type metadata is unavailable', () => {
    const workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [{
        id: 1,
        type: 'subgraph-placeholder',
        pos: [0, 0] as [number, number],
        size: [200, 100] as [number, number],
        flags: {},
        order: 0,
        mode: 0,
        inputs: [],
        outputs: [],
        properties: {},
        widgets_values: [123, 'fixed'],
      }],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };
    const node = workflow.nodes[0];

    const seedIndex = findSeedWidgetIndex(
      workflow,
      null,
      node,
      {
        widgetDescriptors: [
          { name: 'steps', type: 'INT', widgetIndex: 0 },
          { name: 'seed', type: 'INT', widgetIndex: 3 },
        ],
      }
    );

    expect(seedIndex).toBe(3);
  });

  it('uses canonical input identity after a promoted seed is relabelled', () => {
    const workflow = {
      last_node_id: 1,
      last_link_id: 0,
      nodes: [{
        id: 1,
        type: 'subgraph-placeholder',
        pos: [0, 0] as [number, number],
        size: [200, 100] as [number, number],
        flags: {},
        order: 0,
        mode: 0,
        inputs: [],
        outputs: [],
        properties: {},
        widgets_values: [123],
      }],
      links: [],
      groups: [],
      config: {},
      version: 1,
    };

    expect(findSeedWidgetIndex(workflow, null, workflow.nodes[0], {
      widgetDescriptors: [{
        name: 'Interpolation seed',
        inputName: 'seed',
        type: 'INT',
        widgetIndex: 0,
      }],
    })).toBe(0);
  });
});


describe('the two seed-name predicates diverge on purpose', () => {
  // Same question, two different jobs: which prompt-input VALUE is a seed
  // (narrow), vs which widget SLOT might the seed write path touch (broad).
  // A caller grabbing the wrong one corrupts seeds subtly — these pin the
  // boundary so the divergence stays deliberate.
  it('narrow accepts only names that hold the executed seed', () => {
    for (const name of ['seed', 'noise_seed', 'rand_seed', 'SEED']) {
      expect(isSeedInputName(name)).toBe(true);
      expect(mentionsSeed(name)).toBe(true);
    }
  });

  it('broad also matches slot names the narrow one must reject', () => {
    for (const name of ['seed_mode', 'seed_offset', 'seed_value', 'Noise Seed']) {
      expect(isSeedInputName(name)).toBe(false);
      expect(mentionsSeed(name)).toBe(true);
    }
  });

  it('neither matches an unrelated widget', () => {
    expect(isSeedInputName('steps')).toBe(false);
    expect(mentionsSeed('steps')).toBe(false);
  });
});
