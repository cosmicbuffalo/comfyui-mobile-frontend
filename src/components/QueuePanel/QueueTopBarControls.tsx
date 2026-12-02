import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigationStore } from '@/hooks/useNavigation';
import { useHistoryStore } from '@/hooks/useHistory';
import { useQueueStore } from '@/hooks/useQueue';
import { useOutputsStore } from '@/hooks/useOutputs';
import { useDismissOnOutsideClick } from '@/hooks/useDismissOnOutsideClick';
import { useDeleteRejectedShortcut } from '@/hooks/useDeleteRejectedShortcut';
import { useAnyMediaViewerOpen } from '@/hooks/useAnyMediaViewerOpen';
import { MEDIA_VIEWER_Z_INDEX } from '@/components/ImageViewer/MediaViewer';
import { deleteRejectedOutputs } from '@/utils/deleteRejectedOutputs';
import { describeRejectedDeletion } from '@/utils/rejectedSources';
import { useRejectedSourcesLoaded } from '@/hooks/useRejectedSourcesLoaded';
import { useI18n } from '@/i18n';
import { Dialog } from '@/components/modals/Dialog';
import { QueueTopBarMenu } from './QueueTopBarMenu';

export function QueueTopBarControls() {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [clearHistoryConfirmOpen, setClearHistoryConfirmOpen] = useState(false);
  const [cancelPendingConfirmOpen, setCancelPendingConfirmOpen] = useState(false);
  const [deleteRejectedConfirmOpen, setDeleteRejectedConfirmOpen] = useState(false);
  const setCurrentPanel = useNavigationStore((s) => s.setCurrentPanel);
  const clearHistory = useHistoryStore((s) => s.clearHistory);
  const clearQueue = useQueueStore((s) => s.clearQueue);
  const rejectedIds = useOutputsStore((s) => s.rejected);
  const rejectedCount = rejectedIds.length;
  const rejectedLoaded = useRejectedSourcesLoaded(menuOpen);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const viewerOpen = useAnyMediaViewerOpen();

  useDismissOnOutsideClick({
    open: menuOpen,
    onDismiss: () => setMenuOpen(false),
    triggerRef: buttonRef,
    contentRef: menuRef,
  });

  // Mounted only while the queue panel owns the top bar, so the same chord
  // reaches the queue's own delete-rejected (outputs + temp) here and the
  // outputs panel's source-scoped one there.
  useDeleteRejectedShortcut({
    enabled: rejectedCount > 0 && rejectedLoaded,
    onTrigger: () => setDeleteRejectedConfirmOpen(true),
  });

  return (
    <>
      <QueueTopBarMenu
        open={menuOpen}
        buttonRef={buttonRef}
        menuRef={menuRef}
        onToggle={() => setMenuOpen((prev) => !prev)}
        onClose={() => setMenuOpen(false)}
        onGoToWorkflow={() => setCurrentPanel('workflow')}
        onOpenClearHistoryConfirm={() => setClearHistoryConfirmOpen(true)}
        onOpenCancelPendingConfirm={() => setCancelPendingConfirmOpen(true)}
        onOpenDeleteRejectedConfirm={() => setDeleteRejectedConfirmOpen(true)}
        deleteRejectedAvailable={rejectedLoaded}
      />
      {cancelPendingConfirmOpen && createPortal(
        <Dialog
          onClose={() => setCancelPendingConfirmOpen(false)}
          title={t('Cancel all pending?')}
          description={t("This removes every queued generation that hasn't started yet. The currently running generation keeps going.")}
          actions={[
            {
              label: t('Keep queue'),
              onClick: () => setCancelPendingConfirmOpen(false),
              variant: 'secondary'
            },
            {
              label: t('Cancel all pending'),
              onClick: () => {
                void (async () => {
                  await clearQueue();
                  setCancelPendingConfirmOpen(false);
                })();
              },
              variant: 'danger'
            }
          ]}
        />,
        document.body
      )}
      {deleteRejectedConfirmOpen && createPortal(
        <Dialog
          onClose={() => setDeleteRejectedConfirmOpen(false)}
          title={rejectedCount === 1
            ? t('Delete {count} rejected output?', { count: rejectedCount })
            : t('Delete {count} rejected outputs?', { count: rejectedCount })}
          description={describeRejectedDeletion(rejectedIds, t)}
          // The chord that opens this works from inside the full-screen viewer
          // too, where a dialog at the default layer would mount underneath the
          // overlay: invisible, unclickable, and focused on Delete.
          zIndex={viewerOpen ? MEDIA_VIEWER_Z_INDEX + 100 : undefined}
          actions={[
            {
              label: t('Cancel'),
              onClick: () => setDeleteRejectedConfirmOpen(false),
              variant: 'secondary'
            },
            {
              label: t('Delete rejected'),
              autoFocus: true,
              onClick: () => {
                void (async () => {
                  await deleteRejectedOutputs();
                  setDeleteRejectedConfirmOpen(false);
                })();
              },
              variant: 'danger'
            }
          ]}
        />,
        document.body
      )}
      {clearHistoryConfirmOpen && createPortal(
        <Dialog
          onClose={() => setClearHistoryConfirmOpen(false)}
          title={t('Clear history?')}
          description={t("This will permanently remove all completed generations from history. Generated files will still be present in your server's output folder.")}
          actions={[
            {
              label: t('Cancel'),
              onClick: () => setClearHistoryConfirmOpen(false),
              variant: 'secondary'
            },
            {
              label: t('Clear history'),
              onClick: () => {
                void (async () => {
                  await clearHistory();
                  setClearHistoryConfirmOpen(false);
                })();
              },
              variant: 'danger'
            }
          ]}
        />,
        document.body
      )}
    </>
  );
}
