import { useShowHiddenStore } from '@/hooks/useShowHidden';

/**
 * Tells the iOS app whether hidden files may be on screen.
 *
 * iOS photographs an app for the app switcher as it is left, and keeps that
 * picture for as long as the app stays there. The page is told too late to
 * change what is in it, so the app puts its own cover up instead, and has to
 * know beforehand whether one is needed. It assumes the worst until told
 * otherwise, which is also what it does with a node that lacks this file.
 *
 * Both names below are matched by the app (`HiddenFilesHandler`).
 */
interface HiddenFilesBridge {
  postMessage: (message: { showHidden: boolean }) => void;
}

declare global {
  interface Window {
    /**
     * Called by the app on return, before it takes its cover down: expires a
     * wait that ran out while away, and resolves once the page has repainted
     * without the files.
     */
    __cueforgeSettleHidden?: () => Promise<boolean>;
  }
}

function hiddenFilesBridge(): HiddenFilesBridge | null {
  const handler = (window as unknown as {
    webkit?: { messageHandlers?: { cueforgeHiddenFiles?: Partial<HiddenFilesBridge> } };
  }).webkit?.messageHandlers?.cueforgeHiddenFiles;
  return typeof handler?.postMessage === 'function' ? (handler as HiddenFilesBridge) : null;
}

/** Two frames: the first runs before the pending paint, the second after it. */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

/** Starts reporting. Does nothing outside an app that has the bridge. */
export function installNativeHiddenState(): () => void {
  const bridge = hiddenFilesBridge();
  if (!bridge) return () => {};

  const report = (showHidden: boolean) => {
    if (showHidden) {
      bridge.postMessage({ showHidden: true });
      return;
    }
    // "Off" is only true once the files have left the screen. Frames stop in
    // the background, so a switch turned off on the way out is reported on
    // the way back in, and the app keeps covering until then.
    void afterPaint().then(() => {
      if (!useShowHiddenStore.getState().showHidden) bridge.postMessage({ showHidden: false });
    });
  };

  const unsubscribe = useShowHiddenStore.subscribe((state, previous) => {
    if (state.showHidden !== previous.showHidden) report(state.showHidden);
  });
  window.__cueforgeSettleHidden = async () => {
    useShowHiddenStore.getState().noteForegrounded(Date.now());
    await afterPaint();
    return useShowHiddenStore.getState().showHidden;
  };
  report(useShowHiddenStore.getState().showHidden);

  return () => {
    unsubscribe();
    delete window.__cueforgeSettleHidden;
  };
}
