import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadLineageRegistryFromServer, saveLineageRegistryToServer } from '@/api/client';
import { useWorkflowLineageStore } from '@/hooks/useWorkflowLineage';
import type { LineageRecord, LineageRegistry } from '@/utils/workflowLineage';

vi.mock('@/api/client', () => ({
  loadLineageRegistryFromServer: vi.fn(),
  saveLineageRegistryToServer: vi.fn(),
}));

const mockLoad = vi.mocked(loadLineageRegistryFromServer);
const mockSave = vi.mocked(saveLineageRegistryToServer);

function lineage(id: string, bookmarks: string[] = [], updatedAt = 1): LineageRecord {
  return {
    id,
    members: [{ id: `${id}-m`, parent: null, fingerprint: id, identity: [`1:${id}`], createdAt: 1 }],
    bookmarks,
    createdAt: 1,
    updatedAt,
  };
}

describe('lineage registry save', () => {
  let file: LineageRegistry | null;

  beforeEach(() => {
    file = null;
    mockLoad.mockReset();
    mockSave.mockReset();
    mockLoad.mockImplementation(async () => file);
    mockSave.mockImplementation(async (registry) => {
      file = registry as LineageRegistry;
    });
  });

  it('keeps families another device wrote since this one read the file', async () => {
    useWorkflowLineageStore.setState({
      registry: { version: 1, lineages: [lineage('local')] },
      serverSynced: true,
      serverDirty: true,
    });
    file = { version: 1, lineages: [lineage('other-device')] };

    await useWorkflowLineageStore.getState().syncToServer();

    expect(file?.lineages.map((entry) => entry.id).sort()).toEqual(['local', 'other-device']);
    expect(useWorkflowLineageStore.getState().registry.lineages.map((entry) => entry.id).sort())
      .toEqual(['local', 'other-device']);
    expect(useWorkflowLineageStore.getState().serverDirty).toBe(false);
  });

  it('writes nothing when the file cannot be read', async () => {
    mockLoad.mockResolvedValue(undefined);
    useWorkflowLineageStore.setState({
      registry: { version: 1, lineages: [lineage('local')] },
      serverSynced: true,
      serverDirty: true,
    });

    await useWorkflowLineageStore.getState().syncToServer();

    expect(mockSave).not.toHaveBeenCalled();
    expect(useWorkflowLineageStore.getState().serverDirty).toBe(true);
  });
});
