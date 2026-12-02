/**
 * Path lists that roam between devices (workflow bookmarks, hidden marks) are
 * saved as an edit rather than as a whole: what changed between `base`, the
 * list last received from the server, and `wanted` is applied to whatever the
 * server holds now. A mark another device made since `base` is then kept
 * rather than overwritten.
 *
 * With no base (first sync, or a list from before syncing existed) nothing is
 * removed: an unknown baseline must never drop someone else's mark. Matches
 * `apply_edit` in mobile_workflow_hidden.py.
 */
export function applyPathListEdit(
  current: readonly string[],
  base: readonly string[] | null,
  wanted: readonly string[],
): string[] {
  if (base === null) {
    const result = [...current];
    for (const path of wanted) if (!result.includes(path)) result.push(path);
    return result;
  }
  const removed = new Set(base.filter((path) => !wanted.includes(path)));
  const added = wanted.filter((path) => !base.includes(path));
  const result = current.filter((path) => !removed.has(path));
  for (const path of added) if (!result.includes(path)) result.push(path);
  return result;
}

/**
 * The list was edited again (`sent` -> `now`) while `sent` was being saved and
 * the server answered `result`: carry those later edits onto `result`.
 */
export function rebasePathListEdits(
  sent: readonly string[],
  now: readonly string[],
  result: readonly string[],
): string[] {
  const removed = new Set(sent.filter((path) => !now.includes(path)));
  const added = now.filter((path) => !sent.includes(path));
  const rebased = result.filter((path) => !removed.has(path));
  for (const path of added) if (!rebased.includes(path)) rebased.push(path);
  return rebased;
}
