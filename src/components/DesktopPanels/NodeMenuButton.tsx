// The ⋯ button that opens a node's right-click entries from its extensions
// (stock shows them in the canvas's node menu, which this app has no canvas for).

import { useMemo } from 'react';
import { useI18n } from '@/i18n';
import { hasNodeMenu, nodeMenuItems } from '@/domHost/nodeMenu';
import { showContextMenu } from '@/domHost/runtime/chrome';
import type { LGraphNode } from '@/domHost/runtime/litegraph';
import { EllipsisIcon } from '@/components/icons';
import { isSetGetNode } from '@/utils/setGetNodes';
import type { WorkflowNode } from '@/api/types';

export function NodeMenuButton({ node, itemKey, className }: { node: LGraphNode; itemKey: string; className?: string }) {
  const { t } = useI18n();
  // Set and Get relays are drawn by this app, and their pack's menu entries
  // act on the desktop canvas (drawing the hidden link, adding a paired node),
  // which there is none of here: offering them would be offering nothing.
  const relay = isSetGetNode({ type: node.type } as WorkflowNode);
  // Built once here to know whether there is anything to open (a pack may
  // hook every node and add nothing to this one), and again on each open,
  // since entries can depend on the node's state.
  const any = useMemo(() => !relay && hasNodeMenu(node) && nodeMenuItems(node, itemKey).length > 0, [relay, node, itemKey]);
  if (!any) return null;
  return (
    <button
      type="button"
      className={className ?? 'desktop-panel-menu rounded-md p-1.5 text-slate-400 hover:text-slate-200'}
      aria-label={t('Node actions')}
      title={t('Node actions')}
      onClick={(event) => {
        const items = nodeMenuItems(node, itemKey);
        if (items.length) showContextMenu(items, { title: node.getTitle(), node, event: event.nativeEvent, extra: node });
      }}
    >
      <EllipsisIcon className="h-4 w-4" />
    </button>
  );
}
