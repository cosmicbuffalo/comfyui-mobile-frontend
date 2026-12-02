import type { HistoryEntry } from '@/hooks/useHistory';

// Re-export ViewerImage from canonical location
export type { ViewerImage } from '@/utils/viewerImages';

export type ItemStatus = 'pending' | 'running' | 'done';

export interface QueueItemData {
  number: number;
  prompt_id: string;
  prompt: Record<string, unknown>;
  extra: Record<string, unknown>;
  outputs_to_execute: string[];
}

export type UnifiedItemData = QueueItemData | HistoryEntry;

export interface UnifiedItem {
  id: string;
  status: ItemStatus;
  data: UnifiedItemData;
  timestamp?: number;
}

export function isHistoryEntryData(data: UnifiedItemData): data is HistoryEntry {
  return 'outputs' in data;
}
