import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_MOBILE_USER_KEY,
  createOwnedPersist,
  registerAccountSync,
  resetAccountSyncsForTest,
  setTabAccountId,
  startAccountSyncs,
  stopAccountSyncs,
} from '@/utils/accountSync';

describe('account-owned persisted blobs', () => {
  beforeEach(() => {
    localStorage.clear();
    resetAccountSyncsForTest();
  });

  const make = () => createOwnedPersist((state: { items: string[] }) => ({ items: state.items }));

  it('writes the account into the blob', () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    expect(make().partialize({ items: ['a'] })).toEqual({ items: ['a'], owner: 'u1' });
  });

  it('drops a blob written for another account', () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u2');
    expect(make().accept({ items: ['a'], owner: 'u1' })).toBeNull();
  });

  it('keeps an own blob, and one from before the owner field', () => {
    localStorage.setItem(ACTIVE_MOBILE_USER_KEY, 'u1');
    expect(make().accept({ items: ['a'], owner: 'u1' })).toEqual({ items: ['a'] });
    expect(make().accept({ items: ['b'] })).toEqual({ items: ['b'] });
  });

  it('flags a hydrated blob the settled account turns out not to own', () => {
    // Hydrated while the browser held no marker, then a different account
    // signed in and adopted the browser.
    const owned = make();
    expect(owned.accept({ items: ['a'], owner: 'u1' })).toEqual({ items: ['a'] });
    setTabAccountId('u2');
    expect(owned.hydratedForeign()).toBe(true);
    owned.settle();
    expect(owned.hydratedForeign()).toBe(false);
  });
});

describe('account syncs', () => {
  beforeEach(() => resetAccountSyncsForTest());

  it('run when started, again for another account, and not twice for the same one', () => {
    const sync = vi.fn();
    const off = registerAccountSync(sync);
    expect(sync).not.toHaveBeenCalled();
    startAccountSyncs(null);
    startAccountSyncs(null);
    expect(sync).toHaveBeenCalledTimes(1);
    startAccountSyncs('u1');
    expect(sync).toHaveBeenCalledTimes(2);
    stopAccountSyncs();
    startAccountSyncs('u1');
    expect(sync).toHaveBeenCalledTimes(3);
    off();
  });

  it('run a sync registered after the start straight away', () => {
    startAccountSyncs('u1');
    const sync = vi.fn();
    const off = registerAccountSync(sync);
    expect(sync).toHaveBeenCalledTimes(1);
    off();
  });
});
