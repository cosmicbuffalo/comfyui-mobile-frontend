import { afterEach, expect, it, vi } from 'vitest';
import { loadMaskEditorSource } from '../session';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['photo.png', ['photo.png', 'photo.png']],
  ['clipspace-painted-masked-7.png', ['clipspace-mask-7.png', 'clipspace-mask-7.png', 'clipspace-paint-7.png']],
])('loads the same stock base, alpha and optional paint for %s', async (filename, names) => {
  const requests: URL[] = [];
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    set src(value: string) { requests.push(new URL(value, 'http://localhost')); queueMicrotask(() => this.onload?.()); }
  });
  const result = await loadMaskEditorSource({ filename, subfolder: 'clipspace', type: 'input' });
  expect(requests.map((url) => url.searchParams.get('filename'))).toEqual(names);
  expect(requests.map((url) => url.searchParams.get('channel'))).toEqual(names.length === 3 ? ['rgb', 'a', null] : ['rgb', 'a']);
  expect(result.sourceRef.filename).toBe(names[0]);
  expect(!!result.paint).toBe(names.length === 3);
});
