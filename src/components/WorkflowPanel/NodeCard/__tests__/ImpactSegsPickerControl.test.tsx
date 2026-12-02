import { afterEach, expect, it, vi } from 'vitest';
import { mountPack, packNode, packType } from './packControlHarness';

const type = packType('ImpactSEGSPicker', { picks: ['STRING', { multiline: true }], segs: ['SEGS', {}] });
let mounted: Awaited<ReturnType<typeof mountPack>>;
afterEach(async () => { await mounted?.close(); vi.unstubAllGlobals(); });

it('shows candidate thumbnails keyed by node id, toggles selection and writes ascending picks on Done', async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, text: async () => '3' });
  vi.stubGlobal('fetch', fetcher);
  mounted = await mountPack(packNode(type.name, ['', null], {}), type);
  await mounted.click('Pick segments');
  expect(String(fetcher.mock.calls[0][0])).toBe('/impact/segs/picker/count?id=7');
  const thumbs = [...document.querySelectorAll('.impact-segs-picker-thumb img')].map(img => (img as HTMLImageElement).src);
  expect(thumbs.map(src => new URL(src).pathname + '?' + new URL(src).search.slice(1))).toEqual([
    '/impact/segs/picker/view?id=7&idx=0',
    '/impact/segs/picker/view?id=7&idx=1',
    '/impact/segs/picker/view?id=7&idx=2',
  ]);
  // Click out of order; the committed value must still be ascending, matching
  // desktop's doneButton (which walks `images` in index order, not click order).
  await mounted.click('Segment 3');
  await mounted.click('Segment 1');
  await mounted.click('Done');
  expect(mounted.roundTrip().saved.widgets_values).toEqual(['1, 3', null]);
  expect(mounted.roundTrip().prompt).toEqual({ picks: '1, 3' });
});

it('re-seeds the selection from the existing picks value when reopened', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => '4' }));
  mounted = await mountPack(packNode(type.name, ['2, 4', null], {}), type);
  await mounted.click('Pick segments');
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Segment 2"]')?.getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Segment 4"]')?.getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Segment 1"]')?.getAttribute('aria-pressed')).toBe('false');
  // Deselecting one of the pre-seeded picks and committing keeps only the rest.
  await mounted.click('Segment 2');
  await mounted.click('Done');
  expect(mounted.roundTrip().saved.widgets_values).toEqual(['4', null]);
});

it('does not touch the node on Cancel, and shows a hint with Done disabled when a run never populated candidates', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  mounted = await mountPack(packNode(type.name, ['1', null], {}), type);
  await mounted.click('Pick segments');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Run the workflow once first');
  expect(document.querySelector<HTMLButtonElement>('[role="dialog"] button[disabled]')).toBeTruthy();
  await mounted.click('Cancel');
  expect(mounted.current().widgets_values).toEqual(['1', null]);
});

it('disables the Pick segments button when bypassed', async () => {
  vi.stubGlobal('fetch', vi.fn());
  mounted = await mountPack(packNode(type.name, ['', null], {}), type);
  await mounted.disabled(true);
  expect(mounted.host.querySelector<HTMLButtonElement>('.impact-segs-picker-open')?.disabled).toBe(true);
});

it('offers no picker button for a node nested in a subgraph, whose id would collide with a root node', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const nested = { ...packNode(type.name, ['', null], {}), itemKey: 'root/subgraph:inner-graph/node:7' };
  mounted = await mountPack(nested, type);
  expect(mounted.host.querySelector('.impact-segs-picker-open')).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

it('writes the picks by name when the node stores its widget values as a dictionary', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, text: async () => '3' }));
  const node = packNode(type.name, { picks: '1' } as unknown as unknown[], {});
  mounted = await mountPack(node, type);
  await mounted.click('Pick segments');
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Segment 1"]')?.getAttribute('aria-pressed')).toBe('true');
  await mounted.click('Segment 1');
  await mounted.click('Segment 3');
  await mounted.click('Done');
  expect(mounted.roundTrip().saved.widgets_values).toEqual({ picks: '3' });
  expect(mounted.roundTrip().prompt).toEqual({ picks: '3' });
});
