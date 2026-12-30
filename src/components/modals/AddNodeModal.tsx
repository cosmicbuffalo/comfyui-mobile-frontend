import { useEffect, useMemo, useRef, useState } from 'react';
import { CORE_FRONTEND_TYPES, listFrontendNodeTypes, newFrontendNode, type FrontendNodeType, type NewNodeState } from '@/domHost/frontendNodes';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { useConnectionSectionFoldsStore } from '@/hooks/useConnectionSectionFolds';
import { prettyPackName } from '@/utils/search';
import { resolveNodeTypeDisplayName, searchAndSortNodeTypes } from '@/utils/nodeTypeSearch';
import { NodeTypeSearchResult } from './NodeTypeSearchResult';
import { SearchActionModal } from './SearchActionModal';
import { SearchEmptyState } from './SearchEmptyState';
import { useI18n } from '@/i18n';

interface AddNodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  addInGroupId?: number | null;
  addInSubgraphId?: string | null;
  onNodeAdded?: (nodeId: number) => void;
}

export function AddNodeModal({ isOpen, onClose, addInGroupId = null, addInSubgraphId = null, onNodeAdded }: AddNodeModalProps) {
  const { t } = useI18n();
  const nodeTypes = useWorkflowStore((s) => s.nodeTypes);
  const addNode = useWorkflowStore((s) => s.addNode);
  const scrollToNode = useWorkflowStore((s) => s.scrollToNode);
  const expandConnectionsSection = useConnectionSectionFoldsStore((s) => s.expand);
  const [searchQuery, setSearchQuery] = useState('');
  const [frontendTypes, setFrontendTypes] = useState<readonly FrontendNodeType[]>(CORE_FRONTEND_TYPES);
  const [loadingType, setLoadingType] = useState<string | null>(null);
  const [failedType, setFailedType] = useState<string | null>(null);
  // Counts up when the menu closes, so a pack still loading then adds nothing.
  const closes = useRef(0);

  useEffect(() => {
    if (!isOpen) return;
    let live = true;
    void listFrontendNodeTypes().then((types) => { if (live) setFrontendTypes(types); });
    return () => { live = false; };
  }, [isOpen]);

  const allTypes = useMemo(() => {
    if (!nodeTypes) return [];
    return Object.entries(nodeTypes).map(([name, def], index) => ({
      index,
      name,
      displayName: resolveNodeTypeDisplayName(def, name),
      pack: prettyPackName(String(def.python_module ?? def.category?.split('/')[0] ?? 'Core')),
      category: String(def.category ?? 'Other'),
      description: String(def.description ?? ''),
      frontend: undefined as FrontendNodeType | undefined
    })).concat(frontendTypes.filter(({ type }) => !nodeTypes[type]).map((frontend, index) => ({
      index: Object.keys(nodeTypes).length + index,
      name: frontend.type,
      displayName: frontend.displayName,
      pack: frontend.pack ? prettyPackName(frontend.pack) : 'Core',
      category: frontend.category,
      description: '',
      frontend
    })));
  }, [nodeTypes, frontendTypes]);

  const filteredTypes = useMemo(() => {
    return searchAndSortNodeTypes(
      allTypes,
      searchQuery,
      (item) => ({
        displayName: item.displayName,
        typeName: item.name,
        category: item.category,
        pack: item.pack
      }),
      (item) => item.index
    );
  }, [allTypes, searchQuery]);

  // A pack's own node: its scripts have to run before its class can build one.
  const handleSelectFrontendType = async (frontend: FrontendNodeType) => {
    if (loadingType) return;
    const { activeSessionId } = useWorkflowStore.getState();
    const opened = closes.current;
    setFailedType(null);
    setLoadingType(frontend.type);
    let state: NewNodeState | null = null;
    try {
      state = await newFrontendNode(frontend);
    } catch (error) {
      console.error(`Could not build ${frontend.type}`, error);
    }
    if (closes.current !== opened) return;
    setLoadingType(null);
    if (useWorkflowStore.getState().activeSessionId !== activeSessionId) return;
    if (state) handleSelectType(frontend.type, state);
    else setFailedType(frontend.type);
  };

  const handleSelectType = (typeName: string, newNodeState?: NewNodeState) => {
    // A pack still loading for an earlier tap must not add its node too.
    closes.current += 1;
    setLoadingType(null);
    const options =
      addInGroupId == null && addInSubgraphId == null && !newNodeState
        ? undefined
        : { ...(newNodeState && { newNodeState }), ...(addInGroupId == null ? {} : { inGroupId: addInGroupId }), ...(addInSubgraphId == null ? {} : { inSubgraphId: addInSubgraphId }) };
    const newId = addNode(typeName, options);
    onClose();
    // Clear the search so the menu opens fresh next time.
    setSearchQuery('');
    if (newId !== null) {
      onNodeAdded?.(newId);
      const itemKey =
        useWorkflowStore.getState().workflow?.nodes.find((node) => node.id === newId)
          ?.itemKey ?? null;
      if (itemKey) {
        // A freshly added node opens with its connections section expanded so the
        // user can wire it up immediately.
        expandConnectionsSection(itemKey);
        scrollToNode(itemKey);
      }
    }
  };

  return (
    <SearchActionModal
      isOpen={isOpen}
      onClose={() => { closes.current += 1; setLoadingType(null); setFailedType(null); onClose(); }}
      title={t('Add node')}
      searchQuery={searchQuery}
      onSearchQueryChange={setSearchQuery}
      searchPlaceholder={t('Search node types...')}
    >
      <div className="flex-1 overflow-auto bg-slate-950/88">
        {failedType && (
          <p role="alert" className="add-node-error px-4 pt-3 text-sm text-red-300">
            {t("{name} could not be added: its pack's scripts did not load.", { name: failedType })}
          </p>
        )}
        {filteredTypes.length === 0 && (
          <SearchEmptyState query={searchQuery} message={t('No matching node types found')} />
        )}
        <div className="px-3 pt-3 pb-20 flex flex-col gap-2">
          {filteredTypes.map((item) => (
            <NodeTypeSearchResult
              key={item.name}
              title={item.displayName}
              subtitle={loadingType === item.name ? t('Loading…') : item.pack || t('Core')}
              onSelect={() => { if (item.frontend) void handleSelectFrontendType(item.frontend); else handleSelectType(item.name); }}
            />
          ))}
        </div>
      </div>
    </SearchActionModal>
  );
}
