import { useEffect, useRef } from 'react';
import { shouldDismissOnScroll } from '@/utils/scrollInterrupt';

// Every open queue menu's dismisser, so code that moves the list on the
// user's behalf — the keyboard nav's card jump scrolls programmatically and
// therefore never trips scroll-to-dismiss — can close menus explicitly
// instead of leaving them floating over content it just moved.
const openMenuDismissers = new Set<() => void>();

export function useQueueMenuDismiss(
  open: boolean,
  onDismiss: () => void,
  menuId: string
) {
  const openedAtRef = useRef(0);
  useEffect(() => {
    if (open) openedAtRef.current = Date.now();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // Momentum from the fling that preceded the tap keeps firing `scroll` long
    // after the finger has gone, and closed this menu before it could be read.
    // Only a gesture made after the menu opened counts as scroll-to-dismiss.
    // Queue updates and inline callbacks must not reset the opening time.
    const openedAt = openedAtRef.current;
    const handleScroll = () => {
      if (!shouldDismissOnScroll(openedAt)) return;
      onDismiss();
    };
    const handleClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      const menuEl = document.getElementById(menuId);
      if (menuEl && target && menuEl.contains(target)) return;
      onDismiss();
    };
    openMenuDismissers.add(onDismiss);
    document.addEventListener('scroll', handleScroll, true);
    document.addEventListener('mousedown', handleClick);
    return () => {
      openMenuDismissers.delete(onDismiss);
      document.removeEventListener('scroll', handleScroll, true);
      document.removeEventListener('mousedown', handleClick);
    };
  }, [open, onDismiss, menuId]);
}
