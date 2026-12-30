import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkflowTopBarControls } from '@/components/WorkflowPanel/WorkflowTopBarControls';
import { AppMenu } from '@/components/AppMenu';
import { useWorkflowUndoStore } from '@/hooks/useWorkflowUndo';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { current, edit, modified, node, open, store, TYPES, workflow } from '@/utils/__tests__/helpers/savedValues';

vi.mock('@/hooks/useIsDesktop', () => ({ useIsDesktop: () => true }));
vi.mock('@/components/WorkflowPanel/WorkflowTopBarControls/WorkflowTopBarMenu', () => ({
  WorkflowTopBarMenu: ({ onReloadWorkflow, onOpenWorkflowActions }: Record<string, () => void>) => (
    <>
      <button onClick={onReloadWorkflow}>Reload</button>
      <button onClick={onOpenWorkflowActions}>Actions</button>
    </>
  ),
}));

const note = (text: string) => workflow([node(1, 'Note', [text])]);
const text = (file = current()) => (file.nodes[0].widgets_values as unknown[])[0];
const page = () => document.body.textContent ?? '';
let container: HTMLDivElement;
let root: Root;
let other: string;
let answer: () => void;
let requests: string[];

const click = (label: string) => act(async () => {
  [...document.querySelectorAll('button')].filter((button) => button.textContent?.trim() === label).at(-1)!.click();
});
const saveShortcut = (shiftKey: boolean) => act(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, shiftKey, bubbles: true }));
});
const fill = (selector: string, value: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement>(selector)!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
/** Answers nothing until `answer()`. */
const slowServer = (respond: (url: string) => Response) => {
  const waiting = new Promise<void>((resolve) => { answer = resolve; });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST' && !url.includes('A.json')) return Response.json([]);
    requests.push(`${url.split('?')[1] ?? 'read'} ${init?.body ? text(JSON.parse(String(init.body))) : ''}`);
    await waiting;
    return respond(url);
  });
};
const taken = (url: string) => new Response('{}', { status: url.endsWith('overwrite=false') ? 409 : 200 });

beforeEach(async () => {
  requests = [];
  open(note('B'));
  edit(1, ['B unsaved']);
  other = store().activeSessionId!;
  store().loadWorkflow(note('A'), 'A.json', { fresh: true, source: { type: 'user', filename: 'A.json' } });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root.render(<WorkflowTopBarControls />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const saveAsTarget = async () => {
  await saveShortcut(true);
  await fill('input[placeholder="workflow.json"]', 'target');
  await act(async () => container.querySelector('form')!.requestSubmit());
};

it('ignores a late "already exists" answer to a Save as that was cancelled', async () => {
  slowServer(taken);
  await saveAsTarget();
  await click('Cancel');
  await act(async () => answer());
  expect(page()).not.toContain('Replace');
  expect(requests).toEqual(['overwrite=false A']);
});

it('never offers to replace a file with another tab, and says the save did not happen', async () => {
  slowServer(taken);
  await saveAsTarget();
  await act(async () => store().switchToSession(other));
  await act(async () => answer());
  expect(page()).not.toContain('Replace “target”?');
  expect(page()).toContain('"target.json" was not saved');
  expect(requests).toEqual(['overwrite=false A']);
});

it('takes the Replace question away when its tab is left', async () => {
  slowServer(taken);
  await saveAsTarget();
  await act(async () => answer());
  expect(page()).toContain('Replace “target”?');
  await act(async () => store().switchToSession(other));
  expect(page()).not.toContain('Replace “target”?');
});

it('does the same in the phone menu', async () => {
  slowServer(taken);
  await act(async () => root.render(<AppMenu open onClose={vi.fn()} />));
  const saveAs = () => [...document.querySelectorAll('button')].find((button) => button.textContent?.trim().startsWith('Save As'));
  await vi.waitFor(() => expect(saveAs()).toBeTruthy());
  await act(async () => saveAs()!.click());
  await vi.waitFor(() => expect(document.querySelector('input[type="text"]')).toBeTruthy());
  await fill('input[type="text"]', 'target');
  await click('Save As');
  expect(requests).toEqual(['overwrite=false A']);
  await act(async () => store().switchToSession(other));
  await act(async () => answer());
  expect(page()).not.toContain('Replace “target”?');
  expect(requests).toEqual(['overwrite=false A']);
});

it('reloads only the tab it was asked for', async () => {
  slowServer(() => Response.json(note('A from disk')));
  await click('Reload');
  await act(async () => store().switchToSession(other));
  const undo = useWorkflowUndoStore.getState().histories[other]?.undo.length;
  await act(async () => answer());
  expect(text()).toBe('B unsaved');
  expect(useWorkflowUndoStore.getState().histories[other]?.undo.length).toBe(undo);
  expect(page()).toContain('Not reloaded');
});

it('keeps an edit made while the reload was loading', async () => {
  slowServer(() => Response.json(note('A from disk')));
  await click('Reload');
  await act(async () => edit(1, ['A edited']));
  await act(async () => answer());
  expect(text()).toBe('A edited');
});

it('still reloads a tab nobody touched', async () => {
  slowServer(() => Response.json(note('A from disk')));
  await click('Reload');
  await act(async () => answer());
  expect(text()).toBe('A from disk');
  expect(page()).not.toContain('Not reloaded');
});

it('does not bring back the old file after a Save as in the same tab', async () => {
  slowServer(() => Response.json(note('A from disk')));
  await click('Reload');
  const reload = answer;
  slowServer(() => new Response('{}', { status: 200 }));
  await saveAsTarget();
  await act(async () => answer());
  expect(store().currentFilename).toBe('target.json');
  await act(async () => reload());
  expect(store().currentFilename).toBe('target.json');
  expect(text()).toBe('A');
});

it('still reloads when node definitions arrive meanwhile', async () => {
  const sampler = workflow([node(1, 'Sampler', [3, 20, 8, 'euler', true], { seed: 3, steps: 20, cfg: 8, name: 'euler', add_noise: true })]);
  await act(async () => {
    useWorkflowStore.setState({ nodeTypes: null });
    store().loadWorkflow(sampler, 'A.json', { fresh: true, replaceActive: true, source: { type: 'user', filename: 'A.json' } });
  });
  slowServer(() => Response.json(note('A from disk')));
  await click('Reload');
  await act(async () => store().setNodeTypes(TYPES));
  await act(async () => answer());
  expect(text()).toBe('A from disk');
});

it('takes the Replace question away when the tab loads something else', async () => {
  slowServer(taken);
  await saveAsTarget();
  await act(async () => answer());
  expect(page()).toContain('Replace “target”?');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    store().loadWorkflow(note('other'), 'A.json', { fresh: true, replaceActive: true, source: { type: 'user', filename: 'A.json' } });
  });
  expect(page()).not.toContain('Replace “target”?');
});

it('writes nothing when a save is cancelled while its paths are being hidden', async () => {
  const types = { LoadImage: { name: 'LoadImage', input: { required: { image: [['a.png'], { image_upload: true }] } }, output: ['IMAGE'] } };
  await act(async () => {
    store().setNodeTypes(types as never);
    store().loadWorkflow(workflow([node(1, 'LoadImage', ['a.png', 'image'])]), 'A.json', { fresh: true, replaceActive: true, source: { type: 'user', filename: 'A.json' } });
  });
  useGenerationSettingsStore.setState({ obfuscateSharedInputPaths: true });
  const urls: string[] = [];
  const waiting = new Promise<void>((resolve) => { answer = resolve; });
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url);
    await waiting;
    return Response.json({ aliases: { 'a.png': '.mi-a.png' } });
  });
  try {
    await saveAsTarget();
    await click('Cancel');
    await act(async () => answer());
    expect(urls).toEqual(['/mobile/api/input-aliases']);
  } finally {
    useGenerationSettingsStore.setState({ obfuscateSharedInputPaths: false });
  }
});

it('shows an error once: not again after the actions closed, nor for a cancelled save', async () => {
  slowServer(() => new Response('{}', { status: 500 }));
  await act(async () => edit(1, ['A unsaved']));
  await click('Actions');
  await click('Save');
  await act(async () => answer());
  expect(page()).toContain('Failed to save workflow');
  await click('Close');
  expect(page()).not.toContain('Failed to save workflow');

  slowServer(() => new Response('{}', { status: 500 }));
  await saveAsTarget();
  await click('Cancel');
  await act(async () => answer());
  expect(page()).not.toContain('Failed to save workflow');
});

it('shows why a shortcut save failed', async () => {
  slowServer(() => new Response('{}', { status: 500 }));
  await act(async () => edit(1, ['A unsaved']));
  await saveShortcut(false);
  await act(async () => answer());
  expect(requests).toEqual(['overwrite=true A unsaved']);
  expect(modified()).toBe(true);
  expect(page()).toContain('Failed to save workflow');
  await click('OK');
  expect(page()).not.toContain('Failed to save workflow');
});
