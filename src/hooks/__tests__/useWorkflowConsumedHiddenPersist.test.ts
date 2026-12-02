import { describe, expect, it } from 'vitest';
import { useWorkflowStore } from '@/hooks/useWorkflow';

describe('workflow store persistence of a consumed hidden input', () => {
  it('keeps the active tab\'s mark across a reload, as parked tabs keep theirs in their snapshot', () => {
    const partialize = useWorkflowStore.persist.getOptions().partialize!;
    const persisted = partialize({ ...useWorkflowStore.getState(), consumedHiddenInput: true }) as { consumedHiddenInput?: boolean };
    expect(persisted.consumedHiddenInput).toBe(true);
  });
});
