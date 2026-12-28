import { describe, expect, it } from 'vitest';
import { useWorkflowUndoStore } from '@/hooks/useWorkflowUndo';
import { useWorkflowClipboardStore } from '@/hooks/useWorkflowClipboard';
import { current, edit, node, open, saved, store, workflow } from './helpers/savedValues';

// A file that carries maps must not have them outlive an edit on the way to
// another node, or back in time.
const loaded = [9, 'fixed', 23, 5.5, 'heun', false];
const edited = [5, 'increment', 31, 2, 'euler', true];
const NAMES = ['seed', 'control_after_generate', 'steps', 'cfg', 'name', 'add_noise'];
const file = () => workflow([node(1, 'Sampler', loaded, Object.fromEntries(NAMES.map((name, i) => [name, loaded[i]])))]);
const key = () => current().nodes[0].itemKey!;

/** Each saved node's two forms, which must say the same. */
function written() {
  return saved().nodes.map((out) => {
    const named = (out as unknown as { widgets_values_named: Record<string, unknown> }).widgets_values_named;
    expect(NAMES.map((name) => named[name])).toEqual(out.widgets_values);
    return out.widgets_values;
  });
}

describe('named values after an edit', () => {
  it('duplicate', () => {
    open(file());
    edit(1, edited);
    store().duplicateNode(key());
    expect(written()).toEqual([edited, edited]);
  });

  it('copy and paste', () => {
    open(file());
    edit(1, edited);
    store().copySelectedItems([key()]);
    expect(useWorkflowClipboardStore.getState().payload).toBeTruthy();
    store().pasteClipboard();
    expect(written()).toEqual([edited, edited]);
  });

  it('undo and redo', () => {
    open(file());
    edit(1, edited);
    useWorkflowUndoStore.getState().undo();
    expect(written()).toEqual([loaded]);
    useWorkflowUndoStore.getState().redo();
    expect(written()).toEqual([edited]);
  });
});
