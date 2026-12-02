import { useMemo, useState } from 'react';
import { Dialog } from '@/components/modals/Dialog';
import { ExternalLinkIcon } from '@/components/icons';
import type { WorkflowGroup, WorkflowNode } from '@/api/types';
import { useWorkflowStore } from '@/hooks/useWorkflow';
import { collectBypassGroupTargetNodes } from '@/utils/workflowHierarchy';
import { planFastGroupToggle, rgthreeToggleModeOff } from '@/utils/rgthreeModes';
import { findLayoutPath } from '@/utils/layoutTraversal';
import { getGroupKey } from '@/utils/mobileLayout';
import { themeColors } from '@/theme/colors';
import {
  cssColorToHex,
  hexToHsl,
  normalizeColorTokens,
  normalizeHexColor
} from '@/utils/colorUtils';
import { requireHierarchicalKey } from '@/utils/itemKeys';
import { useI18n } from '@/i18n';
import {
  controlLabelClassName,
  controlModalFocusClassName,
  controlModalInputBaseClassName,
  controlNestedSurfaceClassName,
  controlToggleButtonClassName,
} from '@/components/InputControls/controlStyles';
import { revealJumpTarget } from '@/utils/workflowJumpDom';

interface FastGroupsBypasserControlsProps {
  node: WorkflowNode;
  isBypassed: boolean;
  showFastGroupConfig: boolean;
  setShowFastGroupConfig: (open: boolean) => void;
}

interface FastGroupToggleEntry {
  key: string;
  label: string;
  itemKey: string;
  color?: string;
  subgraphId: string | null;
  isEngaged: boolean;
  isDisabled: boolean;
  group: WorkflowGroup;
}

interface FastGroupDraft {
  matchColors: string;
  matchTitle: string;
  showAllGraphs: boolean;
  sort: string;
  customSortAlphabet: string;
  toggleRestriction: string;
  showNav: boolean;
}

interface FastGroupDraftState {
  properties: WorkflowNode['properties'];
  draft: FastGroupDraft;
}

function readStringProperty(properties: Record<string, unknown>, key: string, fallback: string): string {
  const value = properties[key];
  return typeof value === 'string' ? value : fallback;
}

function readBooleanProperty(properties: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = properties[key];
  return typeof value === 'boolean' ? value : fallback;
}

function buildFastGroupDraft(properties: Record<string, unknown>): FastGroupDraft {
  return {
    matchColors: readStringProperty(properties, 'matchColors', ''),
    matchTitle: readStringProperty(properties, 'matchTitle', ''),
    showAllGraphs: readBooleanProperty(properties, 'showAllGraphs', true),
    sort: readStringProperty(properties, 'sort', 'position') || 'position',
    customSortAlphabet: readStringProperty(properties, 'customSortAlphabet', ''),
    toggleRestriction: readStringProperty(properties, 'toggleRestriction', 'default') || 'default',
    showNav: readBooleanProperty(properties, 'showNav', false),
  };
}

export function FastGroupsBypasserControls({
  node,
  isBypassed,
  showFastGroupConfig,
  setShowFastGroupConfig
}: FastGroupsBypasserControlsProps) {
  const { t } = useI18n();
  const workflow = useWorkflowStore((state) => state.workflow);
  const scopeStack = useWorkflowStore((state) => state.scopeStack);
  const mobileLayout = useWorkflowStore((state) => state.mobileLayout);
  const itemKeyByPointer = useWorkflowStore((state) => state.itemKeyByPointer);
  const updateNodeProperties = useWorkflowStore((state) => state.updateNodeProperties);
  const setContainerModes = useWorkflowStore((state) => state.setContainerModes);
  const setItemCollapsed = useWorkflowStore((state) => state.setItemCollapsed);
  const setItemHidden = useWorkflowStore((state) => state.setItemHidden);
  const navigateToSubgraphTrail = useWorkflowStore((state) => state.navigateToSubgraphTrail);
  const nodeHierarchicalKey = requireHierarchicalKey(node.itemKey, `node ${node.id}`);
  const [fastGroupDraftState, setFastGroupDraftState] = useState<FastGroupDraftState>(() => ({
    properties: node.properties,
    draft: buildFastGroupDraft((node.properties ?? {}) as Record<string, unknown>),
  }));
  if (fastGroupDraftState.properties !== node.properties) {
    setFastGroupDraftState({
      properties: node.properties,
      draft: buildFastGroupDraft((node.properties ?? {}) as Record<string, unknown>),
    });
  }
  const fastGroupDraft = fastGroupDraftState.draft;
  const setFastGroupDraft = (updater: (current: FastGroupDraft) => FastGroupDraft) => {
    setFastGroupDraftState((current) => ({
      properties: current.properties,
      draft: updater(current.draft),
    }));
  };

  const fastGroupToggles = useMemo<FastGroupToggleEntry[]>(() => {
    if (!workflow) return [];

    const props = (node.properties ?? {}) as Record<string, unknown>;
    const matchColors = readStringProperty(props, 'matchColors', '');
    const matchTitle = readStringProperty(props, 'matchTitle', '');
    const showAllGraphs = readBooleanProperty(props, 'showAllGraphs', true);
    const sortMode = readStringProperty(props, 'sort', 'position') || 'position';
    const customSortAlphabet = readStringProperty(props, 'customSortAlphabet', '');

    const comfyGroupColors: Record<string, string> = themeColors.workflow.fastGroupBypassColors;

    const filterColors = matchColors
      .split(',')
      .map((color) => color.trim())
      .filter(Boolean)
      .flatMap((color) => normalizeColorTokens(color, comfyGroupColors));
    const filterColorSet = new Set(filterColors);
    const filterHueMatchers = filterColors
      .map((token) => normalizeHexColor(token) ?? cssColorToHex(token))
      .filter((hex): hex is string => Boolean(hex))
      .map((hex) => hexToHsl(hex))
      .filter((hsl): hsl is { h: number; s: number; l: number } => Boolean(hsl));

    let titleRegex: RegExp | null = null;
    if (matchTitle.trim()) {
      try {
        titleRegex = new RegExp(matchTitle, 'i');
      } catch (error) {
        console.error(error);
        return [];
      }
    }

    let customAlphabet: string[] | null = null;
    if (sortMode === 'custom alphabet') {
      const trimmed = customSortAlphabet.replace(/\n/g, '').trim().toLowerCase();
      if (trimmed) {
        customAlphabet = trimmed.includes(',')
          ? trimmed.split(',').map((entry) => entry.trim()).filter(Boolean)
          : trimmed.split('');
      }
      if (!customAlphabet?.length) {
        customAlphabet = null;
      }
    }

    const rootNodesById = new Map(workflow.nodes.map((workflowNode) => [workflowNode.id, workflowNode]));
    const subgraphNodesById = new Map<string, Map<number, WorkflowNode>>();
    for (const subgraph of workflow.definitions?.subgraphs ?? []) {
      subgraphNodesById.set(
        subgraph.id,
        new Map((subgraph.nodes ?? []).map((workflowNode) => [workflowNode.id, workflowNode]))
      );
    }

    const resolveNode = (nodeId: number, subgraphId: string | null): WorkflowNode | undefined => {
      if (subgraphId) {
        return subgraphNodesById.get(subgraphId)?.get(nodeId) ?? rootNodesById.get(nodeId);
      }
      return rootNodesById.get(nodeId);
    };

    const shouldIncludeGroup = (group: WorkflowGroup) => {
      if (filterColorSet.size > 0) {
        const groupTokens = group.color ? normalizeColorTokens(group.color, comfyGroupColors) : [];
        const groupHex = group.color ? normalizeHexColor(group.color) : null;
        const groupHsl = groupHex ? hexToHsl(groupHex) : null;
        const hasExactMatch = groupTokens.some((token) => filterColorSet.has(token)) ||
          (groupHex ? filterColorSet.has(groupHex) : false);
        const hasHueMatch = Boolean(
          groupHsl &&
            filterHueMatchers.some((matcher) => {
              const delta = Math.abs(matcher.h - groupHsl.h);
              const hueDelta = Math.min(delta, 360 - delta);
              return hueDelta <= 25;
            })
        );
        if (!hasExactMatch && !hasHueMatch) {
          return false;
        }
      }
      if (titleRegex && !titleRegex.test(group.title || '')) {
        return false;
      }
      return true;
    };

    const entries: FastGroupToggleEntry[] = [];
    const pushGroup = (group: WorkflowGroup, subgraphId: string | null) => {
      if (!shouldIncludeGroup(group)) return;
      const itemKey = requireHierarchicalKey(
        group.itemKey,
        `group ${group.id}${subgraphId ? ` in subgraph ${subgraphId}` : ' in root graph'}`
      );
      // Only the group's OWN scope, which is exactly what bypassAllInContainer
      // writes. A group holding a subgraph is bypassed through its placeholder
      // — pushing mode into the definition would drag every other instance of a
      // shared type along — so the inner nodes keep mode 0 whatever the group's
      // state. Reading them here left the switch stuck on: it never flipped,
      // and since its state decides the direction of the next press, the group
      // could be turned off and then never turned back on.
      const containerScopeId = subgraphId ?? null;
      const targetNodes = collectBypassGroupTargetNodes(
        workflow,
        group.id,
        subgraphId,
        { includeDescendantGroups: true },
      )
        .filter((target) => (target.subgraphId ?? null) === containerScopeId);
      // rgthree counts a group as on when any of its nodes is ALWAYS (mode 0).
      const isEngaged = targetNodes.some(
        (target) => resolveNode(target.nodeId, target.subgraphId)?.mode === 0,
      );
      entries.push({
        key: `${subgraphId ?? 'root'}-${group.id}`,
        label: group.title?.trim() || `Group ${group.id}`,
        itemKey,
        color: group.color,
        subgraphId,
        isEngaged,
        isDisabled: targetNodes.length === 0,
        group
      });
    };

    const currentScope = scopeStack[scopeStack.length - 1];
    const originScope = currentScope?.type === 'subgraph' ? currentScope.id : null;

    if (showAllGraphs) {
      for (const group of workflow.groups ?? []) {
        pushGroup(group, null);
      }
      for (const subgraph of workflow.definitions?.subgraphs ?? []) {
        for (const group of subgraph.groups ?? []) {
          pushGroup(group, subgraph.id);
        }
      }
    } else if (originScope) {
      const subgraph = workflow.definitions?.subgraphs?.find((entry) => entry.id === originScope);
      for (const group of subgraph?.groups ?? []) {
        pushGroup(group, originScope);
      }
    } else {
      for (const group of workflow.groups ?? []) {
        pushGroup(group, null);
      }
    }

    if (sortMode === 'alphanumeric') {
      entries.sort((a, b) => a.label.localeCompare(b.label));
    } else if (customAlphabet?.length) {
      entries.sort((a, b) => {
        const aLabel = a.label.toLowerCase();
        const bLabel = b.label.toLowerCase();
        let aIndex = -1;
        let bIndex = -1;
        for (const [index, alpha] of customAlphabet.entries()) {
          if (aIndex < 0 && aLabel.startsWith(alpha)) aIndex = index;
          if (bIndex < 0 && bLabel.startsWith(alpha)) bIndex = index;
          if (aIndex > -1 && bIndex > -1) break;
        }
        if (aIndex > -1 && bIndex > -1) {
          const result = aIndex - bIndex;
          return result === 0 ? aLabel.localeCompare(bLabel) : result;
        }
        if (aIndex > -1) return -1;
        if (bIndex > -1) return 1;
        return aLabel.localeCompare(bLabel);
      });
    } else {
      entries.sort((a, b) => {
        const aBound = a.group.bounding;
        const bBound = b.group.bounding;
        if (aBound[1] !== bBound[1]) return aBound[1] - bBound[1];
        return aBound[0] - bBound[0];
      });
    }

    return entries;
  }, [node, scopeStack, workflow]);

  const handleFastGroupToggle = (entry: FastGroupToggleEntry) => () => {
    if (isBypassed || entry.isDisabled) return;
    const changes = planFastGroupToggle(
      fastGroupToggles.filter((other) => !other.isDisabled),
      entry,
      String((node.properties as Record<string, unknown> | undefined)?.toggleRestriction ?? 'default'),
      rgthreeToggleModeOff(node.type),
    );
    setContainerModes(changes);
  };

  const handleJumpToGroup = (entry: FastGroupToggleEntry) => (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!workflow) return;

    const targetGroupKey = getGroupKey(entry.group.id, entry.subgraphId);
    const path = findLayoutPath(mobileLayout, ({ ref, currentSubgraphId }) => (
      ref.type === 'group' &&
      getGroupKey(ref.id, ref.subgraphId ?? currentSubgraphId) === targetGroupKey
    ));
    const subgraphTrail = path?.subgraphIds ?? (entry.subgraphId ? [entry.subgraphId] : []);

    for (const subgraphId of subgraphTrail) {
      const subgraphItemKey = workflow.definitions?.subgraphs?.find((subgraph) => subgraph.id === subgraphId)?.itemKey;
      if (!subgraphItemKey) continue;
      setItemHidden(subgraphItemKey, false);
      setItemCollapsed(subgraphItemKey, false);
    }
    for (const groupKey of path?.groupKeys ?? []) {
      const groupItemKey = itemKeyByPointer[groupKey];
      if (!groupItemKey) continue;
      setItemHidden(groupItemKey, false);
      setItemCollapsed(groupItemKey, false);
    }
    setItemHidden(entry.itemKey, false);
    setItemCollapsed(entry.itemKey, false);
    navigateToSubgraphTrail(subgraphTrail);

    // The shared jump waits for the group to be drawn in the scope just
    // travelled to, and corrects as the list settles around it.
    revealJumpTarget({ kind: 'group', groupKey: entry.itemKey });
  };

  const fieldClassName = `${controlModalInputBaseClassName} ${controlModalFocusClassName(false)}`;

  const applyFastGroupConfig = () => {
    if (isBypassed) return;
    const config = {
      matchColors: fastGroupDraft.matchColors,
      matchTitle: fastGroupDraft.matchTitle,
      showAllGraphs: fastGroupDraft.showAllGraphs,
      sort: fastGroupDraft.sort,
      customSortAlphabet: fastGroupDraft.customSortAlphabet,
      toggleRestriction: fastGroupDraft.toggleRestriction,
      showNav: fastGroupDraft.showNav,
    };
    updateNodeProperties(nodeHierarchicalKey, config);
    setShowFastGroupConfig(false);
  };

  if (fastGroupToggles.length === 0 && !showFastGroupConfig) return null;

  return (
    <>
      {fastGroupToggles.length > 0 && (
        <div className="fast-groups-controls mb-4">
          <div className="text-xs text-slate-400 mb-1.5 uppercase tracking-wide">
            {t('Groups')}
          </div>
          <div className="space-y-2">
            {fastGroupToggles.map((entry) => (
              <div
                key={entry.key}
                onClick={handleFastGroupToggle(entry)}
                className={[
                  'flex items-center justify-between gap-3 px-3 py-2',
                  controlNestedSurfaceClassName,
                  entry.isEngaged && !entry.isDisabled
                    ? 'border-cyan-400/60 bg-cyan-500/10 ring-1 ring-cyan-400/35'
                    : 'bg-slate-950/45 text-slate-400',
                  !entry.isEngaged && !entry.isDisabled ? 'opacity-80' : '',
                  isBypassed || entry.isDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                ].filter(Boolean).join(' ')}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="h-2.5 w-2.5 rounded-full ring-1 ring-white/20"
                    style={{
                      backgroundColor: entry.color || themeColors.workflow.defaultGroupDot,
                    }}
                  />
                  <span className={`text-sm font-medium truncate ${entry.isEngaged ? 'text-slate-100' : 'text-slate-300'}`}>
                    {entry.label}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={entry.isEngaged}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleFastGroupToggle(entry)();
                    }}
                    disabled={isBypassed || entry.isDisabled}
                    className={`relative inline-flex h-6 w-11 items-center ${controlToggleButtonClassName({
                      active: entry.isEngaged,
                      disabled: isBypassed || entry.isDisabled,
                    })} ${entry.isDisabled ? 'opacity-50' : ''}`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white transition ${
                        entry.isEngaged ? 'translate-x-5' : 'translate-x-1'
                      }`}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label={`Jump to ${entry.label}`}
                    title={`Jump to ${entry.label}`}
                    onClick={handleJumpToGroup(entry)}
                    className="h-8 w-8 inline-flex items-center justify-center rounded-lg border border-white/10 bg-slate-950/70 text-slate-300 transition-colors hover:bg-white/10 hover:text-cyan-200 active:scale-95"
                  >
                    <ExternalLinkIcon className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
      {showFastGroupConfig && (
        <Dialog
          onClose={() => setShowFastGroupConfig(false)}
          title={t('Edit bypasser config')}
          description={(
            <div className="mt-3 space-y-3 text-left">
              <label className="block">
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {t('Match colors')}
                </div>
                <input
                  type="text"
                  value={fastGroupDraft.matchColors}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, matchColors: event.target.value }))}
                  className={fieldClassName}
                  placeholder={t('Green, Yellow, #8A8')}
                />
              </label>
              <label className="block">
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {t('Match title')}
                </div>
                <input
                  type="text"
                  value={fastGroupDraft.matchTitle}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, matchTitle: event.target.value }))}
                  className={fieldClassName}
                  placeholder="ALGO"
                />
              </label>
              <label className="block">
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {t('Sort')}
                </div>
                <select
                  value={fastGroupDraft.sort}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, sort: event.target.value }))}
                  className={fieldClassName}
                >
                  <option value="position">{t('Position')}</option>
                  <option value="alphanumeric">{t('Alphanumeric')}</option>
                  <option value="custom alphabet">{t('Custom alphabet')}</option>
                </select>
              </label>
              <label className="block">
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {t('Custom alphabet')}
                </div>
                <input
                  type="text"
                  value={fastGroupDraft.customSortAlphabet}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, customSortAlphabet: event.target.value }))}
                  className={fieldClassName}
                  placeholder={t('ABCDEF or A,B,C')}
                />
              </label>
              <label className="block">
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
                  {t('Toggle restriction')}
                </div>
                <input
                  type="text"
                  value={fastGroupDraft.toggleRestriction}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, toggleRestriction: event.target.value }))}
                  className={fieldClassName}
                  placeholder={t('default')}
                />
              </label>
              <label className={`flex items-center justify-between px-3 py-2 text-slate-100 ${controlNestedSurfaceClassName}`}>
                <span className={`${controlLabelClassName} text-slate-100`}>{t('Show all graphs')}</span>
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-cyan-500"
                  checked={fastGroupDraft.showAllGraphs}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, showAllGraphs: event.target.checked }))}
                />
              </label>
              <label className={`flex items-center justify-between px-3 py-2 text-slate-100 ${controlNestedSurfaceClassName}`}>
                <span className={`${controlLabelClassName} text-slate-100`}>{t('Show nav')}</span>
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-cyan-500"
                  checked={fastGroupDraft.showNav}
                  onChange={(event) => setFastGroupDraft((current) => ({ ...current, showNav: event.target.checked }))}
                />
              </label>
            </div>
          )}
          actions={[
            {
              label: t('Cancel'),
              onClick: () => setShowFastGroupConfig(false),
              variant: 'secondary',
            },
            {
              label: t('Confirm'),
              onClick: applyFastGroupConfig,
              variant: 'primary',
              className: isBypassed ? 'cursor-not-allowed opacity-60' : undefined,
            },
          ]}
        />
      )}
    </>
  );
}
