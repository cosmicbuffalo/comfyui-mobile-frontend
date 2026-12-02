import { beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from './fixtures/persisted-state-3.4.4.json';

// What a browser that last ran 3.4.4 has in storage, as the 3.4.4 stores
// themselves wrote it (two open tabs with unsaved edits, their undo stacks,
// lineage bookmarks, Outputs location and tabs, preferences). Each test seeds
// it and imports the current stores fresh, the way a page load does.

function seed(): void {
  localStorage.clear();
  sessionStorage.clear();
  // The tab the update reloads: 3.4.4 kept its websocket id in localStorage only.
  window.name = '';
  for (const [key, value] of Object.entries(fixture.localStorage)) {
    localStorage.setItem(key, value);
  }
}

async function load() {
  vi.resetModules();
  await import('@/utils/legacyStorageMigration');
  const [workflow, undo, outputs, queue, settings, showHidden, lineage, pinned, seedStore,
    recent, templates, favorites, hidden, nav, paramFolds, connFolds, logs, base, account] = await Promise.all([
    import('@/hooks/useWorkflow'),
    import('@/hooks/useWorkflowUndo'),
    import('@/hooks/useOutputs'),
    import('@/hooks/useQueue'),
    import('@/hooks/useGenerationSettings'),
    import('@/hooks/useShowHidden'),
    import('@/hooks/useWorkflowLineage'),
    import('@/hooks/usePinnedWidget'),
    import('@/hooks/useSeed'),
    import('@/hooks/useRecentWorkflows'),
    import('@/hooks/useTemplateFavorites'),
    import('@/hooks/useWorkflowFavorites'),
    import('@/hooks/useWorkflowHidden'),
    import('@/hooks/useNavigation'),
    import('@/hooks/useParameterSectionFolds'),
    import('@/hooks/useConnectionSectionFolds'),
    import('@/hooks/useServerLogsWindow'),
    import('@/api/client/base'),
    import('@/utils/accountState'),
  ]);
  await undo.hydrateUndoHistoriesForTest();
  return { workflow, undo, outputs, queue, settings, showHidden, lineage, pinned, seedStore,
    recent, templates, favorites, hidden, nav, paramFolds, connFolds, logs, base, account };
}

type Loaded = Awaited<ReturnType<typeof load>>;

function widgetText(state: { workflow: { nodes: Array<{ widgets_values?: unknown }> } | null }): unknown {
  return (state.workflow?.nodes[0].widgets_values as unknown[] | undefined)?.[1];
}

function expectAllUserStateKept(app: Loaded): void {
  const wf = app.workflow.useWorkflowStore.getState();
  expect(wf.sessions.map((s) => s.id)).toEqual([fixture.tabA, fixture.tabB]);
  expect(wf.activeSessionId).toBe(fixture.tabB);
  expect(wf.currentFilename).toBe('folder/b.json');
  expect(widgetText(wf)).toBe('unsaved edit in tab B');
  const parked = wf.parkedSessions[fixture.tabA] as unknown as Parameters<typeof widgetText>[0];
  expect(widgetText(parked)).toBe('unsaved edit in tab A');
  expect((wf.parkedSessions[fixture.tabA] as unknown as { runCount: number }).runCount).toBe(3);

  const histories = app.undo.useWorkflowUndoStore.getState().histories;
  expect(histories[fixture.tabA]?.undo).toHaveLength(2);
  expect(histories[fixture.tabB]?.undo).toHaveLength(1);

  const lineages = app.lineage.useWorkflowLineageStore.getState().registry.lineages;
  expect(lineages.map((l) => l.bookmarks)).toEqual([['root/node:1'], ['root/node:1']]);

  const out = app.outputs.useOutputsStore.getState();
  expect(out.currentFolder).toBe('sub/inner');
  expect(out.tabs.map((t) => t.id)).toEqual(['otab-initial', 'otab-2']);
  expect(out.folderBySource).toEqual({ output: 'sub/inner', input: 'uploads' });
  expect(out.favorites).toEqual(['output/sub/inner/img_00001.png']);
  expect(out.filter.favoritesMode).toBe('only');
  expect(out.sort).toEqual({ mode: 'name' });
  expect(out.viewMode).toBe('list');

  const q = app.queue.useQueueStore.getState();
  expect(Object.keys(q.shadowQueueJobs)).toEqual(['p9']);
  expect(q.showQueueTimestamps).toBe(true);

  const gen = app.settings.useGenerationSettingsStore.getState();
  expect(gen.lowResourceMode).toBe(true);
  expect(gen.marketingNoteEnabled).toBe(false);
  // Added since 3.4.4: their defaults, not undefined.
  expect(gen.smoothScrolling).toBe(true);

  const sh = app.showHidden.useShowHiddenStore.getState();
  expect(sh.autoHideMinutes).toBe(20);
  expect(sh.seenAt ?? null).toBeNull();

  expect(Object.keys(app.pinned.usePinnedWidgetStore.getState().pinnedWidgets)).toHaveLength(1);
  expect(app.seedStore.useSeedStore.getState().seedModes).toEqual({ 1: 'randomize' });
  expect(app.recent.useRecentWorkflowsStore.getState().entries.map((e) => e.filename)).toEqual(['a.json', 'folder/b.json']);
  expect(app.templates.useTemplateFavoritesStore.getState().favorites).toEqual(['core/example']);
  expect(app.favorites.useWorkflowFavoritesStore.getState().favorites).toEqual(['folder/b.json']);
  expect(app.favorites.useWorkflowFavoritesStore.getState().serverDirty).toBe(true);
  expect(app.hidden.useWorkflowHiddenStore.getState().hidden).toEqual(['private/c.json']);
  expect(app.hidden.useWorkflowHiddenStore.getState().serverDirty).toBe(true);
  expect(app.nav.useNavigationStore.getState().currentPanel).toBe('outputs');
  expect(app.paramFolds.useParameterSectionFoldsStore.getState().collapsedItemKeys).toEqual(['root/node:1']);
  expect(app.connFolds.useConnectionSectionFoldsStore.getState().collapsedItemKeys).toEqual(['root/node:1']);
  expect(app.logs.useServerLogsWindowStore.getState().geometry).toEqual({ x: 10, y: 20, width: 400, height: 300 });
  // The tab takes over 3.4.4's id, so a job it queued before the update still
  // reports back to it; a tab opened after it gets its own.
  expect(app.base.clientId).toBe(fixture.clientId);
  expect(window.name).toBe(fixture.clientId);
  expect(localStorage.getItem('comfyui-mobile-client-id')).toBeNull();
}

describe('opening 4.0.0 on a browser 3.4.4 last ran', () => {
  beforeEach(() => {
    seed();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  });

  it('keeps every open tab, its unsaved edits and undo history, and every preference', async () => {
    expectAllUserStateKept(await load());
  });

  // 3.4.4 kept a parked tab's source but not the active one's, and Save in
  // place, Rename and Reveal now follow the source.
  it('the active tab still saves in place over the file it was opened from', async () => {
    const app = await load();
    const wf = app.workflow.useWorkflowStore.getState();
    expect(wf.workflowSource).toEqual({ type: 'user', filename: 'folder/b.json' });
  });

  it('the active tab opened from a template stays a template', async () => {
    const stored = JSON.parse(fixture.localStorage['workflow-storage']);
    stored.state.currentFilename = 'core/example';
    localStorage.setItem('workflow-storage', JSON.stringify(stored));
    const recent = JSON.parse(fixture.localStorage['recent-workflows-storage']);
    recent.state.entries.unshift({ filename: 'core/example', source: { type: 'template', moduleName: 'core', templateName: 'example' }, timestamp: 1 });
    localStorage.setItem('recent-workflows-storage', JSON.stringify(recent));
    const wf = (await load()).workflow.useWorkflowStore.getState();
    expect(wf.workflowSource).toEqual({ type: 'template', moduleName: 'core', templateName: 'example' });
  });

  it('a placeholder-named active tab is not given a file to save over', async () => {
    const stored = JSON.parse(fixture.localStorage['workflow-storage']);
    stored.state.currentFilename = 'history-p1.json';
    stored.state.filenameIsPlaceholder = true;
    localStorage.setItem('workflow-storage', JSON.stringify(stored));
    const wf = (await load()).workflow.useWorkflowStore.getState();
    expect(wf.workflowSource).toBeNull();
  });

  it('with auth on, the first account to sign in keeps all of it', async () => {
    const app = await load();
    expect(await app.account.reconcileMobileAccount('first-user')).toBe(false);
    expectAllUserStateKept(await load());
    expect(localStorage.getItem(app.account.ACTIVE_MOBILE_USER_KEY)).toBe('first-user');
  });

  it('a second account on the same browser starts clean of it', async () => {
    const app = await load();
    await app.account.reconcileMobileAccount('first-user');
    expect(await app.account.reconcileMobileAccount('second-user')).toBe(true);
    for (const key of Object.keys(fixture.localStorage)) {
      // The test environment's localStorage stand-in does not enumerate its
      // keys, which is how the undo fallback finds its own; browsers do.
      if (key.startsWith('comfy-mobile-undo:')) continue;
      if (key === 'comfyui-mobile-locale') {
        expect(localStorage.getItem('cueforge-locale')).not.toBeNull();
      } else if (key === 'mobile-mask-editor-settings') {
        expect(localStorage.getItem('cueforge-mask-editor-settings')).not.toBeNull();
      } else if (key === 'server-logs-window') {
        expect(localStorage.getItem(key)).not.toBeNull();
      } else {
        expect([key, localStorage.getItem(key)]).toEqual([key, null]);
      }
    }
  });
});
