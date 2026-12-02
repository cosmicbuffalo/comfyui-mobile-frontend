import { describe, expect, it } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { LGraphNode } from '../runtime/litegraph';
import { MAX_INLINE_SCALE, declaredMinWidth, layoutNode, planInline } from '../layout';
import { NATIVE_NODE_TYPES } from '../nativeNodeTypes.generated';
// @ts-expect-error -- a plain .mjs build script, untyped
import { scanNativeNodeTypes } from '../../../scripts/native-node-types.mjs';

function nodeWith(size: [number, number]) {
  const node = new LGraphNode('Test');
  node.size = size;
  node.outputs.push({ name: 'out', type: 'STRING', links: null });
  return node;
}

function domWidget(node: LGraphNode, options: Record<string, unknown> = {}) {
  return node.addDOMWidget('panel', 'panel', document.createElement('div'), options);
}

describe('layoutNode', () => {
  it('gives fixed widgets their height and DOM widgets the rest, within their bounds', () => {
    const node = nodeWith([300, 400]);
    node.addWidget('number', 'n', 1, () => {}, {});
    const a = domWidget(node, { getMinHeight: () => 60, getMaxHeight: () => 100 });
    const b = domWidget(node, { getMinHeight: () => 50 });
    const layout = layoutNode(node);
    const byWidget = new Map(layout.widgets.map((w) => [w.widget, w]));
    // 400 - (1 slot row * 20 + 2) - (20 + 4) = 354 to share: a caps at 100, b takes the rest.
    expect(byWidget.get(a)!.height).toBeCloseTo(100);
    expect(byWidget.get(b)!.height).toBeCloseTo(254);
    expect(byWidget.get(b)!.y).toBeCloseTo(22 + 24 + 100);
  });

  it('gives a DOM widget with its own computeSize that height, as stock does', () => {
    const node = nodeWith([300, 400]);
    const fixed = domWidget(node);
    // A timeline panel sizing itself: stock asks computeSize before computeLayoutSize.
    fixed.computeSize = () => [300, 600];
    const rest = domWidget(node, { getMinHeight: () => 50 });
    const byWidget = new Map(layoutNode(node).widgets.map((w) => [w.widget, w]));
    expect(byWidget.get(fixed)).toMatchObject({ height: 604, dom: true });
    // The node grows to fit both; the other still gets its share.
    expect(byWidget.get(rest)!.height).toBeGreaterThanOrEqual(rest.computeLayoutSize(node).minHeight);
    expect(byWidget.get(rest)!.y).toBeCloseTo(byWidget.get(fixed)!.y + 604);
  });

  it('never shrinks a DOM widget below its minimum', () => {
    const node = nodeWith([300, 60]);
    const a = domWidget(node, { getMinHeight: () => 200 });
    expect(layoutNode(node).widgets.find((w) => w.widget === a)!.height).toBeGreaterThanOrEqual(200);
  });
});

describe('planInline', () => {
  it('lays a stretching panel out at the card width', () => {
    const node = nodeWith([500, 300]);
    const w = domWidget(node, { getMinHeight: () => 80 });
    const plan = planInline(node, [w], 360, 800);
    expect(plan.fits).toBe(true);
    expect(plan.slots[w.id]).toMatchObject({ width: 360, scale: 1 });
    expect(plan.slots[w.id].height).toBeGreaterThanOrEqual(80);
  });

  it('scales a panel slightly wider than the card down to fit it', () => {
    const node = nodeWith([400, 300]);
    const w = domWidget(node);
    node.computeSize = () => [400, 300];
    // 400 less two 10px margins, into 360.
    expect(planInline(node, [w], 360, 800).slots[w.id]).toMatchObject({ width: 380, scale: 360 / 380 });
  });

  it('sends a panel that would shrink too far to the full view', () => {
    const node = nodeWith([500, 300]);
    const w = domWidget(node);
    node.computeSize = () => [500, 300];
    expect(declaredMinWidth(node, [w])).toBe(500);
    expect(planInline(node, [w], 360, 800)).toMatchObject({ fits: false, reason: 'width' });
  });

  it('honours a DOM widget minNodeSize', () => {
    const node = nodeWith([200, 300]);
    const w = domWidget(node);
    w.options.minNodeSize = [520, 0];
    expect(planInline(node, [w], 360, 800).fits).toBe(false);
  });

  it('scales a fixed-width element up to fill a wider card, within a limit', () => {
    const node = nodeWith([500, 300]);
    const w = domWidget(node);
    expect(planInline(node, [w], 734, 800, { [w.id]: 476 }).slots[w.id]).toMatchObject({ width: 476, scale: 734 / 476 });
    expect(planInline(node, [w], 1400, 800, { [w.id]: 476 }).slots[w.id].scale).toBe(MAX_INLINE_SCALE);
  });

  it('keeps the panel its full desktop height, however tall', () => {
    const node = nodeWith([500, 1100]);
    const w = domWidget(node, { getMinHeight: () => 200 });
    expect(planInline(node, [w], 734, 768).slots[w.id].height).toBeGreaterThan(768);
  });

  it('gives content taller than its share the room it needs', () => {
    const node = nodeWith([300, 120]);
    const w = domWidget(node, { getMinHeight: () => 50 });
    const share = planInline(node, [w], 360, 800).slots[w.id].height;
    expect(share).toBeLessThan(300);
    expect(planInline(node, [w], 360, 800, {}, { [w.id]: 300 }).slots[w.id].height).toBe(300);
  });

  it('sends a panel many screens tall to the full view', () => {
    const node = nodeWith([200, 300]);
    const w = domWidget(node, { getMinHeight: () => 5000 });
    expect(planInline(node, [w], 360, 800)).toMatchObject({ fits: false, reason: 'height' });
  });

  it('sends a fixed-height panel many screens tall to the full view', () => {
    const node = nodeWith([300, 400]);
    const w = domWidget(node, { getMinHeight: () => 50 });
    w.computeSize = () => [300, 3000];
    expect(planInline(node, [w], 360, 600)).toMatchObject({ fits: false, reason: 'height' });
  });

  it('sends panels that are tall together to the full view', () => {
    const node = nodeWith([300, 3000]);
    const a = domWidget(node, { getMinHeight: () => 50 });
    const b = domWidget(node, { getMinHeight: () => 50 });
    expect(planInline(node, [a], 360, 600).fits).toBe(true);
    expect(planInline(node, [a, b], 360, 600)).toMatchObject({ fits: false, reason: 'height' });
  });

  it('sends a panel whose measured content is many screens tall to the full view', () => {
    const node = nodeWith([300, 120]);
    const w = domWidget(node, { getMinHeight: () => 50 });
    expect(planInline(node, [w], 360, 600, {}, { [w.id]: 3000 })).toMatchObject({ fits: false, reason: 'height' });
  });
});

describe('native node types', () => {
  it('matches the controls registry and the rest of the UI (run scripts/native-node-types.mjs --write)', () => {
    expect([...NATIVE_NODE_TYPES]).toEqual(scanNativeNodeTypes());
  });

  it.each([
    'CR LoRA Stack',
    'Fast Bypasser (rgthree)',
    'Fast Groups Bypasser (rgthree)',
    'Fast Groups Muter (rgthree)',
    'Fast Muter (rgthree)',
    'LoRA Text Loader (LoraManager)',
    'Lora Loader (LoraManager)',
    'Lora Stacker (LoraManager)',
    'Power Lora Loader (rgthree)',
    'Power Puter (rgthree)',
    'Seed (rgthree)',
    'TriggerWord Toggle (LoraManager)',
    'WanVideo Lora Select (LoraManager)',
    'mxSlider',
  ])('uses only the native panel for %s', async (type) => {
    const { candidateTypes } = await import('../candidates');
    const workflow = { nodes: [{ id: 1, type, inputs: [], outputs: [] }], links: [] } as unknown as Workflow;
    const nodeTypes = { [type]: { python_module: 'custom_nodes.test_pack' } } as unknown as NodeTypes;
    expect({ native: NATIVE_NODE_TYPES.has(type), candidates: candidateTypes(workflow, nodeTypes) }).toEqual({
      native: true,
      candidates: [],
    });
  });

  it('includes the types the card draws by their output, not by name', async () => {
    const { candidateTypes } = await import('../candidates');
    // Its own text preview and image comparer: the pack's panel would draw a
    // second one. Deno's comparer fails the card's name test and keeps its panel.
    for (const type of ['ShowText|pysssss', 'easy showAnything', 'Display Any (rgthree)', 'Image Comparer (rgthree)', 'ImageComparer']) {
      expect(NATIVE_NODE_TYPES.has(type)).toBe(true);
    }
    const node = (id: number, type: string) => ({ id, type, inputs: [], outputs: [], properties: {}, widgets_values: [] });
    const workflow = { nodes: [node(1, 'ShowText|pysssss'), node(2, 'Image Comparer (rgthree)')], links: [] } as unknown as Workflow;
    const nodeTypes = { 'ShowText|pysssss': { python_module: 'custom_nodes.comfyui-custom-scripts' }, 'Image Comparer (rgthree)': { python_module: 'custom_nodes.rgthree-comfy' } } as unknown as NodeTypes;
    // So a workflow with only these loads no pack's scripts.
    expect(candidateTypes(workflow, nodeTypes)).toEqual([]);
    expect(NATIVE_NODE_TYPES.has('DenoImageCompare')).toBe(false);
  });

  it('leaves out the words a switch or comparison on some other `type` field names', () => {
    // Markdown token kinds, menu row kinds, file kinds: none is a node class.
    for (const word of ['text', 'image', 'link', 'strong', 'codeSpan', 'divider', 'file', 'directory', 'template', 'video']) {
      expect(NATIVE_NODE_TYPES.has(word)).toBe(false);
    }
  });
});
