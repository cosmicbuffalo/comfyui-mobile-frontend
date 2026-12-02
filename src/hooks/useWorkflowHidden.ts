import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { accountLocalStorage } from '@/utils/accountLocalStorage';
import {
  loadWorkflowHiddenFromServer,
  saveWorkflowHiddenToServer,
} from '@/api/client';
import { isPathAtOrUnder, remapRenamedPath } from '@/utils/pathPrefix';
import { setCurrentHiddenWorkflowPaths } from '@/utils/workflowHidden';
import { rebasePathListEdits } from '@/utils/pathListEdit';
import {
  accountSyncAllowed,
  createOwnedPersist,
  registerHydratedAccountSync,
} from '@/utils/accountSync';

/**
 * Server-synced "hidden" marks for saved workflows and folders, keyed by the
 * path relative to the workflows dir (e.g. "foo.json" or "sub/foo.json" for
 * files, "sub" for folders). This is a declutter toggle, not access control.
 */
interface WorkflowHiddenState {
  hidden: string[];
  /**
   * The list as last received from (or confirmed by) the server, or null
   * when there is none. Saves are sent as an edit of this, so a mark another
   * admin made on the shared list since is kept rather than overwritten.
   */
  serverBase: string[] | null;
  serverSynced: boolean;
  serverDirty: boolean;
  toggleHidden: (path: string) => void;
  /** Remap a path (and, for folders, all descendants) after a rename/move. */
  renameHidden: (fromPath: string, toPath: string) => void;
  /** Drop a path and any descendants (used when a file/folder is deleted). */
  removeHiddenUnder: (path: string) => void;
  syncFromServer: () => Promise<void>;
  syncToServer: () => Promise<void>;
}

let serverSyncPromise: Promise<void> | null = null;

const owned = createOwnedPersist((state: WorkflowHiddenState) => ({
  hidden: state.hidden,
  serverBase: state.serverBase,
  serverDirty: state.serverDirty,
}));

export const useWorkflowHiddenStore = create<WorkflowHiddenState>()(
  persist(
    (set, get) => ({
      hidden: [],
      serverBase: null,
      serverSynced: false,
      serverDirty: false,

      toggleHidden: (path) => {
        if (!path) return;
        set((s) => ({
          hidden: s.hidden.includes(path)
            ? s.hidden.filter((p) => p !== path)
            : [...s.hidden, path],
          serverDirty: true,
        }));
        void get().syncToServer();
      },

      renameHidden: (fromPath, toPath) => {
        if (!fromPath || !toPath || fromPath === toPath) return;
        set((s) => ({
          hidden: s.hidden.map((p) => remapRenamedPath(p, fromPath, toPath)),
          serverDirty: true,
        }));
        void get().syncToServer();
      },

      removeHiddenUnder: (path) => {
        if (!path) return;
        set((s) => ({
          hidden: s.hidden.filter((p) => !isPathAtOrUnder(p, path)),
          serverDirty: true,
        }));
        void get().syncToServer();
      },

      syncFromServer: async () => {
        if (!accountSyncAllowed()) return;
        // Local state another account left behind is not this account's to
        // push: start from the server's copy instead.
        if (owned.hydratedForeign()) {
          set({ hidden: [], serverBase: null, serverDirty: false, serverSynced: false });
        }
        owned.settle();
        if (get().serverDirty) {
          set({ serverSynced: true });
          await get().syncToServer();
          return;
        }

        const remote = await loadWorkflowHiddenFromServer();
        if (get().serverDirty) {
          set({ serverSynced: true });
          await get().syncToServer();
          return;
        }
        if (remote === undefined) return;
        if (remote === null) {
          if (get().hidden.length > 0) {
            set({ serverDirty: true, serverSynced: true });
            await get().syncToServer();
          } else {
            set({ serverSynced: true });
          }
          return;
        }

        set({ hidden: remote, serverBase: remote, serverSynced: true, serverDirty: false });
      },

      syncToServer: async () => {
        if (!get().serverSynced || !accountSyncAllowed()) return;
        if (serverSyncPromise) return serverSyncPromise;

        serverSyncPromise = (async () => {
          while (get().serverSynced && get().serverDirty && accountSyncAllowed()) {
            const hidden = get().hidden;
            let merged: string[] | undefined;
            try {
              merged = await saveWorkflowHiddenToServer(hidden, get().serverBase);
            } catch {
              // Keep the dirty flag so the next panel open/startup retries.
              return;
            }
            if (merged === undefined) return;
            const result = merged;
            const now = get().hidden;
            if (now === hidden) {
              set({ hidden: result, serverBase: result, serverDirty: false });
            } else {
              // Edited again while saving: carry those edits onto the merged
              // list, and send them next time round against it.
              set({ hidden: rebasePathListEdits(hidden, now, result), serverBase: result });
            }
          }
        })().finally(() => {
          serverSyncPromise = null;
        });
        return serverSyncPromise;
      },
    }),
    {
      name: 'workflow-hidden-storage',
      storage: createJSONStorage(accountLocalStorage),
      partialize: owned.partialize,
      merge: (persisted, current) => ({ ...current, ...owned.accept(persisted) }),
    },
  ),
);

setCurrentHiddenWorkflowPaths(useWorkflowHiddenStore.getState().hidden);
useWorkflowHiddenStore.subscribe((state) => {
  setCurrentHiddenWorkflowPaths(state.hidden);
});

// Started by useAuth once the browser is reconciled with the signed-in
// account, never at module load: see accountSync.ts.
registerHydratedAccountSync(useWorkflowHiddenStore.persist, () =>
  useWorkflowHiddenStore.getState().syncFromServer(),
);
