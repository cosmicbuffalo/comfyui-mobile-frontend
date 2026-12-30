import { Dialog } from '@/components/modals/Dialog';
import { useI18n } from '@/i18n';
import { getDisplayName } from '@/components/AppMenu/userWorkflowHelpers';

/** Saving would replace another saved workflow: ask first. */
export function ReplaceWorkflowDialog({
  filename,
  busy = false,
  zIndex,
  onCancel,
  onReplace,
}: {
  filename: string;
  busy?: boolean;
  zIndex?: number;
  onCancel: () => void;
  onReplace: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      onClose={onCancel}
      zIndex={zIndex}
      title={t('Replace “{name}”?', { name: getDisplayName(filename) })}
      description={t('A workflow with this name already exists in this folder. Saving replaces it.')}
      actions={[
        { label: t('Cancel'), onClick: onCancel, variant: 'secondary' },
        { label: t('Replace'), variant: 'danger', autoFocus: true, disabled: busy, onClick: onReplace },
      ]}
    />
  );
}
