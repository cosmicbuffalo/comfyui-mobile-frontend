import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workflow } from '@/api/types';
import { WORKFLOW_DIFF_VERSION, type QueueWorkflowDiff } from '@/utils/workflowDiff';

const upsert = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  upsertQueuePromptMetadata: upsert,
}));

import { useQueueStore } from '../../useQueue';

// A version 1 diff of a prompt node that changed 'a cat' -> 'a big cat',
// next to the workflow that run queued.
const workflow = {
  last_node_id: 1,
  last_link_id: 0,
  nodes: [{
    id: 1, type: 'CLIPTextEncode', title: 'Positive', pos: [0, 0], size: [0, 0], flags: {}, order: 1,
    mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['a big cat'],
  }],
  links: [],
  groups: [],
  config: {},
  version: 0.4,
  widget_idx_map: { '1': { text: 0 } },
} as unknown as Workflow;

const v1 = (): QueueWorkflowDiff => ({
  prompts: [{
    nodeId: '1',
    label: 'Positive',
    order: 1,
    changed: true,
    segments: [{ type: 'removed', text: 'a cat' }, { type: 'added', text: 'a big cat' }],
  }],
  nodeChanges: [],
});

describe('upgradeWorkflowDiff', () => {
  beforeEach(() => {
    upsert.mockReset().mockResolvedValue(undefined);
    useQueueStore.setState({ workflowDiffs: {}, queueMetadata: {} });
  });

  it('re-diffs an older diff, stamps the version, and saves it back with its metadata', () => {
    useQueueStore.setState({
      workflowDiffs: { p1: v1() },
      queueMetadata: { p1: { promptId: 'p1', workflowLabel: 'portraits', clientId: 'c1', workflowDiff: v1() } },
    });
    useQueueStore.getState().upgradeWorkflowDiff('p1', workflow, null);

    const upgraded = useQueueStore.getState().workflowDiffs.p1;
    expect(upgraded.version).toBe(WORKFLOW_DIFF_VERSION);
    expect(upgraded.prompts[0].segments).toEqual([
      { type: 'equal', text: 'a ' },
      { type: 'added', text: 'big ' },
      { type: 'equal', text: 'cat' },
    ]);
    // The whole entry goes back: the server replaces it rather than merging.
    expect(upsert).toHaveBeenCalledWith({ promptId: 'p1', workflowLabel: 'portraits', clientId: 'c1', workflowDiff: upgraded });
  });

  it('leaves a current diff alone', () => {
    const current = { ...v1(), version: WORKFLOW_DIFF_VERSION };
    useQueueStore.setState({ workflowDiffs: { p2: current }, queueMetadata: { p2: { promptId: 'p2' } } });
    useQueueStore.getState().upgradeWorkflowDiff('p2', workflow, null);
    expect(useQueueStore.getState().workflowDiffs.p2).toBe(current);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('does nothing for a run with no stored diff', () => {
    useQueueStore.getState().upgradeWorkflowDiff('p3', workflow, null);
    expect(useQueueStore.getState().workflowDiffs.p3).toBeUndefined();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('upgrades locally without a write when the server holds no entry for the run', () => {
    useQueueStore.setState({ workflowDiffs: { p4: v1() } });
    useQueueStore.getState().upgradeWorkflowDiff('p4', workflow, null);
    expect(useQueueStore.getState().workflowDiffs.p4.version).toBe(WORKFLOW_DIFF_VERSION);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('tries each run once per session, even when the write fails', async () => {
    upsert.mockRejectedValue(new Error('offline'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    useQueueStore.setState({ workflowDiffs: { p5: v1() }, queueMetadata: { p5: { promptId: 'p5' } } });
    useQueueStore.getState().upgradeWorkflowDiff('p5', workflow, null);
    await Promise.resolve();
    // A store reset brings the old diff back; the session does not retry it.
    useQueueStore.setState({ workflowDiffs: { p5: v1() } });
    useQueueStore.getState().upgradeWorkflowDiff('p5', workflow, null);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
