import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { BulkProcessModal } from '@/components/modals/BulkProcessModal';
import { loadUserWorkflow, type FileItem } from '@/api/client';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { node, workflow } from './helpers/savedValues';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import {
  cloneWithImage,
  isLoadImageType,
  sourceFromId,
  targetKey,
} from '../bulkProcess';

function makeNode(id: number, type: string, widgets: unknown[]): WorkflowNode {
  return {
    id,
    type,
    pos: [0, 0],
    size: [200, 100],
    flags: {},
    order: 0,
    mode: 0,
    inputs: [],
    outputs: [],
    properties: {},
    widgets_values: widgets,
  } as unknown as WorkflowNode;
}

const nodeTypes = {
  LoadImage: {
    input: {
      required: { image: [['a.png', 'b.png'], {}], upload: ['IMAGEUPLOAD', {}] },
      optional: {},
    },
    output: ['IMAGE', 'MASK'],
    output_name: ['IMAGE', 'MASK'],
    name: 'LoadImage',
    display_name: 'Load Image',
    description: '',
    python_module: '',
    category: 'image',
  },
} as unknown as NodeTypes;

function makeWorkflow(nodes: WorkflowNode[]): Workflow {
  return {
    last_node_id: Math.max(0, ...nodes.map((n) => n.id)),
    last_link_id: 0,
    nodes,
    links: [],
    groups: [],
    config: {},
    version: 1,
  } as unknown as Workflow;
}

describe('isLoadImageType', () => {
  it('matches the naming variants custom nodes use', () => {
    expect(isLoadImageType('LoadImage')).toBe(true);
    expect(isLoadImageType('LoadImageMask')).toBe(true);
    expect(isLoadImageType('Load Image (Advanced)')).toBe(true);
    expect(isLoadImageType('load_image_from_dir')).toBe(true);
  });

  it('does not match unrelated nodes', () => {
    expect(isLoadImageType('SaveImage')).toBe(false);
    expect(isLoadImageType('PreviewImage')).toBe(false);
    expect(isLoadImageType('KSampler')).toBe(false);
  });
});

describe('sourceFromId', () => {
  it('reads the source off the file id, defaulting to output', () => {
    expect(sourceFromId('input/staged.png')).toBe('input');
    expect(sourceFromId('temp/scratch.png')).toBe('temp');
    expect(sourceFromId('output/run/a.png')).toBe('output');
    expect(sourceFromId('loose.png')).toBe('output');
  });
});

describe('targetKey', () => {
  it('distinguishes same-id nodes in different scopes', () => {
    const node = makeNode(3, 'LoadImage', ['a.png']);
    expect(targetKey({ node, subgraphId: null })).toBe('root:3');
    expect(targetKey({ node, subgraphId: 'sg-1' })).toBe('sg-1:3');
    expect(targetKey({ node, subgraphId: null })).not.toBe(
      targetKey({ node, subgraphId: 'sg-1' }),
    );
  });
});

describe('cloneWithImage', () => {
  it('sets the image on the chosen node without touching the original', () => {
    const workflow = makeWorkflow([makeNode(1, 'LoadImage', ['a.png', 'image'])]);

    const clone = cloneWithImage(
      workflow,
      nodeTypes,
      { node: workflow.nodes[0], subgraphId: null },
      'chosen.png',
    );

    expect((clone!.nodes[0].widgets_values as unknown[])[0]).toBe('chosen.png');
    // Each queued run is built from a fresh clone; mutating the source would
    // make every later image inherit the previous one's value.
    expect((workflow.nodes[0].widgets_values as unknown[])[0]).toBe('a.png');
  });

  it('leaves the node\'s other widget values alone', () => {
    const workflow = makeWorkflow([makeNode(1, 'LoadImage', ['a.png', 'image'])]);

    const clone = cloneWithImage(
      workflow,
      nodeTypes,
      { node: workflow.nodes[0], subgraphId: null },
      'chosen.png',
    );

    expect(clone!.nodes[0].widgets_values).toEqual(['chosen.png', 'image']);
  });

  it('reaches a LoadImage node inside a subgraph definition', () => {
    const inner = makeNode(7, 'LoadImage', ['inner.png']);
    const workflow = {
      ...makeWorkflow([makeNode(1, 'KSampler', [])]),
      definitions: { subgraphs: [{ id: 'sg-1', name: 'Sub', nodes: [inner], links: [] }] },
    } as unknown as Workflow;

    const clone = cloneWithImage(
      workflow,
      nodeTypes,
      { node: inner, subgraphId: 'sg-1' },
      'chosen.png',
    );

    expect((clone!.definitions!.subgraphs![0].nodes[0].widgets_values as unknown[])[0]).toBe('chosen.png');
  });

  it('returns null when the node is gone from the workflow', () => {
    const workflow = makeWorkflow([makeNode(1, 'LoadImage', ['a.png'])]);
    const missing = makeNode(99, 'LoadImage', ['a.png']);

    expect(
      cloneWithImage(workflow, nodeTypes, { node: missing, subgraphId: null }, 'x.png'),
    ).toBeNull();
  });

  it('returns null when the node has no image widget to set', () => {
    // Caller turns this into a per-item failure rather than queueing a run that
    // would silently use whatever image the saved workflow had.
    const workflow = makeWorkflow([makeNode(1, 'KSampler', [1, 2])]);

    expect(
      cloneWithImage(workflow, nodeTypes, { node: workflow.nodes[0], subgraphId: null }, 'x.png'),
    ).toBeNull();
  });
});

vi.mock('@/api/client', async importOriginal => ({
  ...(await importOriginal<object>()),
  loadUserWorkflow: vi.fn(),
  resolveFilePrefixAliases: async (paths: string[]) => Object.fromEntries(paths.map(path => [path, 'private/out'])),
  createInputAliases: async (paths: string[]) => Object.fromEntries(paths.map(path => [path, '.mi-abcd.png'])),
  createFilePrefixAliases: async (paths: string[]) => Object.fromEntries(paths.map(path => [path, 'mp-abcd'])),
}));
vi.mock('@/hooks/useUserWorkflowList', () => ({
  useUserWorkflowList: () => ({ files: [{ name: 'test.json', type: 'file', path: 'workflows/test.json' }] }),
}));
vi.mock('@/utils/filesystem', async importOriginal => ({
  ...(await importOriginal<object>()),
  resolveInputPathForFile: async () => 'private/in.png [input]',
}));

async function run(file: Workflow, hide = false) {
  useGenerationSettingsStore.setState({ obfuscateSharedInputPaths: hide });
  useWorkflowStore.setState({ nodeTypes: {
    ...nodeTypes,
    SaveImage: { name: 'SaveImage', input: { required: { filename_prefix: ['STRING', {}] } }, output: [] },
    Preview3DAdvanced: { name: 'Preview3DAdvanced', input: { required: { viewport_state: ['LOAD_3D', {}] } }, output: [] },
  } as unknown as NodeTypes });
  vi.mocked(loadUserWorkflow).mockResolvedValue(file);
  const container = document.createElement('div');
  const root = createRoot(container);
  const done = vi.fn();
  let body = '';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/prompt') body = String(init.body);
    return { ok: true, json: async () => ({}) };
  });
  try {
    await act(async () => root.render(createElement(BulkProcessModal, {
      open: true, items: [{ id: 'input/private/in.png' } as FileItem], onClose: vi.fn(), onComplete: done,
    })));
    for (const text of ['test', 'Run']) {
      const button = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(text))!;
      await act(async () => button.click());
    }
    await act(async () => { await vi.waitFor(() => expect(done).toHaveBeenCalledOnce()); });
    return JSON.parse(body);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
}

it.each(['private/out', 'mp-abcd'])('aliases the bulk input and embeds the hidden prefix for %s', async prefix => {
  const request = await run(workflow([node(1, 'LoadImage', ['old.png', 'image']), node(2, 'SaveImage', [prefix])]), true);
  expect(JSON.stringify(request).match(/private\//g)).toHaveLength(1);
  expect(JSON.stringify(request.extra_data)).not.toContain('private/');
  expect(request.prompt['1'].inputs.image).toBe('.mi-abcd.png [input]');
  expect(request.prompt['2'].inputs.filename_prefix).toBe('private/out');
  expect(request.extra_data.extra_pnginfo.workflow.nodes).toMatchObject([
    { widgets_values_named: { image: '.mi-abcd.png [input]' } },
    { widgets_values_named: { filename_prefix: 'mp-abcd' } },
  ]);
});

it('sets the promoted image in every instance of the selected loader', async () => {
  const image = { name: 'image', type: 'COMBO', widget: { name: 'image' } };
  const file = workflow([2, 3].map(id => ({
    ...node(id, 'group', ['old.png'], { image: 'old.png' }), inputs: [{ ...image, link: null }],
  })), [{
    id: 'group', inputs: [{ name: 'image', type: 'COMBO', linkIds: [1] }], outputs: [],
    nodes: [{ ...node(1, 'LoadImage', ['a.png', 'image']), inputs: [{ ...image, link: 1 }] }],
    links: [{ id: 1, origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0, type: 'COMBO' }],
  }]);
  const request = await run(file);
  for (const id of ['2:1', '3:1']) expect(request.prompt[id].inputs.image).toBe('private/in.png [input]');
  expect(file.nodes[0].widgets_values).toEqual(['old.png']);
});

it('uses the renumbered inner id for the bulk viewport and embedded workflow', async () => {
  const request = await run(workflow([node(1, 'LoadImage', ['a.png']), node(2, 'group', [])], [{
    id: 'group', nodes: [node(1, 'Preview3DAdvanced', [''])], links: [], inputs: [], outputs: [],
  }]));
  const inner = request.extra_data.extra_pnginfo.workflow.definitions.subgraphs[0].nodes[0];
  expect.soft(inner.id).toBe(101);
  expect(request.prompt['2:101'].inputs.viewport_state.camera_info).toBeDefined();
});
