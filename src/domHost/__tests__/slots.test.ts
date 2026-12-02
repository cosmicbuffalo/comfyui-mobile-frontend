/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import type { WorkflowNode } from '@/api/types';
import { planSlots, snapshotSlots } from '../slots';

const stored = (inputs: any[], outputs: any[] = []) => ({ id: 1, type: 'T', inputs, outputs } as unknown as WorkflowNode);
const standIn = (inputs: any[], outputs: any[] = []) => ({ inputs: inputs.map((i) => ({ ...i })), outputs: outputs.map((o) => ({ ...o })) });

describe('planSlots', () => {
  it('writes nothing when the stand-in only orders slots differently', () => {
    // The app saves a new node's inputs in schema order; stock puts sockets first.
    const store = stored([{ name: 'n', type: 'INT', link: null, widget: { name: 'n' } }, { name: 'image', type: 'IMAGE', link: null }]);
    const node = standIn([store.inputs[1], store.inputs[0]]);
    expect(planSlots(node, store, snapshotSlots(node, store))).toBeNull();
  });

  it('places a new slot after the one it follows, in the store\'s order', () => {
    const store = stored([{ name: 'n', type: 'INT', link: null, widget: { name: 'n' } }, { name: 'a', type: '*', link: 4 }]);
    const node = standIn([store.inputs[1], store.inputs[0]]);
    const snap = snapshotSlots(node, store);
    node.inputs.splice(1, 0, { name: 'b', type: '*', link: null, _private: 1, onX() {} });
    const edit = planSlots(node, store, snap)!;
    expect(edit.inputs!.from).toEqual([0, 1, null]);
    expect(edit.inputs!.slots.map((s) => s.name)).toEqual(['n', 'a', 'b']);
    expect(edit.inputs!.slots[2]).toEqual({ name: 'b', type: '*', link: null });
  });

  it('copies a label the extension set, and nothing the build set', () => {
    const store = stored([], [{ name: 'out', type: '*', links: [3] }]);
    const node = standIn([], [{ name: 'out', type: 'IMAGE', links: [3] }]);
    const snap = snapshotSlots(node, store);
    expect(planSlots(node, store, snap)).toBeNull();
    node.outputs[0].label = 'pixels';
    expect(planSlots(node, store, snap)!.outputs!.slots).toEqual([{ name: 'out', type: '*', links: [3], label: 'pixels' }]);
  });

  it('leaves slots the app expands itself to the app', () => {
    const store = stored([{ name: 'images.image_1', type: 'IMAGE', link: 2 }, { name: 'mode', type: 'COMBO', link: null, widget: { name: 'mode' } }]);
    // Stock's unexpanded autogrow slot, which this app never saves.
    const node = standIn([{ name: 'images', type: 'COMFY_AUTOGROW_V3', link: null }, store.inputs[1]]);
    const snap = snapshotSlots(node, store);
    expect(planSlots(node, store, snap)).toBeNull();
    node.inputs.push({ name: 'extra', type: 'IMAGE', link: null });
    expect(planSlots(node, store, snap)!.inputs!.slots.map((s) => s.name)).toEqual(['images.image_1', 'mode', 'extra']);
  });

  it('leaves a node whose saved file has no slot list alone', () => {
    const node = standIn([{ name: 'a', type: 'IMAGE', link: null }]);
    const store = { id: 1, type: 'T' } as unknown as WorkflowNode;
    expect(planSlots(node, store, snapshotSlots(node, store))).toBeNull();
  });
});
