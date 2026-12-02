import { useAuthStore } from './useAuth';
import type { AuthUser } from '@/api/client/auth';

/**
 * Whether hidden-content controls apply to this viewer: the Hide/Unhide
 * actions, the Show Hidden toggles, and the preference controls behind them.
 *
 * A `public`-role holder has no hidden state of their own to manage — and the
 * server denies their hidden-state mutations and withholds hidden files,
 * workflows, and models anyway. Hiding the controls is the UI half; the
 * server is the enforcement half.
 *
 * Everyone else keeps the controls, including signed-out and standalone
 * viewers: with no auth node (or an older one that sends no roles) the app
 * behaves as the single-user server it always was.
 */

export function hiddenControlsEnabled(user: AuthUser | null): boolean {
  return user?.permissions?.manage_hidden !== false;
}

export function useHiddenControlsEnabled(): boolean {
  const user = useAuthStore((s) => s.user);
  return hiddenControlsEnabled(user);
}

/** Non-hook variant for imperative code. */
export function isHiddenControlsEnabled(): boolean {
  return hiddenControlsEnabled(useAuthStore.getState().user);
}

