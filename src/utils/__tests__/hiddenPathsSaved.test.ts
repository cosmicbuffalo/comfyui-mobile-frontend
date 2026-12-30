import { beforeEach, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import { createInputAliases } from '@/api/client';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { obfuscateWorkflowInputPaths, restoreWorkflowPathAliases } from '../inputPathAliases';
import { current, node, open, saved, store, TYPES, workflow } from './helpers/savedValues';

vi.mock('@/api/client', async (importOriginal) => {
  const client = await importOriginal<typeof import('@/api/client')>();
  const images = new Map([
    ['private/photo.png', '.mi-deadbeef.png'], ['other.png', '.mi-b.png'],
    ['private/inner.png', '.mi-c.png'], ['private/host.png', '.mi-d.png'],
  ]);
  return {
    ...client,
    createInputAliases: vi.fn(async (paths: string[]) => {
      if (paths.some(path => !images.has(path))) throw new client.InputFileNotFoundError('Input file not found');
      return Object.fromEntries(paths.map(path => [path, images.get(path)]));
    }),
    resolveInputAliases: async (aliases: string[]) =>
      Object.fromEntries([...images].filter(([, alias]) => aliases.includes(alias)).map(([path, alias]) => [alias, path])),
    createFilePrefixAliases: async (paths: string[]) => Object.fromEntries(paths.map(path => [path, 'mp-deadbeef'])),
    resolveFilePrefixAliases: async (paths: string[]) => Object.fromEntries(paths.map(path => [path, 'private/portrait'])),
  };
});

const types = {
  ...TYPES,
  Value: { name: 'Value', input: { required: { value: ['STRING', {}] } }, output: ['COMBO'] },
  Count: { name: 'Count', input: { required: { steps: ['INT', {}] } }, output: ['INT'] },
  LoadImage: {
    name: 'LoadImage', python_module: 'nodes', output: ['IMAGE'],
    input: { required: { image: [['private/photo.png'], { image_upload: true }] } },
  },
  SaveImage: {
    name: 'SaveImage', python_module: 'nodes', output: [],
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING', {}] } },
  },
} as unknown as NodeTypes;

const image = { name: 'image', type: 'COMBO', widget: { name: 'image' } };
const definition = {
  id: 'sg', name: 'sg', outputs: [],
  inputs: [{ id: 'image', name: 'image', type: 'COMBO', linkIds: [1] }],
  nodes: [{ ...node(1, 'LoadImage', ['private/photo.png', 'image']), inputs: [{ ...image, link: 1 }] }],
  links: [{ id: 1, type: 'COMBO', origin_id: -10, origin_slot: 0, target_id: 1, target_slot: 0 }],
} as unknown as WorkflowSubgraphDefinition;

const save = (file: Workflow) => {
  open(file, types);
  return obfuscateWorkflowInputPaths(saved(), types);
};
const named = (file: Workflow, id: number) =>
  (file.nodes.find((entry) => entry.id === id) as { widgets_values_named?: unknown }).widgets_values_named;

beforeEach(() => vi.clearAllMocks());

it('hides the paths in the named values of a saved file too', async () => {
  const out = await save(workflow([
    node(2, 'LoadImage', ['private/photo.png', 'image']),
    node(3, 'SaveImage', ['private/portrait']),
    { ...node(4, 'sg', ['private/photo.png']), inputs: [{ ...image, link: null }] },
  ], [definition]));
  expect(JSON.stringify(out)).not.toContain('private/');
  expect(named(out, 2)).toEqual({ image: '.mi-deadbeef.png [input]', upload: 'image' });
  expect(named(out, 3)).toEqual({ filename_prefix: 'mp-deadbeef' });
  expect(named(out, 4)).toEqual({ image: '.mi-deadbeef.png [input]' });
});

it('changes nothing else in the file', async () => {
  const file = workflow([node(1, 'Sampler', [9, 'fixed', 23, 5.5, 'heun', false])]);
  const out = await save(file);
  expect(out).toEqual(saved());
});

async function sharedCopies(file: Workflow, expectedPrefixes = 0) {
  useGenerationSettingsStore.setState({ obfuscateSharedInputPaths: true, marketingNoteEnabled: false });
  const out = await save(file);
  let body = '';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/prompt') body = String(init.body);
    return { ok: true, json: async () => ({ prompt_id: 'run', queue_running: [], queue_pending: [] }) };
  });
  try {
    await store().queueWorkflow(1);
  } finally {
    vi.unstubAllGlobals();
  }
  const request = JSON.parse(body);
  expect(body.match(/private\//g) ?? []).toHaveLength(expectedPrefixes);
  const embedded = request.extra_data.extra_pnginfo.workflow as Workflow;
  expect(JSON.stringify([out, embedded])).not.toContain('private/');
  return { copies: [out, embedded], prompt: request.prompt };
}

it('keeps the inner image used by a padded instance when another supplies its own', async () => {
  const steps = { name: 'steps', type: 'INT', widget: { name: 'steps' } };
  const group = structuredClone(definition);
  group.inputs!.push({ id: 'steps', name: 'steps', type: 'INT', linkIds: [2] });
  group.nodes.push({ ...node(2, 'Count', [20]), inputs: [{ ...steps, link: 2 }] });
  group.links.push({ id: 2, origin_id: -10, origin_slot: 1, target_id: 2, target_slot: 0, type: 'INT' });
  const inputs = [{ ...image, link: null }, { ...steps, link: null }];
  const { copies, prompt } = await sharedCopies(workflow([
    { ...node(3, 'sg', [null, 23]), inputs },
    { ...node(4, 'sg', ['other.png', 12]), inputs },
  ], [group]));
  expect(prompt['3:1'].inputs.image).toBe('.mi-deadbeef.png [input]');
  expect(prompt['4:1'].inputs.image).toBe('.mi-b.png');
  for (const copy of copies) {
    expect(buildPromptFromWorkflow(copy, types)['3:1']).toMatchObject({ inputs: { image: '.mi-deadbeef.png [input]' } });
  }
});

it('hides and restores the primitive feeding an image', async () => {
  const file = workflow([
    {
      ...node(1, 'PrimitiveNode', ['private/photo.png [input]', 'fixed', '']),
      outputs: [{ name: 'COMBO', type: 'COMBO', links: [1] }],
    },
    { ...node(2, 'LoadImage', ['', 'image']), inputs: [{ ...image, link: 1 }] },
  ]);
  file.links.push([1, 1, 0, 2, 0, 'COMBO']);
  const { copies, prompt } = await sharedCopies(file);
  expect(prompt['2'].inputs.image).toBe('.mi-deadbeef.png [input]');
  for (const copy of copies) {
    expect(named(copy, 1)).toMatchObject({ value: '.mi-deadbeef.png [input]' });
    expect((await restoreWorkflowPathAliases(copy, types)).nodes[0].widgets_values).toContain('private/photo.png [input]');
  }
});

it('aliases a value node linked to the image on a subgraph instance', async () => {
  const file = workflow([
    { ...node(2, 'Value', ['private/photo.png [input]']), outputs: [{ name: 'COMBO', type: 'COMBO', links: [2] }] },
    { ...node(3, 'sg', ['old.png']), inputs: [{ ...image, link: 2 }] },
  ], [definition]);
  file.links.push([2, 2, 0, 3, 0, 'COMBO']);
  const { copies, prompt } = await sharedCopies(file);
  // The image the link overrides is gone: asked about on its own, then cleared.
  expect(createInputAliases).toHaveBeenCalledWith(['private/photo.png']);
  expect(JSON.stringify([copies, prompt])).not.toContain('old.png');
  expect(prompt['3:1'].inputs.image).toEqual(['2', 0]);
  expect(prompt['2'].inputs.value).toBe('.mi-deadbeef.png [input]');
  for (const copy of copies) expect(named(copy, 2)).toEqual({ value: '.mi-deadbeef.png [input]' });
});

it.each([1, null])('hides a twice promoted prefix, including with inner link cache %s', async link => {
  const prefix = { name: 'filename_prefix', type: 'STRING', widget: { name: 'filename_prefix' } };
  function group(id: string, target: number, type: string): WorkflowSubgraphDefinition {
    return {
      id, name: id, outputs: [], inputs: [{ ...prefix, linkIds: [target] }],
      nodes: [{
        ...node(target, type, [type === 'SaveImage' ? 'default' : 'private/portrait']),
        inputs: [{ ...prefix, link: target === 1 ? link : target }],
      }],
      links: [{ id: target, type: 'STRING', origin_id: -10, origin_slot: 0, target_id: target, target_slot: 0 }],
    };
  }
  const { copies, prompt } = await sharedCopies(workflow([
    { ...node(3, 'outer', ['private/portrait']), inputs: [{ ...prefix, link: null }] },
  ], [group('inner', 1, 'SaveImage'), group('outer', 2, 'inner')]), 1);
  expect(prompt['3:2:1'].inputs.filename_prefix).toBe('private/portrait');
  for (const copy of copies) {
    expect(named(copy, 3)).toEqual({ filename_prefix: 'mp-deadbeef' });
    expect((await restoreWorkflowPathAliases(copy, types)).nodes[0].widgets_values).toEqual(['private/portrait']);
  }
});

it('keeps the image expansion reads inside a nested bypassed instance', async () => {
  const { copies, prompt } = await sharedCopies(workflow([node(3, 'outer', [])], [definition, {
    id: 'outer', inputs: [], outputs: [], links: [],
    nodes: [{ ...node(2, 'sg', []), mode: 4, inputs: [{ ...image, link: null }] }],
  }]));
  expect(prompt['3:2:1'].inputs.image).toBe('.mi-deadbeef.png [input]');
  for (const copy of copies) {
    expect(buildPromptFromWorkflow(copy, types)['3:2:1']).toMatchObject({ inputs: { image: '.mi-deadbeef.png [input]' } });
  }
});

it('restores bypassed images at root, inside a subgraph and on a promoted host after reopening', async () => {
  const bypassed = (id: number, name: string) =>
    ({ ...node(id, 'LoadImage', [`private/${name}.png [input]`, 'image']), mode: 4 });
  const file = workflow([
    bypassed(4, 'photo'),
    node(5, 'group', []),
    { ...node(6, 'sg', ['private/host.png [input]']), mode: 4, inputs: [{ ...image, link: null }] },
    bypassed(8, 'missing'),
  ], [definition, { id: 'group', nodes: [bypassed(7, 'inner')], links: [], inputs: [], outputs: [] }]);
  const { copies } = await sharedCopies(file);
  for (const copy of copies) {
    expect(named(copy, 4)).toMatchObject({ image: '.mi-deadbeef.png [input]' });
    expect(named(copy, 6)).toMatchObject({ image: '.mi-d.png [input]' });
    expect(named(copy, 8)).toMatchObject({ image: '' });
    expect(copy.definitions!.subgraphs![1].nodes[0]).toMatchObject({
      widgets_values_named: { image: '.mi-c.png [input]' },
    });
  }
  open(JSON.parse(JSON.stringify(copies[0])), types);
  await vi.waitFor(() => expect(current()?.nodes[0].widgets_values).toContain('private/photo.png [input]'));
  expect(current().nodes[2].widgets_values).toEqual(['private/host.png [input]']);
  expect(current().definitions!.subgraphs![1].nodes[0].widgets_values).toContain('private/inner.png [input]');
});
