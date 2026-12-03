/* eslint-disable @typescript-eslint/no-explicit-any */
// Controls for the non-DOM widgets an extension adds (buttons, numbers,
// combos...), bound to the extension's own widget objects, plus the helper
// that hands a DOM widget's element to whichever surface shows it.

import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { ChevronDownIcon } from '@/components/icons';
import { MarkdownContent } from '@/components/WorkflowPanel/NodeCard/MarkdownContent';
import { NodeCardNote } from '@/components/WorkflowPanel/NodeCard/Note';
import type { LGraphNode } from '@/domHost/runtime/litegraph';
import { touchDomHost } from '@/domHost/bridge';
import { commitWidget, comboValues, drawLegacyWidget, pressButton, roundNumber, useAdoptElement } from './panelWidgetActions';
import { attachTouchAsMouse } from './touchAsMouse';

const GEOMETRY = ['width', 'height', 'left', 'top'] as const;

export function DomWidgetSlot({ widget, itemKey, className, style }: { widget: any; itemKey: string; className?: string; style?: React.CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null);
  useAdoptElement(ref, widget.element);
  // The slot's place and size are the layout's. Stock writes its DOM
  // widget container's geometry on every frame, so a pack that sizes the
  // container from the desktop canvas (WAS fits its panel to the node from
  // the canvas's position) never makes it stick; here it is put back.
  const styleRef = useRef(style);
  useLayoutEffect(() => { styleRef.current = style; });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof MutationObserver === 'undefined') return;
    const keep = () => {
      for (const key of GEOMETRY) {
        const value = styleRef.current?.[key];
        const css = typeof value === 'number' ? `${value}px` : (value ?? '');
        if (el.style[key] !== css) el.style[key] = css;
      }
    };
    const observer = new MutationObserver(keep);
    observer.observe(el, { attributes: true, attributeFilter: ['style'] });
    return () => observer.disconnect();
  }, []);
  // The pack's element expects a mouse; a finger drag is replayed as one.
  useEffect(() => (ref.current ? attachTouchAsMouse(ref.current) : undefined), []);
  const touch = () => touchDomHost(itemKey);
  return (
    <div
      ref={ref}
      data-panel-widget=""
      data-widget-id={widget.id}
      className={className}
      // A pack's widget fills its slot with `position: absolute; inset: 0`, as in stock's positioned container.
      style={{ position: 'relative', ...style }}
      title={widget.tooltip}
      onInput={touch}
      onChange={touch}
      onClick={touch}
      onPointerUp={touch}
      onKeyUp={touch}
      onDrop={touch}
      onPaste={touch}
      // The panel owns its gestures; the card must not start a drag or swipe.
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    />
  );
}

/** A widget the extension draws itself on the canvas (LegacyWidget.draw / mouse). */
export function CanvasWidget({ node, widget, width, height }: { node: LGraphNode; widget: any; width: number; height: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    drawLegacyWidget(ctx, node, widget, width, height);
  });
  const forward = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (typeof widget.mouse !== 'function') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const scale = rect.width / width || 1;
    const pos = [(e.clientX - rect.left) / scale, (e.clientY - rect.top) / scale];
    try {
      const native = e.nativeEvent as any;
      native.canvasX = pos[0]; native.canvasY = pos[1];
      if (widget.mouse(native, pos, node)) node.setDirtyCanvas();
    } catch (error) { console.error('[mobile extension host] widget mouse failed', widget.name, error); }
    redraw();
  };
  return <canvas ref={ref} data-panel-widget="" style={{ width, height, display: 'block', touchAction: 'none' }} onPointerDown={(e) => { e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); forward(e); }} onPointerMove={(e) => { if (e.buttons) forward(e); }} onPointerUp={forward} />;
}

const DOUBLE_TAP_MS = 300;

/**
 * An extension's markdown widget (ComfyWidgets.MARKDOWN) in a card: the text
 * as formatted markdown, edited in the app's own text box on a double tap, as
 * a stock markdown note is. Every edit is written to the extension's widget,
 * so whatever it hangs on the value (a save, a translation state) still runs.
 */
export function MarkdownPanelWidget({ widget, itemKey, disabled, frame }: { widget: any; itemKey: string; disabled?: boolean; /** The widget's box on the node, in the full view: fill it and scroll inside. */ frame?: React.CSSProperties }) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [editing, setEditing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const lastTap = useRef(0);
  const text = String(widget.value ?? '');
  useEffect(() => { if (editing) textareaRef.current?.focus(); }, [editing]);
  const write = (value: string) => {
    // The extension's own widget object: its setter is the write.
    // eslint-disable-next-line react-hooks/immutability
    widget.value = value;
    touchDomHost(itemKey);
    rerender();
  };
  const startEditing = (next: boolean) => { if (!disabled || !next) setEditing(next); };
  const onTap = () => {
    const now = Date.now();
    if (now - lastTap.current < DOUBLE_TAP_MS) startEditing(true);
    lastTap.current = now;
  };
  if (frame) {
    return (
      <div data-panel-widget="" data-markdown-widget={widget.name} style={frame} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        {editing ? (
          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => write(e.target.value)}
            onBlur={() => setEditing(false)}
            className="note-display block h-full w-full resize-none rounded-lg border p-3 text-base"
            style={{ touchAction: 'pan-y' }}
          />
        ) : (
          <div
            className="note-display note-markdown h-full w-full overflow-y-auto break-words rounded-lg border p-3 text-base"
            style={{ touchAction: 'pan-y' }}
            onDoubleClick={() => startEditing(true)}
            onTouchEnd={onTap}
          >
            {text.trim() ? <MarkdownContent text={text} /> : null}
          </div>
        )}
      </div>
    );
  }
  return (
    <div data-panel-widget="" data-markdown-widget={widget.name} onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <NodeCardNote
        noteText={text}
        // An empty note still needs something to double tap.
        noteBody={text.trim() ? <MarkdownContent text={text} /> : '\u00a0'}
        isMarkdown
        noteWidgetIndex={0}
        isEditingNote={editing}
        setIsEditingNote={startEditing}
        onUpdateNote={write}
        noteTextareaRef={textareaRef}
        onNoteTap={onTap}
      />
    </div>
  );
}

type Variant = 'card' | 'litegraph';

const CARD = {
  row: 'flex items-center gap-2 py-1.5 text-sm',
  label: 'min-w-0 flex-1 truncate text-slate-300',
  input: 'w-40 shrink-0 rounded-md border border-white/10 bg-slate-950/80 px-2 py-1 text-right text-slate-100 focus:border-cyan-400 focus:outline-none',
  select: 'w-full appearance-none rounded-md border border-white/10 bg-slate-950/80 py-1 pl-2 pr-9 text-right text-slate-100 focus:border-cyan-400 focus:outline-none',
  button: 'w-full rounded-lg border border-white/15 bg-slate-800/60 px-3 py-2 text-sm text-slate-100 active:bg-slate-700 disabled:opacity-50',
};

// LiteGraph's widget look: a rounded bar, label left, value right.
const LG_BAR: React.CSSProperties = { height: 20, borderRadius: 10, border: '1px solid #666', background: '#222', color: '#DDD', font: '12px Arial, sans-serif', display: 'flex', alignItems: 'center', padding: '0 10px', gap: 6, boxSizing: 'border-box', width: '100%' };
const LG_INPUT: React.CSSProperties = { background: 'transparent', color: '#DDD', border: 0, outline: 'none', textAlign: 'right', font: 'inherit', minWidth: 0, flex: 1, padding: 0 };

/** One basic widget, drawn in the card's style or LiteGraph's. */
export function PanelWidgetControl({ node, widget, variant, disabled }: { node: LGraphNode; widget: any; variant: Variant; disabled?: boolean }) {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const commit = (value: unknown, event?: Event) => { commitWidget(node, widget, value, event); rerender(); };
  const label = String(widget.label ?? widget.name ?? '');
  const lg = variant === 'litegraph';
  const stop = { onPointerDown: (e: React.PointerEvent) => e.stopPropagation(), 'data-panel-widget': '' };

  if (widget.type === 'button') {
    return lg
      ? <button type="button" {...stop} disabled={disabled} style={{ ...LG_BAR, justifyContent: 'center', cursor: 'pointer' }} onClick={(e) => { pressButton(node, widget, e.nativeEvent); rerender(); }}>{label}</button>
      : <button type="button" {...stop} disabled={disabled} className={CARD.button} onClick={(e) => { pressButton(node, widget, e.nativeEvent); rerender(); }}>{label}</button>;
  }
  let control: React.ReactNode;
  if (widget.type === 'combo') {
    const listed = comboValues(widget);
    // A saved value missing from the list (a model not installed here) still shows.
    const values = widget.value != null && !listed.some((v) => String(v) === String(widget.value)) ? [widget.value, ...listed] : listed;
    const select = (
      <select value={String(widget.value ?? '')} disabled={disabled} onChange={(e) => commit(values.find((v) => String(v) === e.target.value) ?? e.target.value, e.nativeEvent)} style={lg ? { ...LG_INPUT, appearance: 'none' } : undefined} className={lg ? undefined : CARD.select}>
        {values.map((v) => <option key={String(v)} value={String(v)}>{String(v)}</option>)}
      </select>
    );
    // The browser's own arrow hugs the edge; draw the app's, where every other dropdown has it.
    control = lg ? select : (
      <span className="panel-combo relative w-40 shrink-0">
        {select}
        <span className="panel-combo-chevron pointer-events-none absolute inset-y-0 right-0 flex items-center px-2 text-slate-400"><ChevronDownIcon className="h-5 w-5" /></span>
      </span>
    );
  } else if (widget.type === 'number' || widget.type === 'slider' || widget.type === 'knob') {
    control = (
      <input type="number" inputMode="decimal" disabled={disabled} defaultValue={String(widget.value ?? 0)} key={String(widget.value)}
        step={widget.options?.step2 ?? (widget.options?.step ? widget.options.step / 10 : 'any')} min={widget.options?.min} max={widget.options?.max}
        onBlur={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) commit(roundNumber(v, widget.options), e.nativeEvent); }}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        style={lg ? LG_INPUT : undefined} className={lg ? undefined : CARD.input} />
    );
  } else if (widget.type === 'toggle' || widget.type === 'boolean') {
    const on = !!widget.value;
    const text = on ? widget.options?.on ?? 'true' : widget.options?.off ?? 'false';
    control = (
      <button type="button" role="switch" aria-checked={on} disabled={disabled} onClick={(e) => commit(!on, e.nativeEvent)}
        style={lg ? { ...LG_INPUT, textAlign: 'right', cursor: 'pointer' } : undefined}
        className={lg ? undefined : `rounded-full px-3 py-1 text-xs ${on ? 'bg-cyan-500/30 text-cyan-100' : 'bg-slate-800 text-slate-400'}`}>
        {String(text)}
      </button>
    );
  } else if (widget.type === 'text' || widget.type === 'string') {
    control = (
      <input type="text" disabled={disabled} defaultValue={String(widget.value ?? '')} key={String(widget.value)}
        onBlur={(e) => { if (e.target.value !== String(widget.value ?? '')) commit(e.target.value, e.nativeEvent); }}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
        style={lg ? LG_INPUT : undefined} className={lg ? undefined : CARD.input} />
    );
  } else {
    control = <span style={lg ? LG_INPUT : undefined} className={lg ? undefined : 'truncate text-xs text-slate-400'}>{typeof widget.value === 'object' ? '…' : String(widget.value ?? '')}</span>;
  }
  return lg
    ? <label {...stop} style={LG_BAR}><span style={{ color: '#999', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</span>{control}</label>
    : <label {...stop} className={CARD.row}><span className={CARD.label}>{label}</span>{control}</label>;
}
