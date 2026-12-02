import { createContext, useContext, useEffect, useState } from 'react';

// Width at/above which the app switches to its "desktop" form factor: roomier
// queue layout (items can fill the screen, outputs arranged in a row), no
// on-screen-keyboard scroll compensation on textarea focus, etc. Below this we
// assume a phone-like layout with a virtual keyboard.
export const DESKTOP_MIN_WIDTH = 1024;

const DESKTOP_QUERY = `(min-width: ${DESKTOP_MIN_WIDTH}px)`;

// Non-reactive check, for use inside event handlers / imperative code where a
// hook subscription isn't wanted. Defensive against environments without
// matchMedia (e.g. jsdom in tests).
export function isDesktopViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(DESKTOP_QUERY).matches;
}

/**
 * Marks a subtree that renders at phone width even on a desktop screen: the
 * Queue and Outputs drawers beside the Workflow panel. Inside it the desktop
 * flag reads false, so their cards take the narrow layout they get on a phone.
 */
const NarrowLayoutContext = createContext(false);

/**
 * The screen's form factor, ignoring any narrow subtree: for layout that
 * spans the whole screen (the desktop drawers themselves).
 */
export function useIsDesktopViewport(): boolean {
  const [isDesktop, setIsDesktop] = useState(isDesktopViewport);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => setIsDesktop(mql.matches);
    onChange();
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return isDesktop;
}

// Reactive desktop-form-factor flag that updates on viewport resize.
export function useIsDesktop(): boolean {
  const narrow = useContext(NarrowLayoutContext);
  const isDesktop = useIsDesktopViewport();
  return isDesktop && !narrow;
}
