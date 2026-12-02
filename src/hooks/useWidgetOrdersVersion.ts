import { useSyncExternalStore } from 'react';
import { subscribeWidgetOrders, widgetOrdersVersion } from '@/utils/workflowInputs/widgetOrders';

/**
 * Changes when the extension host publishes where a node saves its values,
 * so values read from widgets_values are read again in that order.
 */
export function useWidgetOrdersVersion(): number {
  return useSyncExternalStore(subscribeWidgetOrders, widgetOrdersVersion, widgetOrdersVersion);
}
