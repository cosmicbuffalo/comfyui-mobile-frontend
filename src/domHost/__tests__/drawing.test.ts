/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LGraph, LGraphNode } from '../runtime/litegraph';
import { arrangeWidgets, drawsOnNode, freeArea } from '../layout';
import { drawNode, nodePointer } from '../drawNode';
import { onNodeRedraw } from '../runtime/redraw';
import { app } from '../runtime/app';
import { recordMissing } from '../runtime/tracking';

vi.mock('../runtime/chrome', async (importOriginal) => ({ ...(await importOriginal<typeof import('../runtime/chrome')>()), showToast: vi.fn() }));
const { showToast } = await import('../runtime/chrome');
const { nodeMenuItems } = await import('../nodeMenu');

function node(height = 300) {
  const n: any = new LGraphNode('t');
  n.addWidget('number', 'feather', 0, () => {}, {});
  n.addWidget('button', 'Undo', null, () => {}, { serialize: false });
  n.size = [300, height];
  return n;
}

afterEach(() => { (app.extensions as any[]).length = 0; vi.mocked(showToast).mockClear(); });

describe('drawing on a node', () => {
  it('tells each widget where it sits, as stock\'s layout does, and finds the room below them', () => {
    const n = node();
    const layout = arrangeWidgets(n);
    expect(n.widgets.map((w: any) => [w.y, w.last_y])).toEqual([[2, 2], [26, 26]]);
    expect(n.widgets[0].computedHeight).toBe(24);
    expect(freeArea(layout)).toEqual({ top: 50, height: 250 });
    expect(drawsOnNode(n)).toBe(false);
    n.onDrawForeground = () => {};
    expect(drawsOnNode(n)).toBe(true);
  });

  it('draws background then foreground, with the widgets placed, and stops calling a hook that throws', () => {
    const n = node();
    const calls: string[] = [];
    n.onDrawBackground = (ctx: unknown) => calls.push(`bg ${ctx === 'ctx'}`);
    n.onDrawForeground = function (this: any) { calls.push(`fg y=${this.widgets[1].last_y}`); };
    expect(drawNode(n, 'ctx' as any, {} as any)).toBe(true);
    expect(calls).toEqual(['bg true', 'fg y=26']);
    n.onDrawForeground = () => { throw new Error('boom'); };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(drawNode(n, 'ctx' as any, {} as any)).toBe(false);
    expect(drawNode(n, 'ctx' as any, {} as any)).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('ignores redraw requests a draw hook makes, and passes others on', () => {
    const n = node();
    const redraws = vi.fn();
    const off = onNodeRedraw(n, redraws);
    n.onDrawForeground = function (this: any) { this.setDirtyCanvas(true, true); };
    drawNode(n, {} as any, {} as any);
    expect(redraws).not.toHaveBeenCalled();
    n.setDirtyCanvas(true, true);
    expect(redraws).toHaveBeenCalledTimes(1);
    off();
  });

  it('hands the node its pointer in body coordinates, captured while it takes it', () => {
    const n = node();
    n.pos = [100, 50];
    const seen: unknown[] = [];
    n.onMouseDown = (e: any, pos: number[]) => { seen.push(['down', pos, e.canvasX, e.canvasY]); return true; };
    n.onMouseMove = (_e: unknown, pos: number[]) => { seen.push(['move', pos]); return true; };
    n.onMouseUp = () => { seen.push(['up']); return true; };
    expect(nodePointer(n, 'down', new MouseEvent('pointerdown'), [10, 80])).toBe(true);
    expect((app.canvas as any).node_capturing_input).toBe(n);
    nodePointer(n, 'move', new MouseEvent('pointermove'), [12, 82]);
    nodePointer(n, 'up', new MouseEvent('pointerup'), [12, 82]);
    expect(seen).toEqual([['down', [10, 80], 110, 130], ['move', [12, 82]], ['up']]);
    expect((app.canvas as any).node_capturing_input).toBeNull();
  });
});

describe('a node\'s menu entries', () => {
  it('collects the node\'s own entries and the extensions\', as stock does', () => {
    const n = node();
    const done: string[] = [];
    n.getExtraMenuOptions = (_canvas: unknown, options: any[]) => { options.push({ content: 'Edit note', callback: () => done.push('edit') }); };
    (app.extensions as any[]).push({ name: 'x', getNodeMenuItems: (target: unknown) => (target === n ? [null, { content: 'Reload', callback: () => done.push('reload') }] : []) });
    const items = nodeMenuItems(n, 'root/node:1');
    expect(items.map((i) => i?.content ?? null)).toEqual(['Edit note', null, 'Reload']);
    items[0].callback();
    items[2].callback();
    expect(done).toEqual(['edit', 'reload']);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('leaves out entries that only work on the desktop canvas, and a submenu they were all of', () => {
    const n = node();
    n.getExtraMenuOptions = (_canvas: unknown, options: any[]) => {
      options.push({ content: 'Queue Selected Output Nodes (rgthree) &nbsp;' }, null, { content: 'Swap width/height' });
    };
    (app.extensions as any[]).push({
      name: 'x',
      getNodeMenuItems: () => [
        { content: 'Recreate node', has_submenu: true, submenu: { options: [{ content: 'Keep widget values' }] } },
        null,
        { content: '\u{1F451} Pixaroma Node Colors (\\)' },
        { content: 'Pack tools', has_submenu: true, submenu: { options: [{ content: 'Node Dimensions' }, { content: 'Reload Node' }] } },
        { content: 'Other tools', has_submenu: true, submenu: { options: [{ content: 'Reload Node' }, null, { content: 'Clear list' }] } },
      ],
    });
    const items = nodeMenuItems(n, 'root/node:1');
    expect(items.map((i) => i?.content ?? null)).toEqual(['Swap width/height', null, 'Other tools']);
    expect(items[2].submenu.options.map((i: any) => i.content)).toEqual(['Clear list']);
  });

  it('offers nothing on a reroute, and leaves out a pack\'s swap entries by the start of their label', () => {
    const reroute = node();
    reroute.type = 'Reroute (rgthree)';
    reroute.getExtraMenuOptions = (_canvas: unknown, options: any[]) => { options.push({ content: 'Static Width' }); };
    expect(nodeMenuItems(reroute, 'root/node:1')).toEqual([]);
    const n = node();
    n.getExtraMenuOptions = (_canvas: unknown, options: any[]) => {
      options.push({ content: '\u21AA\uFE0F Swap EasyLoader' }, { content: '\u270F\uFE0F Add \u{1D687} input...' }, { content: 'Swap width/height' });
    };
    expect(nodeMenuItems(n, 'root/node:1').map((i) => i.content)).toEqual(['Swap width/height']);
  });

  it('says so when an entry adds a node, and keeps the node out of the graph', () => {
    const n = node();
    const graph = new LGraph();
    graph.__host = { unsupported: (feature) => recordMissing(feature), markGraphDirty() {} };
    graph.attach(n);
    const added = new LGraphNode('added');
    n.getExtraMenuOptions = (_canvas: unknown, options: any[]) => { options.push({ content: 'Add helper', callback: () => { graph.add(added); } }); };
    nodeMenuItems(n, 'root/node:1')[0].callback();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ severity: 'warn' }));
    expect(graph.nodes).toEqual([n]);
  });

  it('says so when an entry needs something mobile does not do', () => {
    const n = node();
    n.getExtraMenuOptions = (_canvas: unknown, options: any[]) => { options.push({ content: 'Add paired node', callback: () => recordMissing('graph.add') }); };
    nodeMenuItems(n, 'root/node:1')[0].callback();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ severity: 'warn' }));
  });
});
