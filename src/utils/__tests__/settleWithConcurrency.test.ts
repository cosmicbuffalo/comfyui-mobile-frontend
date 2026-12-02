import { describe, expect, it } from 'vitest';
import { settleWithConcurrency } from '@/utils/settleWithConcurrency';

describe('settleWithConcurrency', () => {
  it('keeps at most the limit in flight and reports every outcome in order', async () => {
    let inFlight = 0;
    let peak = 0;
    const results = await settleWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      if (n === 4) throw new Error('four');
      return n * 10;
    });
    expect(peak).toBe(3);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect((results[6] as PromiseFulfilledResult<number>).value).toBe(70);
  });

  it('settles an empty batch at once', async () => {
    expect(await settleWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});
