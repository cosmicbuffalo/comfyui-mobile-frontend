import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useWorkflowFavoritesStore } from '@/hooks/useWorkflowFavorites';
import { useWorkflowHiddenStore } from '@/hooks/useWorkflowHidden';
import { useWorkflowLineageStore } from '@/hooks/useWorkflowLineage';
import { saveWorkflowFavoritesToServer, saveWorkflowHiddenToServer } from '@/api/client';
import { useAuthStore } from '@/hooks/useAuth';
import {
  ACTIVE_MOBILE_USER_KEY,
  resetAccountSyncsForTest,
  setTabAccountId,
} from '@/utils/accountSync';
import { suspendPersistedWrites } from '@/utils/idbStorage';

// The server-synced stores hydrate at module load, before the auth probe has
// reconciled the browser with the signed-in account. Nothing may reach the
// server until it has: a load that switches accounts would otherwise merge the
// previous account's local state into the new account's files.

const order: string[] = [];

vi.mock('@/api/client', () => {
  return {
    loadWorkflowFavoritesFromServer: vi.fn(async () => {
      order.push('favorites');
      return null;
    }),
    saveWorkflowFavoritesToServer: vi.fn(async () => undefined),
    loadWorkflowHiddenFromServer: vi.fn(async () => {
      order.push('hidden');
      return null;
    }),
    saveWorkflowHiddenToServer: vi.fn(async () => undefined),
    loadLineageRegistryFromServer: vi.fn(async () => {
      order.push('lineage');
      return null;
    }),
    saveLineageRegistryToServer: vi.fn(async () => undefined),
  };
});

const reconcile = vi.fn<(userId: string) => Promise<boolean>>();
vi.mock('@/utils/accountState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/accountState')>()),
  reconcileMobileAccount: (userId: string) => reconcile(userId),
}));

const ME = {
  id: 'u2',
  username: 'second',
  role: 'user' as const,
  groups: [],
  enabled: true,
};

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
}

function stubAuthServer() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/auth/config') return jsonResponse({ enabled: true });
    if (path === '/auth/me') return jsonResponse(ME);
    throw new Error(`unstubbed request: ${path}`);
  }));
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('server-synced stores at boot', () => {
  beforeEach(() => {
    order.length = 0;
    reconcile.mockReset();
    localStorage.clear();
    resetAccountSyncsForTest();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('send nothing to the server at module load', async () => {
    // The stores were imported (and hydrated) above.
    expect(useWorkflowLineageStore.persist.hasHydrated()).toBe(true);
    await flush();
    expect(order).toEqual([]);
  });

  it('start only after the probe has reconciled the account', async () => {
    reconcile.mockImplementation(async (userId) => {
      order.push('reconcile');
      setTabAccountId(userId);
      return false;
    });
    stubAuthServer();
    useAuthStore.setState({ status: 'unknown', user: null });
    await useAuthStore.getState().probe();
    await flush();
    expect(order[0]).toBe('reconcile');
    expect(order.slice(1).sort()).toEqual(['favorites', 'hidden', 'lineage']);
  });

  it('never start on a load that switches account (the reload comes first)', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    reconcile.mockImplementation(async () => {
      order.push('reconcile');
      return true;
    });
    stubAuthServer();
    useAuthStore.setState({ status: 'unknown', user: null });
    await useAuthStore.getState().probe();
    await flush();
    expect(reload).toHaveBeenCalled();
    expect(order).toEqual(['reconcile']);
  });

  it('push nothing once another tab has moved the browser to a different account', async () => {
    setTabAccountId('u1');
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u2');
    useWorkflowHiddenStore.setState({ hidden: ['a.json'], serverBase: null, serverSynced: true, serverDirty: true });
    await useWorkflowHiddenStore.getState().syncToServer();
    expect(saveWorkflowHiddenToServer).not.toHaveBeenCalled();
  });

  it('push nothing once persistence is suspended for an account change', async () => {
    useWorkflowFavoritesStore.setState({ favorites: ['a.json'], serverSynced: true, serverDirty: true });
    // Last in the file: only a reload undoes this.
    suspendPersistedWrites();
    await useWorkflowFavoritesStore.getState().syncToServer();
    expect(saveWorkflowFavoritesToServer).not.toHaveBeenCalled();
  });
});
