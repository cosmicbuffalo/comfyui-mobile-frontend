import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearQueue, deleteQueueItem, interruptExecution, queuePrompt } from '@/api/client/queue';
import { useQueueStore } from '@/hooks/useQueue';

describe('queue actions', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names the job to stop, as stock does, so a run that started meanwhile is left alone', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await interruptExecution('job-a');
    expect(fetchMock).toHaveBeenCalledWith('/api/interrupt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt_id: 'job-a' }),
    });
  });

  it('sends no body when there is no job to name', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await interruptExecution();
    expect(fetchMock).toHaveBeenCalledWith('/api/interrupt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: undefined,
    });
  });

  it('reports a refused request instead of passing it off as done', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403 })));
    await expect(interruptExecution('job-a')).rejects.toThrow();
    await expect(clearQueue()).rejects.toThrow();
    await expect(deleteQueueItem('job-b')).rejects.toThrow();
  });

  it('shows the queue limit explanation supplied by Multiuser', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      code: 'queue_limit_reached', error: 'queue_limit_reached',
      reason: 'You already have 2 jobs queued, which is this server\'s limit. Wait for one to finish.',
      queued: 2, limit: 2,
    }, { status: 429 })));
    await expect(queuePrompt({ prompt: {}, client_id: 'fixture' }))
      .rejects.toThrow('You already have 2 jobs queued, which is this server\'s limit. Wait for one to finish.');
  });

  it('the store passes the job through and says when the server refused', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    useQueueStore.setState({ actionError: null });
    await useQueueStore.getState().interrupt('job-a');
    expect(fetchMock).toHaveBeenCalledWith('/api/interrupt', expect.objectContaining({ body: JSON.stringify({ prompt_id: 'job-a' }) }));
    expect(useQueueStore.getState().actionError).not.toBeNull();
    useQueueStore.setState({ actionError: null });
  });
});
