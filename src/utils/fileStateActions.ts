/**
 * The contextual favorite/reject pair, shared by every surface that offers both
 * on one piece of media.
 *
 * Favorited and rejected are mutually exclusive, so the two buttons are not
 * simple independent toggles: the heart only ever *enters* the favorited state,
 * and the `x` means "unfavorite" on a favorited item and "reject" on anything
 * else. Written once so a second surface cannot quietly implement a third
 * interpretation.
 */
export interface ContextualFileStateActions {
  onToggleFavorite: () => void;
  onToggleReject: () => void;
}

export function contextualFileStateActions({
  fileId,
  isFavorited,
  toggleFavorite,
  toggleRejected,
}: {
  fileId: string;
  isFavorited: boolean;
  toggleFavorite: (id: string) => void;
  toggleRejected: (id: string) => void;
}): ContextualFileStateActions {
  return {
    onToggleFavorite: () => {
      if (!isFavorited) toggleFavorite(fileId);
    },
    onToggleReject: () => {
      if (isFavorited) toggleFavorite(fileId);
      else toggleRejected(fileId);
    },
  };
}
