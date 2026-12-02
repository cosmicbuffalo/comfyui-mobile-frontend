import type { HistoryOutputImage } from '@/api/types';
import {
  buildViewerImages,
  type HistoryImageItem,
  type ViewerImage,
} from '@/utils/viewerImages';
import { dedupeQueueImages, getDisplayableQueueOutputs } from './queueUtils';

interface QueueViewerImageOptions {
  previewVisibility: Record<string, boolean>;
  previewVisibilityDefault: boolean;
  alt?: string;
}

function getQueueViewerOutputs(
  images: HistoryOutputImage[],
  previewsVisible: boolean,
): HistoryOutputImage[] {
  const uniqueImages = dedupeQueueImages(images).filter((image) => image.filename.trim());
  if (previewsVisible) return uniqueImages;

  const displayableImages = getDisplayableQueueOutputs(uniqueImages);
  const savedImages = displayableImages.filter((image) => image.type === 'output');
  return savedImages.length > 0 ? savedImages : displayableImages;
}

export function buildQueueViewerImages(
  items: HistoryImageItem[],
  {
    previewVisibility,
    previewVisibilityDefault,
    alt,
  }: QueueViewerImageOptions,
): ViewerImage[] {
  return items.flatMap((item) => {
    const previewsVisible = item.prompt_id
      ? previewVisibility[item.prompt_id] ?? previewVisibilityDefault
      : previewVisibilityDefault;
    const images = getQueueViewerOutputs(item.outputs?.images ?? [], previewsVisible);

    return buildViewerImages([{
      ...item,
      outputs: { images },
    }], { alt });
  });
}
