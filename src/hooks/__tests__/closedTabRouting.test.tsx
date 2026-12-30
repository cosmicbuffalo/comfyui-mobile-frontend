import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { connectWebSocket } from '@/api/client';
import { useQueueStore } from '@/hooks/useQueue';
import { useWebSocket } from '@/hooks/useWebSocket';
import { node, open, store, workflow } from '@/utils/__tests__/helpers/savedValues';

vi.mock('@/api/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/client')>(),
  connectWebSocket: vi.fn(),
  connectProgressWebSocket: () => ({ readyState: 1, close: vi.fn() }),
  getQueue: async () => ({ queue_running: [], queue_pending: [] }),
  getHistory: async () => ({}),
}));

function Socket() {
  useWebSocket();
  return null;
}

it('drops the output of a run whose only tab was closed before the queue listed it', async () => {
  let receive!: (message: unknown) => void;
  vi.mocked(connectWebSocket).mockImplementation(((_id: string, handler: typeof receive) => {
    receive = handler;
    return { readyState: 1, close: vi.fn() };
  }) as never);
  vi.stubGlobal('fetch', async () => Response.json({ prompt_id: 'accepted', number: 1, node_errors: {} }));
  let listed!: (ok: boolean) => void;
  const listing = new Promise<boolean>((resolve) => { listed = resolve; });
  const graph = () => workflow([node(1, 'Sampler', [3, 'fixed', 20, 8, 'euler', true])]);
  const initialQueue = useQueueStore.getState();
  const root = createRoot(document.createElement('div'));
  open(graph());
  useQueueStore.setState({ running: [], pending: [], fetchQueue: () => listing });
  try {
    await act(async () => root.render(<Socket />));
    const submitting = store().queueWorkflow(1);
    await vi.waitFor(() => expect(store().promptToSession.accepted).toBeTruthy());
    store().closeSession(store().activeSessionId!);
    store().loadWorkflow(graph(), 'next.json');
    await act(async () => receive({
      type: 'executed',
      data: { prompt_id: 'accepted', node: '1', output: { images: [{ type: 'output', subfolder: '', filename: 'late.png' }] } },
    }));
    listed(true);
    await submitting;
    expect(store().promptOutputs.accepted).toBeUndefined();
    expect(store().nodeOutputs).toEqual({});
  } finally {
    listed(true);
    await act(async () => root.unmount());
    useQueueStore.setState(initialQueue, true);
    vi.unstubAllGlobals();
  }
});
