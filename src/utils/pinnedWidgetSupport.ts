/** Whether WidgetControl can render this widget in the shared pinned editor. */
export function supportsPinnedWidgetEditor(type: string, options?: unknown): boolean {
  // A pin reads by index from `widgets_values`, where a group child is not.
  if ((options as { __hostGroupChild?: boolean } | undefined)?.__hostGroupChild) return false;
  const normalizedType = type.toUpperCase();
  // An INT drawn as a colour picker renders ColorControl, which the pin
  // overlay's modal contract does not reach.
  if (normalizedType === 'INT' && (options as { display?: unknown } | undefined)?.display === 'color') {
    return false;
  }
  if (['STRING', 'INT', 'FLOAT', 'BOOLEAN', 'COMBO'].includes(normalizedType)) {
    return true;
  }
  if (Array.isArray(options)) return true;
  return Boolean(
    options
    && typeof options === 'object'
    && Array.isArray((options as { options?: unknown }).options),
  );
}
