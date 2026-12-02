/**
 * The app's own per-account files, `mobile/<name>` in the caller's user-data
 * tree. Writes go to the stock `/api/userdata` route as before; reads go
 * through `/mobile/api/userdata/own`, which serves the same file but answers
 * one not saved yet with a 204 instead of stock's 404.
 */
export type OwnUserDataPath =
  | 'mobile/account_prefs.json'
  | 'mobile/recent_workflows.json'
  | 'mobile/workflow_favorites.json'
  | 'mobile/workflow_lineages.json';

export function ownUserDataReadUrl(path: OwnUserDataPath): string {
  const name = path.slice('mobile/'.length);
  return `/mobile/api/userdata/own?name=${encodeURIComponent(name)}`;
}

/** Whether a read answered "not saved yet": 204 here, 404 from stock. */
export function isUnsavedUserData(response: Response): boolean {
  return response.status === 204 || response.status === 404;
}
