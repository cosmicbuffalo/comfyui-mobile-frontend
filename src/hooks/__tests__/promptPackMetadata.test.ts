import { afterEach, expect, it, vi } from 'vitest';
import type { NodeTypes, Workflow, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '../useWorkflow';
import { useWorkflowErrorsStore } from '../useWorkflowErrors';
import { buildPromptFromWorkflow } from '@/utils/buildPromptFromWorkflow';
import { buildPromptMetadata } from '@/utils/promptMetadata';
import { createEmptyMobileLayout } from '@/utils/mobileLayout';
import { queueAndGetPromptRequest } from './helpers/queueAndGetEmbeddedWorkflow';

const types = { Example: { name: 'Example', input: { required: {} }, output: [], output_node: true } } as unknown as NodeTypes;
const node = (id: number, properties: Record<string, unknown>, title: string): WorkflowNode => ({
  id, type: 'Example', title, properties, pos: [0, 0], size: [200, 100], flags: {}, order: 0, mode: 0,
  inputs: [], outputs: [], widgets_values: [],
});
afterEach(() => vi.unstubAllGlobals());

it.each(['offline', 'queue'])('includes validated identity and title for root and expanded nodes (%s)', async builder => {
  const root = node(1, { cnr_id: 'comfy-core', aux_id: 'Example-Org/example_pack', ver: 'v0.43.2' }, 'Root title');
  const inner = node(7, { cnr_id: 'example-pack', aux_id: 'Example/Nodes', ver: 'aBcD1234' }, 'Inner title');
  const invalid = node(2, { cnr_id: '../invalid', aux_id: 'bad--org/repo', ver: 'latest' }, 'Invalid identity');
  const host = { ...node(50, {}, 'Container'), type: 'sg' };
  const wf: Workflow = { nodes: [root, invalid, host], links: [], groups: [], config: {}, version: 1, last_node_id: 50, last_link_id: 0,
    definitions: { subgraphs: [{ id: 'sg', name: 'Example group', inputs: [], outputs: [], nodes: [inner], links: [] }] },
  };
  const original = structuredClone(wf);
  let prompt: Record<string, unknown>;
  if (builder === 'offline') prompt = buildPromptFromWorkflow(wf, types);
  else {
    useWorkflowStore.setState({ workflow: wf, originalWorkflow: null, nodeTypes: types, hiddenItems: {}, collapsedItems: {},
      mobileLayout: createEmptyMobileLayout(), itemKeyByPointer: {}, pointerByHierarchicalKey: {}, scopeStack: [{ type: 'root' }],
      currentWorkflowKey: null, sessions: [], activeSessionId: null, parkedSessions: {}, promptToSession: {}, isLoadingBySession: {},
    });
    useWorkflowErrorsStore.setState({ error: null, errorKind: null, nodeErrors: {}, errorCycleIndex: 0, errorsDismissed: false });
    prompt = (await queueAndGetPromptRequest()).prompt;
  }
  expect(prompt['1']).toEqual({ class_type: 'Example', inputs: {}, _meta: {
    title: 'Root title', cnr_id: 'comfy-core', aux_id: 'Example-Org/example_pack', ver: '0.43.2',
  } });
  expect(prompt['50:7']).toEqual({ class_type: 'Example', inputs: {}, _meta: {
    title: 'Inner title', cnr_id: 'example-pack', aux_id: 'Example/Nodes', ver: 'aBcD1234',
  } });
  expect(prompt['2']).toEqual({ class_type: 'Example', inputs: {}, _meta: { title: 'Invalid identity' } });
  expect(wf).toEqual(original);
});

it.each([
  [{ cnr_id: 'a', aux_id: 'user/repo', ver: 'unknown' }, { cnr_id: 'a', aux_id: 'user/repo', ver: 'unknown' }],
  [{ cnr_id: 'a'.repeat(100), ver: '1.2.3-rc.1+build.2' }, { cnr_id: 'a'.repeat(100), ver: '1.2.3-rc.1+build.2' }],
  [{ cnr_id: 'a'.repeat(101), aux_id: `${'u'.repeat(40)}/repo`, ver: '01.2.3' }, {}],
  [{ cnr_id: '_bad', aux_id: '-user/repo', ver: 'vunknown' }, {}],
  [{ cnr_id: 'bad.', aux_id: 'user/repo/extra', ver: 'ABC' }, {}],
  [{ cnr_id: 4, aux_id: [], ver: {} }, {}],
  [{ aux_id: 'user/.repo', ver: '1.2.3-RC' }, {}],
])('matches stock pack metadata validation for %j', (properties, expected) => {
  const n = node(1, properties, 'Example');
  expect(buildPromptMetadata(n, 'Example')).toEqual({ title: 'Example', ...expected });
});

it('titles an untitled node with its display name, as LiteGraph does', () => {
  expect(buildPromptMetadata({ ...node(3, {}, 'x'), title: undefined } as unknown as WorkflowNode, 'EmptyFlux2LatentImage', 'Empty Flux 2 Latent'))
    .toEqual({ title: 'Empty Flux 2 Latent' });
});
