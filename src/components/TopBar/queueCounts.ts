import { isHiddenQueueHistoryItem } from '@/components/QueuePanel/queueUtils';
import type { HistoryImageItem } from '@/utils/viewerImages';

interface RunCountInputs {
  showHidden: boolean;
  /** The loaded page of history — a window onto the server-side total. */
  history: readonly Pick<HistoryImageItem, 'hidden' | 'hiddenOutput' | 'outputs'>[];
  /** Server-side total across all of history; null when unavailable. */
  historyTotal: number | null;
  /** How many of `historyTotal` are runs of a hidden workflow; null when the
   *  server doesn't report it. */
  historyHiddenTotal: number | null;
  /** Files and folders marked hidden in Outputs. */
  hiddenOutputIds?: ReadonlySet<string>;
}

/**
 * The run count for the queue panel's subtitle: what the queue list actually
 * shows. With hidden files hidden, the list drops runs of a hidden workflow, so
 * counting them here would advertise generations that aren't on screen.
 *
 * The hidden tally has to be measured over the same population as the total.
 * `historyTotal` spans all of history while `history` is only the loaded page,
 * so the two cannot be mixed: subtracting the page's handful of hidden entries
 * from the server-wide total leaves nearly the whole total standing, which is
 * how an empty queue panel came to be captioned "114 runs".
 *
 * So it's the server's tally or nothing. Without one — an older server, or one
 * not yet restarted onto this version — fall back to counting the loaded page,
 * which is the population the list is drawn from anyway.
 *
 * The tally leaves out runs hidden only by an output, so those are taken off
 * for the loaded page, and the rest as their pages load.
 */
export function visibleRunCount({
  showHidden,
  history,
  historyTotal,
  historyHiddenTotal,
  hiddenOutputIds = new Set(),
}: RunCountInputs): number {
  if (showHidden) return historyTotal ?? history.length;
  if (historyTotal == null || historyHiddenTotal == null) {
    return history.filter((entry) => !isHiddenQueueHistoryItem(entry, hiddenOutputIds)).length;
  }
  const hiddenByOutput = history.filter(
    (entry) => !entry.hidden && isHiddenQueueHistoryItem(entry, hiddenOutputIds),
  ).length;
  return Math.max(0, historyTotal - historyHiddenTotal - hiddenByOutput);
}
