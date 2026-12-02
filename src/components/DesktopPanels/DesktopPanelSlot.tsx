// The light entry points the app imports statically. The panel components,
// and the extension runtime they pull in, load only once a node has a panel.

import { Component, Suspense, useEffect, type ReactNode } from 'react';
import { lazyPanel } from '@/components/lazyPanel';
import { useDomHostEntry, useDomHostStore } from '@/domHost/store';

const DesktopPanelSection = lazyPanel(() => import('./DesktopPanelSection'), { prefetch: false });
const DesktopPanelFullView = lazyPanel(() => import('./DesktopPanelFullView'), { prefetch: false });

/**
 * Extension code runs while these render (computeSize, draw, layout getters).
 * A throw there takes out the panel, never the card list.
 */
class PanelBoundary extends Component<{ children: ReactNode; fallback: ReactNode; resetKey?: unknown }, { failed: boolean; resetKey?: unknown }> {
  state = { failed: false, resetKey: this.props.resetKey };
  static getDerivedStateFromError() { return { failed: true }; }
  // A new panel version gets another try. Changing the boundary's key instead
  // would remount a working panel on every write-back, dropping the focus and
  // caret of whatever the user is typing in.
  static getDerivedStateFromProps(props: { resetKey?: unknown }, state: { failed: boolean; resetKey?: unknown }) {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }
  componentDidCatch(error: unknown) { console.error('[mobile extension host] panel render failed', error); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

/** In a node card: the node's desktop panel, if its extension draws one. */
export function DesktopPanelSlot({ itemKey, disabled }: { itemKey: string; disabled: boolean }) {
  const entry = useDomHostEntry(itemKey);
  if (!entry) return null;
  return (
    // Remounting moves the panel's elements out of the page, which drops focus
    // mid-typing; only a rebuilt node needs a fresh boundary. A new version
    // still clears a failed render.
    <PanelBoundary key={entry.build ?? 0} resetKey={entry.version} fallback={null}>
      <Suspense fallback={<div className="h-10" />}>
        <DesktopPanelSection entry={entry} disabled={disabled} />
      </Suspense>
    </PanelBoundary>
  );
}

/** Mounted once in the app: the full panel view, while one is open. */
export function DesktopPanelFullViewHost() {
  const itemKey = useDomHostStore((s) => s.fullViewKey);
  if (!itemKey) return null;
  return (
    <PanelBoundary key={itemKey} fallback={<FullViewFailed />}>
      <Suspense fallback={null}>
        <DesktopPanelFullView key={itemKey} itemKey={itemKey} />
      </Suspense>
    </PanelBoundary>
  );
}

function FullViewFailed() {
  // Nothing to show: drop back to the workflow rather than strand the user.
  const close = useDomHostStore((s) => s.closeFullView);
  useEffect(() => { close(); }, [close]);
  return null;
}
