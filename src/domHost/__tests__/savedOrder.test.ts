/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, describe, expect, it } from 'vitest';
import type { WorkflowNode } from '@/api/types';
import { LGraphNode } from '../runtime/litegraph';
import { inSchemaOrder, savedOrder } from '../savedOrder';
import { clearLiveWidgetOrder, learnedWidgetOrderMap as savedWidgetOrderMap, setLiveWidgetOrder, withoutWidgetOrders } from '@/utils/workflowInputs/widgetOrders';

function node(...widgets: Array<[string, unknown, Record<string, unknown>?]>) {
  const n: any = new LGraphNode('t');
  n.serialize_widgets = true;
  for (const [name, value, extra] of widgets) Object.assign(n.addWidget('text', name, value, () => {}, {}), extra ?? {});
  return n;
}

afterEach(() => clearLiveWidgetOrder());

describe('saved widget order', () => {
  it('saves values at their widget index, with a hole for an unsaved widget, as stock does', () => {
    const n = node(['panel', '', { serialize: false }], ['first_pass', 'a'], ['steps', 4]);
    expect(n.serialize().widgets_values).toEqual([null, 'a', 4]);
    expect(savedOrder(n)).toEqual([null, 'first_pass', 'steps']);
  });

  it('leaves properties and values intact when a value accessor keeps its value in the properties', () => {
    const n = node(['a', 'x'], ['b', 'y']);
    n.properties = {};
    const a = n.widgets[0];
    Object.defineProperty(a, 'value', { configurable: true, get() { return n.properties.a; }, set(v) { n.properties.a = v; } });
    a.value = 'x';
    n.onSerialize = function (info: any) { info.widgets_values = [this.widgets[1].value, this.widgets[0].value]; };
    expect(savedOrder(n)).toEqual(['b', 'a']);
    expect(n.properties).toEqual({ a: 'x' });
    expect(a.value).toBe('x');
    expect(n.widgets[1].value).toBe('y');
  });

  it('reads the order an onSerialize writes, and leaves the values as they were', () => {
    const n = node(['use_pack', true], ['continue_video', false], ['shot', 3]);
    n.onSerialize = function (info: any) {
      const value = (name: string) => this.widgets.find((w: any) => w.name === name).value;
      info.widgets_values = ['shot', 'continue_video', 'use_pack'].map(value);
    };
    expect(savedOrder(n)).toEqual(['shot', 'continue_video', 'use_pack']);
    expect(n.widgets.map((w: any) => w.value)).toEqual([true, false, 3]);
  });

  it('leaves the node\'s properties as they were when onSerialize mirrors the probe values into them', () => {
    const n = node(['a', 'x'], ['b', 'y']);
    n.properties = { keep: 1 };
    n.onSerialize = function (info: any) {
      info.widgets_values = [this.widgets[1].value, this.widgets[0].value];
      this.properties.a = this.widgets[0].value;
      this.properties.b = this.widgets[1].value;
    };
    expect(savedOrder(n)).toEqual(['b', 'a']);
    expect(n.properties).toEqual({ keep: 1, a: 'x', b: 'y' });
  });

  it('finds where a rewritten save puts a stock text box, and leaves a pack\'s own DOM widget alone', () => {
    const n = node(['steps', 4]);
    const box = (name: string, extra: Record<string, unknown>) => {
      let held = name;
      n.widgets.push({ name, type: 'customtext', __dom: true, options: { getValue: () => held, setValue: (v: string) => { held = v; } }, get value() { return held; }, ...extra });
    };
    box('notes', { __schema: { inputName: 'notes', slot: 1 } });
    box('panel', {});
    n.onSerialize = function (info: any) { info.widgets_values = ['panel', 'notes', 'steps'].map((name) => this.widgets.find((w: any) => w.name === name).value); };
    expect(savedOrder(n)).toEqual([null, 'notes', 'steps']);
    expect(n.widgets.map((w: any) => w.value)).toEqual([4, 'notes', 'panel']);
  });

  it('tells schema order from an order that moves an input', () => {
    const n = node(['language', 'js'], ['code', 'x']);
    n.__schemaSlots = { code: 0 };
    expect(inSchemaOrder(n, savedOrder(n)!)).toBe(false);
    n.__schemaSlots = { code: 1 };
    expect(inSchemaOrder(n, savedOrder(n)!)).toBe(true);
  });
});

describe('where the app reads saved values', () => {
  const stored = (type: string, values: unknown[], itemKey = 'root/node:1') => ({ id: 1, itemKey, type, widgets_values: values } as unknown as WorkflowNode);

  it('reads what the host read off the node itself, schema order included', () => {
    expect(savedWidgetOrderMap(stored('Reordered', ['', 640, 480]))).toBeUndefined();
    setLiveWidgetOrder('root/node:1', 'Reordered', ['width', 'info', 'height']);
    expect(savedWidgetOrderMap(stored('Reordered', ['', 640, 480]))).toEqual({ width: 0, info: 1, height: 2 });
    setLiveWidgetOrder('root/node:1', 'Reordered', null);
    expect(savedWidgetOrderMap(stored('Reordered', ['', 640, 480]))).toBeNull();
    // Another node type at that key since: not this node's reading.
    setLiveWidgetOrder('root/node:1', 'Gone', ['x']);
    expect(savedWidgetOrderMap(stored('Reordered', ['', 640, 480]))).toBeUndefined();
  });

  it('applies no saved order while the host builds a node as stock does', () => {
    expect(withoutWidgetOrders(() => savedWidgetOrderMap(stored('Reordered', ['', 640, 480])))).toBeNull();
  });
});
