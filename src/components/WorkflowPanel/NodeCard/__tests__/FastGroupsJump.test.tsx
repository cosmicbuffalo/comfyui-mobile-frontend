import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { FastGroupsBypasserControls } from '../FastGroupsBypasserControls';

/**
 * The bypasser's "Jump to" button goes through the shared jump: it opens the
 * group's ancestors and travels to its scope, and the group is often drawn on
 * a render that lands after that. The jump waits for it rather than looking
 * once, two frames in, and doing nothing when it is not there yet.
 */
const SG = 'sg-section';

describe('fast groups bypasser jump', () => {
  let container: HTMLDivElement;
  let root: Root;

  const bypasser = {
    id: 1,
    itemKey: 'node:1',
    type: 'FastGroupsBypasser',
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
  } as unknown as WorkflowNode;

  const placeholder = {
    id: 2,
    itemKey: 'node:2',
    type: SG,
    pos: [60, 60],
    size: [100, 40],
    flags: {},
    order: 1,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [],
  } as unknown as WorkflowNode;

  const build = (): Workflow => ({
    last_node_id: 2,
    last_link_id: 0,
    nodes: [bypasser, { ...placeholder }],
    links: [],
    // The group's box contains the placeholder, which is how membership is decided.
    groups: [{ id: 7, title: 'Section', bounding: [50, 50, 300, 200], itemKey: 'group:7' }],
    config: {},
    version: 1,
    definitions: {
      subgraphs: [{
        id: SG,
        name: 'Section',
        inputs: [],
        outputs: [],
        groups: [],
        links: [],
        nodes: [{
          id: 50,
          itemKey: `node:50:${SG}`,
          type: 'KSampler',
          pos: [0, 0],
          size: [10, 10],
          flags: {},
          order: 0,
          mode: 0,
          inputs: [],
          outputs: [],
          properties: {},
          widgets_values: [],
        }],
      }],
    },
  } as unknown as Workflow);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16) as unknown as number);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useWorkflowStore.setState({
      workflow: build(),
      scopeStack: [{ type: 'root' }],
      nodeTypes: {},
      itemKeyByPointer: {},
      pointerByHierarchicalKey: {},
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('scrolls to and lights a group that is drawn after the jump started', async () => {
    await act(async () => {
      root.render(
        <FastGroupsBypasserControls
          node={bypasser}
          isBypassed={false}
          showFastGroupConfig={false}
          setShowFastGroupConfig={() => {}}
        />,
      );
    });
    const list = document.createElement('div');
    list.dataset.nodeList = 'true';
    document.body.appendChild(list);
    Object.defineProperty(list, 'clientHeight', { value: 800, configurable: true });
    Object.defineProperty(list, 'scrollHeight', { value: 20000, configurable: true });
    list.getBoundingClientRect = () => ({ top: 0, bottom: 800, height: 800 }) as DOMRect;
    const scrollTo = vi.fn();
    list.scrollTo = scrollTo;

    const jump = container.querySelector<HTMLButtonElement>('button[aria-label="Jump to Section"]');
    expect(jump).not.toBeNull();
    act(() => jump!.click());
    // The group's render lands half a second later.
    await act(async () => { vi.advanceTimersByTime(500); });
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-reposition-item', 'group-group:7');
    wrapper.getBoundingClientRect = () => ({ top: 5000, bottom: 5400, height: 400 }) as DOMRect;
    list.appendChild(wrapper);
    await act(async () => { vi.advanceTimersByTime(400); });

    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 5000 }));
    expect(wrapper.classList.contains('highlight-pulse')).toBe(true);
  });
});
