/* eslint-disable @typescript-eslint/no-explicit-any */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LGraphNode } from '@/domHost/runtime/litegraph';
import { NodeSurface } from '../NodeSurface';

let host: HTMLDivElement; let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it('hands the node pointers on its drawn area in node body coordinates, at the scale it is shown', async () => {
  const node: any = new LGraphNode('t');
  node.size = [300, 400];
  const seen: unknown[] = [];
  node.onDrawForeground = () => {};
  node.onMouseDown = (_e: unknown, pos: number[]) => { seen.push(['down', pos]); return true; };
  node.onMouseMove = (_e: unknown, pos: number[]) => { seen.push(['move', pos]); return true; };
  node.onMouseUp = (_e: unknown, pos: number[]) => { seen.push(['up', pos]); return true; };
  // The area below the widgets (from y 100), shown at half size.
  await act(async () => root.render(<NodeSurface node={node} itemKey="root/node:1" top={100} height={300} width={300} displayWidth={150} />));
  const canvas = host.querySelector<HTMLCanvasElement>('canvas[data-node-surface]')!;
  expect(canvas.style.touchAction).toBe('none');
  canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 150, height: 150 }) as DOMRect;
  const fire = (type: string, x: number, y: number) => act(async () => { canvas.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y })); });
  await fire('pointerdown', 20, 30);
  await fire('pointermove', 30, 40);
  await fire('pointerup', 30, 40);
  expect(seen).toEqual([['down', [20, 120]], ['move', [40, 140]], ['up', [40, 140]]]);
});

it('takes no pointer when the node does not', async () => {
  const node: any = new LGraphNode('t');
  node.onDrawForeground = () => {};
  await act(async () => root.render(<NodeSurface node={node} itemKey="root/node:1" top={0} height={100} width={300} />));
  const canvas = host.querySelector<HTMLCanvasElement>('canvas[data-node-surface]')!;
  expect(canvas.style.touchAction).toBe('');
  expect(canvas.hasAttribute('data-panel-widget')).toBe(false);
});
