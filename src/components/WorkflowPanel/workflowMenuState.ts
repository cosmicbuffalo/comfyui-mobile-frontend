/** The saved file a session's Rename / Reveal / Copy path act on, if any. */
export function savedWorkflowPath(
  filename: string | null,
  filenameIsPlaceholder: boolean,
  sourceType: string | undefined,
): string | null {
  return filename && !filenameIsPlaceholder && sourceType === 'user' ? filename : null;
}

/**
 * The name Save as starts from. Stock's prompt starts from the workflow's own
 * name (promptSave's defaultValue: workflow.filename), a file dropped in losing
 * its extension (app.handleFile). A saved file keeps its path; a name the app
 * made up (pasted, a history run's id) starts empty.
 */
export function saveAsInitialName(
  filename: string | null,
  filenameIsPlaceholder: boolean,
  sourceType: string | undefined,
): string {
  const saved = savedWorkflowPath(filename, filenameIsPlaceholder, sourceType);
  if (saved) return saved;
  if (!filename || filenameIsPlaceholder || sourceType === 'history') return '';
  const basename = filename.slice(filename.lastIndexOf('/') + 1);
  const stem = sourceType === 'file' ? basename.replace(/\.\w+$/, '') : basename.replace(/\.json$/i, '');
  return sanitizeWorkflowFileName(stem);
}

/**
 * A name that is a legal file name on every platform the workflows folder may
 * live on. Most core template titles hold a ":" ("Flux: Text to Image"), which
 * Windows refuses, as it does <>"/\|?*, control characters and a trailing dot
 * or space.
 */
export function sanitizeWorkflowFileName(name: string): string {
  return name
    // eslint-disable-next-line no-control-regex
    .replace(/\s*[<>:"/\\|?*\u0000-\u001f]+\s*/g, (match: string, offset: number, whole: string) =>
      offset === 0 || offset + match.length === whole.length ? '' : ' - ')
    .replace(/(?: - )+/g, ' - ')
    .replace(/[. ]+$/, '')
    .trim();
}

