import { create } from 'zustand';

interface CachedTotal {
  total: number;
  at: number;
  epoch: number;
}

interface SourceTotalsState {
  totals: Record<string, CachedTotal>;
  /** Bumped when something may have changed every source (a run saved files). */
  epoch: number;
  invalidate: () => void;
  /**
   * Store a total read at `at` (when its request started; now by default)
   * under `epoch` (the epoch it started in; the current one by default). A
   * total read before the one already stored is dropped, so a slow, older
   * response never replaces a newer count.
   */
  record: (key: string, total: number, at?: number, epoch?: number) => void;
}

export const useSourceTotalsStore = create<SourceTotalsState>()((set) => ({
  totals: {},
  epoch: 0,
  invalidate: () => set((s) => ({ epoch: s.epoch + 1 })),
  record: (key, total, at = Date.now(), epoch) =>
    set((s) => {
      const existing = s.totals[key];
      if (existing && existing.at > at) return s;
      return { totals: { ...s.totals, [key]: { total, at, epoch: epoch ?? s.epoch } } };
    }),
}));


