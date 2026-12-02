import { afterEach, expect, it, vi } from 'vitest';
import { mountPack, packNode, packType } from './packControlHarness';

const type = packType('MaskRectArea', {
  x: ['INT', { default: 0, min: 0, max: 100, step: 1 }],
  y: ['INT', { default: 0, min: 0, max: 100, step: 1 }],
  width: ['INT', { default: 50, min: 0, max: 100, step: 1 }],
  height: ['INT', { default: 50, min: 0, max: 100, step: 1 }],
  blur_radius: ['INT', { default: 0, min: 0, step: 1 }],
});
let mounted: Awaited<ReturnType<typeof mountPack>>;
afterEach(async () => { await mounted?.close(); vi.unstubAllGlobals(); });

it('mirrors a widget edit into the node.properties the server prefers at execution time', async () => {
  // A node a desktop user already positioned once: widgets and properties
  // (x/y/w/h/blur_radius) agree, as desktop's onNodeCreated leaves them.
  mounted = await mountPack(packNode(type.name, [10, 20, 30, 40, 0], { x: 10, y: 20, w: 30, h: 40, blur_radius: 0 }), type);
  await mounted.edit('x', '15');
  expect(mounted.current().widgets_values).toEqual([15, 20, 30, 40, 0]);
  // create_mask() on the server reads these properties FIRST and overrides
  // whatever was in the prompt's widget inputs when they're present -- so if
  // mobile only touched the widget, the server would silently keep running
  // the stale x=10 rectangle no matter what the card shows.
  expect(mounted.current().properties).toEqual({ x: 15, y: 20, w: 30, h: 40, blur_radius: 0 });
});

it('maps width/height widgets to the w/h property keys, not their own names', async () => {
  mounted = await mountPack(packNode(type.name, [0, 0, 50, 50, 0], { x: 0, y: 0, w: 50, h: 50, blur_radius: 0 }), type);
  await mounted.edit('width', '80');
  expect(mounted.current().properties).toEqual({ x: 0, y: 0, w: 80, h: 50, blur_radius: 0 });
  await mounted.edit('blur_radius', '12');
  expect(mounted.current().properties).toEqual({ x: 0, y: 0, w: 80, h: 50, blur_radius: 12 });
  expect(mounted.current().widgets_values).toEqual([0, 0, 80, 50, 12]);
});

it('draws the preview rectangle from the current x/y/width/height widgets', async () => {
  mounted = await mountPack(packNode(type.name, [10, 20, 30, 40, 0]), type);
  const rect = mounted.host.querySelector('.mask-rect-area-preview rect')!;
  expect(rect.getAttribute('x')).toBe('10');
  expect(rect.getAttribute('y')).toBe('20');
  expect(rect.getAttribute('width')).toBe('30');
  expect(rect.getAttribute('height')).toBe('40');
  await mounted.edit('y', '55');
  expect(mounted.host.querySelector('.mask-rect-area-preview rect')!.getAttribute('y')).toBe('55');
});

it('still writes widgets_values on a freshly-created node with no properties yet', async () => {
  mounted = await mountPack(packNode(type.name, [0, 0, 50, 50, 0]), type);
  expect(mounted.current().properties).toEqual({});
  await mounted.edit('x', '5');
  expect(mounted.current().widgets_values).toEqual([5, 0, 50, 50, 0]);
  expect(mounted.current().properties).toEqual({ x: 5, y: 0, w: 50, h: 50, blur_radius: 0 });
});
