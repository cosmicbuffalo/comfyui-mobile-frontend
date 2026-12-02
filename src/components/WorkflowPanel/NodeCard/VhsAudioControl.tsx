import { useFolderBrowser } from '@/hooks/useFolderBrowser';
import { FolderBrowserList } from '@/components/shared/FolderBrowserList';
import type { WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { getActiveNodeInputDefinitions } from '@/utils/workflowInputs';
import { controlInlineButtonClassName as button } from '@/components/InputControls/controlStyles';
import { useI18n } from '@/i18n';

// VHS_LoadAudio is the path variant. Its picker is /vhs/getpath, not the
// image/video-only input browser. Upload belongs to VHS_LoadAudioUpload.
export function VhsAudioControl({ node, disabled }: { node: WorkflowNode; disabled: boolean }) {
  const { t } = useI18n();
  const type = useWorkflowStore(s => s.nodeTypes?.[node.type]);
  const update = useWorkflowStore(s => s.updateNodeWidget);
  const definitions = type ? getActiveNodeInputDefinitions(type, node) : [];
  const path = definitions.find(d => d.name === 'audio_file');
  const filename = String(path?.value ?? '');
  const seek = definitions.find(d => d.name === 'seek_seconds');
  const duration = definitions.find(d => d.name === 'duration');
  const blocked = disabled || path?.connected || path?.widgetIndex == null;
  const { listing, error, busy, browse, close: cancel } = useFolderBrowser(async (folder: string) => {
    const extensions = path?.inputDef[1]?.vhs_path_extensions;
    const query = new URLSearchParams({ path: folder, extensions: Array.isArray(extensions) ? extensions.join(',') : 'wav,mp3,ogg,m4a,flac' });
    const response = await fetch(`/vhs/getpath?${query}`);
    if (!response.ok) throw new Error('Listing failed');
    const data: unknown = await response.json();
    if (!Array.isArray(data) || !data.every(item => typeof item === 'string')) throw new Error('Invalid listing');
    // Desktop's ordering: '.' sorts before every other character.
    return { folder, files: data.map(f => f.replace('.', '\0')).sort().map(f => f.replace('\0', '.')) };
  }, {
    pending: folder => ({ folder, files: [] }),
    errorMessage: () => t('Unable to browse audio files. Try again.'),
  });
  const params = new URLSearchParams({ filename, type: 'path', start_time: String(seek?.connected ? 0 : seek?.value ?? 0), duration: String(duration?.connected ? 0 : duration?.value ?? 0) });
  // Desktop's own path field stays freely editable (its dialog is a text
  // input too) and also accepts a URL, which LoadAudio downloads server-side.
  return <section className="vhs-audio-control space-y-2 py-2" aria-label={t('Audio preview')}>
    <label className="block text-xs text-slate-400">{t('Audio file path or URL')}
      <input className="vhs-audio-path mt-1 w-full min-w-0 rounded-lg border border-white/10 bg-slate-950 p-2 text-sm text-slate-100 break-all" value={filename} disabled={blocked}
        onChange={event => { if (node.itemKey && path?.widgetIndex != null) update(node.itemKey, path.widgetIndex, event.target.value, 'audio_file'); }} />
    </label>
    <button type="button" className={`vhs-audio-browse ${button}`} disabled={blocked} onClick={() => void browse(filename.slice(0, filename.lastIndexOf('/') + 1))}>{t('Browse audio files')}</button>
    {listing && <FolderBrowserList className="vhs-audio-files space-y-2 rounded-lg border border-white/10 bg-slate-950 p-2" label={t('Audio files')}
      path={listing.folder || './'} pathClassName="break-all text-xs text-slate-400"
      status={<>
        {error && <p role="alert">{error}</p>}
        {busy && <p role="status">{t('Loading…')}</p>}
        {!busy && !error && listing.files.length === 0 && <p>{t('No audio files in this folder.')}</p>}
      </>}
      actionsClassName="flex flex-wrap gap-2" actions={<>
        <button type="button" className={button} disabled={blocked || busy} onClick={() => void browse(listing.folder)}>{t('Refresh')}</button>
        <button type="button" className={button} disabled={blocked || busy || !listing.folder || listing.folder === '/'} onClick={() => void browse(listing.folder.replace(/[^/]+\/$/, ''))}>{t('Parent folder')}</button>
        <button type="button" className={button} onClick={cancel}>{t('Cancel')}</button>
      </>}
      itemsClassName="max-h-64 overflow-y-auto" itemClassName={`vhs-audio-file ${button} block w-full text-left break-all`}
      items={listing.files.map(file => ({ key: file, label: file, disabled: blocked || busy, onPick: () => {
        if (file.endsWith('/')) void browse(listing.folder + file);
        else if (!blocked && node.itemKey && path?.widgetIndex != null) { update(node.itemKey, path.widgetIndex, listing.folder + file, 'audio_file'); cancel(); }
      } }))} />}
    {filename && !filename.endsWith('/') && !path?.connected && <audio className="w-full" aria-label={t('Audio preview')} controls preload="none" src={`/vhs/viewaudio?${params}`} />}
  </section>;
}
