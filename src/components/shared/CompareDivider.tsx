import type { PointerEventHandler } from 'react';
import { MenuIcon } from '@/components/icons/MenuIcon';

/** Inert comparison line with an optional pointer-driven handle. */
export function CompareDivider({ position, tone = 'white', handle }: {
  position: number;
  tone?: 'white' | 'emerald';
  handle?: {
    top: number;
    onPointerDown: PointerEventHandler<HTMLDivElement>;
    onPointerMove: PointerEventHandler<HTMLDivElement>;
  };
}) {
  return <div
    className={`compare-divider absolute top-0 bottom-0 w-0.5 pointer-events-none ${tone === 'emerald' ? 'bg-emerald-300' : 'bg-white/90'}`}
    style={{ left: `${position}%`, ...(handle ? { transform: 'translateX(-50%)' } : {}) }}
  >
    {handle && <div
      // Arbitrary white avoids index.css's dark-surface override of bg-white.
      className="compare-divider-handle absolute left-1/2 -translate-x-1/2 -translate-y-1/2 w-14 h-14 rounded-full bg-[#fff] shadow-md flex items-center justify-center text-slate-600 touch-none cursor-ew-resize pointer-events-auto"
      style={{ top: `${handle.top}%` }}
      onPointerDown={handle.onPointerDown}
      onPointerMove={handle.onPointerMove}
      // A handle tap or drag must not also open the comparison viewer.
      onClick={event => event.stopPropagation()}
    >
      <MenuIcon className="w-5 h-5 rotate-90" />
    </div>}
  </div>;
}
