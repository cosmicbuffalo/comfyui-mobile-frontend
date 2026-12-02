import { beforeEach, describe, expect, it } from 'vitest';
import { useRunNodeTimelineStore } from '../useRunNodeTimeline';

describe('useRunNodeTimelineStore', () => {
  beforeEach(() => useRunNodeTimelineStore.setState({ byPrompt: {} }));

  it('records cached nodes, then times each executing node until the run ends', () => {
    const store = useRunNodeTimelineStore.getState();
    store.recordCached('p', ['4'], 1000);
    store.recordExecuting('p', '6', 1000);
    store.recordExecuting('p', '3', 1400);
    store.recordExecuting('p', null, 14_600);
    const timeline = useRunNodeTimelineStore.getState().byPrompt.p;
    expect(timeline.order).toEqual(['4', '6', '3']);
    expect(timeline.nodes['4']).toEqual({ status: 'cached' });
    expect(timeline.nodes['6']).toEqual({ status: 'done', startedAt: 1000, endedAt: 1400 });
    expect(timeline.nodes['3']).toEqual({ status: 'done', startedAt: 1400, endedAt: 14_600 });
    expect(timeline.endedAt).toBe(14_600);
  });

  it('keeps a node running until the next one starts', () => {
    useRunNodeTimelineStore.getState().recordExecuting('p', '3', 500);
    expect(useRunNodeTimelineStore.getState().byPrompt.p.nodes['3']).toEqual({ status: 'running', startedAt: 500 });
  });
});
