import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshOutputsPanelIfMatched } from '@/hooks/useWebSocket';
import { useNavigationStore } from '@/hooks/useNavigation';
import { useDeskLayoutStore } from '@/hooks/useDeskLayout';
import { useOutputsStore } from '@/hooks/useOutputs';
import type { HistoryOutputImage } from '@/api/types';

const saved = (subfolder: string, type: HistoryOutputImage['type'] = 'output') =>
  ({ filename: 'a_00001_.png', subfolder, type }) as HistoryOutputImage;

describe('refreshOutputsPanelIfMatched', () => {
  let fetchFiles: ReturnType<typeof vi.fn<(options?: { quiet?: boolean }) => Promise<void>>>;
  let original: (options?: { quiet?: boolean }) => Promise<void>;

  beforeEach(() => {
    original = useOutputsStore.getState().fetchFiles;
    fetchFiles = vi.fn(async () => {});
    useOutputsStore.setState({ fetchFiles, source: 'output', currentFolder: 'wan', listingStale: false });
    useNavigationStore.setState({ currentPanel: 'workflow' });
    useDeskLayoutStore.setState({ outputsOpen: false });
  });

  afterEach(() => {
    useOutputsStore.setState({ fetchFiles: original, listingStale: false });
  });

  it('quietly reloads the Outputs panel, keeping the grid and its scroll', () => {
    useNavigationStore.setState({ currentPanel: 'outputs' });
    refreshOutputsPanelIfMatched([saved('wan')]);
    expect(fetchFiles).toHaveBeenCalledTimes(1);
    expect(fetchFiles).toHaveBeenCalledWith({ quiet: true });
  });

  it('refreshes the desktop Outputs drawer beside another panel', () => {
    useDeskLayoutStore.setState({ outputsOpen: true });
    refreshOutputsPanelIfMatched([saved('wan')]);
    expect(fetchFiles).toHaveBeenCalledWith({ quiet: true });
  });

  it('marks the listing stale instead when Outputs is not on screen', () => {
    refreshOutputsPanelIfMatched([saved('wan')]);
    expect(fetchFiles).not.toHaveBeenCalled();
    expect(useOutputsStore.getState().listingStale).toBe(true);
  });

  it('refreshes for files saved below the viewed folder, so folder rows update', () => {
    useDeskLayoutStore.setState({ outputsOpen: true });
    refreshOutputsPanelIfMatched([saved('wan/shots')]);
    expect(fetchFiles).toHaveBeenCalledTimes(1);
  });

  it('refreshes the root for files saved anywhere in that source', () => {
    useDeskLayoutStore.setState({ outputsOpen: true });
    useOutputsStore.setState({ currentFolder: null });
    refreshOutputsPanelIfMatched([saved('deep/nested')]);
    expect(fetchFiles).toHaveBeenCalledTimes(1);
  });

  it('ignores sibling folders that only share a prefix, and other sources', () => {
    useDeskLayoutStore.setState({ outputsOpen: true });
    refreshOutputsPanelIfMatched([saved('wan2'), saved('wan', 'input')]);
    expect(fetchFiles).not.toHaveBeenCalled();
    expect(useOutputsStore.getState().listingStale).toBe(false);
  });
});
