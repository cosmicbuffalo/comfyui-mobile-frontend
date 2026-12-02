import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow } from '@/api/types';
import { useRgthreeBookmarkShortcuts } from '@/hooks/useRgthreeBookmarkShortcuts';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { collectRgthreeBookmarks, keysFromShortcut } from '@/utils/rgthreeBookmarks';

function Harness({ visible }: { visible: boolean }) {
  useRgthreeBookmarkShortcuts(visible);
  return <input aria-label="Prompt" />;
}

const bookmark = (id: number, itemKey: string, shortcut: unknown) =>
  ({ id, itemKey, type: 'Bookmark (rgthree)', widgets_values: [shortcut, 1] });

const workflow = {
  nodes: [bookmark(1, 'root-one', '1'), bookmark(2, 'root-dollar', '$'), { id: 3, itemKey: 'sampler', type: 'KSampler', widgets_values: ['1'] }],
  definitions: { subgraphs: [{ id: 'inner', nodes: [bookmark(4, 'inner-chord', 'shift + c'), bookmark(5, 'inner-one', '1')] }] },
} as unknown as Workflow;

function key(type: 'keydown' | 'keyup', init: KeyboardEventInit, target: EventTarget = document.body): KeyboardEvent {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}
const tap = (init: KeyboardEventInit, target?: EventTarget) => {
  const down = key('keydown', init, target);
  key('keyup', init, target);
  return down;
};

describe('rgthree bookmark shortcuts', () => {
  let container: HTMLDivElement;
  let root: Root;
  const jump = vi.fn<(target: unknown) => void>();

  beforeEach(async () => {
    jump.mockClear();
    useWorkflowStore.setState({ workflow, jumpToWorkflowItem: jump });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(<Harness visible={true} />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('reads the pack\'s shortcut notation', () => {
    expect(keysFromShortcut('s')).toEqual(['S']);
    expect(keysFromShortcut('shift + c')).toEqual(['SHIFT', 'C']);
    expect(keysFromShortcut('+ + p')).toEqual(['+', 'P']);
    expect(keysFromShortcut('shift + + + @')).toEqual(['SHIFT', '+', '@']);
  });

  it('finds bookmark nodes in the root graph and inside subgraphs', () => {
    expect(collectRgthreeBookmarks(workflow).map((b) => b.itemKey)).toEqual(['root-one', 'root-dollar', 'inner-chord', 'inner-one']);
  });

  it('goes to the bookmark whose key is pressed, the last one when several share it', () => {
    const event = tap({ key: '1' });
    expect(jump).toHaveBeenCalledExactlyOnceWith({ kind: 'node', itemKey: 'inner-one' });
    expect(event.defaultPrevented).toBe(true);
  });

  it('allows Shift on top of a key that needs it, and reads a chord', () => {
    key('keydown', { key: 'Shift', shiftKey: true });
    key('keydown', { key: '$', shiftKey: true });
    expect(jump).toHaveBeenLastCalledWith({ kind: 'node', itemKey: 'root-dollar' });
    key('keyup', { key: 'Shift' });
    key('keydown', { key: 'Shift', shiftKey: true });
    key('keydown', { key: 'C', shiftKey: true });
    expect(jump).toHaveBeenLastCalledWith({ kind: 'node', itemKey: 'inner-chord' });
  });

  it('does nothing while another key is held, while typing, or when the key is held down', () => {
    key('keydown', { key: 'Control', ctrlKey: true });
    key('keydown', { key: '1', ctrlKey: true });
    key('keyup', { key: '1' });
    key('keyup', { key: 'Control' });
    expect(tap({ key: '1' }, container.querySelector('input')!).defaultPrevented).toBe(false);
    expect(jump).not.toHaveBeenCalled();
    key('keydown', { key: '1' });
    key('keydown', { key: '1', repeat: true });
    expect(jump).toHaveBeenCalledTimes(1);
  });

  it('stops listening when the workflow panel is hidden', async () => {
    await act(async () => root.render(<Harness visible={false} />));
    tap({ key: '1' });
    expect(jump).not.toHaveBeenCalled();
  });
});
