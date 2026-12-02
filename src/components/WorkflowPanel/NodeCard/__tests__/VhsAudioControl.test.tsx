import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { mountPack, packNode, packType } from './packControlHarness';

const type = packType('VHS_LoadAudio', { audio_file: ['STRING', { default: 'input/', vhs_path_extensions: ['wav', 'mp3', 'ogg', 'm4a', 'flac'] }] }, { seek_seconds: ['FLOAT', { default: 0 }], duration: ['FLOAT', { default: 0 }] });
let mounted: Awaited<ReturnType<typeof mountPack>>;
afterEach(async () => { await mounted?.close(); vi.unstubAllGlobals(); });
it('browses VHS local paths, navigates folders and preserves the exact stock path and prompt', async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ['music/', 'sample.wav', 'other.mp3'] });
  vi.stubGlobal('fetch', fetcher);
  mounted = await mountPack(packNode(type.name, ['input/', 1.5, 4]), type);
  await mounted.click('Browse audio files');
  expect(String(fetcher.mock.calls[0][0])).toBe('/vhs/getpath?path=input%2F&extensions=wav%2Cmp3%2Cogg%2Cm4a%2Cflac');
  await mounted.click('music/');
  expect(String(fetcher.mock.calls[1][0])).toContain('path=input%2Fmusic%2F');
  await mounted.click('sample.wav');
  expect(mounted.roundTrip().saved.widgets_values).toEqual(['input/music/sample.wav', 1.5, 4]);
  expect(mounted.roundTrip().saved.properties).toEqual({});
  expect(mounted.roundTrip().prompt).toEqual({ audio_file: 'input/music/sample.wav', seek_seconds: 1.5, duration: 4 });
  const url = new URL(mounted.host.querySelector('audio')!.src);
  expect(url.pathname).toBe('/vhs/viewaudio');
  expect(Object.fromEntries(url.searchParams)).toEqual({ filename: 'input/music/sample.wav', type: 'path', start_time: '1.5', duration: '4' });
  await mounted.edit('seek_seconds', '2');
  expect(mounted.host.querySelector('audio')!.src).toContain('start_time=2');
});
it('allows cancelling and retries failed browsing without changing the node; disables browsing when bypassed', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  mounted = await mountPack(packNode(type.name, ['input/sample.wav', 0, 0]), type);
  await mounted.click('Browse audio files');
  expect(mounted.host.querySelector('[role="alert"]')?.textContent).toContain('Unable to browse');
  await mounted.click('Cancel');
  expect(mounted.current().widgets_values).toEqual(['input/sample.wav', 0, 0]);
  await mounted.disabled(true);
  expect(mounted.host.querySelector<HTMLButtonElement>('.vhs-audio-browse')?.disabled).toBe(true);
});
it('orders listings like the desktop dialog and shows no preview for a folder value', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ['a-b.wav', 'a.wav', 'Z/'] }));
  mounted = await mountPack(packNode(type.name, ['input/', 0, 0]), type);
  expect(mounted.host.querySelector('audio')).toBeNull();
  await mounted.click('Browse audio files');
  const names = [...mounted.host.querySelectorAll('.vhs-audio-file')].map(b => b.textContent);
  expect(names).toEqual(['Z/', 'a.wav', 'a-b.wav']);
});
it('lets the path be typed directly, including a URL, and renders no duplicate generic field for it', async () => {
  mounted = await mountPack(packNode(type.name, ['input/sample.wav', 0, 0]), type);
  // Desktop's widget replaces the stock text editor entirely (custom `mouse`
  // handler); mobile must not also show a plain generic field for the same
  // widget, or there would be two different ways to set the same value.
  expect(mounted.host.querySelectorAll('input').length).toBe(3);
  const input = mounted.host.querySelector<HTMLInputElement>('.vhs-audio-path')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'https://example.com/clip.mp3');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(mounted.current().widgets_values).toEqual(['https://example.com/clip.mp3', 0, 0]);
  expect(mounted.host.querySelector('audio')!.src).toContain('filename=https%3A%2F%2Fexample.com%2Fclip.mp3');
});

it('ignores an outstanding listing after cancel and allows a fresh browse', async () => {
  let resolve!: (value: unknown) => void;
  const fetcher = vi.fn().mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValue({ ok: true, json: async () => ['fresh.wav'] });
  vi.stubGlobal('fetch', fetcher);
  mounted = await mountPack(packNode(type.name, ['input/', 0, 0]), type);
  await mounted.click('Browse audio files');
  expect(mounted.host.querySelector('[role="status"]')?.textContent).toContain('Loading');
  await mounted.click('Cancel');
  await mounted.click('Browse audio files');
  await act(async () => resolve({ ok: true, json: async () => ['stale.wav'] }));
  expect([...mounted.host.querySelectorAll('.vhs-audio-file')].map(b => b.textContent)).toEqual(['fresh.wav']);
  expect(mounted.roundTrip().saved.widgets_values).toEqual(['input/', 0, 0]);
});

it('writes a typed or browsed path by name when the node was saved as a dictionary', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ['sample.wav'] }));
  const node = packNode(type.name, [], {});
  node.widgets_values = { audio_file: 'input/old.wav', seek_seconds: 1.5, duration: 4 } as unknown as unknown[];
  mounted = await mountPack(node, type);
  const input = mounted.host.querySelector<HTMLInputElement>('.vhs-audio-path')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'input/typed.wav');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(mounted.current().widgets_values).toEqual({ audio_file: 'input/typed.wav', seek_seconds: 1.5, duration: 4 });
  await mounted.click('Browse audio files');
  await mounted.click('sample.wav');
  expect(mounted.current().widgets_values).toEqual({ audio_file: 'input/sample.wav', seek_seconds: 1.5, duration: 4 });
  expect(mounted.roundTrip().prompt).toEqual({ audio_file: 'input/sample.wav', seek_seconds: 1.5, duration: 4 });
});
