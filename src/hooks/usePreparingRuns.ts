import { create } from 'zustand';

/** How long a Run may wait in extensions' queue wrappers before it shows in the queue. */
export const PREPARING_RUN_DELAY_MS = 300;

interface PreparingRunsState {
  /** Local placeholders for Runs still in the wrapper chain, in tap order. */
  ids: number[];
}

export const usePreparingRunsStore = create<PreparingRunsState>(() => ({ ids: [] }));

let nextId = 1;

/** Shows a queue placeholder for `work` once it has taken longer than the delay. */
export async function trackPreparingRun<T>(work: Promise<T>): Promise<T> {
  const id = nextId++;
  const timer = setTimeout(
    () => usePreparingRunsStore.setState((s) => ({ ids: [...s.ids, id] })),
    PREPARING_RUN_DELAY_MS,
  );
  try {
    return await work;
  } finally {
    clearTimeout(timer);
    usePreparingRunsStore.setState((s) => (s.ids.includes(id) ? { ids: s.ids.filter((x) => x !== id) } : s));
  }
}
