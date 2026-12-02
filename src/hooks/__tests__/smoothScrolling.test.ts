import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isSmoothScrollEnabled,
  jumpScrollBehavior,
  useGenerationSettingsStore,
} from '../useGenerationSettings';

describe('smooth scrolling preference', () => {
  beforeEach(() => useGenerationSettingsStore.setState(useGenerationSettingsStore.getInitialState()));
  afterEach(() => {
    useGenerationSettingsStore.setState(useGenerationSettingsStore.getInitialState());
    vi.unstubAllGlobals();
  });

  it('lands jumps instantly when the system asks for reduced motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }) as MediaQueryList);
    expect(jumpScrollBehavior()).toBe('auto');
    // The stored choice is untouched.
    expect(isSmoothScrollEnabled()).toBe(true);
  });

  it('is the only way the app asks for a smooth scroll', () => {
    const root = resolve(process.cwd(), 'src');
    const offenders = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__'))
      .filter((file) => /behavior:\s*['"]smooth['"]/.test(readFileSync(resolve(root, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('animates jumps by default', () => {
    expect(useGenerationSettingsStore.getState().smoothScrolling).toBe(true);
    expect(isSmoothScrollEnabled()).toBe(true);
    expect(jumpScrollBehavior()).toBe('smooth');
  });

  it('lands jumps instantly when switched off', () => {
    useGenerationSettingsStore.getState().setSmoothScrolling(false);
    expect(jumpScrollBehavior()).toBe('auto');
  });

  it('is forced off by low resource mode without losing the stored choice', () => {
    const store = useGenerationSettingsStore;
    store.getState().setLowResourceMode(true);
    expect(jumpScrollBehavior()).toBe('auto');
    expect(store.getState().smoothScrolling).toBe(true);

    store.getState().setLowResourceMode(false);
    expect(jumpScrollBehavior()).toBe('smooth');

    // An explicit "off" survives a round trip through low resource mode too.
    store.getState().setSmoothScrolling(false);
    store.getState().setLowResourceMode(true);
    store.getState().setLowResourceMode(false);
    expect(jumpScrollBehavior()).toBe('auto');
  });

  it('defaults to on for settings saved before the preference existed', async () => {
    localStorage.setItem('generation-settings-storage', JSON.stringify({ version: 1,
      state: { lowResourceMode: false, previewMethod: 'taesd' } }));
    await useGenerationSettingsStore.persist.rehydrate();
    expect(useGenerationSettingsStore.getState()).toMatchObject({
      smoothScrolling: true, previewMethod: 'taesd',
    });
    localStorage.removeItem('generation-settings-storage');
  });
});
