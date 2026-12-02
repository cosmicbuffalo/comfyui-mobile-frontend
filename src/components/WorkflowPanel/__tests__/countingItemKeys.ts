// Kept free of app imports so a vi.mock factory can load it before the module under test.
/**
 * How many times each card function ran. NodeCard asks for its own item key
 * once per render, so the test files mock requireHierarchicalKey to tally
 * those calls here (an element-level Profiler also fires for cards that bail out).
 */
export function cardRenders(): Record<number, number> {
  const g = globalThis as { __cardRenders?: Record<number, number> };
  return (g.__cardRenders ??= {});
}

/** The mock factory the render-cost tests pass to vi.mock('@/utils/itemKeys'). */
export async function countingItemKeys(original: () => Promise<typeof import('@/utils/itemKeys')>) {
  const real = await original();
  return {
    ...real,
    requireHierarchicalKey: (key: string | undefined, label: string) => {
      const hit = /^node (\d+)$/.exec(label);
      if (hit) {
        const g = globalThis as { __cardRenders?: Record<number, number> };
        const tally = (g.__cardRenders ??= {});
        tally[Number(hit[1])] = (tally[Number(hit[1])] ?? 0) + 1;
      }
      return real.requireHierarchicalKey(key, label);
    },
  };
}

