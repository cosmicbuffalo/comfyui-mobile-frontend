import type { HistoryOutputImage } from '@/api/types';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  getImageUrl,
  getImagePreviewUrl,
  getMediaThumbnailUrl,
  getPlayableVideoUrl,
} from '@/api/client';
import { useGenerationSettingsStore } from '@/hooks/useGenerationSettings';
import { useImageViewerStore } from '@/hooks/useImageViewer';
import type { FrontendNodeMediaItem, FrontendNodeMediaPreview } from '@/utils/nodeFrontendPreviews';
import { isVideoFilename } from '@/utils/media';
import {
  reportVideoAutoplayRejection,
  reportVideoPlaybackIssue,
  videoErrorCode,
} from '@/utils/mediaDiagnostics';
import { useI18n } from '@/i18n';
import { MaskIcon } from '@/components/MaskEditor/icons';
import { useOutputsStore } from '@/hooks/useOutputs';
import { MediaStateControls } from '@/components/buttons/MediaStateControls';
import { contextualFileStateActions } from '@/utils/fileStateActions';
import { useHoverActionShortcuts } from '@/hooks/useHoverActionShortcuts';
import {
  FILE_STATE_FRAME_COLOR,
  FILE_STATE_OUTLINE_CLASS,
  REJECTED_MEDIA_CLASS,
  STATE_FRAME_INNER_CLASS,
  useFileStateFrame,
  stateFrameShadow,
} from '@/utils/fileStateOutline';
import { VideoPlaybackUnavailable } from '@/components/VideoPlaybackUnavailable';

export interface NodeCardBatchPreview {
  displaySrc: string;
  alt: string;
  mediaType?: 'image' | 'video';
  poster?: string;
  /**
   * Stable file id, set only for results that actually live on the server and
   * can therefore be marked (see FileItem.id / getHistoryImageFileId). Absent
   * for anything transient, which leaves the tile without state affordances.
   */
  fileId?: string;
}

interface NodeCardOutputPreviewProps {
  show: boolean;
  /** 3D outputs, drawn first under the same heading. */
  models?: ReactNode;
  previewImage: HistoryOutputImage | null;
  // When the node produced more than one output (a batch), these thumbnails are
  // tiled into two columns so the whole batch is visible at once. null/empty
  // falls back to the single-image preview below.
  previewImages?: NodeCardBatchPreview[] | null;
  /**
   * When set, an "Edit mask" affordance is drawn over the still preview. Only
   * passed for a LoadImage-style node, where the preview IS the node's input
   * and masking it is an edit to the workflow rather than to a result.
   */
  onEditMask?: () => void;
  editMaskLabel?: string;
  frontendPreview?: FrontendNodeMediaPreview | null;
  latentPreviewUrl?: string | null;
  // A batched run previews every image at once; `latentPreviewUrl` is the first
  // of them and this is the full set, with null for tiles yet to arrive.
  latentPreviewTiles?: (string | null)[] | null;
  previewText?: string | null;
  displayName: string;
  onImageClick?: () => void;
  onPreviewImageClick?: (index: number) => void;
  isExecuting: boolean;
  overallProgress: number | null;
  displayNodeProgress: number;
  videoAutoPlay?: boolean;
  videoLoop?: boolean;
  videoPlaybackRate?: number;
  onFrontendPreviewStateChange?: (change: {
    activeIndex?: number;
    playMode?: 'off' | 'loop' | 'cycle';
  }) => void;
}

function pauseOtherWorkflowPreviews(current: HTMLVideoElement): void {
  document.querySelectorAll<HTMLVideoElement>('video[data-workflow-output-video]').forEach((video) => {
    if (video !== current) video.pause();
  });
}

function WorkflowVideoPreview({
  src,
  poster,
  label,
  autoPlay,
  loop = false,
  playbackRate = 1,
  onEnded,
}: {
  src: string;
  /** Omitted rather than empty: poster="" makes the browser fetch the page URL. */
  poster?: string;
  label: string;
  autoPlay: boolean;
  loop?: boolean;
  playbackRate?: number;
  onEnded?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const lowResourceMode = useGenerationSettingsStore((s) => s.lowResourceMode);
  // Holds the failed element's MediaError code (null when it gave none).
  const [playbackError, setPlaybackError] = useState<{ code: number | null } | null>(null);
  const viewerOpen = useImageViewerStore((state) => state.viewerOpen);

  useEffect(() => {
    if (lowResourceMode) videoRef.current?.pause();
  }, [lowResourceMode]);

  useEffect(() => {
    if (viewerOpen) videoRef.current?.pause();
  }, [viewerOpen]);

  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  // A single visible video output mirrors the queue's arrival behavior: start
  // muted and inline when the browser permits it. The first intersection is the
  // arrival decision; a video produced in another panel or a folded/off-screen
  // card does not unexpectedly start later when the user returns. Any preview
  // is paused when it becomes hidden. Batch videos stay user-driven so one node
  // cannot start a wall of decoders.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const attemptAutoPlay = () => {
      if (lowResourceMode) return;
      if (useImageViewerStore.getState().viewerOpen) return;
      video.currentTime = 0;
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((error) => {
          reportVideoAutoplayRejection('workflow output preview', src, error);
        });
      }
    };

    if (typeof IntersectionObserver !== 'function') {
      if (autoPlay) attemptAutoPlay();
      return;
    }

    let arrivalObserved = false;
    const observer = new IntersectionObserver(([entry]) => {
      const visible = Boolean(entry?.isIntersecting && entry.intersectionRatio > 0);
      if (!visible) video.pause();
      if (arrivalObserved) return;
      arrivalObserved = true;
      if (visible && autoPlay) attemptAutoPlay();
    }, { threshold: 0.01 });
    observer.observe(video);
    return () => observer.disconnect();
  }, [autoPlay, src, lowResourceMode]);

  // WebKit can retain a decoder and its response after React removes a video.
  // Release both promptly when an output is replaced or its card unmounts.
  useEffect(() => {
    const video = videoRef.current;
    return () => {
      if (!video) return;
      video.pause();
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // Older WebKit builds can throw once the element has left the document.
      }
    };
  }, [src]);

  return (
    <div className="relative">
      <video
        key={src}
        ref={videoRef}
        data-workflow-output-video
        src={src}
        poster={poster}
        aria-label={label}
        className="w-full h-auto rounded-lg border border-white/10 bg-black"
        controls
        muted
        playsInline
        loop={loop}
        preload={autoPlay && !lowResourceMode ? 'metadata' : 'none'}
        onCanPlay={() => setPlaybackError(null)}
        onPlay={(event) => {
          setPlaybackError(null);
          pauseOtherWorkflowPreviews(event.currentTarget);
        }}
        onError={(event) => {
          reportVideoPlaybackIssue('workflow output preview', 'error', event.currentTarget);
          setPlaybackError({ code: videoErrorCode(event.currentTarget) });
        }}
        onStalled={(event) => {
          reportVideoPlaybackIssue('workflow output preview', 'stalled', event.currentTarget);
        }}
        onEnded={onEnded}
      />
      {playbackError && (
        <VideoPlaybackUnavailable
          errorCode={playbackError.code}
          className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center rounded-lg bg-black/75 px-4 text-center text-sm text-white"
        />
      )}
    </div>
  );
}

function FrontendMediaPlaylist({
  preview,
  displayName,
  onStateChange,
}: {
  preview: FrontendNodeMediaPreview;
  displayName: string;
  onStateChange?: NodeCardOutputPreviewProps['onFrontendPreviewStateChange'];
}) {
  const { t } = useI18n();
  const items = preview.playlist?.length ? preview.playlist : [preview];
  const requestedIndex = preview.activeIndex ?? 0;
  const initialIndex = Math.max(0, Math.min(items.length - 1, requestedIndex));
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);
  const [autoPlaySelection, setAutoPlaySelection] = useState(preview.autoPlay);
  const [playMode, setPlayMode] = useState(preview.playMode);
  // Label per playback mode, so the button text is a lookup rather than a
  // ternary chain that has to be re-read whenever a mode is added.
  const PLAY_MODE_LABEL_KEYS: Record<'off' | 'loop' | 'cycle', string> = {
    off: 'Play once',
    loop: 'Loop clip',
    cycle: 'Cycle scenes',
  };
  const selected: FrontendNodeMediaItem = items[selectedIndex] ?? items[0];

  // Follow persisted widget state that changes underneath an unchanged
  // playlist (undo/redo of a scene selection). Guarded on the previous prop
  // value so only an *external* change syncs: a local tap round-trips through
  // the store and arrives back equal, and must not cancel its own autoplay.
  const [syncedIndex, setSyncedIndex] = useState(initialIndex);
  if (syncedIndex !== initialIndex) {
    setSyncedIndex(initialIndex);
    if (initialIndex !== selectedIndex) {
      setSelectedIndex(initialIndex);
      setAutoPlaySelection(false);
    }
  }
  const [syncedPlayMode, setSyncedPlayMode] = useState(preview.playMode);
  if (syncedPlayMode !== preview.playMode) {
    setSyncedPlayMode(preview.playMode);
    setPlayMode(preview.playMode);
  }

  const select = (index: number, autoPlay = true) => {
    const next = Math.max(0, Math.min(items.length - 1, index));
    setSelectedIndex(next);
    setAutoPlaySelection(autoPlay);
    onStateChange?.({ activeIndex: next });
  };

  const advanceCycle = () => {
    if (playMode !== 'cycle' || items.length <= 1) return;
    select((selectedIndex + 1) % items.length);
  };

  const rotatePlayMode = () => {
    const modes = ['off', 'loop', 'cycle'] as const;
    const current = Math.max(0, modes.indexOf(playMode ?? 'off'));
    const next = modes[(current + 1) % modes.length];
    setPlayMode(next);
    onStateChange?.({ playMode: next });
  };

  return (
    <div>
      {selected.mediaType === 'video' ? (
        <WorkflowVideoPreview
          key={selected.src}
          src={selected.src}
          poster={selected.poster}
          label={`${displayName} video preview`}
          autoPlay={autoPlaySelection || selected.autoPlay}
          loop={playMode === 'loop' || (playMode === 'cycle' && items.length === 1)
            || (playMode == null && selected.loop)}
          playbackRate={selected.playbackRate}
          onEnded={advanceCycle}
        />
      ) : (
        <img
          src={selected.src}
          alt={t('{name} preview', { name: displayName })}
          className="w-full h-auto rounded-lg border border-white/10"
          loading="lazy"
        />
      )}
      {playMode && (
        <button
          type="button"
          className="mt-2 rounded border border-white/15 px-2 py-1 text-xs text-slate-300"
          onClick={rotatePlayMode}
          aria-label={t('Playback mode: {mode}', { mode: playMode })}
        >
          {t(PLAY_MODE_LABEL_KEYS[playMode])}
        </button>
      )}
      {items.length > 1 && (
        <div className="mt-2 flex gap-1.5 overflow-x-auto pb-1" aria-label={t('{name} preview history', { name: displayName })}>
          {items.map((item, index) => (
            <button
              key={`${item.src}:${index}`}
              type="button"
              className={`relative h-12 w-16 shrink-0 overflow-hidden rounded border ${index === selectedIndex ? 'border-emerald-300' : 'border-white/15'}`}
              aria-label={`Show preview ${index + 1}`}
              aria-pressed={index === selectedIndex}
              onClick={() => select(index)}
            >
              {item.poster ? (
                <img src={item.poster} alt="" className="h-full w-full object-cover" loading="lazy" />
              ) : (
                <span className="flex h-full items-center justify-center text-xs text-slate-300">{index + 1}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One tile of a batch result. Carries the same favorite/reject affordances the
 * queue card gives an output — the same buttons, the same frame — so a batch
 * can be triaged where it is looked at instead of only from the outputs panel.
 *
 * Subscribed here rather than in the parent on purpose: the parent renders for
 * every node card in the workflow, and reading the state up there would
 * re-render all of them on any favorite toggle anywhere.
 */
function OutputBatchTile({
  media,
  index,
  onSelect,
}: {
  media: NodeCardBatchPreview;
  index: number;
  onSelect: () => void;
}) {
  const favorites = useOutputsStore((s) => s.favorites);
  const rejected = useOutputsStore((s) => s.rejected);
  const toggleFavorite = useOutputsStore((s) => s.toggleFavorite);
  const toggleRejected = useOutputsStore((s) => s.toggleRejected);

  const fileId = media.fileId;
  const isFavorited = Boolean(fileId && favorites.includes(fileId));
  const isRejected = Boolean(fileId && rejected.includes(fileId));
  const outline = useFileStateFrame(isFavorited, isRejected);
  const actions = contextualFileStateActions({
    fileId: fileId ?? '',
    isFavorited,
    toggleFavorite,
    toggleRejected,
  });
  // `f`/`x` while the pointer is on the tile, same as the queue card's outputs.
  const { hoverProps } = useHoverActionShortcuts({
    enabled: Boolean(fileId),
    onFavorite: actions.onToggleFavorite,
    onReject: actions.onToggleReject,
  });

  return (
    <div className="output-batch-tile group relative" {...hoverProps}>
      {media.mediaType === 'video' ? (
        <WorkflowVideoPreview
          src={media.displaySrc}
          poster={media.poster}
          label={`${media.alt} output ${index + 1}`}
          autoPlay={false}
        />
      ) : (
        <img
          src={media.displaySrc}
          alt={media.alt}
          className={`w-full h-auto rounded-lg border border-white/10 ${isRejected ? REJECTED_MEDIA_CLASS : ''}`}
          loading="lazy"
          onClick={onSelect}
        />
      )}
      {/* Same frame as the queue card and the viewer. The tile is a rounded
          element in its own right, so here the clipping parent takes the
          tile's radius rather than inheriting a card's. */}
      {outline && (
        <div
          aria-hidden="true"
          className={`output-batch-tile-frame ${FILE_STATE_OUTLINE_CLASS[outline]} pointer-events-none absolute inset-0 overflow-hidden rounded-lg`}
        >
          <div
            className={STATE_FRAME_INNER_CLASS}
            style={{ boxShadow: stateFrameShadow(FILE_STATE_FRAME_COLOR[outline]) }}
          />
        </div>
      )}
      {fileId && (
        <MediaStateControls
          favorited={isFavorited}
          rejected={isRejected}
          {...actions}
        />
      )}
    </div>
  );
}

export function NodeCardOutputPreview({
  show,
  models = null,
  previewImage,
  previewImages = null,
  frontendPreview = null,
  latentPreviewUrl = null,
  latentPreviewTiles = null,
  previewText = null,
  displayName,
  onImageClick,
  onPreviewImageClick,
  isExecuting,
  overallProgress,
  displayNodeProgress,
  videoAutoPlay = true,
  videoLoop = false,
  videoPlaybackRate = 1,
  onFrontendPreviewStateChange,
  onEditMask,
  editMaskLabel,
}: NodeCardOutputPreviewProps) {
  const { t } = useI18n();
  // The still image that has actually loaded. A LoadImage reference can exist
  // before its preview succeeds (including a missing file), so the mask editor
  // is only offered once THIS exact source has loaded — the comparison against
  // `displaySrc` below is what withholds it, both before the first load and
  // while a new source is loading over a previous success.
  const [loadedImageSrc, setLoadedImageSrc] = useState<string | null>(null);
  // Subscribe so the preview refreshes immediately when the WebP preference is
  // toggled (must run before the early return to satisfy the rules of hooks).
  useGenerationSettingsStore((s) => s.webpPreviewEnabled);
  useGenerationSettingsStore((s) => s.lowResourceMode);
  const isTiled = Boolean(previewImages && previewImages.length > 1);
  // Real output beats a live latent, so tiles only render while nothing final
  // has arrived for this node.
  const latentTiles = !previewImage && !frontendPreview
    && latentPreviewTiles && latentPreviewTiles.length > 1
    ? latentPreviewTiles
    : null;
  const previewIsVideo = Boolean(previewImage && isVideoFilename(previewImage.filename));
  const displaySrc = previewImage && !previewIsVideo ? getImagePreviewUrl(previewImage.filename, previewImage.subfolder, previewImage.type, previewImage.cacheToken) : latentPreviewUrl;
  const videoSrc = previewImage && previewIsVideo ? getPlayableVideoUrl(getImageUrl(previewImage.filename, previewImage.subfolder, previewImage.type, previewImage.cacheToken)) : null;
  const videoPoster = previewImage && previewIsVideo ? getMediaThumbnailUrl(previewImage.filename, previewImage.subfolder, previewImage.type, previewImage.cacheToken) : undefined;

  if (!show || (
    !previewImage && !previewText && !latentPreviewUrl && !isTiled && !frontendPreview && !models
  )) return null;

  return (
    <div className="output-preview mb-3">
      <div className="text-xs text-slate-500 mb-1.5 uppercase tracking-wide">
        {t('Output Preview')}
      </div>
      {models}
      {isTiled ? (
        <div className="output-batch-grid grid grid-cols-2 gap-2">
          {previewImages!.map((media, i) => (
            <OutputBatchTile
              key={media.displaySrc}
              media={media}
              index={i}
              onSelect={() => onPreviewImageClick?.(i)}
            />
          ))}
        </div>
      ) : videoSrc ? (
        <WorkflowVideoPreview
          key={videoSrc}
          src={videoSrc}
          poster={videoPoster}
          label={`${displayName} video output`}
          autoPlay={videoAutoPlay}
          loop={videoLoop}
          playbackRate={videoPlaybackRate}
        />
      ) : frontendPreview?.mediaType === 'video' ? (
        <FrontendMediaPlaylist
          key={(frontendPreview.playlist ?? [frontendPreview]).map((item) => item.src).join('|')}
          preview={frontendPreview}
          displayName={displayName}
          onStateChange={onFrontendPreviewStateChange}
        />
      ) : frontendPreview?.mediaType === 'image' ? (
        <img
          src={frontendPreview.src}
          alt={`${displayName} preview`}
          className="w-full h-auto rounded-lg border border-white/10"
          loading="lazy"
        />
      ) : latentTiles ? (
        <div className="output-batch-grid grid grid-cols-2 gap-2">
          {latentTiles.map((tile, index) => (tile ? (
            <img
              key={index}
              src={tile}
              alt={t('{name} output', { name: displayName })}
              className="w-full h-auto rounded-lg border border-white/10"
            />
          ) : (
            <div
              key={index}
              className="w-full rounded-lg border border-white/10 bg-white/5"
              style={{ aspectRatio: '1 / 1' }}
            />
          )))}
        </div>
      ) : displaySrc && (
        <div className="relative">
          <img
            key={previewImage ? 'preview' : 'latent'}
            src={displaySrc}
            alt={t('{name} output', { name: displayName })}
            className="w-full h-auto rounded-lg border border-white/10"
            loading="lazy"
            onClick={onImageClick}
            onLoad={() => setLoadedImageSrc(displaySrc)}
            onError={() => setLoadedImageSrc(null)}
          />
          {onEditMask && loadedImageSrc === displaySrc && (
            <button
              type="button"
              onClick={(event) => {
                // The image itself opens the viewer; this button must not do
                // both.
                event.stopPropagation();
                onEditMask();
              }}
              className="node-card-edit-mask absolute right-2 top-2 flex items-center gap-2 rounded-lg border border-white/20 bg-slate-950/80 px-3 py-2.5 text-sm font-medium text-slate-100 backdrop-blur-sm"
            >
              <MaskIcon className="h-5 w-5" />
              {editMaskLabel ?? t('Edit mask')}
            </button>
          )}
          {isExecuting && overallProgress !== null && (
            <div className="absolute inset-0 bg-black/40 rounded-lg flex items-end p-3">
              <div className="w-full">
                <div className="flex items-center justify-between text-xs text-white/90 mb-1">
                  <span>{t('Progress')}</span>
                  <span>{displayNodeProgress}%</span>
                </div>
                <div className="h-2 rounded-full bg-white/30 overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-none"
                    style={{ width: `${Math.min(100, Math.max(0, displayNodeProgress))}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-xs text-white/90 mt-2 mb-1">
                  <span>{t('Overall')}</span>
                  <span>{overallProgress}%</span>
                </div>
                <div className="h-2 rounded-full bg-white/30 overflow-hidden">
                  <div
                    className="h-full bg-cyan-500 transition-none"
                    style={{ width: `${Math.min(100, Math.max(0, overallProgress))}%` }}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      )}
      {previewImage && previewIsVideo && (
        <div className="mt-1.5 flex flex-wrap gap-x-2 text-[10px] text-slate-500">
          {Number(previewImage.width) > 0 && Number(previewImage.height) > 0 && (
            <span>{previewImage.width}×{previewImage.height}</span>
          )}
          {Number(previewImage.frame_count) > 0 && <span>{t('{count} frames', { count: Number(previewImage.frame_count) })}</span>}
          {Number(previewImage.frame_rate) > 0 && <span>{previewImage.frame_rate} fps</span>}
          {previewImage.has_audio === true && <span>{t('audio')}</span>}
        </div>
      )}
      {previewText && (
        <div className={`${previewImage ? "mt-3" : ""}`}>
          <pre
            className="w-full p-3 comfy-input text-base text-slate-300 opacity-60 whitespace-pre-wrap break-words font-sans"
            style={{ overflowAnchor: "none" }}
          >
            {previewText}
          </pre>
        </div>
      )}
    </div>
  );
}
