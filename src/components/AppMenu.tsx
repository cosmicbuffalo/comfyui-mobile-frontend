import { Suspense, useRef, useState, useEffect } from 'react';
import { BackendStatusOverlay } from './BackendStatusOverlay';
import { LoadingSpinner } from './LoadingSpinner';
import { useConnectionStatusStore } from '@/hooks/useConnectionStatus';
import { SlidePanel } from './AppMenu/SlidePanel';
import { Dialog } from './modals/Dialog';
import { Z_LAYERS } from './zLayers';
import { ReplaceWorkflowDialog } from './WorkflowPanel/ReplaceWorkflowDialog';
import { releaseReplacedTabs } from '@/components/WorkflowPanel/workflowSaveDestination';
import { saveAsInitialName, savedWorkflowPath } from './WorkflowPanel/workflowMenuState';
import { MenuLegend } from './AppMenu/MenuLegend';
import { MainMenuPanel } from './AppMenu/MainMenuPanel';
import { PasteJsonPanel } from './AppMenu/PasteJsonPanel';
import { SaveWorkflowPanel } from './AppMenu/SaveWorkflowPanel';
import { useUserWorkflowList } from '@/hooks/useUserWorkflowList';
import { getDisplayName } from './AppMenu/userWorkflowHelpers';
import { flushDomHosts } from '@/domHost/bridge';
import { isWorkflowModified, useWorkflowStore } from '@/hooks/useWorkflow';
import type { LoadWorkflowOptions } from '@/hooks/useWorkflow/state';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { useGenerationSettingsStore, jumpScrollBehavior } from '@/hooks/useGenerationSettings';
import { obfuscateWorkflowInputPaths } from '@/utils/inputPathAliases';
import { readWorkflowFromFile } from '@/utils/workflowFromFile';
import { useNoWorkflowImageModal } from '@/hooks/useNoWorkflowImageModal';
import { useCustomNodesManager } from '@/hooks/useCustomNodesManager';
import { useServerLogsWindowStore } from '@/hooks/useServerLogsWindow';
import { t as globalT, useI18n } from '@/i18n';
import { lazyPanel } from '@/components/lazyPanel';
import type { CustomNodeFilterValue } from '@/utils/customNodesManager';
import type { Workflow } from '@/api/types';
import {
  loadUserWorkflow,
  restartServer,
  fetchSystemStats,
  fetchCpuPercent,
  saveUserWorkflow,
  WorkflowSaveConflictError,
  CORE_TEMPLATE_MODULE,
  getCoreWorkflowTemplates,
  getWorkflowTemplates,
  loadTemplateWorkflow,
  loadDefaultWorkflow,
  type CoreTemplateCategory,
  type WorkflowTemplates,
  type SystemStats,
  getFileWorkflowMetadata,
  type AssetSource
} from '@/api/client';

const TemplatesPanel = lazyPanel(() =>
  import('./AppMenu/TemplatesPanel').then((module) => ({ default: module.TemplatesPanel })),
);
const UserWorkflowsPanel = lazyPanel(() =>
  import('./AppMenu/UserWorkflowsPanel').then((module) => ({
    default: module.UserWorkflowsPanel,
  })),
);
const RecentWorkflowsPanel = lazyPanel(() =>
  import('./AppMenu/RecentWorkflowsPanel').then((module) => ({
    default: module.RecentWorkflowsPanel,
  })),
);
const GenerationSettingsPanel = lazyPanel(() =>
  import('./AppMenu/GenerationSettingsPanel').then((module) => ({
    default: module.GenerationSettingsPanel,
  })),
);
const CustomNodesManagerModal = lazyPanel(() =>
  import('./CustomNodesManagerModal').then((module) => ({
    default: module.CustomNodesManagerModal,
  })),
);

function DeferredMenuContent() {
  return (
    <div className="flex min-h-40 items-center justify-center" aria-label="Loading menu">
      <LoadingSpinner />
    </div>
  );
}

function DeferredOverlayFallback() {
  return (
    <div
      className="fixed inset-0 flex items-center justify-center bg-slate-950/80"
      style={{ zIndex: Z_LAYERS.panelDialog }}
    >
      <LoadingSpinner />
    </div>
  );
}

interface AppMenuProps {
  open: boolean;
  onClose: () => void;
}

type TabType = 'menu' | 'userWorkflows' | 'recent' | 'templates' | 'save' | 'pasteJson' | 'aboutLegend' | 'generationSettings';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function waitForServerToReturn(timeoutMs = 45000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutiveOk = 0;

  while (Date.now() < deadline) {
    try {
      // Liveness probe only — use the tiny /system_stats payload, not the
      // multi-MB /api/object_info. Polling object_info here downloaded megabytes
      // every second just to read its status code. The app reloads on reconnect
      // and re-fetches node types (cache-first) anyway.
      const response = await fetch('/system_stats', { cache: 'no-store' });
      if (response.ok) {
        consecutiveOk += 1;
        if (consecutiveOk >= 2) return;
      } else {
        consecutiveOk = 0;
      }
    } catch {
      consecutiveOk = 0;
      // Expected while the server is restarting.
    }

    await sleep(1000);
  }

  throw new Error(globalT('ComfyUI did not come back online in time.'));
}

function ServerRestartOverlay() {
  const { t } = useI18n();
  return (
    <BackendStatusOverlay
      eyebrow={t('Server Restart')}
      title={t('Restarting ComfyUI')}
      message={t('Waiting for the backend to come back online. The app will refresh automatically as soon as it reconnects.')}
    />
  );
}

export function AppMenu({
  open,
  onClose
}: AppMenuProps) {
  const { t, locale } = useI18n();
  const loadWorkflow = useWorkflowStore((s) => s.loadWorkflow);
  const workflow = useWorkflowStore((s) => s.workflow);
  const currentFilename = useWorkflowStore((s) => s.currentFilename);
  // The saved file Save writes to. A template, a run or a device file has none.
  const savedPath = useWorkflowStore((s) => savedWorkflowPath(s.currentFilename, s.filenameIsPlaceholder, s.workflowSource?.type));
  const saveAsName = useWorkflowStore((s) => saveAsInitialName(s.currentFilename, s.filenameIsPlaceholder, s.workflowSource?.type));
  const originalWorkflow = useWorkflowStore((s) => s.originalWorkflow);
  const setSavedWorkflow = useWorkflowStore((s) => s.setSavedWorkflow);
  const pasteTextareaRef = useRef<HTMLTextAreaElement>(null);

  const isDirty = isWorkflowModified(workflow, originalWorkflow);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabType>('menu');
  const userWorkflowList = useUserWorkflowList(open && activeTab === 'userWorkflows');
  const [templates, setTemplates] = useState<WorkflowTemplates>({});
  const [coreTemplates, setCoreTemplates] = useState<CoreTemplateCategory[]>([]);
  const [loading, setLoading] = useState(false);
  const [restartingServer, setRestartingServer] = useState(false);
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false);
  const [systemStats, setSystemStats] = useState<SystemStats | null>(null);
  const [cpuPercent, setCpuPercent] = useState<number | null>(null);
  const [saveFilenameInput, setSaveFilenameInput] = useState(saveAsName);
  // The existing workflow a save asks about before replacing it, and the tab it
  // asks for: Replace writes the workflow on screen, so it must still be that one.
  const cancelledSaves = useRef(0);
  const [replaceRequest, setReplaceRequest] = useState<
    { filename: string; sessionId: string | null; loadedAt: number } | null
  >(null);
  const activeSessionId = useWorkflowStore((s) => s.activeSessionId);
  const workflowLoadedAt = useWorkflowStore((s) => s.workflowLoadedAt);
  const [pastedJson, setPastedJson] = useState('');
  const [customNodesOpen, setCustomNodesOpen] = useState(false);
  const [customNodesInitialFilter, setCustomNodesInitialFilter] = useState<CustomNodeFilterValue>('');
  const [customNodesInitialSearch, setCustomNodesInitialSearch] = useState('');
  const customNodesRequest = useCustomNodesManager((s) => s.request);
  const consumeCustomNodesRequest = useCustomNodesManager((s) => s.consume);
  const [menuSectionsOpen, setMenuSectionsOpen] = useState({
    load: true,
    save: true,
    server: false,
    info: true,
  });

  // Refs for scrolling to sections
  const loadSectionRef = useRef<HTMLElement>(null);
  const saveSectionRef = useRef<HTMLElement>(null);
  const serverSectionRef = useRef<HTMLElement>(null);
  const infoSectionRef = useRef<HTMLElement>(null);
  const prevMenuSectionsOpen = useRef(menuSectionsOpen);

  // Scroll to section when opened
  useEffect(() => {
    const prev = prevMenuSectionsOpen.current;
    const current = menuSectionsOpen;

    if (!prev.load && current.load) {
      setTimeout(() => loadSectionRef.current?.scrollIntoView({ behavior: jumpScrollBehavior(), block: 'nearest' }), 100);
    } else if (!prev.save && current.save) {
      setTimeout(() => saveSectionRef.current?.scrollIntoView({ behavior: jumpScrollBehavior(), block: 'nearest' }), 100);
    } else if (!prev.server && current.server) {
      setTimeout(() => serverSectionRef.current?.scrollIntoView({ behavior: jumpScrollBehavior(), block: 'nearest' }), 100);
    } else if (!prev.info && current.info) {
      setTimeout(() => infoSectionRef.current?.scrollIntoView({ behavior: jumpScrollBehavior(), block: 'nearest' }), 100);
    }

    prevMenuSectionsOpen.current = current;
  }, [menuSectionsOpen]);

  // Reset to menu when panel closes
  useEffect(() => {
    if (!open) {
      setActiveTab('menu');
      setError(null);
      setSaveFilenameInput(saveAsName); // Reset save filename input
      setPastedJson('');
      setCustomNodesOpen(false);
      setMenuSectionsOpen({
        load: true,
        save: true,
        server: false,
        info: true,
      });
    }
  }, [open, saveAsName]);

  // Fetch templates when tab opens. The two catalogs are independent: the core
  // one resolves to [] on a server without the templates package, and a failed
  // custom-node fetch must not hide the core catalog.
  useEffect(() => {
    if (activeTab !== 'templates') return;
    setLoading(true);
    let cancelled = false;
    Promise.all([
      getWorkflowTemplates().catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        return {} as WorkflowTemplates;
      }),
      getCoreWorkflowTemplates(locale),
    ])
      .then(([extensionTemplates, core]) => {
        if (cancelled) return;
        setTemplates(extensionTemplates);
        setCoreTemplates(core);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [activeTab, locale]);

  // Fetch system stats when the menu's main panel is showing, refreshing
  // periodically. Submenus and the custom-nodes modal cover these stats, so
  // polling system_stats/cpu-stats every 5s there only competes with their work.
  useEffect(() => {
    if (!open || customNodesOpen || activeTab !== 'menu') return;
    let cancelled = false;
    const load = () => {
      fetchSystemStats()
        .then((stats) => { if (!cancelled) setSystemStats(stats); })
        .catch(() => {});
      fetchCpuPercent()
        .then((pct) => { if (!cancelled) setCpuPercent(pct); })
        .catch(() => {});
    };
    load();
    const interval = setInterval(load, 5000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [open, customNodesOpen, activeTab]);

  // Helper for haptic feedback
  const vibrate = (pattern: number | number[]) => {
    if ('vibrate' in navigator) {
      navigator.vibrate(pattern);
    }
  };

  // Open the Custom Nodes Manager in response to a global request (e.g. the
  // missing-nodes dialog asks to open it pre-filtered to "Missing").
  useEffect(() => {
    if (!customNodesRequest) return;
    // The request names a 4.0.0 manager tab; this manager opens on a filter.
    setCustomNodesInitialFilter(customNodesRequest.tab === 'workflow' ? 'Missing' : '');
    setCustomNodesInitialSearch(customNodesRequest.search ?? '');
    setCustomNodesOpen(true);
    consumeCustomNodesRequest();
  }, [customNodesRequest, consumeCustomNodesRequest]);

  const handleLoadFromFile = () => {
    fileInputRef.current?.click();
  };

  const openWorkflow = async (workflow: Workflow, filename: string, options: LoadWorkflowOptions) => {
    if (await loadWorkflow(workflow, filename, { ...options, onLoadError: setError }) === false) return false;
    setError(null);
    onClose();
    vibrate(10);
    return true;
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset the input up front so re-picking the same file still fires onChange.
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    if (!file) return;

    const result = await readWorkflowFromFile(file);
    if (result.kind === 'workflow') {
      await openWorkflow(result.workflow, result.filename, {
        executedPrompt: result.executedPrompt,
        filenameIsPlaceholder: result.filenameIsPlaceholder,
      }); // filename when loading from device
    } else if (result.kind === 'no-workflow') {
      useNoWorkflowImageModal.getState().show(result.filename);
    } else {
      setError(result.message);
    }
  };

  const handleLoadUserWorkflow = async (filename: string) => {
    try {
      setLoading(true);
      const data = await loadUserWorkflow(filename);
      await openWorkflow(data, filename, { fresh: true, source: { type: 'user', filename } });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to load workflow'));
    } finally {
      setLoading(false);
    }
  };

  const handleLoadTemplate = async (moduleName: string, templateName: string, title?: string) => {
    try {
      setLoading(true);
      const data = await loadTemplateWorkflow(moduleName, templateName);
      // Core templates are addressed by a flat name, so the catalog title is
      // the readable one; a custom node's example workflow is named by its pack.
      const filename = moduleName === CORE_TEMPLATE_MODULE
        ? (title?.trim() || templateName)
        : `${moduleName}/${templateName}`;
      await openWorkflow(data, filename, { fresh: true, source: { type: 'template', moduleName, templateName } });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to load template'));
    } finally {
      setLoading(false);
    }
  };

  const handleLoadDefault = async () => {
    try {
      setLoading(true);
      const types = useWorkflowStore.getState().nodeTypes;
      if (!types) throw new Error(t('Node types are still loading. Try again in a moment.'));
      const data = await loadDefaultWorkflow(types);
      await openWorkflow(data, t('Starter workflow'), { fresh: true });
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setLoading(false); }
  };

  const handleLoadFileWorkflow = async (
    filePath: string,
    assetSource: AssetSource,
    hidden?: boolean,
  ) => {
    try {
      setLoading(true);
      const metadata = await getFileWorkflowMetadata(filePath, assetSource);
      await openWorkflow(metadata.workflow, filePath, {
        source: {
          type: 'file',
          filePath,
          assetSource,
          ...(hidden ? { hidden: true } : {}),
        },
        executedPrompt: metadata.prompt,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to load workflow from file'));
    } finally {
      setLoading(false);
    }
  };

  // Panel edits still in their debounce are written before the menu reads
  // whether the workflow changed, and before any payload is built.
  useEffect(() => { if (open) flushDomHosts(); }, [open]);

  const performSave = async (filename: string, replace = false) => {
    flushDomHosts();
    const workflow = useWorkflowStore.getState().workflow;
    if (!workflow) return;

    const finalFilename = filename.endsWith('.json')
      ? filename
      : `${filename}.json`;

    const store = useWorkflowStore.getState();
    const savingId = store.activeSessionId;
    const loadedAt = store.workflowLoadedAt;
    const cancelled = cancelledSaves.current;
    try {
      setLoading(true);
      store.setSavingSessionId(savingId);
      let workflowForPersistence = getWorkflowForPersistence(workflow);
      if (!workflowForPersistence) {
        throw new Error(t('Unable to save: embedded workflow is unavailable.'));
      }
      if (useGenerationSettingsStore.getState().obfuscateSharedInputPaths) {
        const nodeTypes = useWorkflowStore.getState().nodeTypes;
        if (!nodeTypes) throw new Error(t('Unable to hide input paths: node definitions are unavailable.'));
        workflowForPersistence = await obfuscateWorkflowInputPaths(workflowForPersistence, nodeTypes);
      }
      // Only the workflow's own file is written over without asking.
      const ownFile = savedWorkflowPath(store.currentFilename, store.filenameIsPlaceholder, store.workflowSource?.type);
      // Cancelled while the paths were being hidden: nothing is written yet.
      if (cancelled !== cancelledSaves.current) return;
      // From here Cancel could no longer stop the write.
      if (replace) setReplaceRequest(null);
      await saveUserWorkflow(finalFilename, workflowForPersistence, replace || finalFilename === ownFile);
      releaseReplacedTabs(finalFilename, savingId);
      setSavedWorkflow(workflow, finalFilename, savingId, workflow); // Update saved state
      setError(null);
      setReplaceRequest(null);
      onClose();
      vibrate(10);
    } catch (err) {
      if (cancelled !== cancelledSaves.current) return;
      if (err instanceof WorkflowSaveConflictError) {
        const now = useWorkflowStore.getState();
        if (now.activeSessionId === savingId && now.workflowLoadedAt === loadedAt) {
          setReplaceRequest({ filename: finalFilename, sessionId: savingId, loadedAt });
        } else {
          setError(t('"{name}" was not saved: a workflow with this name already exists.', { name: finalFilename }));
        }
        return;
      }
      setReplaceRequest(null);
      setError(err instanceof Error ? err.message : t('Failed to save workflow'));
    } finally {
      setLoading(false);
      // Only clear if this save still owns the spinner — a newer save started
      // while this one was in flight must keep showing its own.
      if (useWorkflowStore.getState().savingSessionId === savingId) {
        useWorkflowStore.getState().setSavingSessionId(null);
      }
    }
  };

  const handleSave = () => {
    if (savedPath) performSave(savedPath);
  };

  const handleOpenSaveAs = () => {
    setSaveFilenameInput(saveAsName);
    setActiveTab('save');
  };

  const handleSaveAs = () => {
    if (saveFilenameInput.trim()) {
      performSave(saveFilenameInput);
    } else {
      setError(t('Please enter a filename.'));
    }
  };

  const handleDownload = async () => {
    flushDomHosts();
    const workflow = useWorkflowStore.getState().workflow;
    if (!workflow) return;

    let workflowForPersistence = getWorkflowForPersistence(workflow);
    if (!workflowForPersistence) {
      setError(t('Unable to download: embedded workflow is unavailable.'));
      return;
    }
    if (useGenerationSettingsStore.getState().obfuscateSharedInputPaths) {
      const nodeTypes = useWorkflowStore.getState().nodeTypes;
      if (!nodeTypes) {
        setError(t('Unable to hide input paths: node definitions are unavailable.'));
        return;
      }
      try {
        workflowForPersistence = await obfuscateWorkflowInputPaths(workflowForPersistence, nodeTypes);
      } catch (err) {
        setError(err instanceof Error ? err.message : t('Unable to hide input paths.'));
        return;
      }
    }
    const json = JSON.stringify(workflowForPersistence, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `${currentFilename ? getDisplayName(currentFilename) : `workflow-${Date.now()}`}.json`;
    a.click();

    URL.revokeObjectURL(url);

    vibrate(10);
    onClose();
  };

  const handleLoadFromPaste = async () => {
    try {
      const data = JSON.parse(pastedJson) as Workflow;

      // Validate basic structure
      if (!data.nodes || !Array.isArray(data.nodes)) {
        throw new Error(t('Invalid workflow: missing nodes array'));
      }

      const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const loaded = await openWorkflow(data, t('Pasted workflow ({timestamp})', { timestamp }), {
        // A pasted workflow has no name of its own — Save opens Save-As.
        filenameIsPlaceholder: true,
      });
      if (loaded) setPastedJson('');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Failed to parse JSON'));
    }
  };

  // Confirmation runs through the app's own Dialog, never window.confirm:
  // iOS has shipped standalone-PWA builds where native JS dialogs silently
  // return false without rendering, which makes the button appear dead.
  const handleRestartServer = () => {
    if (restartingServer) return;
    setRestartConfirmOpen(true);
  };

  const performServerRestart = async () => {
    setRestartConfirmOpen(false);
    try {
      setRestartingServer(true);
      // Suppress the generic connection-lost overlay: the restart deliberately
      // drops the socket, and we show our own restart overlay for it instead.
      useConnectionStatusStore.getState().setServerRestarting(true);
      await restartServer();
      setError(null);
      vibrate([10, 40, 10]);
      await sleep(1500);
      await waitForServerToReturn();
      window.location.reload();
    } catch (err) {
      setRestartingServer(false);
      useConnectionStatusStore.getState().setServerRestarting(false);
      setError(err instanceof Error ? err.message : t('Failed to restart server'));
    }
  };

  return (
    <>
    {/* Keep this outside SlidePanel so closing the menu does not destroy a file
        selection while the browser is still delivering its change event. It
        also gives automation and accessibility integrations one stable picker
        for repeated imports. */}
    <input
      ref={fileInputRef}
      type="file"
      accept=".json,.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
      onChange={handleFileChange}
      className="hidden"
      data-workflow-file-input
      aria-label={t('Load workflow from device')}
    />
    <SlidePanel open={open} onClose={onClose} side="left" title={t('ComfyUI Mobile')}>
      {activeTab === 'menu' && (
        <MainMenuPanel
          error={error}
          workflow={workflow}
          currentFilename={savedPath}
          isDirty={isDirty}
          loading={loading}
          restartingServer={restartingServer}
          systemStats={systemStats}
          cpuPercent={cpuPercent}
          menuSectionsOpen={menuSectionsOpen}
          loadSectionRef={loadSectionRef}
          saveSectionRef={saveSectionRef}
          serverSectionRef={serverSectionRef}
          infoSectionRef={infoSectionRef}
          onDismissError={() => setError(null)}
          onLoadFromFile={handleLoadFromFile}
          onToggleSection={(section) =>
            setMenuSectionsOpen((prev) => ({ ...prev, [section]: !prev[section] }))
          }
          onOpenRecent={() => setActiveTab('recent')}
          onOpenUserWorkflows={() => setActiveTab('userWorkflows')}
          onOpenTemplates={() => setActiveTab('templates')}
          onOpenPasteJson={() => setActiveTab('pasteJson')}
          onSave={handleSave}
          onOpenSaveAs={handleOpenSaveAs}
          onOpenLegend={() => setActiveTab('aboutLegend')}
          onRestartServer={handleRestartServer}
          onOpenGenerationSettings={() => setActiveTab('generationSettings')}
          onOpenCustomNodes={() => { setCustomNodesInitialFilter(''); setCustomNodesInitialSearch(''); setCustomNodesOpen(true); }}
          onOpenServerLogs={() => { useServerLogsWindowStore.getState().setOpen(true); onClose(); }}
        />
      )}
      {activeTab === 'userWorkflows' && (
        <Suspense fallback={<DeferredMenuContent />}>
          <UserWorkflowsPanel
            error={error ?? userWorkflowList.error}
            loading={userWorkflowList.loading}
            userWorkflows={userWorkflowList.files}
            onBack={() => setActiveTab('menu')}
            onDismissError={() => { setError(null); userWorkflowList.dismissError(); }}
            onLoadWorkflow={handleLoadUserWorkflow}
            onRefresh={userWorkflowList.refresh}
          />
        </Suspense>
      )}
      {activeTab === 'recent' && (
        <Suspense fallback={<DeferredMenuContent />}>
          <RecentWorkflowsPanel
            onBack={() => setActiveTab('menu')}
            onLoadUserWorkflow={handleLoadUserWorkflow}
            onLoadTemplate={handleLoadTemplate}
            onLoadFileWorkflow={handleLoadFileWorkflow}
          />
        </Suspense>
      )}
      {activeTab === 'templates' && (
        <Suspense fallback={<DeferredMenuContent />}>
          <TemplatesPanel
            error={error}
            loading={loading}
            templates={templates}
            coreTemplates={coreTemplates}
            onLoadDefault={handleLoadDefault}
            onBack={() => setActiveTab('menu')}
            onDismissError={() => setError(null)}
            onLoadTemplate={handleLoadTemplate}
          />
        </Suspense>
      )}
      {activeTab === 'save' && (
        <SaveWorkflowPanel
          error={error}
          loading={loading}
          workflow={workflow}
          saveFilenameInput={saveFilenameInput}
          onBack={() => setActiveTab('menu')}
          onDismissError={() => setError(null)}
          onSaveFilenameChange={setSaveFilenameInput}
          onSaveAs={handleSaveAs}
          onDownload={handleDownload}
        />
      )}
      {activeTab === 'pasteJson' && (
        <PasteJsonPanel
          error={error}
          pastedJson={pastedJson}
          pasteTextareaRef={pasteTextareaRef}
          onBack={() => setActiveTab('menu')}
          onDismissError={() => setError(null)}
          onChangeJson={setPastedJson}
          onLoad={handleLoadFromPaste}
        />
      )}
      {activeTab === 'aboutLegend' && (
        <MenuLegend onBack={() => setActiveTab('menu')} />
      )}
      {activeTab === 'generationSettings' && (
        <Suspense fallback={<DeferredMenuContent />}>
          <GenerationSettingsPanel onBack={() => setActiveTab('menu')} />
        </Suspense>
      )}
    </SlidePanel>
    {/* Rendered OUTSIDE SlidePanel (which unmounts its children when the menu is
        closed) so it can be opened directly — e.g. from a missing-node popover on
        the canvas — without the app menu being open. It portals to document.body. */}
    {customNodesOpen && (
      <Suspense fallback={<DeferredOverlayFallback />}>
        <CustomNodesManagerModal
          isOpen
          initialFilter={customNodesInitialFilter}
          initialSearch={customNodesInitialSearch}
          onClose={() => setCustomNodesOpen(false)}
          onRestartServer={handleRestartServer}
        />
      </Suspense>
    )}
    {replaceRequest !== null
      && replaceRequest.sessionId === activeSessionId
      && replaceRequest.loadedAt === workflowLoadedAt && (
      <ReplaceWorkflowDialog
        filename={replaceRequest.filename}
        busy={loading}
        zIndex={Z_LAYERS.panelDialog}
        onCancel={() => { cancelledSaves.current += 1; setReplaceRequest(null); }}
        onReplace={() => { void performSave(replaceRequest.filename, true); }}
      />
    )}
    {restartConfirmOpen && (
      <Dialog
        onClose={() => setRestartConfirmOpen(false)}
        // Above the menu SlidePanel and its backdrop blur, covering the whole
        // viewport.
        zIndex={Z_LAYERS.panelDialog}
        fullscreen
        title={t('Restart ComfyUI?')}
        description={t('This will interrupt any running jobs and briefly disconnect the mobile UI.')}
        actions={[
          { label: t('Cancel'), onClick: () => setRestartConfirmOpen(false) },
          {
            label: t('Restart'),
            variant: 'danger',
            autoFocus: true,
            onClick: () => { void performServerRestart(); },
          },
        ]}
      />
    )}
    {restartingServer && <ServerRestartOverlay />}
    </>
  );
}
