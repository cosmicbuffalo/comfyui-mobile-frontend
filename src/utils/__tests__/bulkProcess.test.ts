import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { BulkProcessModal } from '@/components/modals/BulkProcessModal';
import { loadUserWorkflow, type FileItem } from '@/api/client';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { fileWidgetSources } from '../fileWidgetSources';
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

it('changes only the chosen loader when another shares its Primitive', () => {
  const types = {
    LoadImage: { name: 'LoadImage', input: { required: { image: [['own.png', 'reference.png', 'batch.png'], { image_upload: true }] } }, output: ['IMAGE'] },
  } as unknown as NodeTypes;
  const at = (id: number, type: string, rest: object) => ({ id, type, pos: [0, 0], size: [1, 1], flags: {}, order: 0, mode: 0, properties: {}, inputs: [], outputs: [], widgets_values: [], ...rest });
  const loader = (id: number, image: string, link: number) => at(id, 'LoadImage', {
    widgets_values: [image, 'image'], inputs: [{ name: 'image', type: 'COMBO', link, widget: { name: 'image' } }],
  });
  // A Primitive's value does not cross the reroute, so node 3 runs its own image.
  const graph = {
    last_node_id: 4, last_link_id: 3, groups: [], config: {}, version: 0.4,
    nodes: [
      at(1, 'PrimitiveNode', { widgets_values: ['reference.png', 'fixed', ''], outputs: [{ name: 'COMBO', type: 'COMBO', links: [1, 2] }] }),
      at(2, 'Reroute', { inputs: [{ name: '', type: '*', link: 1 }], outputs: [{ name: '', type: 'COMBO', links: [3] }] }),
      loader(3, 'own.png', 3), loader(4, 'reference.png', 2),
    ],
    links: [[1, 1, 0, 2, 0, 'COMBO'], [2, 1, 0, 4, 0, 'COMBO'], [3, 2, 0, 3, 0, 'COMBO']],
  } as unknown as Workflow;
  const clone = cloneWithImage(graph, types, { node: graph.nodes[2], subgraphId: null }, 'batch.png')!;
  expect(buildPromptFromWorkflow(clone, types)).toMatchObject({
    3: { inputs: { image: 'batch.png' } }, 4: { inputs: { image: 'reference.png' } },
  });
});

describe('a loader fed through a subgraph', () => {
  const types = {
    LoadImage: { name: 'LoadImage', input: { required: { image: [['own.png', 'reference.png', 'batch.png'], { image_upload: true }] } }, output: ['IMAGE'] },
    Value: { name: 'Value', input: { required: { value: ['STRING', {}] } }, output: ['STRING'], output_name: ['value'] },
  } as unknown as NodeTypes;
  const at = (id: number, type: string, values: unknown[], rest: object = {}) => ({ ...makeNode(id, type, values), ...rest });
  const loader = (id: number, image: string, link: number) => at(id, 'LoadImage', [image, 'image'], {
    inputs: [{ name: 'image', type: 'COMBO', link, widget: { name: 'image' } }],
  });
  const link = (id: number, from: number, to: number, type = 'COMBO') => ({ id, origin_id: from, origin_slot: 0, target_id: to, target_slot: 0, type });
  const file = (nodes: object[], links: unknown[], definition: object) => ({
    last_node_id: 9, last_link_id: 9, groups: [], config: {}, version: 0.4, nodes, links, definitions: { subgraphs: [definition] },
  }) as unknown as Workflow;

  it('leaves the outside loader alone when a reroute inside cuts the Primitive off', () => {
    const graph = file([
      at(1, 'PrimitiveNode', ['reference.png', 'fixed', ''], { outputs: [{ name: 'COMBO', type: 'COMBO', links: [1, 2] }] }),
      at(2, 'inner', [], { inputs: [{ name: 'image', type: 'COMBO', link: 1 }] }),
      loader(4, 'reference.png', 2),
    ], [[1, 1, 0, 2, 0, 'COMBO'], [2, 1, 0, 4, 0, 'COMBO']], {
      id: 'inner', name: 'inner', inputs: [{ id: 'i', name: 'image', type: 'COMBO', linkIds: [3] }], outputs: [],
      nodes: [
        at(5, 'Reroute', [], { inputs: [{ name: '', type: '*', link: 3 }], outputs: [{ name: '', type: 'COMBO', links: [4] }] }),
        loader(3, 'own.png', 4),
      ],
      links: [link(3, -10, 5), link(4, 5, 3)],
    });
    const target = { node: graph.definitions!.subgraphs![0].nodes[1], subgraphId: 'inner' };
    expect(buildPromptFromWorkflow(cloneWithImage(graph, types, target, 'batch.png')!, types)).toMatchObject({
      '2:3': { inputs: { image: 'batch.png' } }, 4: { inputs: { image: 'reference.png' } },
    });
  });

  it('does not change what a muted subgraph shares with a running loader', () => {
    const graph = file([
      at(1, 'Value', ['reference.png'], { outputs: [{ name: 'value', type: 'STRING', links: [1, 2] }] }),
      at(2, 'inner', ['own.png'], { mode: 2, inputs: [{ name: 'image', type: 'COMBO', link: 1, widget: { name: 'image' } }] }),
      loader(4, 'x.png', 2),
    ], [[1, 1, 0, 2, 0, 'STRING'], [2, 1, 0, 4, 0, 'STRING']], {
      id: 'inner', name: 'inner', inputs: [{ id: 'i', name: 'image', type: 'COMBO', linkIds: [3] }], outputs: [],
      nodes: [loader(7, 'own.png', 3)], links: [link(3, -10, 7)],
    });
    const target = { node: graph.definitions!.subgraphs![0].nodes[0], subgraphId: 'inner' };
    expect(buildPromptFromWorkflow(cloneWithImage(graph, types, target, 'batch.png')!, types)).toMatchObject({
      1: { inputs: { value: 'reference.png' } },
    });
  });

  const textGraph = (nodes: object[], links: unknown[], extra: object[] = []) => {
    const graph = file(nodes, links, {
      id: 'text', name: 'text',
      inputs: [{ id: 'i', name: 'value', type: 'STRING', linkIds: [5] }], outputs: [{ id: 'o', name: 'value', type: 'STRING', linkIds: [6] }],
      nodes: [at(7, 'Value', ['inner.png'], {
        inputs: [{ name: 'value', type: 'STRING', link: 5, widget: { name: 'value' } }], outputs: [{ name: 'value', type: 'STRING', links: [6] }],
      })],
      links: [link(5, -10, 7, 'STRING'), link(6, 7, -20, 'STRING')],
    });
    graph.definitions!.subgraphs!.push(...extra as never[]);
    return graph;
  };
  const textHost = (id: number, value: string, into: number | null, out: number[]) => at(id, 'text', [value], {
    inputs: [{ name: 'value', type: 'STRING', link: into, widget: { name: 'value' } }],
    outputs: [{ name: 'value', type: 'STRING', links: out }],
  });

  it('finds the text through two copies of one subgraph in a row', () => {
    const graph = textGraph([textHost(1, 'own.png', null, [1]), textHost(2, 'unused.png', 1, [2]), loader(3, 'x.png', 2)],
      [[1, 1, 0, 2, 0, 'STRING'], [2, 2, 0, 3, 0, 'STRING']]);
    expect(buildPromptFromWorkflow(cloneWithImage(graph, types, { node: graph.nodes[2], subgraphId: null }, 'batch.png')!, types))
      .toMatchObject({ '1:7': { inputs: { value: 'batch.png' } } });
  });

  it.each([2, 4])('does not change shared text through a rerouted subgraph with mode %s', (mode) => {
    const graph = textGraph([
      textHost(1, 'reference.png', null, [1, 2]),
      at(2, 'inner', [], { mode, inputs: [{ name: 'image', type: 'COMBO', link: 1 }] }), loader(4, 'x.png', 2),
    ], [[1, 1, 0, 2, 0, 'STRING'], [2, 1, 0, 4, 0, 'STRING']], [{
      id: 'inner', name: 'inner', inputs: [{ id: 'i', name: 'image', type: 'COMBO', linkIds: [3] }], outputs: [],
      nodes: [
        at(5, 'Reroute', [], { inputs: [{ name: '', type: '*', link: 3 }], outputs: [{ name: '', type: 'COMBO', links: [4] }] }),
        loader(3, 'own.png', 4),
      ],
      links: [link(3, -10, 5), link(4, 5, 3)],
    }]);
    const target = { node: graph.definitions!.subgraphs![1].nodes[1], subgraphId: 'inner' };
    expect(buildPromptFromWorkflow(cloneWithImage(graph, types, target, 'batch.png')!, types))
      .toMatchObject({ '1:7': { inputs: { value: 'reference.png' } } });
  });

  it('stops at a subgraph that holds itself', () => {
    const graph = textGraph([textHost(1, 'own.png', null, [1]), loader(3, 'x.png', 1)], [[1, 1, 0, 3, 0, 'STRING']]);
    graph.definitions!.subgraphs![0].nodes[0].type = 'text';
    expect(fileWidgetSources(graph, types, { node: graph.nodes[1], subgraphId: null }, 'image', 0).length).toBeGreaterThan(0);
  });

  it("sets the subgraph's own text when that is what it passes on, and no other copy's", () => {
    const graph = textGraph([textHost(1, 'own.png', null, [1]), textHost(2, 'reference.png', null, [2]), loader(3, 'x.png', 1), loader(4, 'y.png', 2)],
      [[1, 1, 0, 3, 0, 'STRING'], [2, 2, 0, 4, 0, 'STRING']]);
    expect(buildPromptFromWorkflow(cloneWithImage(graph, types, { node: graph.nodes[2], subgraphId: null }, 'batch.png')!, types)).toMatchObject({
      '1:7': { inputs: { value: 'batch.png' } }, '2:7': { inputs: { value: 'reference.png' } },
    });
  });
});
