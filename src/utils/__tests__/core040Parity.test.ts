import { describe, expect, it } from 'vitest';
import type { NodeTypeDefinition, Workflow, WorkflowNode } from '@/api/types';
import { buildDefaultConnectionInputs, buildDefaultWidgetValues, buildWorkflowPromptInputs, getActiveNodeInputDefinitions, rebuildDynamicComboNode } from '../workflowInputs';
import { readGroupRows } from '../workflowInputs/dynamicGroups';
import { getWidgetDefinitions } from '../widgetDefinitions';
import { collectExecutedMediaOutputs } from '@/hooks/useWebSocket/outputExtraction';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { makeLocationPointer } from '@/utils/mobileLayout';

const group = ['COMFY_DYNAMICGROUP_V3', { min: 1, max: 20, group_name: 'LoRA', template: { required: {
  lora_name: ['COMBO', { options: ['a.safetensors', 'b.safetensors'] }],
  strength: ['FLOAT', { default: 1, min: -100, max: 100, step: 0.01 }],
  enabled: ['BOOLEAN', { default: true }],
} } }] as [string, Record<string, unknown>];
const type = { name: 'LoadLoraModel', display_name: 'Load LoRA (Model)', description: '', python_module: 'comfy_extras.nodes_lora_stack', category: 'model/loaders', output_name: ['MODEL'], input: { required: { model: ['MODEL', {}], loras: group, tail: ['FLOAT', { default: 7 }] } }, output: ['MODEL'] } as NodeTypeDefinition;
const node = (values: unknown[] = [2, 'a.safetensors', 0.5, true, 'b.safetensors', -1, false, 7]): WorkflowNode => ({
  id: 1, itemKey: makeLocationPointer({ type: 'node', nodeId: 1, subgraphId: null }), type: 'LoadLoraModel', inputs: buildDefaultConnectionInputs(type).map(i => ({ ...i, link: null })), outputs: [], widgets_values: values, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0, properties: {},
});
const workflow = (n: WorkflowNode): Workflow => ({ nodes: [n], links: [], groups: [], last_node_id: 1, last_link_id: 0, config: {}, extra: {}, version: 0.4 });

describe('native LoRA groups', () => {
  it('creates the stock hidden count and flattened fields, without a group socket', () => {
    expect(buildDefaultWidgetValues(type)).toEqual([1, 'a.safetensors', 1, true, 7]);
    expect(buildDefaultConnectionInputs(type).map(i => i.name)).toEqual(['model', 'loras.0.lora_name', 'loras.0.strength', 'loras.0.enabled', 'tail']);
  });
  it('keeps following widgets aligned and sends indexed fields rather than the controller', () => {
    const n = node();
    const inputs = buildWorkflowPromptInputs(workflow(n), { LoadLoraModel: type }, n, n.type, new Set([1]), { loras: 0, tail: 7 });
    expect(inputs).toEqual({ 'loras.0.lora_name': 'a.safetensors', 'loras.0.strength': 0.5, 'loras.0.enabled': true, 'loras.1.lora_name': 'b.safetensors', 'loras.1.strength': -1, 'loras.1.enabled': false, tail: 7 });
    expect(getWidgetDefinitions({ LoadLoraModel: type }, n).map(w => [w.type, w.widgetIndex])).toEqual([['DYNAMIC_GROUP', 0], ['FLOAT', 7]]);
  });
  it('reorders rows and their connected fields, then removes and reports abandoned links', () => {
    const n = node();
    n.inputs.push({ name: 'loras.1.strength', type: 'FLOAT', link: 10, widget: { name: 'loras.1.strength' } });
    const rows = readGroupRows(n, 'loras', 0, group[1]);
    const moved = rebuildDynamicComboNode(n, type, 'loras', group, 0, { rows: [rows[1], rows[0]], order: [1, 0] })!;
    expect(moved.node.widgets_values).toEqual([2, 'b.safetensors', -1, false, 'a.safetensors', 0.5, true, 7]);
    expect(moved.node.inputs.find(i => i.name === 'loras.0.strength')?.link).toBe(10);
    expect(moved.node.inputs.map(i => i.name)).toEqual(['model', 'loras.0.lora_name', 'loras.0.strength', 'loras.0.enabled', 'loras.1.lora_name', 'loras.1.strength', 'loras.1.enabled', 'tail']);
    const removed = rebuildDynamicComboNode(moved.node, type, 'loras', group, 0, { rows: [rows[0]], order: [1] })!;
    expect(removed.removedLinkIds).toEqual([10]);
    expect(removed.node.widgets_values).toEqual([1, 'a.safetensors', 0.5, true, 7]);
  });
  it('rejects edits outside the backend row limits', () => {
    expect(rebuildDynamicComboNode(node(), type, 'loras', group, 0, { rows: [], order: [] })).toBeNull();
    expect(rebuildDynamicComboNode(node(), type, 'loras', group, 0, { rows: Array(21).fill({}), order: [] })).toBeNull();
  });
  it('edits a group through the store and retains the following widget', () => {
    const n = node();
    n.properties.__lm_widget_ids = ['loras', 'loras.0.lora_name', 'loras.0.strength', 'loras.0.enabled', 'loras.1.lora_name', 'loras.1.strength', 'loras.1.enabled', 'tail'];
    useWorkflowStore.setState({ workflow: workflow(n), nodeTypes: { LoadLoraModel: type }, scopeStack: [] });
    const rows = readGroupRows(n, 'loras', 0, group[1]);
    useWorkflowStore.getState().updateNodeWidget(n.itemKey!, 0, { rows: [rows[1]], order: [1] }, 'loras');
    expect(useWorkflowStore.getState().workflow?.nodes[0].widgets_values).toEqual([1, 'b.safetensors', -1, false, 7]);
    expect(useWorkflowStore.getState().workflow?.nodes[0].properties.__lm_widget_ids).toBeUndefined();
  });
});

it('switches a DynamicCombo away from and back to an option holding a group without shifting later widgets', () => {
  const comboType = { ...type, input: { required: {
    mode: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'on', inputs: { required: { rows: group } } }, { key: 'off', inputs: { required: {} } }] }],
    tail: ['INT', { default: 9 }],
  } } } as NodeTypeDefinition;
  const n = node(['on', 2, 'a.safetensors', 0.25, true, 'b.safetensors', 0.5, false, 9]);
  n.type = 'Switched';
  n.inputs = [];
  const off = rebuildDynamicComboNode(n, comboType, 'mode', comboType.input!.required!.mode, 0, 'off')!;
  expect(off.node.widgets_values).toEqual(['off', 9]);
  expect(buildWorkflowPromptInputs(workflow(off.node), { Switched: comboType }, off.node, 'Switched', new Set([1]), null)).toEqual({ mode: 'off', tail: 9 });
  const on = rebuildDynamicComboNode(off.node, comboType, 'mode', comboType.input!.required!.mode, 0, 'on')!;
  // Stock puts back what the option held when it was switched away.
  expect(on.node.widgets_values).toEqual(['on', 2, 'a.safetensors', 0.25, true, 'b.safetensors', 0.5, false, 9]);
  const reloaded = JSON.parse(JSON.stringify(off.node)) as typeof off.node;
  expect(rebuildDynamicComboNode(reloaded, comboType, 'mode', comboType.input!.required!.mode, 0, 'on')!.node.widgets_values).toEqual(['on', 1, 'a.safetensors', 1, true, 9]);
});

describe('camera widget serialization', () => {
  it('does not save CameraInfoState, and preserves the CameraAngle view-mode slot', () => {
    const info = { ...type, input: { required: { a: ['FLOAT', { default: 2 }], state: ['CAMERA_INFO_STATE', { socketless: true }], b: ['FLOAT', { default: 3 }] } } } as NodeTypeDefinition;
    expect(buildDefaultWidgetValues(info)).toEqual([2, 3]);
    const angle = { ...type, input: { required: { angle: ['INT', { default: 0 }], view: ['STRING', { widgetType: 'CAMERA_ANGLE_VIEW', socketless: true, default: '' }], zoom: ['FLOAT', { default: 5 }] } } } as NodeTypeDefinition;
    expect(buildDefaultWidgetValues(angle)).toEqual([0, 'camera', 5]);
    const n = node([45, 'object', 7]);
    n.inputs = [];
    const inputs = buildWorkflowPromptInputs(workflow(n), { LoadLoraModel: angle }, n, n.type, new Set([1]), { angle: 0, view: 1, zoom: 2 });
    expect(inputs).toEqual({ angle: 45, zoom: 7 });
    expect(getActiveNodeInputDefinitions(info, node([2, 3])).find(i => i.name === 'b')?.widgetIndex).toBe(1);
  });
});

it('retains 3D output camera/transform metadata in the same order as the files', () => {
  const camera = { position: { x: 1, y: 2, z: 3 }, target: { x: 0, y: 0, z: 0 }, zoom: 2, cameraType: 'perspective' };
  const transform = { position: { x: 2, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } };
  const files = collectExecutedMediaOutputs({ '3d': [{ filename: 'mesh.glb', subfolder: '', type: 'output' }], camera_info: [camera], model_3d_info: [transform] }, 'run-1');
  expect(files).toEqual([{ filename: 'mesh.glb', subfolder: '', type: 'output', cacheToken: 'run-1', model3d: { camera, transform } }]);
});

it('shows Preview3D\'s legacy result as an output-folder model with its camera', () => {
  const camera = { position: { x: 3, y: 2, z: 4 }, target: { x: 0, y: 0, z: 0 }, zoom: 1, cameraType: 'perspective' };
  const files = collectExecutedMediaOutputs({ result: ['example-outputs\\knot.glb', camera, null] }, 'run-2');
  expect(files).toEqual([{ filename: 'knot.glb', subfolder: 'example-outputs', type: 'output', cacheToken: 'run-2', model3d: { camera, transform: undefined } }]);
  expect(collectExecutedMediaOutputs({ result: ['not a model'] }, 'run-3')).toEqual([]);
});

it('shows Preview3D results from older cores, including annotated temp paths and placements', () => {
  const camera = { position: { x: 0, y: 1, z: 4 }, target: { x: 0, y: 0, z: 0 }, zoom: 1, cameraType: 'perspective' };
  const placement = { position: { x: 1, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 2, y: 2, z: 2 } };
  // Core 0.37 Preview3DAdvanced: annotated folder, placement third.
  expect(collectExecutedMediaOutputs({ result: ['preview3d_ab.glb [temp]', camera, [placement]] }, 'r')).toEqual([
    { filename: 'preview3d_ab.glb', subfolder: '', type: 'temp', cacheToken: 'r', model3d: { camera, transform: placement } },
  ]);
  // Core 0.34 Preview3D: output-relative path, placement object third.
  expect(collectExecutedMediaOutputs({ result: ['3d/mesh.obj', null, placement] }, 'r')).toEqual([
    { filename: 'mesh.obj', subfolder: '3d', type: 'output', cacheToken: 'r', model3d: { camera: undefined, transform: placement } },
  ]);
  // Core 0.40 Preview3D: background image path third, which is not a placement.
  expect(collectExecutedMediaOutputs({ result: ['mesh.glb', camera, 'temp/bg_1.png'] }, 'r')[0].model3d)
    .toEqual({ camera, transform: undefined, background: { filename: 'bg_1.png', subfolder: '', type: 'temp' } });
  // A 0.37 result that also carries the standard bucket is left to the bucket.
  expect(collectExecutedMediaOutputs({ result: ['x.glb [temp]', camera, []], '3d': [{ filename: 'x.glb', subfolder: '', type: 'temp' }] }, 'r')).toHaveLength(1);
});

describe('the new 3D nodes', () => {
  // Core 0.40's Preview3DAdvanced; stock saves its viewport slot as "".
  const preview = { name: 'Preview3DAdvanced', display_name: 'Preview 3D (Advanced)', description: '', python_module: 'comfy_extras.nodes_load_3d', category: '3d', output_name: [], output: [],
    input: { required: { model_3d: ['FILE_3D,FILE_3D_GLB', {}], viewport_state: ['LOAD_3D', {}], width: ['INT', { default: 1024 }], height: ['INT', { default: 1024 }] },
      optional: { model_3d_info: ['LOAD3D_MODEL_INFO', { advanced: true }], camera_info: ['LOAD3D_CAMERA', { advanced: true }] } } } as unknown as NodeTypeDefinition;

  it('keeps and sends the viewport slot but draws no control for it', () => {
    const n: WorkflowNode = { ...node(['', 800, 600]), type: 'Preview3DAdvanced',
      inputs: ['model_3d', 'model_3d_info', 'camera_info'].map(name => ({ name, type: 'FILE_3D', link: null })) };
    expect(getWidgetDefinitions({ Preview3DAdvanced: preview }, n).map(w => [w.name, w.widgetIndex])).toEqual([['width', 1], ['height', 2]]);
    const inputs = buildWorkflowPromptInputs(workflow(n), { Preview3DAdvanced: preview }, n, n.type, new Set([1]), null);
    expect(inputs).toMatchObject({ viewport_state: '', width: 800, height: 600 });
  });

  // Core Load3D: stock's LOAD_3D widget adds three buttons ahead of the viewport
  // when the node has a model_file widget, and saves their values.
  const load3d = { name: 'Load3D', display_name: 'Load 3D', description: '', python_module: 'comfy_extras.nodes_load_3d', category: '3d', output_name: [], output: [],
    input: { required: { model_file: ['COMBO', { options: ['none', '3d/a.glb'], file_upload: true }], image: ['LOAD_3D', {}], width: ['INT', { default: 1024, min: 1, max: 4096 }], height: ['INT', { default: 1024, min: 1, max: 4096 }] } },
    input_order: { required: ['model_file', 'image', 'width', 'height'] } } as unknown as NodeTypeDefinition;
  const load3dAdvanced = { ...load3d, name: 'Load3DAdvanced', input: { required: { model_file: load3d.input.required!.model_file, viewport_state: ['LOAD_3D', {}], width: load3d.input.required!.width, height: load3d.input.required!.height } },
    input_order: { required: ['model_file', 'viewport_state', 'width', 'height'] } } as unknown as NodeTypeDefinition;
  const widgetInputs = (names: string[], types: string[]) => names.map((name, i) => ({ name, type: types[i], link: null, widget: { name } }));
  const stockLoad3d = (values: unknown[]): WorkflowNode => ({ ...node(values), type: 'Load3D',
    inputs: widgetInputs(['model_file', 'image', 'width', 'height'], ['COMBO', 'LOAD_3D', 'INT', 'INT']) });

  it('reads and sends a stock Load3D past its saved button values', () => {
    const n = stockLoad3d(['3d/a.glb', 'upload3dmodel', 'uploadExtraResources', 'clear', '', 800, 600]);
    expect(getWidgetDefinitions({ Load3D: load3d }, n).map(w => [w.name, w.widgetIndex, w.value]))
      .toEqual([['width', 5, 800], ['height', 6, 600]]);
    const inputs = buildWorkflowPromptInputs(workflow(n), { Load3D: load3d }, n, n.type, new Set([1]), null);
    expect(inputs).toEqual({ model_file: '3d/a.glb', 'upload 3d model': 'upload3dmodel', 'upload extra resources': 'uploadExtraResources', clear: 'clear', image: '', width: 800, height: 600 });
  });

  it('still reads a Load3D saved without the buttons in schema order', () => {
    const n = stockLoad3d(['none', '', 800, 600]);
    expect(getWidgetDefinitions({ Load3D: load3d }, n).map(w => [w.name, w.widgetIndex])).toEqual([['width', 2], ['height', 3]]);
    // A node mobile created before holding its viewport as a plain socket.
    const socket: WorkflowNode = { ...n, widgets_values: ['none', 800, 600], inputs: [{ name: 'image', type: 'LOAD_3D', link: null }] };
    expect(getWidgetDefinitions({ Load3D: load3d }, socket).map(w => [w.name, w.widgetIndex])).toEqual([['width', 1], ['height', 2]]);
    expect(buildWorkflowPromptInputs(workflow(socket), { Load3D: load3d }, socket, socket.type, new Set([1]), null)).toMatchObject({ width: 800, height: 600 });
  });

  it('creates 3D nodes with the slots stock gives them', () => {
    expect(buildDefaultWidgetValues(load3d)).toEqual(['none', 'upload3dmodel', 'uploadExtraResources', 'clear', '', 1024, 1024]);
    expect(buildDefaultConnectionInputs(load3d).find(i => i.name === 'image')).toMatchObject({ type: 'LOAD_3D', widget: { name: 'image' } });
    // Stock retypes Load3DAdvanced's viewport, which then gets no buttons.
    expect(buildDefaultWidgetValues(load3dAdvanced)).toEqual(['none', '', 1024, 1024]);
    expect(buildDefaultWidgetValues(preview)).toEqual(['', 1024, 1024]);
  });

  it('edits a stock Load3D without disturbing its button slots', () => {
    const n = stockLoad3d(['none', 'upload3dmodel', 'uploadExtraResources', 'clear', '', 1024, 1024]);
    useWorkflowStore.setState({ workflow: workflow(n), nodeTypes: { Load3D: load3d }, scopeStack: [] });
    useWorkflowStore.getState().updateNodeWidget(n.itemKey!, 5, 640, 'width');
    expect(useWorkflowStore.getState().workflow?.nodes[0].widgets_values).toEqual(['none', 'upload3dmodel', 'uploadExtraResources', 'clear', '', 640, 1024]);
  });
});
