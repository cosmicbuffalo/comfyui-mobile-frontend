import { describe, expect, it, vi } from 'vitest';
import { loadRecentWorkflowsFromServer } from '@/api/client';
import { useRecentWorkflowsStore } from '@/hooks/useRecentWorkflows';
import { startAccountSyncs } from '@/utils/accountSync';

vi.mock('@/api/client', () => ({
  loadRecentWorkflowsFromServer: vi.fn(async () => [
    { filename: 'remote.json', source: { type: 'user', filename: 'remote.json' }, timestamp: 5 },
  ]),
  saveRecentWorkflowsToServer: vi.fn(async () => undefined),
}));

describe('recent workflows server sync', () => {
  // localStorage hydrates synchronously, so the store has hydrated before any
  // onFinishHydration listener can be added: one registered after the fact
  // never fires, and the list never came down from the server.
  it('pulls from the server once the account is settled, though hydration already happened', async () => {
    expect(useRecentWorkflowsStore.persist.hasHydrated()).toBe(true);
    startAccountSyncs('u1');
    await vi.waitFor(() => expect(loadRecentWorkflowsFromServer).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(useRecentWorkflowsStore.getState().entries.map((entry) => entry.filename)).toEqual(['remote.json']),
    );
    expect(useRecentWorkflowsStore.getState().serverSynced).toBe(true);
  });
});
