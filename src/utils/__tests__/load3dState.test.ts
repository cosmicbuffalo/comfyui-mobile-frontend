import { describe, expect, it } from 'vitest';
import type { Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { recordModelResult, resetChangedModels } from '@/utils/load3dState';

const gizmo = { enabled: true, mode: 'rotate', position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 3, y: 3, z: 3 } };
const modelConfig = { upDirection: '-z', materialMode: 'normal', showSkeleton: true, gizmo };
const camera = { position: { x: 1, y: 2, z: 3 }, target: { x: 0, y: 0, z: 0 }, zoom: 2, cameraType: 'perspective' };
const transform = { position: { x: 4, y: 0, z: 0 }, quaternion: { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 }, scale: { x: 2, y: 2, z: 2 } };
const items = { '3d': [{ filename: 'b.glb', subfolder: 'sub', type: 'output' }], camera_info: [camera], model_3d_info: [transform] };

const node = (type: string, properties: Record<string, unknown> = {}, widgets_values: unknown[] = []): WorkflowNode => ({
  id: 1, itemKey: 'root/node:1', type, pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties, widgets_values,
});
const workflow = (...nodes: WorkflowNode[]): Workflow => ({ last_node_id: 9, last_link_id: 0, links: [], nodes, groups: [], config: {}, version: 1 });
const recorded = (start: WorkflowNode, output: unknown = items) =>
  recordModelResult(workflow(start), new Set(['|1']), output).nodes[0];

describe('recording a run\'s model output', () => {
  it('records the file, folder, camera and transform on a viewer with no earlier model', () => {
    const { properties } = recorded(node('PreviewPointCloud'));
    expect(properties['Last Time Model File']).toBe('sub/b.glb');
    expect(properties['Last Time Model Folder']).toBe('output');
    expect(properties['Camera Config']).toEqual({ cameraType: 'perspective', fov: 75, state: camera });
    const config = properties['Model Config'] as { gizmo: typeof gizmo };
    expect(config.gizmo).toMatchObject({ mode: 'translate', scale: { x: 2, y: 2, z: 2 }, position: { x: 4, y: 0, z: 0 } });
    expect(config.gizmo.rotation.x).toBeCloseTo(Math.PI / 2);
  });

  it('resets the model settings when another model replaces one, keeping the material mode', () => {
    const { properties } = recorded(
      node('Preview3DAdvanced', { 'Last Time Model File': 'a.glb', 'Camera Config': { cameraType: 'perspective', fov: 50 }, 'Model Config': modelConfig }),
      { ...items, model_3d_info: [] },
    );
    expect(properties['Model Config']).toMatchObject({ upDirection: 'original', materialMode: 'normal', showSkeleton: false, gizmo: { enabled: false, mode: 'translate', scale: { x: 1, y: 1, z: 1 } } });
    expect(properties['Camera Config']).toEqual({ cameraType: 'perspective', fov: 50, state: camera });
  });

  it('keeps the settings for a first model', () => {
    const { properties } = recorded(node('Save3DAdvanced', { 'Model Config': modelConfig }), { ...items, model_3d_info: [] });
    expect(properties['Model Config']).toEqual(modelConfig);
  });

  it('records the other viewers as stock does', () => {
    const preview = recorded(node('Preview3D', {}, ['', '']), { result: ['dir\\c.glb', camera] });
    expect(preview.properties).toEqual({ 'Last Time Model File': 'dir/c.glb' });
    expect(preview.widgets_values).toEqual(['dir/c.glb', '']);
    expect(recorded(node('SaveGLB'), { '3d': [{ filename: 'm.glb', subfolder: '', type: 'output' }] }).properties)
      .toEqual({ 'Last Time Model File': '/m.glb', 'Last Time Model Folder': 'output' });
  });

  it('leaves other nodes and outputs alone', () => {
    const start = workflow(node('SaveImage'));
    expect(recordModelResult(start, new Set(['|1']), items)).toBe(start);
    const viewer = workflow(node('PreviewPointCloud'));
    expect(recordModelResult(viewer, new Set(['|1']), { images: [] })).toBe(viewer);
  });

  it('reaches a node inside a subgraph', () => {
    const start = { ...workflow(), definitions: { subgraphs: [{ id: 'sg', name: 'g', nodes: [node('SavePointCloud')], links: [] }] } } as unknown as Workflow;
    const next = recordModelResult(start, new Set(['sg|1']), items);
    expect(next.definitions!.subgraphs![0].nodes[0].properties['Last Time Model File']).toBe('sub/b.glb');
  });
});

describe('changing a loader\'s model', () => {
  const loader = (file: string) => workflow(node('Load3DAdvanced', { 'Model Config': modelConfig }, [file, '', 1, 1]));
  const configAfter = (from: string, to: string, graph: object = {}) =>
    resetChangedModels(loader(from), loader(to), graph).nodes[0].properties['Model Config'];

  it('resets the settings when a model replaces another', () => {
    expect(configAfter('a.glb', 'b.glb')).toMatchObject({ upDirection: 'original', materialMode: 'normal', showSkeleton: false, gizmo: { enabled: false } });
  });

  it('keeps them for a first model and when the file is cleared', () => {
    expect(configAfter('none', 'b.glb')).toEqual(modelConfig);
    expect(configAfter('a.glb', 'none')).toEqual(modelConfig);
  });

  it('resets on the model picked after a clear', () => {
    const graph = {};
    configAfter('a.glb', 'none', graph);
    expect(configAfter('none', 'b.glb', graph)).toMatchObject({ upDirection: 'original' });
  });

  it('happens on a widget edit, in the same store write, and not on load', () => {
    const nodeTypes = { Load3DAdvanced: { input: { required: { model_file: [['a.glb', 'b.glb'], {}] } }, input_order: { required: ['model_file'] }, output: [] } };
    useWorkflowStore.setState({ workflow: loader('a.glb'), originalWorkflow: loader('a.glb'), nodeTypes: nodeTypes as never });
    const properties = () => useWorkflowStore.getState().workflow!.nodes[0].properties;
    expect(properties()['Model Config']).toEqual(modelConfig);
    useWorkflowStore.getState().updateNodeWidget('root/node:1', 0, 'b.glb', 'model_file');
    expect(properties()['Model Config']).toMatchObject({ upDirection: 'original' });
  });
});
