import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { getComfySettings } from '@/api/comfySettingsClient';
import { splitPathAnnotation } from '@/utils/annotatedPath';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { isViewportWidgetType } from '@/utils/workflowInputs/defaultInputs';
import { mapScopeNodes } from '@/utils/workflowNodes';
import type { CameraConfig, ViewportRequest } from '@/components/ThreeView/stockViewport';

// The values stock's 3D viewport widgets compute when a prompt is queued; the
// saved value is only a "" placeholder.

/** Per class: the viewport input, and where its model is looked for. */
const VIEWPORT_NODES: Record<string, { input: string; folder: string }> = {
  Load3D: { input: 'image', folder: 'input' },
  Load3DAdvanced: { input: 'viewport_state', folder: 'input' },
  Preview3DAdvanced: { input: 'viewport_state', folder: 'temp' },
  Save3DAdvanced: { input: 'viewport_state', folder: 'output' },
  PreviewGaussianSplat: { input: 'viewport_state', folder: 'temp' },
  PreviewPointCloud: { input: 'viewport_state', folder: 'temp' },
  SaveGaussianSplat: { input: 'viewport_state', folder: 'output' },
  SavePointCloud: { input: 'viewport_state', folder: 'output' },
};

/** Load3D's captures, by everything they were rendered from. Stock reuses one until the scene changes. */
const captures = new Map<string, unknown>();

/** Camera configs to record on nodes, keyed `subgraphId|nodeId` ("" at root). */
export type CameraWrites = Map<string, CameraConfig>;

function nodeForPromptKey(workflow: Workflow, promptKey: string): { node: WorkflowNode; key: string } | null {
  let nodes = workflow.nodes;
  let scope = '';
  const segments = promptKey.split(':');
  for (let i = 0; i < segments.length; i += 1) {
    const node = nodes.find((candidate) => candidate.id === Number(segments[i]));
    if (!node) return null;
    if (i === segments.length - 1) return { node, key: `${scope}|${node.id}` };
    const subgraph = workflow.definitions?.subgraphs?.find((sg) => sg.id === node.type);
    if (!subgraph) return null;
    scope = subgraph.id;
    nodes = subgraph.nodes ?? [];
  }
  return null;
}

/** Fills the 3D viewport inputs of a built prompt, in place. */
export async function applyViewportValues(
  prompt: Record<string, unknown>,
  workflow: Workflow,
  nodeTypes: NodeTypes,
): Promise<CameraWrites> {
  const writes: CameraWrites = new Map();
  let settings: Record<string, unknown> | null = null;
  for (const [promptKey, entry] of Object.entries(prompt)) {
    const { class_type: classType, inputs } = entry as { class_type?: string; inputs: Record<string, unknown> };
    const spec = classType ? VIEWPORT_NODES[classType] : undefined;
    if (!spec) continue;
    const typeDef = nodeTypes[classType!];
    const declared = typeDef?.input?.required?.[spec.input] ?? typeDef?.input?.optional?.[spec.input];
    if (!declared || !isViewportWidgetType(declared[0]) || Array.isArray(inputs[spec.input])) continue;
    const found = nodeForPromptKey(workflow, promptKey);
    if (!found) continue;
    const { node, key } = found;

    // A linked width or height is not known here; stock renders at the widget's own value.
    const saved = getActiveNodeInputDefinitions(typeDef, node);
    const widget = (name: string) => {
      const sent = inputs[name];
      return sent !== undefined && !Array.isArray(sent) ? sent : saved.find((input) => input.name === name)?.value;
    };
    const loader = classType === 'Load3D' || classType === 'Load3DAdvanced';
    const capture = classType === 'Load3D';
    const file = loader ? widget('model_file') : node.properties?.['Last Time Model File'];
    const lastFolder = loader ? undefined : node.properties?.['Last Time Model Folder'];
    let model: ViewportRequest['model'] = null;
    if (typeof file === 'string' && file && file !== 'none') {
      const { path, type } = splitPathAnnotation(file.replaceAll('\\', '/'));
      const folder = type ?? (lastFolder === 'temp' || lastFolder === 'output' ? lastFolder : spec.folder);
      model = { path, folder };
    }

    settings ??= Object.fromEntries(
      Object.entries(await getComfySettings().catch(() => ({}))).filter(([id]) => id.startsWith('Comfy.Load3D.')),
    );
    const request: ViewportRequest = {
      loader,
      capture,
      bare: classType === 'Load3DAdvanced',
      model,
      width: Number(widget('width')) || 1024,
      height: Number(widget('height')) || 1024,
      properties: node.properties ?? {},
      settings,
    };
    const signature = (properties: Record<string, unknown>) => JSON.stringify([
      model, request.width, request.height, settings,
      ...['Camera Config', 'Scene Config', 'Model Config', 'Light Config'].map((name) => properties[name]),
    ]);
    const before = signature(request.properties);
    if (capture && captures.has(before)) {
      inputs[spec.input] = captures.get(before);
      continue;
    }

    const { serializeViewport } = await import('@/components/ThreeView/stockViewport');
    const result = await serializeViewport(request);
    // No WebGL for a capture: stock's viewer never starts, and the saved value goes out.
    if (!result) continue;
    inputs[spec.input] = result.value;
    writes.set(key, result.cameraConfig);
    if (capture) {
      captures.set(before, result.value);
      captures.set(signature({ ...request.properties, 'Camera Config': result.cameraConfig }), result.value);
    }
  }
  return writes;
}

/** Stock records the camera it sent in the node's properties, for later saves and runs. */
export function writeCameraConfigs(workflow: Workflow, writes: CameraWrites): Workflow {
  if (!writes.size) return workflow;
  return mapScopeNodes(workflow, (nodes, subgraphId) => nodes.map((node) => {
    const config = writes.get(`${subgraphId ?? ''}|${node.id}`);
    if (!config || JSON.stringify(node.properties?.['Camera Config']) === JSON.stringify(config)) return node;
    return { ...node, properties: { ...node.properties, 'Camera Config': config } };
  }));
}
