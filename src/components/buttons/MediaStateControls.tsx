import { FavoriteButton } from './FavoriteButton';
import { RejectButton } from './RejectButton';

interface MediaStateControlsProps {
  favorited: boolean;
  rejected: boolean;
  /** Enters the favorited state; clearing it is the reject affordance's job. */
  onToggleFavorite: () => void;
  /** Unfavorites a favorited item, otherwise toggles rejected. */
  onToggleReject: () => void;
}

// Always on for touch; hover-revealed from `lg` up.
//
// These were hover-only, and a phone never hovers — so on the layout where the
// queue is mostly read, favourite and reject were unreachable from the card and
// the only route to them was opening the viewer. Only the bare state indicator
// ever showed, which made the actions look absent rather than hidden. The
// breakpoint split is the one the outputs grid already uses for the same
// decision (see FileCard).
const HOVER_REVEAL_CLASS =
  'opacity-100 pointer-events-auto lg:opacity-0 lg:pointer-events-none '
  + 'lg:group-hover:opacity-100 lg:group-hover:pointer-events-auto';
// The persistent bare corner mark is the desktop non-hover state, and sits
// exactly where the favourite button now permanently is. On touch the button
// draws that state itself, so the mark would only double it.
const STATE_INDICATOR_CLASS = 'hidden lg:block';

/**
 * The favorite/reject affordances that ride in the bottom-right corner of a
 * piece of media — the queue card's outputs and the workflow panel's batch
 * output tiles. The parent must be `relative group`.
 *
 * One component rather than a copy per surface: the pair's contextual
 * behaviour, breakpoint rules and corner positions all have to agree, or the
 * same output ends up with different affordances depending on where it is
 * being looked at.
 */
export function MediaStateControls({
  favorited,
  rejected,
  onToggleFavorite,
  onToggleReject,
}: MediaStateControlsProps) {
  return (
    <>
      {/* Reject (left). */}
      <div
        className={`rejected-badge-container absolute bottom-2 right-12 z-20 transition-opacity ${HOVER_REVEAL_CLASS}`}
      >
        <RejectButton onClick={onToggleReject} isRejected={rejected} isFavorited={favorited} />
      </div>
      {/* Favorite (right). */}
      <div
        className={`favorite-badge-container absolute bottom-2 right-2 z-20 transition-opacity ${HOVER_REVEAL_CLASS}`}
      >
        <FavoriteButton onClick={onToggleFavorite} isFavorited={favorited} />
      </div>
      {favorited && (
        <div className={`favorite-state-indicator pointer-events-none absolute bottom-2 right-2 z-10 transition-opacity group-hover:opacity-0 ${STATE_INDICATOR_CLASS}`}>
          <FavoriteButton onClick={onToggleFavorite} isFavorited bare />
        </div>
      )}
      {rejected && (
        <div className={`rejected-state-indicator pointer-events-none absolute bottom-2 right-2 z-10 transition-opacity group-hover:opacity-0 ${STATE_INDICATOR_CLASS}`}>
          <RejectButton onClick={onToggleReject} isRejected isFavorited={false} bare />
        </div>
      )}
    </>
  );
}
