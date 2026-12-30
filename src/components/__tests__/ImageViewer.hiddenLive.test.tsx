import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ImageViewer } from '@/components/ImageViewer';
import { useHistoryStore } from '@/hooks/useHistory';
import { useImageViewerStore } from '@/hooks/useImageViewer';
import { useOutputsStore } from '@/hooks/useOutputs';
import { useQueueStore } from '@/hooks/useQueue';
import { useShowHiddenStore } from '@/hooks/useShowHidden';
import { useWorkflowStore } from '@/hooks/useWorkflow';

vi.mock('@/components/ImageViewer/MediaViewer', () => ({ MediaViewer: () => null }));

it.each([
  [false, 'tucked-away', 'first.png'],
  [false, '.dotted', 'first.png'],
  [true, 'tucked-away', 'new.png'],
])('with hidden files showing: %s, a new image in %s leaves %s on screen', async (showHidden, folder, expected) => {
  useWorkflowStore.setState({ followQueue: true });
  useShowHiddenStore.setState({ showHidden });
  useOutputsStore.setState({ hiddenIds: ['output/tucked-away'] });
  useHistoryStore.setState({ history: [], hasMoreHistory: false });
  useQueueStore.setState({ livePromptOutputs: {} });
  useImageViewerStore.setState({ viewerOpen: true, viewerImages: [{ src: 'first.png', filename: 'first.png' }], viewerIndex: 0 });
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<ImageViewer onClose={vi.fn()} />));
    await act(async () => useQueueStore.setState({
      livePromptOutputs: { run: [{ filename: 'new.png', type: 'output', subfolder: folder }] },
    }));
    const { viewerImages, viewerIndex } = useImageViewerStore.getState();
    expect(viewerImages[viewerIndex]?.filename).toBe(expected);
  } finally {
    await act(async () => root.unmount());
  }
});
