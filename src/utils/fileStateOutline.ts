import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';

/**
 * Shared visual language for the favorite/reject marks that ride on a piece of
 * media (outputs grid + list, the input picker's grid, queue card outputs, and
 * the full-screen viewer).
 *
 * Selection owns the bright cyan ring and always wins: a selected item shows
 * cyan even when it is favorited or rejected. Favorite and reject get their own
 * rings in a deliberately duller green/red so they read as state rather than as
 * a second selection. Favorite outranks reject when an item somehow carries
 * both — the toggles keep the two mutually exclusive, but stored state can
 * disagree.
 */
export type FileStateOutline = 'favorite' | 'rejected';

export function getFileStateOutline(
  isFavorited: boolean | undefined,
  isRejected: boolean | undefined,
): FileStateOutline | null {
  if (isFavorited) return 'favorite';
  if (isRejected) return 'rejected';
  return null;
}

/** The frame to draw: the state's outline, or null when the display
 *  preference turns frames off. The one read of that preference. */
export function useFileStateFrame(
  isFavorited: boolean | undefined,
  isRejected: boolean | undefined,
): FileStateOutline | null {
  const enabled = useGenerationSettingsStore((s) => s.favoriteRejectFrames);
  return enabled ? getFileStateOutline(isFavorited, isRejected) : null;
}

/** Semantic marker class, so tests and CSS can find the outline by meaning. */
export const FILE_STATE_OUTLINE_CLASS: Record<FileStateOutline, string> = {
  favorite: 'favorite-state-outline',
  rejected: 'rejected-state-outline',
};

export const FILE_STATE_FRAME_COLOR: Record<FileStateOutline, string> = {
  favorite: 'var(--color-green-600, oklch(62.7% 0.194 149.214))',
  rejected: 'var(--color-red-600, oklch(57.7% 0.245 27.325))',
};

/**
 * The frame mechanism itself, shared by the full-screen viewer and the queue
 * cards so the two cannot drift apart.
 *
 * The inner element's enormous box-shadow spread paints everything outside it,
 * and a clipping parent trims that back — so the frame's INNER edge is always
 * this rounded rect, while its OUTER edge takes the shape of whatever clips it.
 * A plain border or a ring would round both edges together and could not do
 * that. Callers own the clipping parent: its size, its layer, and whatever
 * corner rounding the surface around it calls for.
 */
export const STATE_FRAME_INNER_CLASS = 'absolute inset-[3px] rounded-lg';

export function stateFrameShadow(color: string): string {
  return `0 0 0 100vmax ${color}`;
}

/**
 * Rejected media is dimmed on top of its ring, so a rejected thumbnail recedes
 * in a grid of keepers. Applied to the media element itself, never to the tile,
 * so the ring around it keeps its full strength.
 */
export const REJECTED_MEDIA_CLASS = 'rejected-media opacity-60';
