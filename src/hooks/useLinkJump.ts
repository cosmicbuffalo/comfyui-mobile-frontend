import { create } from 'zustand';

/** One end of a connection: the button a jump left from or landed on. */
export interface LinkJumpEnd {
  nodeId: number;
  /** null when the far end has no single slot to name (a bypassed route). */
  direction: 'input' | 'output' | null;
  slotIndex: number | null;
  itemKey: string;
  nodeLabel: string;
  slotLabel: string | null;
}

export interface LinkJump {
  id: number;
  /** The scope both ends live in: the root, or the subgraph being viewed. */
  scopeKey: string;
  origin: LinkJump['landed'] & { direction: 'input' | 'output'; slotIndex: number };
  landed: LinkJumpEnd;
}

interface LinkJumpState {
  /**
   * The last connection jump, kept so the way back stays one tap away: the
   * Back pill returns to `origin`, and the bubble you landed on lists `origin`
   * first. Not persisted: it describes this visit to this workflow.
   */
  lastJump: LinkJump | null;
  recordJump: (jump: Omit<LinkJump, 'id'>) => void;
  /** Clears only the given jump, so a stale close can't drop a newer one. */
  clearJump: (id?: number) => void;
}

let nextJumpId = 1;

export const useLinkJumpStore = create<LinkJumpState>((set) => ({
  lastJump: null,
  recordJump: (jump) => set({ lastJump: { ...jump, id: nextJumpId++ } }),
  clearJump: (id) =>
    set((state) =>
      id === undefined || state.lastJump?.id === id ? { lastJump: null } : state,
    ),
}));

/** True when `end` is the exact connection button described. */
export function isJumpEnd(
  end: Pick<LinkJumpEnd, 'nodeId' | 'direction' | 'slotIndex'> | null | undefined,
  nodeId: number,
  direction: 'input' | 'output',
  slotIndex: number,
): boolean {
  return Boolean(
    end && end.nodeId === nodeId && end.direction === direction && end.slotIndex === slotIndex,
  );
}
