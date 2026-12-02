/** Space kept between the pill and the bookmarks bar beside it. */
const BOOKMARK_GAP_PX = 8;

/**
 * Side padding that keeps a full-width row clear of the bookmarks bar: when
 * the bar overlaps the row vertically, the row gives up the bar's side (plus a
 * gap) and its content centres in what is left. Zero on both sides otherwise.
 * Pure, so the geometry is testable without layout.
 */
export function bookmarkClearance(
  row: { left: number; right: number; top: number; bottom: number },
  bar: { left: number; right: number; top: number; bottom: number } | null,
): { left: number; right: number } {
  if (!bar) return { left: 0, right: 0 };
  const overlapsVertically = bar.top < row.bottom && bar.bottom > row.top;
  const overlapsHorizontally = bar.left < row.right && bar.right > row.left;
  if (!overlapsVertically || !overlapsHorizontally) return { left: 0, right: 0 };
  const barCentre = (bar.left + bar.right) / 2;
  const rowCentre = (row.left + row.right) / 2;
  return barCentre >= rowCentre
    ? { left: 0, right: Math.max(0, row.right - bar.left + BOOKMARK_GAP_PX) }
    : { left: Math.max(0, bar.right - row.left + BOOKMARK_GAP_PX), right: 0 };
}
