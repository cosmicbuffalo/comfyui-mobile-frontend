// The node as its extension's author saw it on the desktop canvas: title bar,
// slots, then every visible widget at the position LiteGraph gives it, with
// DOM widgets at their real size. Used by the full panel view (interactive)
// and the card's preview tile (scaled down, inert).

import { useMemo } from 'react';
import { arrangeWidgets, drawsOnNode } from '@/domHost/layout';
import { LiteGraphConstants, type LGraphNode } from '@/domHost/runtime/litegraph';
import { CanvasWidget, DomWidgetSlot, MarkdownPanelWidget, PanelWidgetControl } from './panelWidgets';
import { isBasicWidget } from './panelWidgetActions';
import { NodeSurface } from './NodeSurface';

const TITLE = LiteGraphConstants.NODE_TITLE_HEIGHT;
const SLOT = LiteGraphConstants.NODE_SLOT_HEIGHT;

export function NodeFace({ node, itemKey, version, disabled }: { node: LGraphNode; itemKey: string; version: number; disabled?: boolean }) {
  // `version` changes whenever the widget list or sizes may have.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout = useMemo(() => arrangeWidgets(node), [node, version]);
  const draws = drawsOnNode(node);
  const sockets = node.inputs.filter((i) => !i.widget);
  return (
    <div
      data-node-face=""
      style={{
        position: 'relative', width: layout.width, height: layout.height + TITLE,
        background: node.bgcolor ?? LiteGraphConstants.NODE_DEFAULT_BGCOLOR, color: LiteGraphConstants.NODE_TEXT_COLOR,
        borderRadius: LiteGraphConstants.ROUND_RADIUS, boxShadow: '0 4px 16px rgba(0,0,0,0.5)', font: '14px Arial, sans-serif',
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <div style={{ height: TITLE, display: 'flex', alignItems: 'center', gap: 8, padding: '0 10px', background: node.color ?? LiteGraphConstants.NODE_DEFAULT_COLOR, color: LiteGraphConstants.NODE_TITLE_COLOR, borderRadius: `${LiteGraphConstants.ROUND_RADIUS}px ${LiteGraphConstants.ROUND_RADIUS}px 0 0`, whiteSpace: 'nowrap', overflow: 'hidden' }}>
        <span style={{ width: 10, height: 10, borderRadius: 5, background: node.boxcolor ?? LiteGraphConstants.NODE_DEFAULT_BOXCOLOR, flex: 'none' }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.getTitle()}</span>
      </div>
      <div style={{ position: 'absolute', top: TITLE, left: 0, right: 0, bottom: 0 }}>
        {/* Stock's order: onDrawBackground, the widgets, onDrawForeground. */}
        {draws && <NodeSurface node={node} itemKey={itemKey} top={0} height={layout.height} width={layout.width} layer="background" interactive={!disabled} style={{ position: 'absolute', top: 0, left: 0 }} />}
        {Array.from({ length: layout.slotRows }, (_, row) => (
          <div key={row} style={{ position: 'absolute', top: row * SLOT, left: 0, right: 0, height: SLOT, display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, padding: '0 6px', pointerEvents: 'none' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {sockets[row] && <><Dot connected={sockets[row].link != null} />{sockets[row].label ?? sockets[row].localized_name ?? sockets[row].name}</>}
            </span>
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {node.outputs[row] && <>{node.outputs[row].label ?? node.outputs[row].localized_name ?? node.outputs[row].name}<Dot connected={!!node.outputs[row].links?.length} /></>}
            </span>
          </div>
        ))}
        {layout.widgets.map(({ widget, y, height, dom }) => {
          if (dom && widget.element) {
            const margin = widget.margin ?? 10;
            if (widget.__markdown) return <MarkdownPanelWidget key={widget.id ?? widget.name} widget={widget} itemKey={itemKey} disabled={disabled} frame={{ position: 'absolute', top: y + margin, left: margin, width: (widget.width ?? layout.width) - margin * 2, height: Math.max(0, height - margin * 2) }} />;
            return <DomWidgetSlot key={widget.id ?? widget.name} widget={widget} itemKey={itemKey} style={{ position: 'absolute', top: y + margin, left: margin, width: (widget.width ?? layout.width) - margin * 2, height: Math.max(0, height - margin * 2) }} />;
          }
          const style: React.CSSProperties = { position: 'absolute', top: y + 2, left: 15, width: layout.width - 30, height: height - 4 };
          if (isBasicWidget(widget)) return <div key={widget.id ?? widget.name} style={style}><PanelWidgetControl node={node} widget={widget} variant="litegraph" disabled={disabled} /></div>;
          if (typeof widget.draw === 'function') return <div key={widget.id ?? widget.name} style={{ ...style, left: 0, width: layout.width }}><CanvasWidget node={node} widget={widget} width={layout.width} height={height - 4} /></div>;
          return <div key={widget.id ?? widget.name} style={style}><PanelWidgetControl node={node} widget={widget} variant="litegraph" disabled={disabled} /></div>;
        })}
        {draws && <NodeSurface node={node} itemKey={itemKey} top={0} height={layout.height} width={layout.width} layer="foreground" interactive={false} style={{ position: 'absolute', top: 0, left: 0 }} />}
      </div>
    </div>
  );
}

function Dot({ connected }: { connected: boolean }) {
  return <span style={{ width: 10, height: 10, borderRadius: 5, flex: 'none', background: connected ? '#9A9' : 'transparent', border: '2px solid #9A9', boxSizing: 'border-box' }} />;
}
