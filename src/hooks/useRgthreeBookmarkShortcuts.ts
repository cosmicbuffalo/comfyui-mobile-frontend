import { useEffect } from 'react';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { keyboardOwnedByOverlay } from '@/utils/keyboardOverlay';
import { collectRgthreeBookmarks, HeldKeys } from '@/utils/rgthreeBookmarks';

/** Pressing an rgthree Bookmark node's shortcut key goes to that node. */
export function useRgthreeBookmarkShortcuts(visible: boolean) {
  useEffect(() => {
    if (!visible) return;
    const held = new HeldKeys();

    const handleKey = (event: KeyboardEvent) => {
      if (!held.handle(event)) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input,textarea,[contenteditable="true"]')) return;
      if (keyboardOwnedByOverlay()) return;
      const { workflow, jumpToWorkflowItem } = useWorkflowStore.getState();
      // Bookmarks sharing a key all answer in the pack; the view ends on the last.
      const bookmark = collectRgthreeBookmarks(workflow).filter(({ shortcut }) => held.onlyHeld(shortcut)).pop();
      if (!bookmark) return;
      event.preventDefault();
      event.stopPropagation();
      jumpToWorkflowItem({ kind: 'node', itemKey: bookmark.itemKey });
    };
    const clear = () => held.clear();

    window.addEventListener('keydown', handleKey);
    window.addEventListener('keyup', handleKey);
    window.addEventListener('blur', clear);
    document.addEventListener('visibilitychange', clear);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.removeEventListener('keyup', handleKey);
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', clear);
    };
  }, [visible]);
}
