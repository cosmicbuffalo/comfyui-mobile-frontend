import type { Workflow, WorkflowNode } from '@/api/types';
import { notedOnGraph, noteOnGraph } from '@/utils/controlMode';
import { mapScopeNodes } from '@/utils/workflowNodes';

// What stock's 3D viewer writes into node.properties on its own: the model a run
// reported, and the reset of the model settings when a node loads another model.

type Properties = Record<string, unknown>;
type Vector = { x: number; y: number; z: number };
type Quaternion = Vector & { w: number };
type Transform = { position: Vector; quaternion: Quaternion; scale: Vector };
type Camera = { position: Vector; target: Vector; zoom: number; cameraType: 'perspective' | 'orthographic' };
type ModelResult = { file: string; folder?: string; camera?: Camera; transform?: Transform };

/** Where each result viewer looks when its output names no folder. */
const ADVANCED: Record<string, string> = { Preview3DAdvanced: 'temp', Save3DAdvanced: 'output' };
const SPLATS: Record<string, string> = {
  PreviewGaussianSplat: 'temp', PreviewPointCloud: 'temp', SaveGaussianSplat: 'output', SavePointCloud: 'output',
};
const LOADERS = new Set(['Load3D', 'Load3DAdvanced']);

const record = (value: unknown): Properties | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Properties : undefined;
const first = (value: unknown): unknown => Array.isArray(value) ? value[0] : undefined;
const numbers = (value: unknown, keys: string) => [...keys].every((key) => typeof record(value)?.[key] === 'number');

function readCamera(value: unknown): Camera | undefined {
  const camera = record(value);
  return camera && numbers(camera.position, 'xyz') && numbers(camera.target, 'xyz') && typeof camera.zoom === 'number'
    && (camera.cameraType === 'perspective' || camera.cameraType === 'orthographic')
    ? camera as unknown as Camera : undefined;
}

function readTransform(value: unknown): Transform | undefined {
  const transform = record(value);
  return transform && numbers(transform.position, 'xyz') && numbers(transform.quaternion, 'xyzw') && numbers(transform.scale, 'xyz')
    ? transform as unknown as Transform : undefined;
}

/** A model output in either of the server's two shapes: `3d` items or a `result` tuple. */
function readModelResult(output: unknown): ModelResult | null {
  const data = record(output);
  if (!data) return null;
  const item = record(first(data['3d']));
  if (typeof item?.filename === 'string' && item.filename) {
    return {
      file: typeof item.subfolder === 'string' && item.subfolder ? `${item.subfolder}/${item.filename}` : item.filename,
      folder: item.type === 'output' || item.type === 'temp' ? item.type : undefined,
      camera: readCamera(first(data.camera_info)),
      transform: readTransform(first(data.model_3d_info)),
    };
  }
  const [file, camera, models] = Array.isArray(data.result) ? data.result : [];
  return typeof file === 'string' && file
    ? { file, camera: readCamera(camera), transform: readTransform(first(models)) }
    : null;
}

const origin = () => ({ x: 0, y: 0, z: 0 });
const defaultGizmo = () => ({
  enabled: false, mode: 'translate', position: origin(), rotation: origin(), scale: { x: 1, y: 1, z: 1 },
});

/** XYZ Euler angles, the order stock's gizmo stores. */
function eulerFromQuaternion({ x, y, z, w }: Quaternion): Vector {
  const m13 = Math.max(-1, Math.min(1, 2 * (x * z + w * y)));
  return Math.abs(m13) < 0.9999999
    ? {
      x: Math.atan2(2 * (w * x - y * z), 1 - 2 * (x * x + y * y)),
      y: Math.asin(m13),
      z: Math.atan2(2 * (w * z - x * y), 1 - 2 * (y * y + z * z)),
    }
    : { x: Math.atan2(2 * (y * z + w * x), 1 - 2 * (x * x + z * z)), y: Math.asin(m13), z: 0 };
}

const isIdentity = ({ position, quaternion, scale }: Transform) =>
  [position.x, position.y, position.z, quaternion.x, quaternion.y, quaternion.z].every((v) => v === 0)
  && [quaternion.w, scale.x, scale.y, scale.z].every((v) => v === 1);

/** The saved model settings once another model has loaded. The material mode carries over. */
function resetModelConfig(config: unknown): Properties {
  return {
    upDirection: 'original',
    materialMode: record(config)?.materialMode ?? 'original',
    showSkeleton: false,
    gizmo: defaultGizmo(),
  };
}

const withProperties = (node: WorkflowNode, properties: Properties): WorkflowNode =>
  JSON.stringify(properties) === JSON.stringify(node.properties ?? {}) ? node : { ...node, properties };

/** The node after stock's viewer has taken in a run's output. */
function withModelResult(node: WorkflowNode, output: unknown): WorkflowNode {
  const advanced = ADVANCED[node.type];
  const splat = SPLATS[node.type];
  if (node.type === 'SaveGLB') {
    const item = record(first(record(output)?.['3d']));
    if (!item) return node;
    const properties: Properties = {
      ...node.properties,
      'Last Time Model File': `${item.subfolder ?? ''}/${item.filename ?? ''}`,
      'Last Time Model Folder': item.type,
    };
    if (node.properties?.['Last Time Model File'] && properties['Model Config']) {
      properties['Model Config'] = resetModelConfig(properties['Model Config']);
    }
    return withProperties(node, properties);
  }
  if (!advanced && !splat && node.type !== 'Preview3D') return node;
  const result = readModelResult(output);
  if (!result) return node;

  const file = result.file.replaceAll('\\', '/');
  const properties: Properties = { ...node.properties, 'Last Time Model File': file };
  const reloads = Boolean(node.properties?.['Last Time Model File']);
  if (reloads && properties['Model Config']) properties['Model Config'] = resetModelConfig(properties['Model Config']);
  if (node.type === 'Preview3D') {
    const next = withProperties(node, properties);
    // Its model_file is also a saved widget.
    return Array.isArray(node.widgets_values) && node.widgets_values[0] !== file
      ? { ...next, widgets_values: [file, ...node.widgets_values.slice(1)] }
      : next;
  }
  properties['Last Time Model Folder'] = result.folder ?? advanced ?? splat;

  const { camera, transform } = result;
  if (camera) {
    const saved = record(node.properties?.['Camera Config']);
    properties['Camera Config'] = advanced
      // Stock holds this camera in the viewer and saves it at the next queue.
      ? { ...(saved ?? { cameraType: camera.cameraType, fov: 35, hasCustomUp: false }), cameraType: camera.cameraType, state: camera }
      : { cameraType: camera.cameraType, fov: 75, ...saved, state: camera };
  }
  if (transform && (record(properties['Model Config']) || !isIdentity(transform))) {
    const config = record(properties['Model Config']) ?? resetModelConfig(undefined);
    properties['Model Config'] = {
      ...config,
      gizmo: {
        ...defaultGizmo(),
        mode: record(record(node.properties?.['Model Config'])?.gizmo)?.mode ?? 'translate',
        position: { ...transform.position },
        rotation: eulerFromQuaternion(transform.quaternion),
        scale: { ...transform.scale },
      },
    };
  }
  return withProperties(node, properties);
}

/** `workflow` with a run's output recorded on the nodes named `subgraphId|nodeId` ("" at root). */
export function recordModelResult(workflow: Workflow, targets: ReadonlySet<string>, output: unknown): Workflow {
  return mapScopeNodes(workflow, (nodes, subgraphId) => nodes.map((node) =>
    targets.has(`${subgraphId ?? ''}|${node.id}`) ? withModelResult(node, output) : node));
}

function modelFile(node: WorkflowNode): string {
  const values = node.widgets_values;
  const value = Array.isArray(values) ? values[0] : record(values)?.model_file;
  return typeof value === 'string' && value !== 'none' ? value : '';
}

/**
 * `after` with the model settings reset on each loader whose model_file the edit
 * changed. A loader's first model keeps them; `graph` remembers that one was cleared.
 */
export function resetChangedModels(before: Workflow, after: Workflow, graph: object | null): Workflow {
  const previous = new Map<string, WorkflowNode>();
  mapScopeNodes(before, (nodes, subgraphId) => {
    for (const node of nodes) if (LOADERS.has(node.type)) previous.set(`${subgraphId ?? ''}|${node.id}`, node);
    return null;
  });
  if (!previous.size) return after;
  return mapScopeNodes(after, (nodes, subgraphId) => nodes.map((node) => {
    const key = `${subgraphId ?? ''}|${node.id}`;
    const old = previous.get(key);
    if (!old || old === node) return node;
    const from = modelFile(old);
    const to = modelFile(node);
    if (from === to) return node;
    const loaded = Boolean(from) || notedOnGraph(graph, `model|${key}`);
    if (from) noteOnGraph(graph, `model|${key}`);
    if (!to || !loaded || !node.properties?.['Model Config']) return node;
    return withProperties(node, { ...node.properties, 'Model Config': resetModelConfig(node.properties['Model Config']) });
  }));
}
