import { useEffect, useState, type FormEvent } from 'react';
import { useAuthStore } from '@/hooks/useAuth';
import { installAuthInterceptor } from '@/utils/authInterceptor';
import { watchAccountChanges } from '@/utils/accountState';
import { useI18n } from '@/i18n';
import {
  menuInputClassName,
  menuPrimaryButtonClassName,
  menuSurfaceClassName,
} from './AppMenu/menuStyles';

/**
 * Wraps the app and, when the optional auth node is enabled, stands between the
 * user and the UI until they have a session.
 *
 * On a server without the auth node this renders `children` and nothing else
 * ever happens — the probe resolves to 'disabled' and no login UI is mounted.
 */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const status = useAuthStore((s) => s.status);
  const configIndeterminate = useAuthStore((s) => s.configIndeterminate);
  const probe = useAuthStore((s) => s.probe);

  useEffect(() => {
    installAuthInterceptor();
    void probe();
  }, [probe]);

  // Another tab signing in as someone else leaves this tab's stores holding the
  // previous account's state; the reload rebuilds them from the new account's.
  useEffect(() => watchAccountChanges(() => window.location.reload()), []);

  // Don't paint the app before we know whether it's gated: rendering it and
  // then yanking it away behind a login form is worse than a brief splash, and
  // the mounted app would fire a burst of requests that all 401.
  if (status === 'unknown' || configIndeterminate) {
    return <BootSplash retry={configIndeterminate ? probe : undefined} />;
  }
  if (status === 'signed-out') return <LoginScreen />;
  // A session exists but the server refuses everything else, so painting the
  // app here would show a UI whose every request 403s.
  if (status === 'must-change-password') return <ForcedPasswordChangeScreen />;
  return <>{children}</>;
}

/**
 * The escape hatch every interstitial needs on a shared device: whoever is
 * looking at this screen may not be the account it belongs to, and the only
 * honest way out is to end the (half-)session and start over.
 */
function BackToSignIn({ label }: { label: string }) {
  const signOut = useAuthStore((s) => s.signOut);
  return (
    <button
      type="button"
      onClick={() => void signOut()}
      className="block w-full text-center text-sm text-slate-400 underline underline-offset-2 hover:text-slate-200"
    >
      {label}
    </button>
  );
}

function BootSplash({ retry }: { retry?: () => Promise<void> }) {
  const { t } = useI18n();
  return (
    <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center gap-4">
      <span className="inline-block w-6 h-6 rounded-full border-2 border-cyan-300 border-t-transparent animate-spin" />
      {retry && (
        <button type="button" className={menuPrimaryButtonClassName} onClick={() => void retry()}>
          {t('Retry')}
        </button>
      )}
    </div>
  );
}

/**
 * Shown when the account is on a temporary password.
 *
 * The server enforces this — an account with the flag set can reach `/auth/me`
 * and `/auth/change-password` and nothing else — so the only other place the
 * escape link can honestly lead is back to the sign-in form. It exists because
 * on a shared device the person looking at this screen may not be the account's
 * owner at all.
 */
function ForcedPasswordChangeScreen() {
  const { t } = useI18n();
  const changePassword = useAuthStore((s) => s.changePassword);
  const busy = useAuthStore((s) => s.busy);
  const error = useAuthStore((s) => s.error);
  const username = useAuthStore((s) => s.user?.username);
  // Straight from the sign-in form, the password just typed is the current
  // one, so asking for it again would read as a second sign-in.
  const passwordHeld = useAuthStore((s) => s.temporaryPasswordHeld);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    if (newPassword.length < 8) {
      setLocalError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setLocalError('New passwords do not match.');
      return;
    }
    void changePassword(currentPassword, newPassword);
  };

  const complaint = localError ?? error;

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center px-4">
      <form
        onSubmit={onSubmit}
        className={`w-full max-w-sm ${menuSurfaceClassName} p-6 space-y-4`}
      >
        <div>
          <h1 className="text-lg font-semibold text-slate-100">{t('Choose a password')}</h1>
          <p className="text-sm text-slate-400 mt-1">
            {username
              ? t('{username} is using a temporary password. Pick a new one to continue.', { username })
              : t('This account is using a temporary password. Pick a new one to continue.')}
          </p>
        </div>

        {!passwordHeld && (
          <label className="block space-y-1">
            <span className="text-sm text-slate-300">{t('Temporary password')}</span>
            <input
              className={`w-full rounded-lg px-3 py-2 ${menuInputClassName}`}
              type={showPassword ? 'text' : 'password'}
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              autoComplete="current-password"
              name="current-password"
            />
          </label>
        )}

        <label className="block space-y-1">
          <span className="text-sm text-slate-300">{t('New password')}</span>
          <span className="relative block">
            <input
              className={`w-full rounded-lg px-3 py-2 pr-16 ${menuInputClassName}`}
              type={showPassword ? 'text' : 'password'}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="new-password"
              name="new-password"
            />
            <button
              type="button"
              onClick={() => setShowPassword((shown) => !shown)}
              aria-label={showPassword ? t('Hide password') : t('Show password')}
              className="absolute right-1 top-1/2 -translate-y-1/2 px-2 py-1.5 text-sm text-slate-400 hover:text-slate-200"
            >
              {showPassword ? t('Hide') : t('Show')}
            </button>
          </span>
        </label>

        <label className="block space-y-1">
          <span className="text-sm text-slate-300">{t('Confirm new password')}</span>
          <input
            className={`w-full rounded-lg px-3 py-2 ${menuInputClassName}`}
            type={showPassword ? 'text' : 'password'}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            autoComplete="new-password"
            name="confirm-password"
          />
        </label>

        {complaint && (
          <div role="alert" className="text-sm text-amber-400">
            {t(complaint)}
          </div>
        )}

        <button
          type="submit"
          disabled={busy || (!passwordHeld && !currentPassword) || !newPassword || !confirmPassword}
          className={`w-full ${menuPrimaryButtonClassName}`}
        >
          {busy ? t('Saving…') : t('Set password')}
        </button>

        <BackToSignIn label={t('Back to sign in')} />
      </form>
    </div>
  );
}

function LoginScreen() {
  const { t } = useI18n();
  const signIn = useAuthStore((s) => s.signIn);
  const busy = useAuthStore((s) => s.busy);
  const error = useAuthStore((s) => s.error);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // Typing a password on a phone keyboard is error-prone, and the failure is
  // indistinguishable from a wrong password — so let people look at it.
  const [showPassword, setShowPassword] = useState(false);
  // Defaulted on: this is overwhelmingly used as a phone PWA, and a 12-hour
  // session means retyping a password on a phone keyboard most mornings.
  const [rememberMe, setRememberMe] = useState(true);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    void signIn(username.trim(), password, rememberMe);
  };

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center px-4">
      <form
        onSubmit={onSubmit}
        className={`w-full max-w-sm ${menuSurfaceClassName} p-6 space-y-4`}
      >
        <div>
          <h1 className="text-lg font-semibold text-slate-100">{t('Sign in')}</h1>
          <p className="text-sm text-slate-400 mt-1">
            {t('This ComfyUI server requires an account.')}
          </p>
        </div>

        <label className="block space-y-1">
          <span className="text-sm text-slate-300">{t('Username')}</span>
          <input
            className={`w-full rounded-lg px-3 py-2 ${menuInputClassName}`}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            name="username"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-sm text-slate-300">{t('Password')}</span>
          <span className="relative block">
            <input
              className={`w-full rounded-lg px-3 py-2 pr-16 ${menuInputClassName}`}
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              name="password"
            />
            <button
              type="button"
              onClick={() => setShowPassword((shown) => !shown)}
              aria-label={showPassword ? t('Hide password') : t('Show password')}
              className="absolute right-1 top-1/2 -translate-y-1/2 px-2 py-1.5 text-sm text-slate-400 hover:text-slate-200"
            >
              {showPassword ? t('Hide') : t('Show')}
            </button>
          </span>
        </label>

        <label className="flex items-center gap-2 text-sm text-slate-300">
          <input
            type="checkbox"
            checked={rememberMe}
            onChange={(e) => setRememberMe(e.target.checked)}
            className="accent-cyan-500"
          />
          {t('Stay signed in on this device')}
        </label>

        {error && (
          <div role="alert" className="text-sm text-amber-400">
            {t(error)}
          </div>
        )}

        <button
          type="submit"
          disabled={busy || !username.trim() || !password}
          className={`w-full ${menuPrimaryButtonClassName}`}
        >
          {busy ? t('Signing in…') : t('Sign in')}
        </button>
      </form>
    </div>
  );
}
