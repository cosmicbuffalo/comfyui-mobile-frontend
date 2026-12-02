import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { accountLocalStorage } from '@/utils/accountLocalStorage';
import {
  loadWorkflowFavoritesFromServer,
  saveWorkflowFavoritesToServer,
} from '@/api/client';
import { isPathAtOrUnder, remapRenamedPath } from '@/utils/pathPrefix';
import { applyPathListEdit, rebasePathListEdits } from '@/utils/pathListEdit';
import {
  accountSyncAllowed,
  createOwnedPersist,
  registerHydratedAccountSync,
} from '@/utils/accountSync';

/**
 * Server-synced favorites for saved workflows and folders, keyed by the path
 * relative to the workflows dir (e.g. "foo.json" or "sub/foo.json" for files,
 * "sub" for folders). Mirrors the persistence pattern of useWorkflowHidden so
 * bookmarks roam between the React frontend and the iOS app via the same
 * user-data file.
 */
interface WorkflowFavoritesState {
  favorites: string[];
  /**
   * The list as last received from (or written to) the server, or null when
   * there is none. A save applies only what changed since this to the
   * server's current list, so a bookmark another device made since is kept
   * (the scheme useWorkflowHidden uses).
   */
  serverBase: string[] | null;
  serverSynced: boolean;
  serverDirty: boolean;
  toggleFavorite: (path: string) => void;
  /** Remap a path (and, for folders, all descendants) after a rename/move. */
  renameFavorite: (fromPath: string, toPath: string) => void;
  /** Drop a path and any descendants (used when a file/folder is deleted). */
  removeFavoritesUnder: (path: string) => void;
  syncFromServer: () => Promise<void>;
  syncToServer: () => Promise<void>;
}

let serverSyncPromise: Promise<void> | null = null;

const owned = createOwnedPersist((state: WorkflowFavoritesState) => ({
  favorites: state.favorites,
  serverBase: state.serverBase,
  serverDirty: state.serverDirty,
}));

export const useWorkflowFavoritesStore = create<WorkflowFavoritesState>()(
  persist(
    (set, get) => ({
      favorites: [],
      serverBase: null,
      serverSynced: false,
      serverDirty: false,

      toggleFavorite: (path) => {
        if (!path) return;
        set((s) => ({
          favorites: s.favorites.includes(path)
            ? s.favorites.filter((p) => p !== path)
            : [...s.favorites, path],
          serverDirty: true,
        }));
        void get().syncToServer();
      },

      renameFavorite: (fromPath, toPath) => {
        if (!fromPath || !toPath || fromPath === toPath) return;
        set((s) => ({
          favorites: s.favorites.map((p) => remapRenamedPath(p, fromPath, toPath)),
          serverDirty: true,
        }));
        void get().syncToServer();
      },

      removeFavoritesUnder: (path) => {
        if (!path) return;
        set((s) => ({
          favorites: s.favorites.filter((p) => !isPathAtOrUnder(p, path)),
          serverDirty: true,
        }));
        void get().syncToServer();
      },

      syncFromServer: async () => {
        if (!accountSyncAllowed()) return;
        // Local state another account left behind is not this account's to
        // push: start from the server's copy instead.
        if (owned.hydratedForeign()) set({ favorites: [], serverBase: null, serverDirty: false });
        owned.settle();
        if (get().serverDirty) {
          set({ serverSynced: true });
          await get().syncToServer();
          return;
        }

        const remote = await loadWorkflowFavoritesFromServer();
        if (get().serverDirty) {
          set({ serverSynced: true });
          await get().syncToServer();
          return;
        }
        if (remote === undefined) return;
        if (remote === null) {
          // Server has no file yet. If we have local entries (from the old
          // localStorage-only days, or just from this device having
          // favorites before the user reached the sync code path), push them
          // up so the server picks up our existing state.
          if (get().favorites.length > 0) {
            set({ serverDirty: true, serverSynced: true });
            await get().syncToServer();
          } else {
            set({ serverSynced: true });
          }
          return;
        }

        set({ favorites: remote, serverBase: remote, serverSynced: true, serverDirty: false });
      },

      syncToServer: async () => {
        if (!get().serverSynced || !accountSyncAllowed()) return;
        if (serverSyncPromise) return serverSyncPromise;

        serverSyncPromise = (async () => {
          while (get().serverSynced && get().serverDirty && accountSyncAllowed()) {
            const favorites = get().favorites;
            // Read, apply this device's edit, write: another device may have
            // changed the list since this one last saw it.
            const remote = await loadWorkflowFavoritesFromServer();
            // Unreachable: keep the dirty flag so the next start retries.
            if (remote === undefined || !accountSyncAllowed()) return;
            const result = applyPathListEdit(remote ?? [], get().serverBase, favorites);
            try {
              await saveWorkflowFavoritesToServer(result);
            } catch {
              // Keep the dirty flag so the next panel open/startup retries.
              return;
            }
            const now = get().favorites;
            if (now === favorites) {
              set({ favorites: result, serverBase: result, serverDirty: false });
            } else {
              // Edited again while saving: carry those edits onto the saved
              // list, and send them next time round against it.
              set({ favorites: rebasePathListEdits(favorites, now, result), serverBase: result });
            }
          }
        })().finally(() => {
          serverSyncPromise = null;
        });
        return serverSyncPromise;
      },
    }),
    {
      name: 'workflow-favorites-storage',
      storage: createJSONStorage(accountLocalStorage),
      partialize: owned.partialize,
      merge: (persisted, current) => ({ ...current, ...owned.accept(persisted) }),
    },
  ),
);

// Started by useAuth once the browser is reconciled with the signed-in
// account, never at module load: see accountSync.ts.
registerHydratedAccountSync(useWorkflowFavoritesStore.persist, () =>
  useWorkflowFavoritesStore.getState().syncFromServer(),
);
