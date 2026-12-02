import type { StateStorage } from 'zustand/middleware';
import { persistedWritesSuspended } from '@/utils/idbStorage';

/**
 * localStorage for account-scoped state. Once the page's stores stop
 * belonging to the browser's account (`suspendPersistedWrites`), writes are
 * dropped, so a store still mounted until the reload can't put the previous
 * account's values back after the clear.
 */
export function accountLocalStorage(): StateStorage {
  // Read here so a browser that blocks storage throws out of the factory,
  // where createJSONStorage turns persistence off.
  const storage = localStorage;
  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      if (!persistedWritesSuspended()) storage.setItem(name, value);
    },
    removeItem: (name) => storage.removeItem(name),
  };
}

/** `localStorage.setItem` for a hand-written account-scoped key, with the same guard. */
export function setAccountLocalItem(key: string, value: string): void {
  if (!persistedWritesSuspended()) localStorage.setItem(key, value);
}
