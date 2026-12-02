import { useCallback, useEffect, useRef, useState } from 'react';
import { isAnyMediaViewerOpen } from '@/hooks/useAnyMediaViewerOpen';

interface HoverActionShortcutsOptions {
  /**
   * False switches the keys off entirely — pass the same condition that decides
   * whether the tile draws the favorite/reject buttons, so a keystroke can
   * never reach for an action the UI isn't offering.
   */
  enabled: boolean;
  /** Same handler the heart button runs. */
  onFavorite: () => void;
  /** Same handler the X button runs (contextual: unfavorite, else reject). */
  onReject: () => void;
}

/** True while the keystroke would be text editing rather than a command. */
export function isEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * `f` and `x` for the media tile the pointer is over, matching the fullscreen
 * viewer's shortcuts for the same two actions. The hovered tile is the one the
 * hover buttons are already drawn on, so the keys act on exactly what the user
 * is looking at.
 *
 * Listener is bound only while hovering, so the browser routes the keystroke to
 * one tile at a time without any card-to-card coordination.
 *
 * The viewer keeps ownership of the keys whenever it's up: it usually opened
 * from a tap on this very tile, which leaves the pointer — and therefore the
 * hover — parked underneath the fullscreen overlay, where a mouseleave never
 * comes. Without that check both handlers would fire and cancel each other out.
 */
export function useHoverActionShortcuts({
  enabled,
  onFavorite,
  onReject,
}: HoverActionShortcutsOptions) {
  const [hovered, setHovered] = useState(false);
  // Held in a ref so a re-rendered parent handing down fresh closures doesn't
  // tear the listener down and rebind it on every render. Updated in an
  // effect: the listener only reads it at event time, well after render.
  const handlersRef = useRef({ onFavorite, onReject });
  useEffect(() => {
    handlersRef.current = { onFavorite, onReject };
  });

  useEffect(() => {
    if (!enabled || !hovered) return;

    const handleKey = (event: KeyboardEvent) => {
      if (
        event.metaKey
        || event.ctrlKey
        || event.altKey
        || event.repeat
        || event.defaultPrevented
        || isEditingTarget(event.target)
      ) {
        return;
      }
      if (isAnyMediaViewerOpen()) return;
      if (document.querySelector('[data-dialog-root="true"], [role="dialog"]')) return;

      const key = event.key.toLowerCase();
      if (key === 'f') {
        event.preventDefault();
        handlersRef.current.onFavorite();
      } else if (key === 'x') {
        event.preventDefault();
        handlersRef.current.onReject();
      }
    };

    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [enabled, hovered]);

  const onMouseEnter = useCallback(() => setHovered(true), []);
  const onMouseLeave = useCallback(() => setHovered(false), []);

  return { hovered, hoverProps: { onMouseEnter, onMouseLeave } };
}
