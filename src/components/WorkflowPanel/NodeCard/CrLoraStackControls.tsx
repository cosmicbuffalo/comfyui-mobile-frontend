import type { ReactNode } from 'react';
import { LoraRow } from '@/components/InputControls/LoraRow';
import { WidgetControl } from '@/components/InputControls/WidgetControl';
import type { RenderWidgetDescriptor, WidgetExtras } from './nodeControls';

interface CrLoraStackControlsProps {
  disabled: boolean;
  widgets: readonly RenderWidgetDescriptor[];
  widgetExtras: (widget: RenderWidgetDescriptor, options?: RenderWidgetDescriptor['options']) => WidgetExtras;
  onWidgetChange: (widget: RenderWidgetDescriptor) => (value: unknown) => void;
}

function getGroupMeta(name: string): { index: number; base: string } | null {
  const match = name.match(/^(.*?)[_\s-]?(\d+)$/);
  if (!match) return null;
  const index = Number.parseInt(match[2], 10);
  if (!Number.isFinite(index)) return null;
  const base = match[1].trim().replace(/[_\s-]+$/, '').toLowerCase();
  if (!base) return null;
  return { index, base };
}

function getSwitchValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['on', 'true', 'yes', '1'].includes(normalized)) return true;
    if (['off', 'false', 'no', '0'].includes(normalized)) return false;
  }
  return Boolean(value);
}

function buildSwitchValue(current: unknown, enabled: boolean): unknown {
  if (typeof current === 'boolean') return enabled;
  if (typeof current === 'number') return enabled ? 1 : 0;
  if (typeof current === 'string') {
    const normalized = current.trim().toLowerCase();
    if (normalized === 'on' || normalized === 'off') {
      return enabled ? 'On' : 'Off';
    }
    if (normalized === 'true' || normalized === 'false') {
      return enabled ? 'true' : 'false';
    }
    if (normalized === 'yes' || normalized === 'no') {
      return enabled ? 'Yes' : 'No';
    }
  }
  return enabled;
}

function loraDisplayOptions(widget: RenderWidgetDescriptor): RenderWidgetDescriptor['options'] {
  const groupMeta = getGroupMeta(widget.name);
  const isLoraField = Boolean(groupMeta && groupMeta.base.includes('lora'));
  if (!isLoraField) return widget.options;
  if (Array.isArray(widget.options)) {
    return {
      options: widget.options,
      stripSafetensorsSuffix: true
    };
  }
  if (widget.options && typeof widget.options === 'object') {
    return {
      ...widget.options,
      stripSafetensorsSuffix: true
    };
  }
  return { stripSafetensorsSuffix: true };
}

export function CrLoraStackControls({ disabled, widgets, widgetExtras, onWidgetChange }: CrLoraStackControlsProps): ReactNode {
  const grouped = new Map<number, RenderWidgetDescriptor[]>();
  const ungrouped: RenderWidgetDescriptor[] = [];
  for (const widget of widgets) {
    const meta = getGroupMeta(widget.name);
    if (!meta) {
      ungrouped.push(widget);
      continue;
    }
    const current = grouped.get(meta.index) ?? [];
    current.push(widget);
    grouped.set(meta.index, current);
  }
  const groups = Array.from(grouped.entries()).sort((a, b) => a[0] - b[0]);
  const widgetKey = (widget: RenderWidgetDescriptor, prefix: string) => `${prefix}-${widget.source}-${widget.widgetIndex}-${widget.name}`;
  // Pins, row menus, errors and promotion still belong to each widget, and a
  // pinned LoRA picker keeps its display options.
  const extras = (widget: RenderWidgetDescriptor) => widgetExtras(widget, loraDisplayOptions(widget));
  return (
    <>
      <div className="space-y-3">
        {groups.map(([index, group]) => {
          const part = (base: string) => group.find((widget) => getGroupMeta(widget.name)?.base === base);
          const switchWidget = part('switch');
          const loraWidget = part('lora_name');
          const modelWidget = part('model_weight');
          const clipWidget = part('clip_weight');
          const rest = group.filter((widget) => ![switchWidget, loraWidget, modelWidget, clipWidget].includes(widget));
          const numberField = (widget: RenderWidgetDescriptor) => ({
            ...extras(widget), name: widget.name, value: Number(widget.value), options: widget.options as Record<string, unknown>,
            onChange: onWidgetChange(widget),
          });
          if (!loraWidget || !modelWidget) return null;
          return (
            <div key={`cr-lora-stack-group-${index}`} className="space-y-2">
              <LoraRow
                index={index - 1}
                disabled={disabled}
                enabled={switchWidget ? {
                  value: getSwitchValue(switchWidget.value),
                  onChange: (next) => onWidgetChange(switchWidget)(buildSwitchValue(switchWidget.value, next)),
                } : undefined}
                lora={{ ...extras(loraWidget), name: loraWidget.name, value: String(loraWidget.value ?? ''), options: loraDisplayOptions(loraWidget), onChange: onWidgetChange(loraWidget) }}
                strength={numberField(modelWidget)}
                clipStrength={clipWidget ? numberField(clipWidget) : undefined}
              />
              {rest.map((widget) => (
                <WidgetControl
                  key={widgetKey(widget, 'cr-lora-widget')}
                  name={widget.name}
                  type={widget.type}
                  value={widget.value}
                  options={loraDisplayOptions(widget)}
                  onChange={onWidgetChange(widget)}
                  disabled={disabled}
                  {...extras(widget)}
                />
              ))}
            </div>
          );
        })}
      </div>
      {ungrouped.map((widget) => (
        <div key={widgetKey(widget, 'cr-lora-ungrouped')} className={disabled ? 'opacity-80' : ''}>
          <WidgetControl
            name={widget.name}
            type={widget.type}
            value={widget.value}
            options={loraDisplayOptions(widget)}
            onChange={onWidgetChange(widget)}
            disabled={disabled}
            {...extras(widget)}
          />
        </div>
      ))}
    </>
  );
}
