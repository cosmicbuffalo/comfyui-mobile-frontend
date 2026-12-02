import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { uploadImageFile } from '@/api/client';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { mountPack, packNode, packType } from './packControlHarness';

vi.mock('@/api/client', async original => ({ ...await original<typeof import('@/api/client')>(), uploadImageFile: vi.fn() }));
const type = packType('VHS_LoadAudioUpload', { audio: [['sample.wav', 'other.ogg']] }, {
  start_time: ['FLOAT', { default: 0 }], duration: ['FLOAT', { default: 0 }],
});
let mounted: Awaited<ReturnType<typeof mountPack>>;
afterEach(async () => { await mounted?.close(); vi.resetAllMocks(); });
async function upload() {
  const input = mounted.host.querySelector<HTMLInputElement>('input[type="file"]');
  expect(input).not.toBeNull();
  const file = new File(['audio'], 'recording.wav', { type: 'audio/wav' });
  Object.defineProperty(input!, 'files', { value: [file], configurable: true });
  await act(async () => input!.dispatchEvent(new Event('change', { bubbles: true })));
  return file;
}
it('uploads with the shared audio control and round-trips exactly the name returned by VHS', async () => {
  vi.mocked(uploadImageFile).mockResolvedValue({ name: 'recording.wav', subfolder: 'ignored', type: 'input' });
  mounted = await mountPack(packNode(type.name, ['sample.wav', 1.25, 4], { keep: true }), type);
  const file = await upload();
  expect(uploadImageFile).toHaveBeenCalledWith(file, { type: 'input' });
  expect(mounted.roundTrip().saved.widgets_values).toEqual(['recording.wav', 1.25, 4]);
  expect(mounted.roundTrip().saved.properties).toEqual({ keep: true });
  expect(mounted.roundTrip().prompt).toEqual({ audio: 'recording.wav', start_time: 1.25, duration: 4 });
  expect(useWorkflowStore.getState().nodeTypes![type.name].input.required!.audio[0]).toContain('recording.wav');
  expect(mounted.host.querySelectorAll('input[aria-label="audio"]')).toHaveLength(1);
});
it('previews VHS server-side trims and updates them after edits', async () => {
  mounted = await mountPack(packNode(type.name, ['sample.wav', 1.25, 4]), type);
  const url = () => new URL(mounted.host.querySelector('audio')!.src);
  expect(url().pathname).toBe('/vhs/viewaudio');
  expect(Object.fromEntries(url().searchParams)).toEqual({ filename: 'sample.wav', type: 'input', start_time: '1.25', duration: '4' });
  await mounted.edit('start_time', '2.5');
  await mounted.edit('duration', '3');
  expect(url().searchParams.get('start_time')).toBe('2.5');
  expect(url().searchParams.get('duration')).toBe('3');
  const player = mounted.host.querySelector('audio')!;
  Object.defineProperty(player, 'duration', { value: 10, configurable: true });
  await act(async () => player.dispatchEvent(new Event('loadedmetadata')));
  expect(mounted.host.querySelector('input[type="range"]')).toBeNull();
});
it('reports upload errors without changing the saved node and allows retry', async () => {
  vi.mocked(uploadImageFile).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ name: 'retry.wav', subfolder: '', type: 'input' });
  mounted = await mountPack(packNode(type.name, ['sample.wav', 0, 0]), type);
  await upload();
  expect(mounted.host.querySelector('[role="alert"]')?.textContent).toContain('Unable to upload audio');
  expect(mounted.roundTrip().saved.widgets_values).toEqual(['sample.wav', 0, 0]);
  await upload();
  expect(mounted.current().widgets_values).toEqual(['retry.wav', 0, 0]);
});
it('disables uploads when bypassed and ignores an upload that finishes after bypassing', async () => {
  let finish!: (data: { name: string; subfolder: string; type: string }) => void;
  vi.mocked(uploadImageFile).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  mounted = await mountPack(packNode(type.name, ['sample.wav', 0, 0]), type);
  await upload();
  await mounted.disabled(true);
  expect(mounted.host.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);
  await act(async () => finish({ name: 'stale.wav', subfolder: '', type: 'input' }));
  expect(mounted.current().widgets_values).toEqual(['sample.wav', 0, 0]);
});
it('does not offer local audio editing or a preview for a connected input', async () => {
  const node = packNode(type.name, ['sample.wav', 0, 0]);
  node.inputs = [{ name: 'audio', type: 'COMBO', link: 1, widget: { name: 'audio' } }];
  mounted = await mountPack(node, type);
  expect(mounted.host.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(true);
  expect(mounted.host.querySelector('audio')).toBeNull();
});
it('selects and uploads by name when the node was saved as a dictionary', async () => {
  vi.mocked(uploadImageFile).mockResolvedValue({ name: 'recording.wav', subfolder: '', type: 'input' });
  const node = packNode(type.name, [], {});
  node.widgets_values = { audio: 'sample.wav', start_time: 1.25, duration: 4 } as unknown as unknown[];
  mounted = await mountPack(node, type);
  await mounted.edit('audio', 'other.ogg');
  expect(mounted.current().widgets_values).toEqual({ audio: 'other.ogg', start_time: 1.25, duration: 4 });
  await upload();
  expect(mounted.current().widgets_values).toEqual({ audio: 'recording.wav', start_time: 1.25, duration: 4 });
  expect(mounted.roundTrip().prompt).toEqual({ audio: 'recording.wav', start_time: 1.25, duration: 4 });
});
