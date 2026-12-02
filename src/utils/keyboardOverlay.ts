/**
 * Something on screen that owns the keyboard: a modal dialog, a full-screen
 * widget editor or picker, or the slide-in menu. App and panel shortcuts stand
 * down while one is open, so a key meant for it never acts on what is behind.
 */
export function keyboardOwnedByOverlay(): boolean {
  return document.querySelector(
    '[aria-modal="true"], .fullscreen-widget-modal, [data-slide-panel-root="true"]',
  ) !== null;
}
