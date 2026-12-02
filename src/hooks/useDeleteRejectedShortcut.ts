import { useEffect } from 'react';
import { isEditingTarget } from '@/hooks/useHoverActionShortcuts';

interface DeleteRejectedShortcutOptions {
  /**
   * False switches the shortcut off entirely — pass the same condition that
   * decides whether the menu offers the action, so the keys can never reach for
   * something the UI is not showing.
   */
  enabled: boolean;
  /** Opens the same confirmation the menu entries do. Never deletes directly. */
  onTrigger: () => void;
}

/**
 * Command/Ctrl + Delete for "Delete rejected". DeleteRejectedHost mounts it
 * once at the app root, so it answers on every panel and drawer alike, and
 * always reaches the same delete of every rejected file. Listens in the bubble
 * phase so a surface with its own claim on the chord (the desktop Queue
 * board's multi-picked jobs) can take it first and call preventDefault.
 *
 * Not the Finder chord it started as: Shift+Command+Delete never reaches the
 * page, because Chrome claims it for Clear Browsing Data before any listener
 * sees it. Shift is accepted but no longer required, so a browser that does
 * pass the full chord through still works.
 *
 * Always routed through the shared confirmation dialog rather than
 * deleting outright — all the more so now that it is one modifier — and never
 * armed while a text field has focus, where Command+Delete means delete to the
 * start of the line.
 *
 * Deliberately still armed under the full-screen viewer, which is where a user
 * culling rejects actually is. That puts a requirement on the caller: the
 * confirmation it opens MUST paint above the viewer (see `useAnyMediaViewerOpen`
 * and the `zIndex` DeleteRejectedHost passes). A dialog left at the default layer
 * mounts below the viewer's overlay — invisible, unclickable, and with focus
 * already on its Delete button, which is one blind keypress from a destructive
 * action.
 *
 * Both delete keys count. On a Mac keyboard the key labelled Delete reports
 * `Backspace`; `Delete` is the forward-delete a full-size keyboard has, and
 * anyone pressing it means the same thing.
 */
export function useDeleteRejectedShortcut({
  enabled,
  onTrigger,
}: DeleteRejectedShortcutOptions) {
  useEffect(() => {
    if (!enabled) return;

    const handleKey = (event: KeyboardEvent) => {
      const isDeleteKey = event.key === 'Backspace' || event.key === 'Delete';
      if (
        !isDeleteKey
        || !(event.metaKey || event.ctrlKey)
        || event.altKey
        || event.repeat
        || event.defaultPrevented
        || isEditingTarget(event.target)
      ) {
        return;
      }
      // A confirmation is already up (this one, or any other): let the user
      // answer it rather than stacking a second copy on top of it.
      if (document.querySelector('[data-dialog-root="true"], [role="dialog"]:not([aria-modal="false"])')) return;

      event.preventDefault();
      onTrigger();
    };

    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [enabled, onTrigger]);
}
