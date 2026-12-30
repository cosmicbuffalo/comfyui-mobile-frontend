import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { applyViewportValues, writeCameraConfigs } from '../load3dPrompt';
import { StockCameras } from '@/components/ThreeView/stockCamera';
import * as capture from '@/components/ThreeView/stockCapture';

vi.mock('@/components/ThreeView/stockCapture', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createCaptureRenderer: vi.fn(),
  captureViews: vi.fn(),
}));

/** What stock 1.61.21 sends for a viewport that was never touched. */
const HOME = {
  position: { x: 10, y: 10, z: 10.000000000000002 },
  target: { x: 0, y: 0, z: 0 },
  zoom: 1,
  cameraType: 'perspective',
  quaternion: { x: -0.2798481423331213, y: 0.3647051996310008, z: 0.11591689595929511, w: 0.8804762392171493 },
  fov: 35,
  aspect: 1,
  near: 0.01,
  far: 10000,
  frustum: { left: -5, right: 5, top: 5, bottom: -5 },
};
const SAVED = { position: { x: 0, y: 2, z: 8 }, target: { x: 0, y: 2, z: 0 }, zoom: 2, cameraType: 'perspective' };

/** OrbitControls rebuilds the position from spherical coordinates, as stock's does. */
const NEAR_SAVED = { x: 0, y: expect.closeTo(2), z: expect.closeTo(8) };

const STL = `solid t
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 2 0 0
vertex 0 4 0
endloop
endfacet
endsolid t`;

const viewport = ['LOAD_3D', {}] as [string, object];
const size = ['INT', { default: 1024 }] as [string, object];
const nodeType = (inputs: Record<string, [string | string[], object]>) => ({ input: { required: inputs } });
const loaderInputs = (name: string) => nodeType({ model_file: [['none', '3d/a.stl'], {}], [name]: viewport, width: size, height: size });
const nodeTypes = {
  Load3D: loaderInputs('image'),
  Load3DAdvanced: loaderInputs('viewport_state'),
  Preview3DAdvanced: nodeType({ viewport_state: viewport, width: size, height: size }),
} as unknown as NodeTypes;

const node = (id: number, type: string, properties: Record<string, unknown> = {}, widgets_values: unknown[] = []) =>
  ({ id, type, properties, widgets_values, inputs: [], outputs: [], mode: 0 }) as unknown as WorkflowNode;
const workflow = (...nodes: WorkflowNode[]) => ({ nodes, links: [] }) as unknown as Workflow;
const entry = (class_type: string, inputs: Record<string, unknown>) => ({ class_type, inputs: { width: 1024, height: 1024, ...inputs } });

let settings: Record<string, unknown>;
let uploads: number;
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.startsWith('/api/settings')) return Response.json(settings);
  if (url.startsWith('/view')) return url.includes('missing') ? new Response('', { status: 404 }) : new Response(STL);
  if (url.startsWith('data:')) return new Response('png');
  if (url === '/upload/image') return Response.json({ name: `up${++uploads}.png`, subfolder: 'threed', type: 'temp' });
  throw new Error(`unexpected ${url}`);
});

beforeEach(() => {
  settings = {};
  uploads = 0;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

async function run(type: string, properties: Record<string, unknown>, inputs: Record<string, unknown>) {
  const input = type === 'Load3D' ? 'image' : 'viewport_state';
  const prompt = { 1: entry(type, { [input]: '', ...inputs }) };
  const writes = await applyViewportValues(prompt, workflow(node(1, type, properties)), nodeTypes);
  return { value: prompt[1].inputs[input as 'width'] as unknown as Record<string, never>, writes };
}

describe('3D viewport prompt values', () => {
  it('does nothing for a workflow without viewport nodes', async () => {
    const prompt = { 1: entry('Other', {}) };
    await applyViewportValues(prompt, workflow(node(1, 'Other')), nodeTypes);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends stock\'s untouched camera', async () => {
    const { value, writes } = await run('Preview3DAdvanced', {}, {});
    expect(value).toEqual({ image: '', mask: '', normal: '', camera_info: HOME, recording: '', model_3d_info: [] });
    expect(Object.keys(value.camera_info)).toEqual(Object.keys(HOME));
    expect(writes.get('|1')).toMatchObject({ cameraType: 'perspective', fov: 35, state: HOME });
  });

  it('keeps a preview without a model on the home pose, whatever state was saved', async () => {
    const { value } = await run('Preview3DAdvanced', { 'Camera Config': { cameraType: 'perspective', fov: 75, state: SAVED } }, {});
    expect(value.camera_info).toEqual({ ...HOME, fov: 75 });
  });

  it('restores the saved camera of a preview that has a model, with the node\'s aspect', async () => {
    const properties = { 'Last Time Model File': 'missing.stl', 'Camera Config': { cameraType: 'perspective', fov: 50, state: { ...SAVED, aspect: 3 } } };
    const { value } = await run('Preview3DAdvanced', properties, { width: 512, height: 1024 });
    expect(value.camera_info).toMatchObject({ position: NEAR_SAVED, target: SAVED.target, zoom: 2, fov: 50, aspect: 0.5 });
  });

  it('frames a loaded model and reports its transform', async () => {
    const { value } = await run('Load3DAdvanced', {}, { model_file: '3d/a.stl' });
    expect(Object.keys(value)).toEqual(['camera_info', 'model_3d_info', 'light_info']);
    expect(value.camera_info).toMatchObject({ target: { x: 1, y: 2, z: 0 }, position: { x: expect.closeTo(5), y: expect.closeTo(6), z: expect.closeTo(4) } });
    expect(value.model_3d_info).toEqual([{ position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }]);
  });

  it('drops a loader\'s saved camera when its model cannot be read', async () => {
    const properties = { 'Camera Config': { cameraType: 'perspective', fov: 75, state: SAVED } };
    const { value } = await run('Load3DAdvanced', properties, { model_file: '3d/missing.stl' });
    // The zoom outlives the camera reset a load makes.
    expect(value).toMatchObject({ camera_info: { ...HOME, fov: 75, zoom: 2 }, model_3d_info: [] });
  });

  it('describes the lights at the node\'s intensity', async () => {
    const lights = async (properties: Record<string, unknown>) =>
      (await run('Load3DAdvanced', properties, { model_file: 'none' })).value.light_info as unknown as ReturnType<typeof capture.lightInfo>;
    const usual = await lights({});
    expect(usual.environment).toEqual({ color: '#ffffff', intensity: 1.5 });
    expect(usual.lights).toHaveLength(5);
    expect(usual.lights[0]).toEqual({
      type: 'directional', color: '#ffffff', intensity: 3 * 0.8, castShadow: false,
      position: { x: 0, y: 10, z: 10 }, target: { x: 0, y: 0, z: 0 },
    });
    expect((await lights({ 'Light Config': { intensity: 10 } })).environment.intensity).toBe(5);
  });

  it('captures once, reusing the files until the scene changes', async () => {
    vi.mocked(capture.createCaptureRenderer).mockReturnValue({ dispose() {}, forceContextLoss() {} } as never);
    vi.mocked(capture.captureViews).mockResolvedValue({ scene: 'data:,s', mask: 'data:,m', normal: 'data:,n' });
    const first = await run('Load3D', {}, { model_file: '3d/a.stl' });
    expect(first.value).toMatchObject({ image: expect.stringMatching(/^threed\/up\d\.png \[temp\]$/), recording: '' });
    expect(uploads).toBe(3);
    const again = await run('Load3D', { 'Camera Config': first.writes.get('|1') }, { model_file: '3d/a.stl' });
    expect(again.value).toBe(first.value);
    expect(uploads).toBe(3);
    await run('Load3D', {}, { model_file: '3d/a.stl', width: 512 });
    expect(uploads).toBe(6);
  });

  it('leaves the saved value when there is no WebGL', async () => {
    vi.mocked(capture.createCaptureRenderer).mockReturnValue(null);
    const { value } = await run('Load3D', {}, { model_file: 'none', width: 300 });
    expect(value).toBe('');
  });

  it('only replaces an authored camera when all instances agree, including cached captures', async () => {
    vi.mocked(capture.createCaptureRenderer).mockReturnValue({ dispose() {}, forceContextLoss() {} } as never);
    vi.mocked(capture.captureViews).mockResolvedValue({ scene: 'data:,s', mask: 'data:,m', normal: 'data:,n' });
    const inner = node(2, 'Load3D', { 'Camera Config': { fov: 45, state: SAVED } });
    const nested = { ...workflow(node(5, 'sg'), node(6, 'sg'), node(7, 'sg')),
      definitions: { subgraphs: [{ id: 'sg', nodes: [inner] }] } } as unknown as Workflow;
    const view = (width: number) => entry('Load3D', { image: '', model_file: '3d/a.stl', width });
    for (const width of [512, 512, 256]) {
      const prompt = { '5:2': view(256), '6:2': view(width), '7:2': view(256) };
      const writes = await applyViewportValues(prompt, nested, nodeTypes);
      if (width === 512) expect(writeCameraConfigs(nested, writes)).toBe(nested);
      else expect(writes.get('sg|2')).toMatchObject({ state: { aspect: 0.25 } });
    }
  });

  it('records the camera on a node inside a subgraph', async () => {
    const inner = node(2, 'Preview3DAdvanced');
    const nested = { ...workflow(node(5, 'sg')), definitions: { subgraphs: [{ id: 'sg', nodes: [inner] }] } } as unknown as Workflow;
    const prompt = { '5:2': entry('Preview3DAdvanced', { viewport_state: '' }) };
    const writes = await applyViewportValues(prompt, nested, nodeTypes);
    expect(prompt['5:2'].inputs).toHaveProperty('viewport_state.camera_info', HOME);
    const written = writeCameraConfigs(nested, writes);
    expect(written.definitions!.subgraphs![0].nodes![0].properties['Camera Config']).toMatchObject({ state: HOME });
    expect(writeCameraConfigs(written, writes)).toBe(written);
  });
});

describe('stock cameras', () => {
  it('restores an orthographic state', () => {
    const cameras = new StockCameras(2);
    cameras.toggle('orthographic');
    cameras.setState({ ...SAVED, cameraType: 'orthographic' });
    expect(cameras.state()).toMatchObject({ cameraType: 'orthographic', zoom: 2, position: NEAR_SAVED, frustum: { left: -10, right: 10, top: 5, bottom: -5 } });
  });
});
