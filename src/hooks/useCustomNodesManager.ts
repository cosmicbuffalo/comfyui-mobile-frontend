import { create } from 'zustand';

/** The custom nodes manager's tabs. */
export type CustomNodesTab = 'installed' | 'updates' | 'discover' | 'workflow';

export interface CustomNodesManagerRequest {
  tab?: CustomNodesTab;
  search?: string;
}

interface CustomNodesManagerState {
  // A pending request to open the custom nodes manager (Settings › Custom
  // nodes on desktop, its own page on phones), optionally on a tab, searched,
  // or with a pack selected. AppMenu opens it; the manager reads `view`.
  request: CustomNodesManagerRequest | null;
  /** The latest request, for the manager to show (it compares identity, so
   *  asking again while it's open still applies). */
  view: CustomNodesManagerRequest | null;
  open: (request?: CustomNodesManagerRequest) => void;
  consume: () => void;
}

export const useCustomNodesManager = create<CustomNodesManagerState>((set) => ({
  request: null,
  view: null,
  open: (request = {}) => set({ request, view: request }),
  consume: () => set({ request: null }),
}));
