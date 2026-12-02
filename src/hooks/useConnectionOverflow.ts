import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { accountLocalStorage } from '@/utils/accountLocalStorage';
import type { ConnectionDirection } from '@/utils/connectionFlash';

/**
 * How many connection rows a node card shows per side before the rest fold
 * into one "N more connections" row.
 */
export const CONNECTION_ROWS_PER_SIDE = 2;

/** Key of one slot within a node's revealed set. */
export function connectionSlotKey(direction: ConnectionDirection, slotIndex: number): string {
  return `${direction}:${slotIndex}`;
}

/** How many workflows' "show every connection" choices are remembered. */
export const MAX_REMEMBERED_WORKFLOWS = 30;

const EMPTY: string[] = [];

// Two kinds of state, kept apart on purpose:
//
// - which nodes show every connection is a view choice, remembered per node
//   of each workflow (and persisted) like the ⊗ section fold beside it. Only
//   the most recently used workflows keep theirs, so the record can't grow
//   for as long as the app is used;
// - which slots a jump has revealed is a trail of where you have just been. It
//   lives only in memory and is dropped when the section or card folds, Show
//   fewer is tapped, or a workflow loads — keeping it would leave cards
//   gradually reverting to the full grid for no reason anyone could see.
interface ConnectionOverflowState {
  /** Item keys showing every connection, by workflow key. */
  expandedByWorkflow: Record<string, string[]>;
  revealedByItemKey: Record<string, string[]>;
  setExpanded: (workflowKey: string, itemKey: string, expanded: boolean) => void;
  /** Make one folded slot visible, for a jump that is about to land on it. */
  reveal: (itemKey: string, direction: ConnectionDirection, slotIndex: number) => void;
  clearRevealed: (itemKey: string) => void;
  clearAllRevealed: () => void;
}

/** The nodes of `workflowKey` that show every connection. */
export function expandedItemKeysFor(state: ConnectionOverflowState, workflowKey: string): string[] {
  return state.expandedByWorkflow[workflowKey] ?? EMPTY;
}

export const useConnectionOverflowStore = create<ConnectionOverflowState>()(
  persist(
    (set) => ({
      expandedByWorkflow: {},
      revealedByItemKey: {},
      setExpanded: (workflowKey, itemKey, expanded) => {
        if (!itemKey) return;
        set((state) => {
          const current = state.expandedByWorkflow[workflowKey] ?? EMPTY;
          const has = current.includes(itemKey);
          if (has === expanded) return state;
          const nextKeys = expanded ? [...current, itemKey] : current.filter((key) => key !== itemKey);
          // Re-inserted last, so key order is least to most recently changed.
          const rest = Object.entries(state.expandedByWorkflow).filter(([key]) => key !== workflowKey);
          if (nextKeys.length > 0) rest.push([workflowKey, nextKeys]);
          return { expandedByWorkflow: Object.fromEntries(rest.slice(-MAX_REMEMBERED_WORKFLOWS)) };
        });
      },
      reveal: (itemKey, direction, slotIndex) => {
        if (!itemKey) return;
        const slot = connectionSlotKey(direction, slotIndex);
        set((state) => {
          const current = state.revealedByItemKey[itemKey] ?? [];
          if (current.includes(slot)) return state;
          return { revealedByItemKey: { ...state.revealedByItemKey, [itemKey]: [...current, slot] } };
        });
      },
      clearRevealed: (itemKey) => {
        set((state) => {
          if (!state.revealedByItemKey[itemKey]) return state;
          const next = { ...state.revealedByItemKey };
          delete next[itemKey];
          return { revealedByItemKey: next };
        });
      },
      clearAllRevealed: () => {
        set((state) => (Object.keys(state.revealedByItemKey).length ? { revealedByItemKey: {} } : state));
      },
    }),
    {
      name: 'connection-overflow-storage',
      storage: createJSONStorage(accountLocalStorage),
      // v1 kept one flat list for every workflow ever opened; it is a view
      // choice, so starting afresh is fine.
      version: 1,
      migrate: () => ({ expandedByWorkflow: {} }),
      partialize: (state) => ({ expandedByWorkflow: state.expandedByWorkflow }),
    },
  ),
);
