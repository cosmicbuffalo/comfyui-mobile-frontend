import { deleteFile, type AssetSource } from '@/api/client';
import {
  flushFileStateMutations,
  hasPendingFileStateMutation,
  rejectWriteFailedSince,
  rejectWriteFailureMark,
  useOutputsStore,
} from '@/hooks/useOutputs';
import { useHistoryStore } from '@/hooks/useHistory';
import { settleWithConcurrency } from './settleWithConcurrency';

export interface DeleteRejectedResult {
  attempted: number;
  deleted: number;
  failed: number;
}

/**
 * Delete every file currently marked "rejected", in every source (output,
 * input, temp): remove the files, reconcile history (so queue/outputs cards
 * drop them), and clear the marks that genuinely succeeded — a failed delete
 * stays marked so the list can't wedge. The one operation behind
 * DeleteRejectedHost's confirmation.
 */
export async function deleteRejectedOutputs(): Promise<DeleteRejectedResult> {
  // Let in-flight mark writes land first, then read the marks. A mark whose
  // write is still unresolved is not trusted for a permanent delete.
  // Only what the confirmation counted can be deleted: capture before waiting.
  const confirmed = new Set(useOutputsStore.getState().rejected);
  const failureMark = rejectWriteFailureMark();
  await flushFileStateMutations();
  // A reject write that failed meanwhile never reached the server, so a mark a
  // hydration restored from it is not what the user last chose.
  const ids = useOutputsStore.getState().rejected.filter(
    (id) => confirmed.has(id)
      && !hasPendingFileStateMutation(id)
      && !rejectWriteFailedSince(id, failureMark),
  );
  if (ids.length === 0) return { attempted: 0, deleted: 0, failed: 0 };

  // allSettled (not all): one un-deletable id must not abort the whole batch and
  // leave every rejected mark stuck. deleteFile treats "already gone" (404) as
  // success, so a rejected promise here is a genuine failure.
  // A few at a time, so a long reject list does not open every request at once.
  const results = await settleWithConcurrency(ids, 6, (id) => {
    // Rejected ids are `${type}/${path}` (output/input/temp). Delete each from
    // the source its type names.
    const slash = id.indexOf('/');
    const source = (slash >= 0 ? id.slice(0, slash) : 'output') as AssetSource;
    const path = slash >= 0 ? id.slice(slash + 1) : id;
    return deleteFile(path, source);
  });

  const failedIds = ids.filter((_, i) => results[i].status === 'rejected');
  const deletedIds = ids.filter((_, i) => results[i].status === 'fulfilled');
  // Reconcile history so no orphaned card lingers with a now-broken image. The
  // rejected ids are already in the `type/subfolder/filename` file-id format
  // removeOutputImages expects.
  await useHistoryStore.getState().removeOutputImages(deletedIds);

  // Remove only the marks whose files were actually deleted. The batch can
  // take seconds on a slow connection and the panels stay interactive behind
  // the dialog — a wholesale replace would silently unmark anything the user
  // rejected while the deletes were in flight.
  const deletedSet = new Set(deletedIds);
  useOutputsStore.setState((state) => ({
    rejected: state.rejected.filter((id) => !deletedSet.has(id)),
  }));
  // Take the deleted files out of the listing in place. The batch names every
  // id it removed, so the grid can be corrected without asking the server for
  // a folder the client can already describe — and both panels get it, not
  // just whichever one happened to refetch afterwards.
  useOutputsStore.getState().removeFilesLocally(deletedIds);
  if (failedIds.length > 0) {
    console.error(
      'Some rejected outputs could not be deleted:',
      results.filter((r) => r.status === 'rejected'),
    );
  }

  return { attempted: ids.length, deleted: deletedIds.length, failed: failedIds.length };
}
