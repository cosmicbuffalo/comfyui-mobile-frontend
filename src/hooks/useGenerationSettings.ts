import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { accountLocalStorage } from '@/utils/accountLocalStorage';

export type PreviewMethod = 'none' | 'latent2rgb' | 'taesd';
interface GenerationSettingsState {
  infiniteModeEnabled: boolean;
  setInfiniteModeEnabled: (value: boolean) => void;
  previewMethod: PreviewMethod;
  setPreviewMethod: (method: PreviewMethod) => void;
  followIntoSubgraphs: boolean;
  setFollowIntoSubgraphs: (value: boolean) => void;
  // When on (default), image previews/thumbnails load a fast on-the-fly WebP
  // re-encode instead of the full PNG. Opt out to always load original files.
  webpPreviewEnabled: boolean;
  setWebpPreviewEnabled: (value: boolean) => void;
  hideBottomBarWhenViewerIdle: boolean;
  setHideBottomBarWhenViewerIdle: (value: boolean) => void;
  autoRestoreLostQueueJobs: boolean;
  setAutoRestoreLostQueueJobs: (value: boolean) => void;
  obfuscateSharedInputPaths: boolean;
  setObfuscateSharedInputPaths: (value: boolean) => void;
  // When on (default), executing a workflow embeds a hidden markdown note
  // crediting this frontend into the workflow saved with the outputs. Purely
  // cosmetic provenance, never shown in the mobile UI — opt out to never add it.
  marketingNoteEnabled: boolean;
  setMarketingNoteEnabled: (value: boolean) => void;
  // Device-local preset. Other preferences remain stored so switching back
  // restores them; expensive features use their effective setting at runtime.
  lowResourceMode: boolean;
  setLowResourceMode: (value: boolean) => void;
  // When on (default), jumps to a node, connection, bookmark or queue card
  // animate there. Off, they land instantly. Low resource mode forces instant
  // without touching this, so turning it off brings the user's choice back.
  smoothScrolling: boolean;
  setSmoothScrolling: (value: boolean) => void;
  // On by default: favorited and rejected media get a green or red frame.
  // Off drops the frame only; the mark, its badge and filters stay.
  favoriteRejectFrames: boolean;
  setFavoriteRejectFrames: (value: boolean) => void;
}

export const useGenerationSettingsStore = create<GenerationSettingsState>()(
  persist(
    (set) => ({
      infiniteModeEnabled: false,
      setInfiniteModeEnabled: (value) => set({ infiniteModeEnabled: value }),
      previewMethod: 'none',
      setPreviewMethod: (method) => set({ previewMethod: method }),
      followIntoSubgraphs: true,
      setFollowIntoSubgraphs: (value) => set({ followIntoSubgraphs: value }),
      webpPreviewEnabled: true,
      setWebpPreviewEnabled: (value) => set({ webpPreviewEnabled: value }),
      hideBottomBarWhenViewerIdle: false,
      setHideBottomBarWhenViewerIdle: (value) => set({ hideBottomBarWhenViewerIdle: value }),
      autoRestoreLostQueueJobs: false,
      setAutoRestoreLostQueueJobs: (value) => set({ autoRestoreLostQueueJobs: value }),
      obfuscateSharedInputPaths: false,
      setObfuscateSharedInputPaths: (value) => set({ obfuscateSharedInputPaths: value }),
      marketingNoteEnabled: true,
      setMarketingNoteEnabled: (value) => set({ marketingNoteEnabled: value }),
      lowResourceMode: false,
      setLowResourceMode: (value) => set({ lowResourceMode: value }),
      smoothScrolling: true,
      setSmoothScrolling: (value) => set({ smoothScrolling: value }),
      favoriteRejectFrames: true,
      setFavoriteRejectFrames: (value) => set({ favoriteRejectFrames: value }),
    }),
    {
      name: 'generation-settings-storage',
      storage: createJSONStorage(accountLocalStorage),
      version: 1,
      migrate: (persisted) => {
        const stored = persisted && typeof persisted === 'object' ? persisted : {};
        const { blurEffectsEnabled, ...preferences } = stored as Partial<GenerationSettingsState> & { blurEffectsEnabled?: boolean };
        return { ...preferences, lowResourceMode: typeof preferences.lowResourceMode === 'boolean' ? preferences.lowResourceMode : blurEffectsEnabled === false };
      },
    }
  )
);

/** Whether jump scrolls animate: the user's choice, unless low resource mode
 *  is on. The one place that decision is made. */
export function isSmoothScrollEnabled(
  state: Pick<GenerationSettingsState, 'smoothScrolling' | 'lowResourceMode'> =
    useGenerationSettingsStore.getState(),
): boolean {
  return state.smoothScrolling && !state.lowResourceMode;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** The `behavior` for a programmatic jump scroll (`scrollTo`/`scrollIntoView`):
 *  instant when the preference is off, low resource mode is on, or the system
 *  asks for reduced motion. */
export function jumpScrollBehavior(): ScrollBehavior {
  return isSmoothScrollEnabled() && !prefersReducedMotion() ? 'smooth' : 'auto';
}

/** The latent preview method a prompt runs with: low resource mode forces 'none' without touching the saved choice. */
export function effectivePreviewMethod(): PreviewMethod {
  const { lowResourceMode, previewMethod } = useGenerationSettingsStore.getState();
  return lowResourceMode ? 'none' : previewMethod;
}

/**
 * extra_data.preview_method for a queued prompt. Stock's api.queuePrompt sends
 * the setting whenever it is not 'default', so 'none' goes too and turns the
 * server's previews off for that prompt; the app has no 'default' choice.
 * Servers before ComfyUI v0.5.0 never read the field.
 */
export function previewMethodExtraData(): { preview_method: PreviewMethod } {
  return { preview_method: effectivePreviewMethod() };
}
