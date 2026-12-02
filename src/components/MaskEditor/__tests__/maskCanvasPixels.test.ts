import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MaskCanvasEngine, type EngineSettings } from '../maskCanvasEngine';
import { composeOutputLayers } from '@/utils/maskEditor/compose';
import { saveMaskEdit } from '@/utils/maskEditor/session';
import { installPixelCanvas, pixelCanvas, pixels } from './helpers/pixelCanvas';

export const settings: EngineSettings = { tool: 'rgbPaint', brush: { size: 1, opacity: 1, hardness: 1, type: 'rect', stepSize: 10 }, maskBlendMode: 'black', maskOpacity: 0.5, rgbColor: '#ff0000', paintBucketTolerance: 5, fillOpacity: 100, colorSelectTolerance: 20, colorComparisonMethod: 'simple', selectionOpacity: 100, applyWholeImage: false, maskBoundary: false, maskTolerance: 0 };
beforeEach(installPixelCanvas);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('stock LoadImage uploads retain the exact legacy pixels and request chain', async () => {
  const base = pixelCanvas([48, 96, 144, 255]), paint = pixelCanvas([255, 0, 0, 128]), alpha = pixelCanvas([0, 0, 0, 191]);
  const engine = new MaskCanvasEngine(base, 1, 1, settings);
  engine.loadExistingLayers(alpha, paint);
  const legacy = composeOutputLayers(base, paint, pixelCanvas([0, 0, 0, 64]));
  const calls: Array<{ url: string; pixels: number[]; ref: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const form = init.body as FormData, file = form.get('image') as File;
    // The test canvas exposes its RGBA bytes through toBlob; compare the actual upload bodies.
    const bytes = await new Promise<number[]>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(Array.from(new Uint8Array(reader.result as ArrayBuffer))); reader.readAsArrayBuffer(file); });
    calls.push({ url, pixels: bytes, ref: JSON.parse(String(form.get('original_ref'))) });
    return { ok: true, json: async () => ({ name: file.name, subfolder: 'clipspace', type: 'input' }) };
  }));
  await saveMaskEdit(engine.composeLayers(), { filename: 'photo.png', subfolder: '', type: 'input' }, 7);
  expect(calls.map((c) => c.pixels)).toEqual([legacy.maskedImage, legacy.paint, legacy.paintedImage, legacy.paintedMaskedImage].map(pixels));
  expect(calls.map((c) => c.url)).toEqual(['/upload/mask', '/upload/image', '/upload/image', '/upload/mask']);
  expect(calls[3].ref).toEqual({ filename: 'clipspace-painted-7.png', subfolder: 'clipspace', type: 'input' });
});

it('cancels a stroke back to the last history step without touching undo or redo', () => {
  const engine = new MaskCanvasEngine(pixelCanvas([48, 96, 144, 255]), 1, 1, settings);
  engine.beginStroke({ x: 0.5, y: 0.5 });
  engine.endStroke();
  engine.undo();
  expect(engine.canRedo()).toBe(true);
  const before = pixels(engine.composeLayers().paint);

  engine.beginStroke({ x: 0.5, y: 0.5 });
  expect(pixels(engine.composeLayers().paint)).not.toEqual(before);
  engine.cancelStroke();

  expect(pixels(engine.composeLayers().paint)).toEqual(before);
  // Still exactly where it was: the abandoned stroke left no step behind.
  expect(engine.canRedo()).toBe(true);
  expect(engine.canUndo()).toBe(false);
  engine.redo();
  expect(engine.canRedo()).toBe(false);
});
