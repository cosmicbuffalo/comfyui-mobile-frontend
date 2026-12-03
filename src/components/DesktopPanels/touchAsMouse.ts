// A pack's desktop panel is written for a mouse: it drags on mousedown,
// mousemove and mouseup. A finger sends none of those while it moves (the
// browser only fakes a click after a tap), so a drag inside a panel is replayed
// here as the mouse drag the pack is listening for.

/** How far a finger moves before it is a drag and not a tap. */
const DRAG_SLOP_PX = 4;

const TEXT_ENTRY = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

interface Gesture {
  id: number;
  target: Element;
  startX: number;
  startY: number;
  dragging: boolean;
}

function mouse(type: 'mousedown' | 'mousemove' | 'mouseup', target: Element, touch: Pick<Touch, 'clientX' | 'clientY' | 'screenX' | 'screenY'>, pressed: boolean): boolean {
  return target.dispatchEvent(new MouseEvent(type, {
    bubbles: true, cancelable: true, composed: true,
    clientX: touch.clientX, clientY: touch.clientY, screenX: touch.screenX, screenY: touch.screenY,
    button: 0, buttons: pressed ? 1 : 0,
  }));
}

const touchOf = (list: TouchList, id: number): Touch | null => {
  for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
  return null;
};

/**
 * Replays one-finger drags inside `el` as mouse drags. A tap is left alone:
 * the browser already turns it into mousedown, mouseup and click.
 *
 * The page must still scroll when a finger merely passes over a panel, so a
 * drag is only taken from the page when the pack claims it (its mousedown
 * handler calls preventDefault, as a drag handler does) or when it runs
 * sideways, where the page has nothing to scroll.
 */
export function attachTouchAsMouse(el: HTMLElement): () => void {
  let gesture: Gesture | null = null;

  const release = (touch: Touch | null) => {
    const ended = gesture;
    gesture = null;
    if (ended?.dragging) mouse('mouseup', ended.target, touch ?? { clientX: ended.startX, clientY: ended.startY, screenX: 0, screenY: 0 }, false);
  };

  const onStart = (event: TouchEvent) => {
    // A second finger is a pinch or a stray palm, not a mouse.
    if (gesture) { release(touchOf(event.touches, gesture.id)); return; }
    const touch = event.changedTouches[0];
    const target = event.target;
    if (event.touches.length !== 1 || !touch || !(target instanceof Element)) return;
    // Text fields keep the browser's own handling: focus, caret and selection.
    if (target.closest(TEXT_ENTRY)) return;
    gesture = { id: touch.identifier, target, startX: touch.clientX, startY: touch.clientY, dragging: false };
  };

  const onMove = (event: TouchEvent) => {
    if (!gesture) return;
    const touch = touchOf(event.changedTouches, gesture.id);
    if (!touch) return;
    if (!gesture.dragging) {
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
      // The browser has already begun scrolling with this finger.
      if (!event.cancelable) { gesture = null; return; }
      const start = { clientX: gesture.startX, clientY: gesture.startY, screenX: touch.screenX - dx, screenY: touch.screenY - dy };
      const claimed = !mouse('mousedown', gesture.target, start, true);
      if (!claimed && Math.abs(dy) > Math.abs(dx)) {
        // Nobody wanted it and it runs up or down: it is the page's scroll.
        mouse('mouseup', gesture.target, start, false);
        gesture = null;
        return;
      }
      gesture.dragging = true;
    }
    event.preventDefault();
    mouse('mousemove', gesture.target, touch, true);
  };

  const onEnd = (event: TouchEvent) => {
    if (!gesture) return;
    const touch = touchOf(event.changedTouches, gesture.id);
    if (!touch) return;
    // After a drag the browser must not add its own click on top.
    if (gesture.dragging && event.cancelable) event.preventDefault();
    release(touch);
  };

  const onCancel = () => release(null);

  el.addEventListener('touchstart', onStart, { passive: true });
  el.addEventListener('touchmove', onMove, { passive: false });
  el.addEventListener('touchend', onEnd, { passive: false });
  el.addEventListener('touchcancel', onCancel);
  return () => {
    el.removeEventListener('touchstart', onStart);
    el.removeEventListener('touchmove', onMove);
    el.removeEventListener('touchend', onEnd);
    el.removeEventListener('touchcancel', onCancel);
  };
}
