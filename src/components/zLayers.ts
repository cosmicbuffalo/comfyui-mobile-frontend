/**
 * Shared stacking order for overlays that escape their component's place in
 * the tree.
 *
 * A z-index only ranks an element against its siblings inside the nearest
 * stacking context, so an overlay rendered under a positioned, z-indexed
 * ancestor (`#top-bar-root` is `z-[2000]`) can never paint above a portal that
 * sits directly on `document.body`. Every overlay below therefore portals to
 * the body, which makes these values comparable app-wide.
 */
export const Z_LAYERS = {
  /**
   * The Top / Bottom scroll pill: over the lists and drawers, under the
   * floating windows, the bars' popovers, menus and dialogs.
   */
  scrollPill: 1800,
  /**
   * Desktop floating windows (server logs) that stay open while you work: above
   * the panels and their popovers, below the top/bottom bars and every menu,
   * dialog and viewer, so Run and the menu stay reachable.
   */
  floatingWindow: 1900,
  /**
   * Widget editors that keep Run usable: the text/prompt editor and every
   * pinned editor sit just under the bottom bar so it stays tappable on top of
   * their bottom edge.
   */
  underBottomBar: 2190,
  /** The bottom bar (Run, count, panel controls). */
  bottomBar: 2200,
  /**
   * One-shot pickers and dialogs that cover the bottom bar: nothing runs until
   * a choice is made, and the list needs the room. Above the bar explicitly,
   * rather than tying with it at 2200 and winning only by mount order.
   */
  aboveBottomBar: 2201,
  /** Slide-over panels — the app menu. */
  slidePanel: 2300,
  /** Fullscreen panels launched from the menu: custom nodes, feedback form. */
  fullscreenPanel: 2600,
  /**
   * Confirmation dialogs opened from a slide-over or fullscreen panel. Above
   * both, so the panel and its backdrop blur never cover the confirmation.
   */
  panelDialog: 2700,
} as const;
