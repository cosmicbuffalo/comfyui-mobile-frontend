import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowUndoStore } from '@/hooks/useWorkflowUndo';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useMaskEditorStore } from '@/hooks/useMaskEditor';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { loadMaskEditorSource, saveMaskEdit } from '@/utils/maskEditor/session';
import { persistMaskHistory } from '@/utils/maskEditor/historyStorage';
import { makeLocationPointer } from '@/utils/mobileLayout';
import { ensureLocaleLoaded, useLocaleStore } from '@/i18n';
import { MaskEditorModal } from '../MaskEditorModal';
import { lineageForRef, clearMaskHistory, peekMaskHistory } from '../maskHistoryCache';

const source = { filename: 'photo.png', subfolder: '', type: 'input' };
const saved = { filename: 'clipspace-painted-masked-7.png', subfolder: 'clipspace', type: 'input' };
vi.mock('@/utils/maskEditor/session', () => ({
  loadMaskEditorSource: vi.fn(async () => ({ base: { naturalWidth: 10, naturalHeight: 10 }, alpha: null, paint: null, sourceRef: source })),
  saveMaskEdit: vi.fn(async () => ({ paintedMasked: saved })),
}));
vi.mock('@/utils/maskEditor/historyStorage', () => ({ loadPersistedMaskHistory: vi.fn(async () => null), persistMaskHistory: vi.fn(async () => true) }));
const backEntries = vi.hoisted(() => [] as Array<{ onBack: () => void; released: boolean }>);
vi.mock('@/hooks/useHistoryBackClose', () => ({
  pushBackEntry: (onBack: () => void) => {
    const entry = { onBack, released: false };
    backEntries.push(entry);
    return () => { entry.released = true; };
  },
}));
/** What the hardware Back button does: pop the newest live entry and run it. */
function pressBack() {
  const entry = [...backEntries].reverse().find((candidate) => !candidate.released);
  if (!entry) throw new Error('no Back entry');
  entry.released = true;
  entry.onBack();
}
const engines = vi.hoisted(() => [] as Array<Record<string, ReturnType<typeof import('vitest').vi.fn>>>);
vi.mock('../maskCanvasEngine', async () => {
  const { vi: v } = await import('vitest');
  return { MaskCanvasEngine: class {
    width = 10; height = 10;
    adoptHistory() {} loadExistingLayers() {} attachDisplay() {} resizeDisplay() {} fitToView() {} updateSettings() {}
    canUndo() { return false; } canRedo() { return false; }
    composeLayers() { return {}; }
    exportHistory = v.fn(() => ({ entries: [], index: 0 }));
    getScale() { return 1; }
    // Screen and image space coincide; x below 0 is the letterbox.
    toImageSpace = v.fn((point: { x: number; y: number }) => point);
    isOutsideImage = v.fn((point: { x: number; y: number }) => point.x < 0);
    beginStroke = v.fn(); extendStroke = v.fn(); endStroke = v.fn(); cancelStroke = v.fn();
    undo = v.fn(); redo = v.fn(); panBy = v.fn(); zoomAt = v.fn();
    constructor() { engines.push(this as unknown as Record<string, ReturnType<typeof v.fn>>); }
  } };
});

afterEach(() => { useMaskEditorStore.getState().close(); clearMaskHistory(); vi.unstubAllGlobals(); engines.length = 0; backEntries.length = 0; });

it('saves through the workflow actions and retains lineage', async () => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const workflow = { nodes: [{ id: 12, type: 'LoadImage', pos: [0, 0], size: [240, 120], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: { keep: true }, widgets_values: ['photo.png', 'image'] }], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow;
  const nodeTypes = { LoadImage: { input: { required: { image: [['photo.png'], { image_upload: true }], upload: ['IMAGEUPLOAD', {}] } }, output: ['IMAGE', 'MASK'] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes, activeSessionId: 'mask-test', workflowLoadedAt: Date.now() });
  useWorkflowUndoStore.setState({ histories: {}, feedback: null });
  const itemKey = makeLocationPointer({ type: 'node', nodeId: 12, subgraphId: null });
  useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey, nodeId: 12, nodeTitle: 'Load Image', ref: source });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MaskEditorModal />));
    expect(document.querySelector('.mask-editor-title')?.textContent).toBe('Load Image');
    // Marked modal, so workflow shortcuts behind it (its own undo included) stand down.
    expect(document.querySelector('.mask-editor-overlay')?.getAttribute('aria-modal')).toBe('true');
    await act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
    const updated = useWorkflowStore.getState().workflow!;
    expect(updated.nodes[0].widgets_values).toEqual(['clipspace/clipspace-painted-masked-7.png', 'image']);
    expect(updated.nodes[0].properties).toEqual({ keep: true });
    expect((buildPromptFromWorkflow(updated, nodeTypes)['12'] as { inputs: Record<string, unknown> }).inputs.image).toBe('clipspace/clipspace-painted-masked-7.png');
    expect(saveMaskEdit).toHaveBeenCalledOnce();
    expect(lineageForRef(saved, itemKey)).toBe(lineageForRef(source, itemKey));
    // Closing releases the retained in-memory buffers (they would otherwise sit
    // in memory until the next unrelated image was opened), but the lineage
    // chain just asserted above must survive that release.
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).toBeNull();
    expect(useMaskEditorStore.getState().target).toBeNull();
    useWorkflowUndoStore.getState().undo();
    expect(useWorkflowStore.getState().workflow!.nodes[0].widgets_values).toEqual(['photo.png', 'image']);
    expect(useWorkflowStore.getState().workflow!.nodes[0].properties).toEqual({ keep: true });
    useWorkflowUndoStore.getState().redo();
    expect(useWorkflowStore.getState().workflow!.nodes[0]).toEqual(updated.nodes[0]);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('keeps the saved history in memory until its write to storage has landed', async () => {
  // Releasing on close while the write was still encoding left a reopen in
  // that window with neither: nothing in memory, and the old record on disk.
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let finishWrite = () => {};
  vi.mocked(persistMaskHistory).mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishWrite = () => resolve(true); }));
  const workflow = { nodes: [{ id: 12, type: 'LoadImage', pos: [0, 0], size: [240, 120], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['photo.png', 'image'] }], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow;
  const nodeTypes = { LoadImage: { input: { required: { image: [['photo.png'], { image_upload: true }], upload: ['IMAGEUPLOAD', {}] } }, output: ['IMAGE', 'MASK'] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes, activeSessionId: 'mask-test', workflowLoadedAt: Date.now() });
  const itemKey = makeLocationPointer({ type: 'node', nodeId: 12, subgraphId: null });
  useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey, nodeId: 12, nodeTitle: 'Load Image', ref: source });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MaskEditorModal />));
    await act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
    expect(useMaskEditorStore.getState().target).toBeNull();
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).not.toBeNull();
    await act(async () => { finishWrite(); await Promise.resolve(); });
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('releases the retained buffers once the write settles when the app unmounts the modal on close', async () => {
  // The app mounts the modal only while a target is set, so a render with a
  // null target never happens and the release on that path never ran.
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let finishWrite = () => {};
  vi.mocked(persistMaskHistory).mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishWrite = () => resolve(true); }));
  const workflow = { nodes: [{ id: 12, type: 'LoadImage', pos: [0, 0], size: [240, 120], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['photo.png', 'image'] }], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow;
  const nodeTypes = { LoadImage: { input: { required: { image: [['photo.png'], { image_upload: true }], upload: ['IMAGEUPLOAD', {}] } }, output: ['IMAGE', 'MASK'] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes, activeSessionId: 'mask-test', workflowLoadedAt: Date.now() });
  const itemKey = makeLocationPointer({ type: 'node', nodeId: 12, subgraphId: null });
  useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey, nodeId: 12, nodeTitle: 'Load Image', ref: source });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const AppLike = () => (useMaskEditorStore((s) => s.target !== null) ? <MaskEditorModal /> : null);
  try {
    await act(async () => root.render(<AppLike />));
    await act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
    expect(document.querySelector('.mask-editor-overlay')).toBeNull();
    // Still held while the write encodes, so a quick reopen finds it.
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).not.toBeNull();
    await act(async () => { finishWrite(); await Promise.resolve(); });
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('keeps the saved history in memory when the write to storage did not commit', async () => {
  // Storage can be missing or over quota; the write then resolves without a
  // record on disk, and the memory copy is the only undo history left.
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let finishWrite = () => {};
  vi.mocked(persistMaskHistory).mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishWrite = () => resolve(false); }));
  const workflow = { nodes: [{ id: 12, type: 'LoadImage', pos: [0, 0], size: [240, 120], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['photo.png', 'image'] }], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow;
  const nodeTypes = { LoadImage: { input: { required: { image: [['photo.png'], { image_upload: true }], upload: ['IMAGEUPLOAD', {}] } }, output: ['IMAGE', 'MASK'] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes, activeSessionId: 'mask-test', workflowLoadedAt: Date.now() });
  const itemKey = makeLocationPointer({ type: 'node', nodeId: 12, subgraphId: null });
  useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey, nodeId: 12, nodeTitle: 'Load Image', ref: source });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const AppLike = () => (useMaskEditorStore((s) => s.target !== null) ? <MaskEditorModal /> : null);
  try {
    await act(async () => root.render(<AppLike />));
    await act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
    await act(async () => { finishWrite(); await Promise.resolve(); });
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).not.toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('does not release a newer save\'s buffers when an older write commits', async () => {
  // The older write's close callback used to free the shared cache, which by
  // then held the newer save's only copy of its history.
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let finishFirst = () => {};
  let failSecond = () => {};
  vi.mocked(persistMaskHistory)
    .mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishFirst = () => resolve(true); }))
    .mockImplementationOnce(() => new Promise<boolean>((resolve) => { failSecond = () => resolve(false); }));
  const workflow = { nodes: [{ id: 12, type: 'LoadImage', pos: [0, 0], size: [240, 120], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['photo.png', 'image'] }], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow;
  const nodeTypes = { LoadImage: { input: { required: { image: [['photo.png'], { image_upload: true }], upload: ['IMAGEUPLOAD', {}] } }, output: ['IMAGE', 'MASK'] } } as unknown as NodeTypes;
  useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes, activeSessionId: 'mask-test', workflowLoadedAt: Date.now() });
  const itemKey = makeLocationPointer({ type: 'node', nodeId: 12, subgraphId: null });
  const openEditor = () => useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey, nodeId: 12, nodeTitle: 'Load Image', ref: source });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const AppLike = () => (useMaskEditorStore((s) => s.target !== null) ? <MaskEditorModal /> : null);
  const save = () => act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
  try {
    openEditor();
    await act(async () => root.render(<AppLike />));
    await save();
    openEditor();
    await act(async () => { await Promise.resolve(); });
    await save();
    expect(useMaskEditorStore.getState().target).toBeNull();

    await act(async () => { finishFirst(); await Promise.resolve(); });
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).not.toBeNull();
    await act(async () => { failSecond(); await Promise.resolve(); });
    // The newer write did not commit, so the memory copy is still the only one.
    expect(peekMaskHistory(lineageForRef(saved, itemKey), 10, 10)).not.toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

describe('canvas pointers', () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;
  const engine = () => engines.at(-1)!;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    Object.assign(Element.prototype, { setPointerCapture: () => {}, releasePointerCapture: () => {} });
    const workflow = { nodes: [], links: [], groups: [], config: {}, version: 1 } as unknown as Workflow;
    useWorkflowStore.setState({ workflow, originalWorkflow: workflow, nodeTypes: {} as NodeTypes, activeSessionId: 'mask-test' });
    useMaskEditorStore.getState().setTool('pen');
    useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey: 'node:12', nodeId: 12, nodeTitle: 'Load Image', ref: source });
    container = document.createElement('div'); document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<MaskEditorModal />));
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

  const pointer = (type: string, id: number, x: number, extra: { pointerType?: string; button?: number } = {}) => {
    const canvas = document.querySelector('.mask-editor-canvas')!;
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 5, button: extra.button ?? 0 });
    Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: extra.pointerType ?? 'touch' } });
    act(() => { canvas.dispatchEvent(event); });
  };

  it('abandons the first finger\'s stroke without an undo step when a second finger lands', () => {
    pointer('pointerdown', 1, 4);
    expect(engine().beginStroke).toHaveBeenCalledOnce();
    pointer('pointerdown', 2, 6);
    expect(engine().cancelStroke).toHaveBeenCalledOnce();
    // Ending and undoing pushed the stroke first, cutting off redo.
    expect(engine().endStroke).not.toHaveBeenCalled();
    expect(engine().undo).not.toHaveBeenCalled();
    pointer('pointerup', 1, 4);
    pointer('pointerup', 2, 6);
    expect(engine().endStroke).not.toHaveBeenCalled();
  });

  it('fills only once the press lifts with no second finger', () => {
    act(() => useMaskEditorStore.getState().setTool('paintBucket'));
    pointer('pointerdown', 1, 4);
    expect(engine().beginStroke).not.toHaveBeenCalled();
    pointer('pointerdown', 2, 6);
    pointer('pointerup', 1, 4);
    pointer('pointerup', 2, 6);
    expect(engine().beginStroke).not.toHaveBeenCalled();

    pointer('pointerdown', 3, 4);
    pointer('pointerup', 3, 4);
    expect(engine().beginStroke).toHaveBeenCalledOnce();
    expect(engine().beginStroke).toHaveBeenCalledWith({ x: 4, y: 5 });
  });

  it('pinches when the first finger lands in the letterbox and the second on the image', () => {
    pointer('pointerdown', 1, -4);
    pointer('pointerdown', 2, 6);
    expect(engine().beginStroke).not.toHaveBeenCalled();
    pointer('pointermove', 1, -8);
    pointer('pointermove', 2, 10);
    expect(engine().zoomAt).toHaveBeenCalled();
    expect(engine().extendStroke).not.toHaveBeenCalled();
  });

  it('pinches when the second finger lands in the letterbox', () => {
    pointer('pointerdown', 1, 4);
    pointer('pointerdown', 2, -4);
    expect(engine().cancelStroke).toHaveBeenCalledOnce();
    pointer('pointermove', 1, 8);
    pointer('pointermove', 2, -8);
    expect(engine().zoomAt).toHaveBeenCalled();
  });

  it('takes no edits while the save uploads', async () => {
    let finishUpload: (value: unknown) => void = () => {};
    vi.mocked(saveMaskEdit).mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve as (value: unknown) => void; }));
    await act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
    // The history saved is the one that matches the uploaded layers.
    expect(engine().exportHistory).toHaveBeenCalledOnce();

    pointer('pointerdown', 1, 4);
    pointer('pointerup', 1, 4);
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true })); });
    expect(engine().beginStroke).not.toHaveBeenCalled();
    expect(engine().undo).not.toHaveBeenCalled();
    expect((document.querySelector('.mask-editor-clear') as HTMLButtonElement).disabled).toBe(true);
    expect((document.querySelector('.mask-editor-invert') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => { finishUpload({ paintedMasked: saved }); });
  });

  it('closes on Android Back, but not while a save uploads', async () => {
    let finishUpload: (value: unknown) => void = () => {};
    vi.mocked(saveMaskEdit).mockImplementationOnce(() => new Promise((resolve) => { finishUpload = resolve as (value: unknown) => void; }));
    await act(async () => (document.querySelector('.mask-editor-save') as HTMLButtonElement).click());
    act(() => pressBack());
    expect(useMaskEditorStore.getState().target).not.toBeNull();
    // Let that save fail so the editor stays open, then Back works again.
    await act(async () => { finishUpload(Promise.reject(new Error('offline'))); });
    act(() => pressBack());
    expect(useMaskEditorStore.getState().target).toBeNull();
  });

  it('paints only with the left mouse button', () => {
    for (const button of [2, 3, 4]) {
      pointer('pointerdown', 10 + button, 4, { pointerType: 'mouse', button });
      pointer('pointerup', 10 + button, 4, { pointerType: 'mouse', button });
    }
    expect(engine().beginStroke).not.toHaveBeenCalled();
    expect(engine().panBy).not.toHaveBeenCalled();
    pointer('pointerdown', 1, 4, { pointerType: 'mouse', button: 0 });
    expect(engine().beginStroke).toHaveBeenCalledOnce();
  });
});

it('reports a failed image load in the user\'s language, without the URL', async () => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(loadMaskEditorSource).mockRejectedValueOnce(new Error('Could not load image: /view?filename=photo.png&channel=rgb'));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  await ensureLocaleLoaded('ja');
  act(() => useLocaleStore.getState().setLocale('ja'));
  useMaskEditorStore.getState().open({ adapterKey: 'load-image', itemKey: 'node:12', nodeId: 12, nodeTitle: 'Load Image', ref: source });
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MaskEditorModal />));
    const message = document.querySelector('.mask-editor-error')?.textContent;
    expect(message).toBe('この画像を読み込めませんでした。');
    expect(message).not.toContain('/view');
  } finally {
    await act(async () => root.unmount()); container.remove();
    act(() => useLocaleStore.getState().setLocale('en'));
    error.mockRestore();
  }
});
