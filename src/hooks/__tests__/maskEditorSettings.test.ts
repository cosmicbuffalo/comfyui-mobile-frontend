import { expect, it } from 'vitest';
import { useMaskEditorStore } from '../useMaskEditor';

it('persists settings across close/open without persisting the editor target', () => {
  const store = useMaskEditorStore.getState();
  store.setBrush({ size: 42, opacity: 0.4 });
  store.setMaskOpacity(0.3);
  const target = { adapterKey: 'load-image', itemKey: 'node:12', nodeId: 12, nodeTitle: 'Load Image', ref: { filename: 'photo.png', subfolder: '', type: 'input' } };
  store.open(target);
  store.setTool('rgbPaint');
  store.close();
  store.open(target);
  expect(useMaskEditorStore.getState().brush).toMatchObject({ size: 42, opacity: 0.4 });
  expect(useMaskEditorStore.getState().maskOpacity).toBe(0.3);
  expect(JSON.parse(localStorage.getItem('cueforge-mask-editor-settings')!)).toMatchObject({ brush: { size: 42 }, tool: 'rgbPaint', maskOpacity: 0.3 });
  expect(JSON.parse(localStorage.getItem('cueforge-mask-editor-settings')!)).not.toHaveProperty('target');
  store.close();
});
