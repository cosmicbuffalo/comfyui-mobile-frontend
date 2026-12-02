import { create } from 'zustand';

/** What the UI needs to know about one node an extension draws a panel for. */
export interface DomHostEntry {
  itemKey: string;
  nodeId: number;
  /** The custom-node pack whose desktop extension built the panel. */
  pack: string | null;
  status: 'ready' | 'error';
  error?: string;
  /** Schema widgets the extension hid or replaced; the card must not draw them. */
  hiddenWidgetNames: string[];
  /** Stock features this node's extension used that the host does not provide. */
  unsupported: string[];
  /** Bumped whenever the panel's widget list or values change. */
  version: number;
  /** Changes only when the node is built again, so the card remounts its panel then and not on every write-back. */
  build?: number;
}

interface DomHostState {
  entries: Record<string, DomHostEntry>;
  /** The node shown in the full-screen panel view, if any. */
  fullViewKey: string | null;
  /** Extensions are being fetched and run for the current workflow. */
  loading: boolean;
  /** Packs whose extension failed to load, with the error. */
  loadErrors: Record<string, string>;
  /**
   * Frontend-only node types (no Python class) an extension registered and
   * the host built a node of, that stock leaves out of the prompt
   * (isVirtualNode). They are not missing nodes.
   */
  virtualTypes: Record<string, true>;
  /**
   * 'started': the host is loading or running and will publish each
   * candidate node's saved order. 'failed': it will not (it did not boot, or a
   * reconcile threw), so cards read by schema slot.
   */
  hostState: 'idle' | 'started' | 'failed';
  /**
   * The workflow load (its `workflowLoadedAt`) the host last finished a pass
   * over. Until it matches the load on screen, a type with no server
   * definition may still turn out to be one a pack registers client-side.
   */
  settledLoadedAt: number | null;
  openFullView(itemKey: string): void;
  closeFullView(): void;
}

export const useDomHostStore = create<DomHostState>((set) => ({
  entries: {},
  fullViewKey: null,
  loading: false,
  loadErrors: {},
  virtualTypes: {},
  hostState: 'idle',
  settledLoadedAt: null,
  openFullView(itemKey) { set({ fullViewKey: itemKey }); },
  closeFullView() { set({ fullViewKey: null }); },
}));

const EMPTY: readonly string[] = [];

/** Widget names the card should leave to the node's desktop panel. */
export function useDomHostHiddenWidgets(itemKey: string | undefined): readonly string[] {
  return useDomHostStore((s) => (itemKey && s.entries[itemKey]?.status === 'ready' ? s.entries[itemKey].hiddenWidgetNames : EMPTY));
}

export function useDomHostEntry(itemKey: string | undefined): DomHostEntry | undefined {
  return useDomHostStore((s) => (itemKey ? s.entries[itemKey] : undefined));
}

/** Whether the node's desktop panel is showing (the card leaves what it draws to it). */
export function useDomHostPanelShown(itemKey: string | undefined): boolean {
  return useDomHostStore((s) => !!itemKey && s.entries[itemKey]?.status === 'ready');
}

/**
 * The host is still working on the workflow load on screen. Until it has
 * finished, a type with no server definition may be one a pack registers
 * client-side, so nothing should call such a node missing yet.
 */
export function domHostPending(state: Pick<DomHostState, 'hostState' | 'settledLoadedAt'>, workflowLoadedAt: number | null | undefined): boolean {
  return state.hostState === 'started' && state.settledLoadedAt !== (workflowLoadedAt ?? null);
}

export function useDomHostPending(workflowLoadedAt: number | null | undefined): boolean {
  return useDomHostStore((s) => domHostPending(s, workflowLoadedAt));
}
