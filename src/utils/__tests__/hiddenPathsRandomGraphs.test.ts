import { expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow } from '@/api/types';
import { buildPromptFromWorkflow } from '../buildPromptFromWorkflow';
import { obfuscateQueuedInputPaths, obfuscateWorkflowInputPaths, restoreWorkflowInputPaths } from '../inputPathAliases';
import { restoreWidgetValues } from '../restoreWidgetValues';
import { node, workflow } from './helpers/savedValues';

// Every file is `private/<n>.png`; a file called gone does not exist.
const alias = (path: string) => `.mi-${path.replace(/\D/g, '')}a.png`;
vi.mock('@/api/client', async (importOriginal) => {
  const client = await importOriginal<typeof import('@/api/client')>();
  return {
    ...client,
    createInputAliases: async (paths: string[]) => {
      if (paths.some(path => path.includes('gone'))) throw new client.InputFileNotFoundError('Input file not found');
      return Object.fromEntries(paths.map(path => [path, alias(path)]));
    },
    resolveInputAliases: async (aliases: string[]) =>
      Object.fromEntries(aliases.map(value => [value, `private/${value.slice(4, -5)}.png`])),
  };
});

const combo = { options: [] };
const types = {
  LoadImage: { name: 'LoadImage', input: { required: { image: [['a'], { image_upload: true }] } }, output: ['IMAGE'] },
  Value: { name: 'Value', input: { required: { value: ['STRING', {}] } }, output: ['COMBO'] },
  Switch: { name: 'Switch', input: { required: { value: ['COMBO', combo] } }, output: ['COMBO'] },
  Display: { name: 'Display', input: { required: { text: ['COMBO', combo] } }, output: [] },
} as unknown as NodeTypes;

function randomGraph(seed: number, missing: boolean): Workflow {
  let state = seed;
  const random = (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
  const kinds = ['Value', 'PrimitiveNode', 'Switch', 'Reroute', 'LoadImage', 'Display'];
  const nodes: ReturnType<typeof node>[] = [];
  const links: Workflow['links'] = [];
  for (let id = 1; id <= 4 + random(5); id++) {
    const kind = kinds[id === 1 ? random(2) : random(kinds.length)];
    const input = { Switch: 'value', Reroute: '', LoadImage: 'image', Display: 'text' }[kind];
    const file = `private/${missing && random(3) === 0 ? `gone${id}` : id}.png`;
    const sources = nodes.filter(entry => entry.outputs?.length);
    const link = input !== undefined && sources.length && random(5) ? links.length + 1 : null;
    if (link !== null) {
      const source = sources[random(sources.length)];
      source.outputs[0].links = [...source.outputs[0].links ?? [], link];
      links.push([link, source.id, 0, id, 0, 'COMBO']);
    }
    nodes.push({
      ...node(id, kind, kind === 'Reroute' ? [] : kind === 'LoadImage' ? [file, 'image'] : [file]),
      mode: [0, 0, 0, 2, 4][random(5)],
      inputs: input === undefined ? [] : [{ name: input, type: 'COMBO', link, ...(input && { widget: { name: input } }) }],
      outputs: ['LoadImage', 'Display'].includes(kind) ? [] : [{ name: 'COMBO', type: 'COMBO', links: null }],
    } as ReturnType<typeof node>);
  }
  const file = workflow(nodes);
  file.links = links;
  return file;
}
const reopen = (copy: Workflow) => restoreWorkflowInputPaths(restoreWidgetValues(copy, types), types);
const run = (file: Workflow) => buildPromptFromWorkflow(file, types) as Record<string, { class_type: string; inputs: Record<string, unknown> }>;

it('runs the same files after a hidden save is reopened', async () => {
  for (let seed = 1; seed <= 1500; seed++) {
    const file = randomGraph(seed, false);
    const copy = await obfuscateWorkflowInputPaths(file, types);
    const reopened = await reopen(copy);
    expect(run(reopened), `graph ${seed}`).toEqual(run(file));
    for (const loader of copy.nodes.filter(entry => entry.type === 'LoadImage')) {
      expect((loader.widgets_values as unknown[])[0], `graph ${seed}`).toMatch(/^\.mi-/);
    }
  }
});

it('never clears a missing file that a run still reads', async () => {
  let saved = 0;
  let refused = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const file = randomGraph(seed, true);
    const before = run(file);
    const copy = await obfuscateWorkflowInputPaths(file, types).catch(() => null);
    const queued = await obfuscateQueuedInputPaths(before, file, types).catch(() => null);
    // What a run reads: a loader's own file, and any value a link leads to.
    const read = Object.entries(before).flatMap(([id, entry]) => [
      ...(entry.class_type === 'LoadImage' && typeof entry.inputs.image === 'string' ? [`${id}.image`] : []),
      ...Object.values(entry.inputs).flatMap(value => Array.isArray(value) ? [`${value[0]}.value`] : []),
    ]);
    if (!copy || !queued) refused += 1;
    else saved += 1;
    for (const after of [copy && run(await reopen(copy)), queued?.prompt as typeof before]) {
      if (!after) continue;
      for (const key of read) {
        const [id, name] = key.split('.');
        expect(after[id].inputs[name] === '' && before[id].inputs[name] !== '', `graph ${seed}, ${key}`).toBe(false);
      }
    }
  }
  expect(saved).toBeGreaterThan(100);
  expect(refused).toBeGreaterThan(100);
});
