import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { saveUserWorkflow, WorkflowSaveConflictError, loadTemplateWorkflow, loadUserWorkflow, getFileWorkflowMetadata } from '@/api/client';
import { flushDomHosts } from '@/domHost/bridge';
import { isWorkflowModified, useWorkflowStore } from '@/hooks/useWorkflow';
import { getWorkflowForPersistence } from '@/utils/workflowPersistence';
import { useWorkflowLineageStore } from '@/hooks/useWorkflowLineage';
import { withLineageStamp } from '@/utils/workflowLineage';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { obfuscateWorkflowInputPaths } from '@/utils/inputPathAliases';
import { useNavigationStore } from '@/hooks/useNavigation';
import { useDismissOnOutsideClick } from '@/hooks/useDismissOnOutsideClick';
import { useHistoryStore } from '@/hooks/useHistory';
import { Dialog } from '@/components/modals/Dialog';
import { releaseReplacedTabs } from './workflowSaveDestination';
import { ReplaceWorkflowDialog } from './ReplaceWorkflowDialog';
import { saveAsInitialName, savedWorkflowPath } from './workflowMenuState';
import { WorkflowTopBarMenu } from './WorkflowTopBarControls/WorkflowTopBarMenu';
import { SaveAsIcon, SaveDiskIcon, TrashIcon, LogoutIcon, ReloadIcon, XMarkIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { useIsDesktop } from '@/hooks/useIsDesktop';

type DirtyAction = 'unload' | 'clearWorkflowCache' | 'clearAllCache' | 'discardChanges' | 'reload';

interface WorkflowActionButtonProps {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  description?: string;
  tone?: 'default' | 'danger';
}

function WorkflowActionButton({
  icon,
  label,
  onClick,
  disabled,
  description,
  tone = 'default'
}: WorkflowActionButtonProps) {
  const isDanger = tone === 'danger';
  return (
    <button
      className={`w-full flex items-start gap-3 text-left px-4 py-3 disabled:opacity-50 ${
        isDanger ? 'text-red-400 hover:bg-red-500/10' : 'text-slate-200 hover:bg-white/10'
      }`}
      onClick={onClick}
      disabled={disabled}
    >
      <span className="shrink-0 self-start mt-[3px]">{icon}</span>
      <span className="flex flex-col min-w-0">
        <span className={`text-sm ${isDanger ? 'text-red-400' : 'text-slate-100'}`}>{label}</span>
        {description ? <span className="text-xs text-slate-400">{description}</span> : null}
      </span>
    </button>
  );
}

export function WorkflowTopBarControls() {
  const { t } = useI18n();
  const isDesktop = useIsDesktop();
  const [menuOpenAt, setMenuOpenAt] = useState<number | null>(null);
  const [dirtyConfirmAction, setDirtyConfirmAction] = useState<DirtyAction | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [saveAsOpen, setSaveAsOpen] = useState(false);
  const [saveAsFilename, setSaveAsFilename] = useState('');
  // The existing workflow a save asks about before replacing it, and the tab it
  // asks for: Replace writes the workflow on screen, so it must still be that one.
  const [replaceRequest, setReplaceRequest] = useState<
    { filename: string; sessionId: string | null; loadedAt: number } | null
  >(null);
  // Counts the saves the user has called off, so a late answer is ignored.
  const cancelledSaves = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const workflow = useWorkflowStore((s) => s.workflow);
  const originalWorkflow = useWorkflowStore((s) => s.originalWorkflow);
  const currentFilename = useWorkflowStore((s) => s.currentFilename);
  const filenameIsPlaceholder = useWorkflowStore((s) => s.filenameIsPlaceholder);
  const workflowSource = useWorkflowStore((s) => s.workflowSource);
  const loadWorkflow = useWorkflowStore((s) => s.loadWorkflow);
  const setSavedWorkflow = useWorkflowStore((s) => s.setSavedWorkflow);
  const clearWorkflowCache = useWorkflowStore((s) => s.clearWorkflowCache);
  const unloadWorkflow = useWorkflowStore((s) => s.unloadWorkflow);
  const requestAddNodeModal = useWorkflowStore((s) => s.requestAddNodeModal);
  const addGroupNearNode = useWorkflowStore((s) => s.addGroupNearNode);
  const setCurrentPanel = useNavigationStore((s) => s.setCurrentPanel);
  const workflowLoadedAt = useWorkflowStore((s) => s.workflowLoadedAt);
  const activeSessionId = useWorkflowStore((s) => s.activeSessionId);
  const history = useHistoryStore((s) => s.history);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuOpen = menuOpenAt !== null && menuOpenAt === workflowLoadedAt;

  const isDirty = useMemo(
    () => isWorkflowModified(workflow, originalWorkflow),
    [workflow, originalWorkflow]
  );

  // A workflow the user never named — pasted, opened from history, pulled out
  // of an image — carries an app-generated stand-in filename. Saving must ask
  // for a real name rather than writing that stand-in to disk.
  // Nor does the name of a template or a device file mean there is a saved
  // workflow by that name to write over.
  const needsFilename = savedWorkflowPath(currentFilename, filenameIsPlaceholder, workflowSource?.type) === null;

  const openSaveAs = useCallback(() => {
    setSaveAsFilename(saveAsInitialName(currentFilename, filenameIsPlaceholder, workflowSource?.type));
    setError(null);
    setSaveAsOpen(true);
  }, [currentFilename, filenameIsPlaceholder, workflowSource?.type]);

  // Its error has been read there, so it must not come back as a dialog.
  const closeActions = () => {
    setError(null);
    setActionsOpen(false);
  };

  const closeSaveAs = () => {
    cancelledSaves.current += 1;
    setSaveAsOpen(false);
  };

  useDismissOnOutsideClick({
    open: menuOpen,
    onDismiss: () => setMenuOpenAt(null),
    triggerRef: buttonRef,
    contentRef: menuRef,
  });

  const clearAllCache = async () => {
    localStorage.clear();
    sessionStorage.clear();
    if ('caches' in window) {
      const cacheNames = await caches.keys();
      await Promise.all(cacheNames.map((name) => caches.delete(name)));
    }
    document.cookie.split(';').forEach((cookie) => {
      const [name] = cookie.split('=');
      document.cookie = `${name.trim()}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`;
    });
    window.location.reload();
  };

  const performSave = useCallback(async (filename: string, replace = false) => {
    flushDomHosts();
    const workflow = useWorkflowStore.getState().workflow;
    if (!workflow) return;
    const finalFilename = filename.endsWith('.json') ? filename : `${filename}.json`;
    const store = useWorkflowStore.getState();
    const savingId = store.activeSessionId;
    const loadedAt = store.workflowLoadedAt;
    const cancelled = cancelledSaves.current;
    try {
      setLoading(true);
      store.setSavingSessionId(savingId);
      // Lineage minting point: a save whose graph changed since the current
      // member mints a new one. Resolved before the write, not after, so the
      // file on disk names its own member rather than its parent's. A save
      // that changed only widget values — or a Save-As to a new name with the
      // same graph — dedupes onto the existing member and does not fork.
      const lineageStamp = useWorkflowLineageStore.getState().resolveLineage(workflow);
      const workflowToSave = lineageStamp
        ? withLineageStamp(workflow, lineageStamp)
        : workflow;
      let workflowForPersistence = getWorkflowForPersistence(workflowToSave);
      if (!workflowForPersistence) {
        throw new Error('Unable to save: embedded workflow is unavailable.');
      }
      if (useGenerationSettingsStore.getState().obfuscateSharedInputPaths) {
        const nodeTypes = useWorkflowStore.getState().nodeTypes;
        if (!nodeTypes) throw new Error('Unable to hide input paths: node definitions are unavailable.');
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
      setSavedWorkflow(workflowToSave, finalFilename, savingId, workflow);
      setError(null);
      setReplaceRequest(null);
      setSaveAsOpen(false);
      setActionsOpen(false);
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
      setError(err instanceof Error ? err.message : 'Failed to save workflow');
    } finally {
      setLoading(false);
      // Only clear if this save still owns the spinner — a newer save started
      // while this one was in flight must keep showing its own.
      if (useWorkflowStore.getState().savingSessionId === savingId) {
        useWorkflowStore.getState().setSavingSessionId(null);
      }
    }
  }, [setSavedWorkflow, t]);

  useEffect(() => {
    const handleSaveShortcut = (event: KeyboardEvent) => {
      const isSaveShortcut =
        event.key.toLowerCase() === 's'
        && (event.metaKey || event.ctrlKey)
        && !event.altKey;
      if (!isDesktop || !workflow || !isSaveShortcut) return;

      // Keep the browser's native "save page" dialog from competing with the
      // workflow action, even when a save is already in progress.
      event.preventDefault();
      if (loading) return;

      if (event.shiftKey || needsFilename) {
        openSaveAs();
        return;
      }

      // Match the enabled state of the Save action in the workflow menu, once
      // panel edits still in their debounce are in the store.
      flushDomHosts();
      const state = useWorkflowStore.getState();
      if (currentFilename && isWorkflowModified(state.workflow, state.originalWorkflow)) void performSave(currentFilename);
    };

    document.addEventListener('keydown', handleSaveShortcut);
    return () => document.removeEventListener('keydown', handleSaveShortcut);
  }, [currentFilename, isDesktop, loading, needsFilename, openSaveAs, performSave, workflow]);

  const reloadFromSource = async () => {
    // The file can take a while to arrive. It replaces the tab the reload was
    // asked for, as it was then, and nothing else.
    const asked = useWorkflowStore.getState();
    const wasClean = !isWorkflowModified(asked.workflow, asked.originalWorkflow);
    let dropped = false;
    const stillWanted = () => {
      flushDomHosts();
      const now = useWorkflowStore.getState();
      // Node definitions that arrive meanwhile rewrite a clean tab and its saved
      // copy together, which is no edit. A save gives the tab a new source.
      const edited = isWorkflowModified(now.workflow, asked.workflow)
        && !(wasClean && !isWorkflowModified(now.workflow, now.originalWorkflow));
      dropped = now.activeSessionId !== asked.activeSessionId || now.workflowSource !== asked.workflowSource || edited;
      return !dropped;
    };
    const reload: typeof loadWorkflow = async (data, filename, options) => {
      const result = await loadWorkflow(data, filename, { ...options, stillWanted });
      if (dropped) throw new Error(t('Not reloaded: you switched tabs or edited the workflow in the meantime.'));
      return result;
    };
    // Reload must replace the CURRENT tab's workflow, not open a new tab —
    // loadWorkflow opens a new tab by default.
    if (!workflowSource) {
      if (originalWorkflow) {
        await reload(originalWorkflow, currentFilename ?? undefined, {
          fresh: true,
          replaceActive: true,
          source: { type: 'other' },
          // Reloading in place must not turn a stand-in name into a real one.
          filenameIsPlaceholder,
        });
      }
      return;
    }

    if (workflowSource.type === 'user') {
      const data = await loadUserWorkflow(workflowSource.filename);
      await reload(data, workflowSource.filename, { fresh: true, replaceActive: true, source: workflowSource });
      return;
    }

    if (workflowSource.type === 'template') {
      const data = await loadTemplateWorkflow(workflowSource.moduleName, workflowSource.templateName);
      await reload(data, `${workflowSource.moduleName}/${workflowSource.templateName}`, {
        fresh: true,
        replaceActive: true,
        source: workflowSource
      });
      return;
    }

    if (workflowSource.type === 'history') {
      const historyItem = history.find((h) => h.prompt_id === workflowSource.promptId);
      if (historyItem?.workflow) {
        await reload(historyItem.workflow, `history-${workflowSource.promptId}.json`, {
          fresh: true,
          replaceActive: true,
          source: workflowSource,
          executedPrompt: historyItem.prompt,
        });
      }
      return;
    }

    if (workflowSource.type === 'file') {
      const metadata = await getFileWorkflowMetadata(
        workflowSource.filePath,
        workflowSource.assetSource,
      );
      await reload(metadata.workflow, workflowSource.filePath, {
        fresh: true,
        replaceActive: true,
        source: workflowSource,
        executedPrompt: metadata.prompt,
      });
      return;
    }

    if (originalWorkflow) {
      await reload(originalWorkflow, currentFilename ?? undefined, {
        fresh: true,
        replaceActive: true,
        source: workflowSource,
        filenameIsPlaceholder,
      });
    }
  };

  const handleDirtyAction = (action: DirtyAction) => {
    flushDomHosts();
    const state = useWorkflowStore.getState();
    if (isWorkflowModified(state.workflow, state.originalWorkflow)) {
      setDirtyConfirmAction(action);
      return;
    }
    if (action === 'unload') {
      unloadWorkflow();
    } else if (action === 'clearWorkflowCache') {
      clearWorkflowCache();
    } else if (action === 'clearAllCache') {
      void clearAllCache();
    } else {
      reloadFromSource().catch((err: unknown) => {
        setError(err instanceof Error ? err.message : t('Failed to complete action'));
      });
    }
    setActionsOpen(false);
  };

  const handleDirtyConfirmContinue = async (action: DirtyAction) => {
    setDirtyConfirmAction(null);
    try {
      setLoading(true);
      if (action === 'unload') {
        unloadWorkflow();
      } else if (action === 'clearWorkflowCache') {
        clearWorkflowCache();
      } else if (action === 'clearAllCache') {
        await clearAllCache();
      } else {
        await reloadFromSource();
      }
      setActionsOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to complete action');
    } finally {
      setLoading(false);
    }
  };

  const handleOpenWorkflowActions = () => {
    setMenuOpenAt(null);
    setError(null);
    setActionsOpen(true);
  };

  const handleAddNode = () => {
    requestAddNodeModal({ groupId: null, subgraphId: null });
  };

  const handleAddGroup = () => {
    const container = document.querySelector<HTMLElement>("#node-list-container");
    const nodeElements = Array.from(
      document.querySelectorAll<HTMLElement>(
        '#node-list-container [data-reposition-item^="node-"][data-item-key]'
      )
    );
    let nearHierarchicalKey: string | null = null;
    if (container && nodeElements.length > 0) {
      const containerRect = container.getBoundingClientRect();
      const centerY = containerRect.top + containerRect.height / 2;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const element of nodeElements) {
        const itemKey = element.dataset.itemKey;
        if (!itemKey) continue;
        const rect = element.getBoundingClientRect();
        const visibleTop = Math.max(rect.top, containerRect.top);
        const visibleBottom = Math.min(rect.bottom, containerRect.bottom);
        if (visibleBottom <= visibleTop) continue;
        const elementCenterY = (visibleTop + visibleBottom) / 2;
        const distance = Math.abs(elementCenterY - centerY);
        if (distance < bestDistance) {
          bestDistance = distance;
          nearHierarchicalKey = itemKey;
        }
      }
    }
    addGroupNearNode(nearHierarchicalKey);
  };

  return (
    <>
      <WorkflowTopBarMenu
        open={menuOpen}
        buttonRef={buttonRef}
        menuRef={menuRef}
        onToggle={() => { if (!menuOpen) flushDomHosts(); setMenuOpenAt(menuOpen ? null : workflowLoadedAt); }}
        onClose={() => setMenuOpenAt(null)}
        onGoToQueue={() => setCurrentPanel('queue')}
        onGoToOutputs={() => setCurrentPanel('outputs')}
        onAddNode={handleAddNode}
        onAddGroup={handleAddGroup}
        onOpenWorkflowActions={handleOpenWorkflowActions}
        onReloadWorkflow={() => {
          setMenuOpenAt(null);
          handleDirtyAction('reload');
        }}
      />

      {actionsOpen && (
        <div
          className="fixed inset-0 z-[1450] bg-black/50 flex items-center justify-center p-4"
          onClick={closeActions}
          role="dialog"
          aria-modal="true"
        >
          <div
            className="w-full max-w-sm bg-slate-900 border border-white/10 text-slate-100 rounded-xl shadow-lg overflow-hidden"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="px-4 py-3 text-sm font-semibold text-slate-100 border-b border-white/10">
              {t('Workflow actions')}
            </div>
            {error && (
              <div className="px-4 py-2 text-sm text-red-300 bg-red-500/10 border-b border-red-500/20">
                {error}
              </div>
            )}
            <div className="max-h-[60vh] overflow-y-auto">
              <WorkflowActionButton
                icon={<SaveDiskIcon className="w-4 h-4 text-slate-400" />}
                label={t('Save')}
                onClick={() => {
                  if (!workflow) return;
                  if (needsFilename || !currentFilename) {
                    openSaveAs();
                    return;
                  }
                  void performSave(currentFilename);
                }}
                disabled={!workflow || (!isDirty && !needsFilename) || loading}
              />
              <WorkflowActionButton
                icon={<SaveAsIcon className="w-4 h-4 text-slate-400" />}
                label={t('Save as')}
                onClick={openSaveAs}
                disabled={!workflow || loading}
              />
              {isDirty && (
                <WorkflowActionButton
                  icon={<ReloadIcon className="w-4 h-4 text-red-500" />}
                  label={t('Discard changes')}
                  tone="danger"
                  onClick={() => handleDirtyAction('discardChanges')}
                  disabled={loading}
                />
              )}
              <div className="border-t border-white/10" />
              <WorkflowActionButton
                icon={<TrashIcon className="w-5 h-5 text-slate-400" />}
                label={t('Clear workflow cache')}
                description={t('(hidden nodes, folds, etc.)')}
                onClick={() => handleDirtyAction('clearWorkflowCache')}
                disabled={!workflow || loading}
              />
              <WorkflowActionButton
                icon={<LogoutIcon className="w-5 h-5 text-red-500" />}
                label={t('Unload workflow')}
                description={t('Close the current workflow panel state')}
                tone="danger"
                onClick={() => handleDirtyAction('unload')}
                disabled={!workflow || loading}
              />
              <WorkflowActionButton
                icon={<TrashIcon className="w-5 h-5 text-red-500" />}
                label={t('Clear device cache')}
                description={t('Reset local storage and reload app')}
                tone="danger"
                onClick={() => handleDirtyAction('clearAllCache')}
                disabled={loading}
              />
            </div>
            <div className="border-t border-white/10 p-3">
              <button
                className="w-full px-4 py-2.5 text-sm font-medium text-slate-300 bg-slate-950/80 rounded-lg hover:bg-white/10"
                onClick={closeActions}
              >
                {t('Close')}
              </button>
            </div>
          </div>
        </div>
      )}

      {saveAsOpen && (
        <div
          className="fixed inset-0 z-[1460] bg-black/50 flex items-center justify-center p-4"
          onClick={closeSaveAs}
          role="dialog"
          aria-modal="true"
        >
          <form
            className="w-full max-w-sm bg-slate-900 border border-white/10 text-slate-100 rounded-xl shadow-lg p-4"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              if (!workflow || loading) return;
              const next = saveAsFilename.trim();
              if (!next) {
                setError(t('Please enter a filename.'));
                return;
              }
              void performSave(next);
            }}
          >
            <div className="text-base font-semibold text-slate-100 mb-3">{t('Save as')}</div>
            <div className="relative">
              <input
                type="text"
                value={saveAsFilename}
                onChange={(event) => setSaveAsFilename(event.target.value)}
                data-swipe-nav-ignore="true"
                className="w-full border border-white/10 bg-slate-950/80 rounded-lg px-3 pr-9 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-cyan-400"
                placeholder="workflow.json"
                autoFocus
              />
              {saveAsFilename.length > 0 && (
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-100"
                  onClick={() => setSaveAsFilename('')}
                  aria-label={t('Clear filename')}
                >
                  <XMarkIcon className="w-4 h-4" />
                </button>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                className="px-3 py-2 rounded-lg text-sm font-medium text-slate-300 hover:bg-white/10"
                onClick={closeSaveAs}
              >
                {t('Cancel')}
              </button>
              <button
                type="submit"
                className="px-3 py-2 rounded-lg text-sm font-semibold text-slate-950 bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50"
                disabled={!workflow || loading}
              >
                {t('Save')}
              </button>
            </div>
          </form>
        </div>
      )}

      {replaceRequest !== null
        && replaceRequest.sessionId === activeSessionId
        && replaceRequest.loadedAt === workflowLoadedAt
        && createPortal(
        <ReplaceWorkflowDialog
          filename={replaceRequest.filename}
          busy={loading}
          onCancel={() => { cancelledSaves.current += 1; setReplaceRequest(null); }}
          onReplace={() => { void performSave(replaceRequest.filename, true); }}
        />,
        document.body
      )}

      {/* The actions dialog shows its own errors. A shortcut or the menu has nowhere to. */}
      {error && (!actionsOpen || saveAsOpen) && createPortal(
        <Dialog
          onClose={() => setError(null)}
          title={t('Something went wrong')}
          description={error}
          actions={[{ label: t('OK'), onClick: () => setError(null), variant: 'primary', autoFocus: true }]}
        />,
        document.body
      )}

      {dirtyConfirmAction && createPortal(
        <Dialog
          onClose={() => setDirtyConfirmAction(null)}
          title={t('Unsaved changes')}
          description={t('You have unsaved changes in the current workflow. Continue without saving?')}
          actions={[
            {
              label: t('Cancel'),
              onClick: () => setDirtyConfirmAction(null),
              variant: 'secondary'
            },
            {
              label: dirtyConfirmAction === 'discardChanges'
                ? t('Discard changes')
                : dirtyConfirmAction === 'reload'
                  ? t('Reload anyway')
                  : t('Continue'),
              onClick: () => { void handleDirtyConfirmContinue(dirtyConfirmAction); },
              variant: 'danger'
            }
          ]}
        />,
        document.body
      )}
    </>
  );
}
