import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { getComfySettings } from '@/api/comfySettingsClient';
import { splitPathAnnotation } from '@/utils/annotatedPath';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs/dynamicComboRebuild';
import { isViewportWidgetType } from '@/utils/workflowInputs/defaultInputs';
import { collectSubgraphInstances } from '@/utils/boundarySlotLabels';
import { findSubgraph, scopeNodes } from '@/utils/canonicalWorkflowOps';
import { findPromotedWidgetSlot } from '@/utils/promotedWidgetForm';
import { getPlaceholderValueIndexForBoundarySlot, getSubgraphDefinitionsMap } from '@/utils/widgetDefinitions';
import { getWidgetValue } from '@/utils/workflowInputs/widgetSlots';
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
const captures = new Map<string, { value: unknown; cameraConfig: CameraConfig }>();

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
  const conflicts = new Set<string>();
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
    let result = capture ? captures.get(before) : undefined;
    if (!result) {
      const { serializeViewport } = await import('@/components/ThreeView/stockViewport');
      const rendered = await serializeViewport(request);
      // No WebGL for a capture: stock's viewer never starts, and the saved value goes out.
      if (!rendered) continue;
      result = rendered;
      if (capture) {
        captures.set(before, result);
        captures.set(signature({ ...request.properties, 'Camera Config': result.cameraConfig }), result);
      }
    }
    inputs[spec.input] = result.value;
    // A shared definition can only store a camera all its instances sent.
    const previous = writes.get(key);
    if (previous && JSON.stringify(previous) !== JSON.stringify(result.cameraConfig)) conflicts.add(key);
    writes.set(key, result.cameraConfig);
  }
  for (const key of conflicts) writes.delete(key);
  return writes;
}

interface ViewportWidget {
  node: WorkflowNode;
  subgraphId: string | null;
  name: string;
  value: unknown;
}

/** The widget and the hosts that promote it, carrying the inner value through empty slots. */
function viewportWidgets(
  workflow: Workflow, nodeTypes: NodeTypes, widget: ViewportWidget, visited = new Set<string>(),
): ViewportWidget[] {
  const widgets = [widget];
  const { node, subgraphId, name, value } = widget;
  if (!subgraphId || visited.has(subgraphId)) return widgets;
  const definition = findSubgraph(workflow, subgraphId);
  const slot = findPromotedWidgetSlot(definition, node.id, name);
  if (slot?.form !== 'widget') return widgets;
  const definitions = getSubgraphDefinitionsMap(workflow);
  for (const { node: host, parentSubgraphId } of collectSubgraphInstances(workflow, subgraphId)) {
    const index = getPlaceholderValueIndexForBoundarySlot(host, definition, slot.boundarySlot, nodeTypes, definitions);
    if (index == null) continue;
    widgets.push(...viewportWidgets(workflow, nodeTypes, {
      node: host, subgraphId: parentSubgraphId, name: slot.boundaryName,
      value: getWidgetValue(host, slot.boundaryName, index) ?? value,
    }, new Set([...visited, subgraphId])));
  }
  return widgets;
}

function cameraInputs(workflow: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, subgraphId: string | null) {
  const inputs = getActiveNodeInputDefinitions(nodeTypes[node.type], node);
  const values = inputs.filter(({ name }) => ['model_file', 'width', 'height'].includes(name))
    .flatMap(({ name, value }) => viewportWidgets(workflow, nodeTypes, { node, subgraphId, name, value }))
    .map((widget) => [widget.subgraphId, widget.node.id, widget.name, widget.value]);
  return JSON.stringify([node.properties?.['Last Time Model File'], node.properties?.['Last Time Model Folder'], values]);
}

function matchingViewport(
  workflow: Workflow, source: Workflow, nodeTypes: NodeTypes, node: WorkflowNode, subgraphId: string | null,
): WorkflowNode | undefined {
  const other = scopeNodes(source, subgraphId).find((n) => n.id === node.id);
  if (other?.type !== node.type || !nodeTypes[node.type]) return;
  if (cameraInputs(source, nodeTypes, other, subgraphId) === cameraInputs(workflow, nodeTypes, node, subgraphId)) return other;
}

function withCamera(node: WorkflowNode, config: CameraConfig): WorkflowNode {
  if (JSON.stringify(node.properties?.['Camera Config']) === JSON.stringify(config)) return node;
  return { ...node, properties: { ...node.properties, 'Camera Config': config } };
}

/** Stock records the camera it sent in the node's properties, for later saves and runs. */
export function writeCameraConfigs(
  workflow: Workflow, writes: CameraWrites, queued?: { workflow: Workflow; nodeTypes: NodeTypes },
): Workflow {
  if (!writes.size) return workflow;
  return mapScopeNodes(workflow, (nodes, subgraphId) => nodes.map((node) => {
    const config = writes.get(`${subgraphId ?? ''}|${node.id}`);
    if (!config) return node;
    if (queued && queued.workflow !== workflow) {
      // Even with the same file selected again, the viewer may be retaining another model's camera.
      const other = matchingViewport(workflow, queued.workflow, queued.nodeTypes, node, subgraphId);
      if (!other || JSON.stringify(other.properties?.['Camera Config']) !== JSON.stringify(node.properties?.['Camera Config'])) return node;
    }
    return withCamera(node, config);
  }));
}

/** Undo snapshots can predate a camera recorded on the loaded workflow without an edit. */
export function restoreRecordedCameras(restored: Workflow, original: Workflow | null, nodeTypes: NodeTypes | null): Workflow {
  if (!original || !nodeTypes) return restored;
  return mapScopeNodes(restored, (nodes, subgraphId) => nodes.map((node) => {
    if (!VIEWPORT_NODES[node.type]) return node;
    const other = matchingViewport(restored, original, nodeTypes, node, subgraphId);
    const config = other?.properties?.['Camera Config'] as CameraConfig | undefined;
    return config ? withCamera(node, config) : node;
  }));
}
