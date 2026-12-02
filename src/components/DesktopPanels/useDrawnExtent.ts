// How far a node face's panel content reaches, for the views that show the
// whole node (the full view and the card's preview tile).

import { useLayoutEffect, useState, type RefObject } from 'react';

/**
 * How far the panel's content reaches, in the node's own pixels: the node
 * face and everything its DOM widgets draw, wherever that ends. Growth only,
 * so the view does not refit under the user as content settles. Measured
 * again when `key` changes (a new panel version, the ref newly attached).
 */
export function useDrawnExtent(contentRef: RefObject<HTMLElement | null>, key: unknown) {
  const [extent, setExtent] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = content.getBoundingClientRect();
      const scale = content.offsetWidth ? box.width / content.offsetWidth : 1;
      if (!scale) return;
      let right = 0;
      let bottom = 0;
      for (const el of content.querySelectorAll('[data-panel-widget], [data-panel-widget] *')) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        right = Math.max(right, (r.right - box.left) / scale);
        bottom = Math.max(bottom, (r.bottom - box.top) / scale);
      }
      setExtent((prev) => (right > prev.width + 4 || bottom > prev.height + 4
        ? { width: Math.max(prev.width, Math.ceil(right)), height: Math.max(prev.height, Math.ceil(bottom)) }
        : prev));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    schedule();
    content.addEventListener('load', schedule, true);
    return () => { if (frame) cancelAnimationFrame(frame); content.removeEventListener('load', schedule, true); };
  }, [contentRef, key]);
  return extent;
}
