import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

// Whether the desktop Outputs drawer is open. This is the shape of this
// device's screen, not anything about the account, so it is device-wide (see
// the persisted-store registry in accountState.test.ts).
interface DeskLayoutState {
  outputsOpen: boolean;
}

export const useDeskLayoutStore = create<DeskLayoutState>()(
  persist(
    (): DeskLayoutState => ({
      outputsOpen: false,
    }),
    {
      name: 'desk-layout-storage',
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        outputsOpen: state.outputsOpen,
      }),
    },
  ),
);
