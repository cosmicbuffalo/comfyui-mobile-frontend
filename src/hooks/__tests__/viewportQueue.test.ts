import { registerDomHostBridge } from '@/domHost/bridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useWorkflowUndoStore } from '@/hooks/useWorkflowUndo';
import { useQueueStore } from '@/hooks/useQueue';
import { collectAllWorkflowNodes } from '@/utils/workflowNodes';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { isWorkflowModified } from '@/hooks/useWorkflow/signature';
import { queueAndGetPromptRequest } from './helpers/queueAndGetEmbeddedWorkflow';

const nodeTypes = {
  Other: {
    input: { required: { steps: ['INT', { default: 1 }] } },
    input_order: { required: ['steps'] }, output: [], output_node: true,
  },
  Load3DAdvanced: {
    input: { required: {
      model_file: [['a.stl', 'b.stl']], viewport_state: ['LOAD_3D', {}],
      width: ['INT', { default: 1024 }], height: ['INT', { default: 1024 }],
    } },
    input_order: { required: ['model_file', 'viewport_state', 'width', 'height'] },
    output: [], output_node: true,
  },
  Preview3DAdvanced: {
    input: { required: { viewport_state: ['LOAD_3D', {}], width: ['INT', { default: 1024 }], height: ['INT', { default: 1024 }] } },
    input_order: { required: ['viewport_state', 'width', 'height'] },
    output: [],
    output_node: true,
  },
} as unknown as NodeTypes;

const workflow = {
  last_node_id: 1,
  last_link_id: 0,
  links: [],
  nodes: [{ id: 1, type: 'Preview3DAdvanced', pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, inputs: [], outputs: [], properties: {}, widgets_values: ['', 1024, 1024] }],
} as unknown as Workflow;

beforeEach(() => {
  useWorkflowStore.setState({ workflow: structuredClone(workflow), originalWorkflow: structuredClone(workflow), nodeTypes });
});
afterEach(() => vi.unstubAllGlobals());

describe('queueing a 3D viewport node', () => {
  it('sends the camera and records it without marking the workflow edited', async () => {
    const first = await queueAndGetPromptRequest();
    expect(first.prompt).toMatchObject({ 1: { inputs: { viewport_state: { camera_info: { fov: 35 }, model_3d_info: [] } } } });
    // Stock serializes the workflow before the widget writes the camera.
    const embedded = (request: typeof first) => (request.extra_data!.extra_pnginfo as { workflow: Workflow }).workflow.nodes[0].properties;
    expect(embedded(first)['Camera Config']).toBeUndefined();

    const { workflow: live, originalWorkflow } = useWorkflowStore.getState();
    expect(live!.nodes[0].properties['Camera Config']).toMatchObject({ state: { fov: 35 } });
    expect(isWorkflowModified(live, originalWorkflow)).toBe(false);

    const second = await queueAndGetPromptRequest();
    expect(embedded(second)['Camera Config']).toMatchObject({ state: { fov: 35 } });
  });
});

const store = useWorkflowStore.getState;
const live = () => store().workflow!;
const open = (file: Workflow) => store().loadWorkflow(file, 'test.json', { fresh: true, replaceActive: true });
const edit = (index: number, value: string | number, name: string) =>
  store().updateNodeWidget(live().nodes[0].itemKey!, index, value, name);

function loaderWorkflow(...models: string[]): Workflow {
  const loader = {
    ...workflow.nodes[0], type: 'Load3DAdvanced', widgets_values: ['a.stl', '', 1024, 1024],
    properties: { 'Model Config': { gizmo: { position: { x: 3, y: 0, z: 0 } } } },
  };
  if (!models.length) return { ...workflow, nodes: [loader] };
  const input = { name: 'model_file', type: 'COMBO', widget: { name: 'model_file' }, link: null };
  return {
    ...workflow, last_node_id: 5, last_link_id: 1,
    nodes: models.map((file, i) => ({
      ...workflow.nodes[0], id: 2 + i, type: 'sg', inputs: [input], widgets_values: [file],
    })),
    definitions: { subgraphs: [{
      id: 'sg', name: 'Group', nodes: [{ ...loader, inputs: [{ ...input, link: 1 }] }],
      inputs: [{ name: 'model_file', type: 'COMBO', id: 'file', linkIds: [1] }], outputs: [],
      links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'COMBO' }],
    }] },
  } as Workflow;
}

async function queue(values?: string[]) {
  const sent: { model_file: string; viewport_state: {
    camera_info: { target: { x: number }; aspect: number }; model_3d_info: { position: { x: number } }[];
  } }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/view')) {
      const width = url.includes('b.stl') ? 200 : 2;
      return new Response(`solid t
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex ${width} 0 0
vertex 0 4 0
endloop
endfacet
endsolid t`);
    }
    if (url === '/api/prompt') {
      const { prompt } = JSON.parse(String(init?.body));
      for (const { inputs } of Object.values<{ inputs: typeof sent[number] }>(prompt)) {
        if (inputs.model_file) sent.push(inputs);
      }
    }
    return Response.json({ prompt_id: `p${sent.length}`, number: 1, queue_running: [], queue_pending: [] });
  });
  await store().queueWorkflow(values?.length ?? 1, undefined, false, false, values && {
    nodeId: 1, subgraphId: null, widgetIndex: 0, widgetName: 'model_file', values,
  });
  return sent.map(({ model_file, viewport_state }) => ({
    file: model_file, target: viewport_state.camera_info.target.x, aspect: viewport_state.camera_info.aspect,
    x: viewport_state.model_3d_info[0].position.x,
  }));
}

const widthOf = (file: Workflow) => (file.nodes[0].widgets_values as unknown[])[2];

describe('loader camera and transform', () => {
  it('starts every variation from the tab and leaves both copies alone', async () => {
    const file = loaderWorkflow();
    (file.nodes[0].widgets_values as unknown[])[2] = 512;
    file.nodes[0].inputs = [{ name: 'width', type: 'INT', widget: { name: 'width' }, link: 1 }];
    file.nodes.push({ ...workflow.nodes[0], id: 2, type: 'PrimitiveNode', widgets_values: [512],
      outputs: [{ name: 'INT', type: 'INT', links: [1] }] });
    file.links = [[1, 2, 0, 1, 0, 'INT']];
    open(file);
    const before = structuredClone(live());
    const varied = await queue(['b.stl', 'a.stl']);
    expect(varied).toMatchObject([{ target: 100, aspect: 0.5 }, { target: 1, aspect: 0.5 }]);
    expect(live()).toEqual(before);
    expect(store().originalWorkflow).toEqual(before);
    expect(useQueueStore.getState().shadowQueueJobs.p1).toMatchObject({ variation: true });
    expect(await queue()).toMatchObject([{ file: 'a.stl', target: 1 }]);
  });

  it('varies the edits a desktop panel writes as the run starts', async () => {
    open(loaderWorkflow());
    registerDomHostBridge({
      flush: () => {},
      runQueueHook: (name: string) => { if (name === 'beforeQueued' && widthOf(live()) !== 512) edit(2, 512, 'width'); },
      applyVirtualNodes: () => {}, queueThrough: () => null, passPromptThrough: async () => null,
    } as never);
    try {
      expect(await queue(['b.stl', 'a.stl'])).toMatchObject([{ target: 100, aspect: 0.5 }, { target: 1, aspect: 0.5 }]);
    } finally {
      registerDomHostBridge(null);
    }
  });

  it('retains the camera when an ordinary edit replaces a queued model', async () => {
    open(loaderWorkflow());
    await queue();
    edit(0, 'b.stl', 'model_file');
    expect(await queue()).toMatchObject([{ file: 'b.stl', target: 1, x: 0 }]);
  });

  it('keeps a retained camera on the live loader when switching back to the original file', async () => {
    open(loaderWorkflow());
    edit(0, 'b.stl', 'model_file');
    await queue();
    edit(0, 'a.stl', 'model_file');
    expect(await queue()).toMatchObject([{ file: 'a.stl', target: 100 }]);
    store().clearWorkflowCache();
    expect(await queue()).toMatchObject([{ file: 'a.stl', target: 1 }]);
  });

  it('keeps different instance cameras separate across runs', async () => {
    open(loaderWorkflow('a.stl', 'b.stl'));
    for (let i = 0; i < 2; i++) {
      expect(await queue()).toMatchObject([{ target: 1, x: 3 }, { target: 100, x: 3 }]);
    }
    expect(live().definitions!.subgraphs![0].nodes[0].properties['Camera Config']).toBeUndefined();
  });

  it('keeps the shared transform and saved properties when a promoted model changes', async () => {
    open(loaderWorkflow('a.stl', 'a.stl'));
    const properties = () => collectAllWorkflowNodes(getWorkflowForPersistence(live())!).map((node) => node.properties);
    const before = structuredClone(properties());
    edit(0, 'b.stl', 'model_file');
    expect(await queue()).toMatchObject([{ file: 'b.stl', x: 3 }, { file: 'a.stl', x: 3 }]);
    expect(properties()).toEqual(before);
  });

  it.each([false, true])('restores the original model without the replacement camera (promoted %s)', async (promoted) => {
    open(promoted ? loaderWorkflow('a.stl') : loaderWorkflow());
    edit(0, 'b.stl', 'model_file');
    expect(await queue()).toMatchObject([{ file: 'b.stl', target: 100 }]);
    store().clearWorkflowCache();
    expect(await queue()).toMatchObject([{ file: 'a.stl', target: 1, x: 3 }]);
  });

  it.each([true, false])('undo returns to a clean tab after queueing (width edit %s)', async (width) => {
    const file = loaderWorkflow();
    file.nodes.push({ ...workflow.nodes[0], id: 2, type: 'Other', widgets_values: [1] });
    open(file);
    if (width) edit(2, 512, 'width');
    else store().updateNodeWidget(live().nodes[1].itemKey!, 0, 2, 'steps');
    await queue();
    useWorkflowUndoStore.getState().undo();
    expect(live().nodes[0].widgets_values).toEqual(['a.stl', '', 1024, 1024]);
    expect(live().nodes[1].widgets_values).toEqual([1]);
    if (width) expect(live().nodes[0].properties['Camera Config']).toBeUndefined();
    else expect(live().nodes[0].properties['Camera Config']).toMatchObject({ state: { target: { x: 1 } } });
    expect(isWorkflowModified(live(), store().originalWorkflow)).toBe(false);
  });
});
