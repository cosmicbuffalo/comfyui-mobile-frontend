import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthUser } from '@/api/client/auth';
import { useAuthStore } from '@/hooks/useAuth';
import {
  hiddenControlsEnabled,
  isHiddenControlsEnabled,
  useHiddenControlsEnabled,
} from '@/hooks/useHiddenControls';

// Hidden-content controls exist for everyone except public-role holders, who
// have no hidden state of their own: the server denies their mutations and
// withholds hidden files, workflows, and models regardless of what the UI
// offers. Gating here only removes dead controls; enforcement is server-side.

function signIn(overrides: Partial<AuthUser> = {}) {
  const roles = overrides.roles ?? [];
  useAuthStore.setState({
    status: 'signed-in',
    user: {
      id: 'me', username: 'alice', role: 'user', roles,
      groups: [],
      permissions: { admin: roles.includes('admin'), install_nodes: false, manage_hidden: !roles.includes('public') },
      ...overrides,
    } as AuthUser,
  });
}

/** Render the hook once and read its value (zustand needs a render). */
function probe(): boolean {
  const container = document.createElement('div');
  const root = createRoot(container);
  const Probe = () =>
    createElement('span', null, `${useHiddenControlsEnabled()}`);
  act(() => root.render(createElement(Probe)));
  const value = container.textContent === 'true';
  act(() => root.unmount());
  return value;
}

afterEach(() => {
  useAuthStore.setState({ status: 'unknown', user: null });
});

describe('hidden controls predicate', () => {
  it('a public-role holder gets no hidden controls', () => {
    signIn({ roles: ['public'] });
    expect(probe()).toBe(false);
    expect(isHiddenControlsEnabled()).toBe(false);
    expect(hiddenControlsEnabled(useAuthStore.getState().user)).toBe(false);
  });

  it('a public role wins over other roles, including admin', () => {
    signIn({ roles: ['admin', 'public'] });
    expect(probe()).toBe(false);
    expect(isHiddenControlsEnabled()).toBe(false);
  });

  it('ordinary, admin, and signed-out viewers keep the controls', () => {
    signIn();
    expect(probe()).toBe(true);
    signIn({ roles: ['admin'] });
    expect(probe()).toBe(true);
    expect(isHiddenControlsEnabled()).toBe(true);
    useAuthStore.setState({ status: 'signed-out', user: null });
    expect(probe()).toBe(true);
    expect(isHiddenControlsEnabled()).toBe(true);
  });

  it('follows permissions.manage_hidden and ignores roles when it is present', () => {
    signIn({ roles: ['member'], permissions: { admin: false, install_nodes: false, manage_hidden: false } });
    expect(probe()).toBe(false);
    signIn({ roles: ['public'], permissions: { admin: false, install_nodes: false, manage_hidden: true } });
    expect(probe()).toBe(true);
  });

  it('a user record without permissions keeps the controls', () => {
    signIn({ roles: undefined, permissions: undefined });
    expect(probe()).toBe(true);
    expect(hiddenControlsEnabled(null)).toBe(true);
  });
});
