import { beforeEach, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowSubgraphDefinition } from '@/api/types';
import { obfuscateWorkflowInputPaths } from '../inputPathAliases';
import { node, open, saved, TYPES, workflow } from './helpers/savedValues';

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createInputAliases: async () => ({ 'private/photo.png': '.mi-deadbeef.png' }),
  createFilePrefixAliases: async () => ({ 'private/portrait': 'mp-deadbeef' }),
}));

const types = {
  ...TYPES,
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
