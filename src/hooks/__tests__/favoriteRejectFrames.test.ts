import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  useGenerationSettingsStore,
} from '../useGenerationSettings';

describe('favorite and reject frames preference', () => {
  beforeEach(() => useGenerationSettingsStore.setState(useGenerationSettingsStore.getInitialState()));
  afterEach(() => {
    useGenerationSettingsStore.setState(useGenerationSettingsStore.getInitialState());
    localStorage.removeItem('generation-settings-storage');
  });

  it('is on by default, including for settings saved before it existed', async () => {
    expect(useGenerationSettingsStore.getState().favoriteRejectFrames).toBe(true);
    localStorage.setItem('generation-settings-storage', JSON.stringify({ version: 1,
      state: { lowResourceMode: false } }));
    await useGenerationSettingsStore.persist.rehydrate();
    expect(useGenerationSettingsStore.getState().favoriteRejectFrames).toBe(true);
  });

  it('persists a turned-off choice with the other display preferences', async () => {
    useGenerationSettingsStore.getState().setFavoriteRejectFrames(false);
    const stored = localStorage.getItem('generation-settings-storage') ?? '{}';
    expect(JSON.parse(stored).state.favoriteRejectFrames).toBe(false);

    useGenerationSettingsStore.setState({ favoriteRejectFrames: true });
    localStorage.setItem('generation-settings-storage', stored);
    await useGenerationSettingsStore.persist.rehydrate();
    expect(useGenerationSettingsStore.getState().favoriteRejectFrames).toBe(false);
  });
});
