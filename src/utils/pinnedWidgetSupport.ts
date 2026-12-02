/** Whether WidgetControl can render this widget in the shared pinned editor. */
export function supportsPinnedWidgetEditor(type: string, options?: unknown): boolean {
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
