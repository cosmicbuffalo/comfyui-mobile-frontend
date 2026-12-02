import { beforeEach, describe, expect, it } from 'vitest';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { isWorkflowModified } from '@/hooks/useWorkflow/signature';
import type { Workflow, WorkflowNode } from '@/api/types';

// A save finishes after the request round-trip, by which time the user may have
// switched tabs, kept editing the saved tab, or closed it. The completion must
// land on the tab the save began from.

function node(id: number, value: number): WorkflowNode {
  return {
    id,
    type: 'N',
    pos: [0, 0],
    size: [1, 1],
    flags: {},
    order: id,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: [value],
  } as unknown as WorkflowNode;
}

function wf(value: number): Workflow {
  return {
    nodes: [node(1, value)],
    groups: [],
    links: [],
    definitions: { subgraphs: [] },
    last_node_id: 1,
    last_link_id: 0,
    version: 0.4,
    config: {},
  } as unknown as Workflow;
}

const layout = () => ({ root: [], groups: {}, subgraphs: {}, hiddenBlocks: {} });

function session(workflow: Workflow, filename: string) {
  return {
    workflow,
    originalWorkflow: wf(0),
    currentFilename: filename,
    filenameIsPlaceholder: false,
    workflowSource: { type: 'user', filename },
    mobileLayout: layout(),
    itemKeyByPointer: {},
    pointerByHierarchicalKey: {},
    hiddenItems: {},
  };
}

/** Tab A (the one being saved) is parked; tab B is on screen with unsaved work. */
function switchedAwayFromA(aWorkflow: Workflow) {
  useWorkflowStore.setState({
    ...session(wf(22), 'b.json'),
    nodeTypes: null,
    activeSessionId: 'tab-B',
    parkedSessions: { 'tab-A': session(aWorkflow, 'a.json') } as never,
  } as never);
}

beforeEach(() => {
  switchedAwayFromA(wf(11));
});

describe('setSavedWorkflow for a save that finishes on another tab', () => {
  it('applies the save to the parked tab and leaves the tab on screen alone', () => {
    const saved = wf(11);
    useWorkflowStore.getState().setSavedWorkflow(saved, 'a-saved.json', 'tab-A', saved);

    const state = useWorkflowStore.getState();
    expect(state.currentFilename).toBe('b.json');
    expect(state.workflow?.nodes[0].widgets_values).toEqual([22]);
    expect(isWorkflowModified(state.workflow, state.originalWorkflow)).toBe(true);

    const parked = state.parkedSessions['tab-A'];
    expect(parked.currentFilename).toBe('a-saved.json');
    expect(isWorkflowModified(parked.workflow, parked.originalWorkflow)).toBe(false);
  });

  it('keeps edits made in the saved tab after the save began, and leaves it modified', () => {
    const started = wf(11);
    switchedAwayFromA(started);
    const edited = wf(33);
    useWorkflowStore.setState({
      parkedSessions: { 'tab-A': session(edited, 'a.json') } as never,
    });

    useWorkflowStore.getState().setSavedWorkflow(started, 'a-saved.json', 'tab-A', started);

    const parked = useWorkflowStore.getState().parkedSessions['tab-A'];
    expect(parked.currentFilename).toBe('a-saved.json');
    expect(parked.workflow?.nodes[0].widgets_values).toEqual([33]);
    expect(parked.originalWorkflow?.nodes[0].widgets_values).toEqual([11]);
    expect(isWorkflowModified(parked.workflow, parked.originalWorkflow)).toBe(true);
  });

  it('does nothing when the saved tab was closed meanwhile', () => {
    useWorkflowStore.setState({ parkedSessions: {} });

    const saved = wf(11);
    useWorkflowStore.getState().setSavedWorkflow(saved, 'a-saved.json', 'tab-A', saved);

    const state = useWorkflowStore.getState();
    expect(state.parkedSessions).toEqual({});
    expect(state.currentFilename).toBe('b.json');
    expect(state.workflow?.nodes[0].widgets_values).toEqual([22]);
  });
});
