import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { useQueueStore } from '@/hooks/useQueue';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { SkipButton } from '../SkipButton';

afterEach(() => vi.restoreAllMocks());

it('skips only the run that is executing', async () => {
  const interrupt = vi.fn(async () => undefined);
  const original = useQueueStore.getState().interrupt;
  useQueueStore.setState({ interrupt, running: [{ prompt_id: 'job-queue' } as never], pending: [] });
  useWorkflowStore.setState({ infiniteLoop: true, isExecuting: true, executingPromptId: 'job-exec' });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<SkipButton />));
    await act(async () => container.querySelector('button')!.click());
    expect(interrupt).toHaveBeenCalledWith('job-exec');
  } finally {
    await act(async () => root.unmount());
    useQueueStore.setState({ interrupt: original, running: [] });
    useWorkflowStore.setState({ infiniteLoop: false, isExecuting: false, executingPromptId: null });
  }
});
