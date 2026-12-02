import { useEffect, useMemo, useRef, useState } from "react";
import type { AssetSource, FileItem, SortMode } from "@/api/client";
import {
  getScreenPreviewUrl,
  getUserImages,
  searchUserImagesByPrompt,
  uploadFailureMessage,
  uploadImageFile,
} from "@/api/client";
import { resolveInputPathForFile } from "@/utils/filesystem";
import { SearchBar } from "@/components/SearchBar";
import { ContextMenuButton } from "@/components/buttons/ContextMenuButton";
import { ContextMenuBuilder } from "@/components/menus/ContextMenuBuilder";
import { FullscreenWidgetModal } from "@/components/modals/FullscreenWidgetModal";
import { OutputsFilesSection } from "@/components/OutputsPanel/FilesSection";
import { OutputsFoldersSection } from "@/components/OutputsPanel/FoldersSection";
import { useOutputsStore } from "@/hooks/useOutputs";
import { t as globalT, useI18n } from "@/i18n";
import { useWorkflowErrorsStore } from "@/hooks/useWorkflowErrors";
import { useWorkflowStore } from "@/hooks/useWorkflow";
import { useImageViewerStore } from "@/hooks/useImageViewer";
import { useDismissOnOutsideClick } from "@/hooks/useDismissOnOutsideClick";
import { getMediaType } from "@/utils/media";
import {
  CheckIcon,
  DiceIcon,
  DocumentLinesIcon,
  EyeIcon,
  EyeOffIcon,
  HeartIcon,
} from "@/components/icons";
import {
  getInputPickerSelectionLocation,
  projectInputSearchResults,
  sortInputPickerFiles,
} from "./inputPickerUtils";
import { isOutputFileSelectable } from "./outputPickerUtils";
import { useShowHiddenStore } from "@/hooks/useShowHidden";
import { useHiddenControlsEnabled } from "@/hooks/useHiddenControls";

interface InputFilePickerProps {
  open: boolean;
  onClose: () => void;
  // `source` reports which folder the value came from: "input" for a direct
  // pick, "output" for a file that was copied into the input folder first.
  /**
   * `pickedWasHidden` reports the chosen file's own hidden state at pick time.
   * An output pick is COPIED into the inputs, so the value handed back names a
   * different file than the one marked — the flag is the only place that
   * information survives.
   */
  onPick?: (value: string, source: AssetSource, pickedWasHidden?: boolean) => void;
  /**
   * Use the selected server file directly instead of copying outputs into the
   * input directory. This keeps the browser UI reusable for account assets.
   */
  onPickFile?: (file: FileItem, source: AssetSource) => void | Promise<void>;
  // Which tab the picker opens on. Defaults to inputs.
  defaultSource?: AssetSource;
  // Folder that output picks are copied into so a LoadImage-style node (which
  // can only read from `input/`) can reference them.
  uploadFolder?: string;
  // When true the picker browses/selects videos instead of images.
  supportsVideoUpload?: boolean;
  // The node's existing value. When it names a file, the picker starts in that
  // file's folder and outlines it as the committed selection.
  selectedValue?: unknown;
  /** Restrict the tabs shown by the browser (for example, outputs only). */
  allowedSources?: readonly AssetSource[];
  title?: string;
  workingLabel?: string;
  zIndex?: number;
  /** Over or under the bottom bar; see FullscreenWidgetModal's `layer`. */
  layer?: "under" | "over";
}

const noop = () => undefined;
const DEFAULT_SOURCES: readonly AssetSource[] = ["input", "output"];
const DAY_MS = 24 * 60 * 60 * 1000;

function formatDateLabel(timestamp?: number): string {
  if (!timestamp) return globalT("Unknown date");
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const date = new Date(timestamp);
  const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round((todayStart.getTime() - dateStart.getTime()) / DAY_MS);
  if (diffDays === 0) return globalT("Today");
  if (diffDays === 1) return globalT("Yesterday");
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function nextSortMode(current: SortMode, field: "name" | "created" | "size"): SortMode {
  if (current === field) return `${field}-reverse` as SortMode;
  return field;
}

function sortDirection(mode: SortMode, field: "name" | "created" | "size"): string | undefined {
  if (!mode.startsWith(field)) return undefined;
  return mode.endsWith("-reverse") ? "↑" : "↓";
}

export function InputFilePicker({
  open,
  onClose,
  onPick,
  onPickFile,
  defaultSource = "input",
  uploadFolder = "input",
  supportsVideoUpload = false,
  selectedValue,
  allowedSources = DEFAULT_SOURCES,
  title,
  workingLabel,
  zIndex,
  layer = "under",
}: InputFilePickerProps) {
  const { t } = useI18n();
  const favorites = useOutputsStore((state) => state.favorites);
  const storeRejected = useOutputsStore((state) => state.rejected);
  const toggleFavorite = useOutputsStore((state) => state.toggleFavorite);
  const setError = useWorkflowErrorsStore((state) => state.setError);
  const setFollowQueue = useWorkflowStore((state) => state.setFollowQueue);
  const viewerOpen = useImageViewerStore((state) => state.viewerOpen);
  const setViewerState = useImageViewerStore((state) => state.setViewerState);
  const setViewerPickAction = useImageViewerStore((state) => state.setViewerPickAction);
  const selectionLocation = useMemo(
    () => getInputPickerSelectionLocation(selectedValue, defaultSource),
    [defaultSource, selectedValue],
  );
  // Where to open: the committed value's own folder when there is one, else the
  // default — but never a tab this picker is not allowed to show.
  const preferredSource = selectionLocation?.source ?? defaultSource;
  const initialSource = allowedSources.includes(preferredSource)
    ? preferredSource
    : (allowedSources[0] ?? "input");
  const [source, setSource] = useState<AssetSource>(initialSource);
  const [folder, setFolder] = useState<string | null>(
    () => (initialSource === selectionLocation?.source
      ? selectionLocation.folder
      : null),
  );
  const [files, setFiles] = useState<FileItem[]>([]);
  const [searchResults, setSearchResults] = useState<FileItem[] | null>(null);
  const [search, setSearch] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const showHidden = useShowHiddenStore((state) => state.showHidden);
  const hiddenControls = useHiddenControlsEnabled();
  const toggleShowHidden = useShowHiddenStore((state) => state.toggleShowHidden);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>("created");
  const [isLoading, setIsLoading] = useState(false);
  const [isCopying, setIsCopying] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [foldersCollapsed, setFoldersCollapsed] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const isOutput = source === "output";
  const noun = supportsVideoUpload ? "video" : "image";

  useDismissOnOutsideClick({
    open: menuOpen,
    onDismiss: () => setMenuOpen(false),
    triggerRef: menuButtonRef,
    contentRef: menuRef,
  });

  useEffect(() => {
    if (!open) return;
    let canceled = false;
    const timer = window.setTimeout(async () => {
      setIsLoading(true);
      try {
        const before = useOutputsStore.getState();
        const acceptMarks = (result: FileItem[]) => {
          useOutputsStore.setState((current) => {
            const merge = (key: 'favorites' | 'rejected', field: 'favorite' | 'rejected') => {
              const ids = new Set(current[key]);
              for (const file of result) {
                // Preserve edits made while this listing was in flight.
                if (file[field] === undefined ||
                  before.favorites.includes(file.id) !== current.favorites.includes(file.id) ||
                  before.rejected.includes(file.id) !== current.rejected.includes(file.id)) continue;
                if (file[field]) ids.add(file.id);
                else ids.delete(file.id);
              }
              return [...ids];
            };
            return { favorites: merge('favorites', 'favorite'), rejected: merge('rejected', 'rejected') };
          });
        };
        const query = search.trim();
        if (query) {
          const result = await searchUserImagesByPrompt(source, query, null, showHidden);
          if (!canceled) {
            acceptMarks(result);
            setSearchResults(result);
          }
        } else if (favoritesOnly) {
          // Favorites can live anywhere in the tree, so pull the whole source
          // recursively and let the favorites filter below flatten it — a
          // folder-scoped listing would hide favorites in nested folders.
          const result = await getUserImages(source, 1000, 0, sortMode, true, null, showHidden);
          if (!canceled) {
            acceptMarks(result);
            setFiles(result);
            setSearchResults(null);
          }
        } else {
          const result = await getUserImages(source, 1000, 0, sortMode, false, folder, showHidden);
          if (!canceled) {
            acceptMarks(result);
            setFiles(result);
            setSearchResults(null);
          }
        }
      } catch (error) {
        if (!canceled) {
          console.error(`Failed to browse ${source} files:`, error);
          setFiles([]);
          setSearchResults(null);
          // Without this, a failed listing is indistinguishable from an
          // empty folder (the copy path below already surfaces errors).
          setError(`Failed to load ${source} files — check the connection and try again`);
        }
      } finally {
        if (!canceled) setIsLoading(false);
      }
    }, search.trim() ? 200 : 0);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [favoritesOnly, folder, open, search, setError, showHidden, sortMode, source]);

  useEffect(() => {
    if (open) return;
    setSource(initialSource);
    setFolder(initialSource === selectionLocation?.source
      ? selectionLocation.folder
      : null);
    setSearch("");
    // Rows belong to the source and folder they were listed from; the reset
    // above may change both, and stale rows would be resolved against the new one.
    setFiles([]);
    setSearchResults(null);
    setMenuOpen(false);
    setIsCopying(false);
  }, [open, initialSource, selectionLocation]);

  // Switching tabs resets the folder/search context, which belongs to the
  // previous source.
  const switchSource = (next: AssetSource) => {
    if (next === source) return;
    setSource(next);
    // Rows from the old source would otherwise stay tappable and be resolved
    // against the new one while its listing loads.
    setFiles([]);
    setFolder(null);
    setSearch("");
    setSearchResults(null);
  };

  // Listings initialize marks in the shared store once. Subsequent viewer
  // mutations then remain authoritative, including removals.
  const favoriteIds = favorites;
  const rejectedIds = storeRejected;

  const pickFile = async (file: FileItem) => {
    if (onPickFile) {
      if (!isOutputFileSelectable(file.type, supportsVideoUpload)) return;
      setIsCopying(true);
      try {
        await onPickFile(file, source);
      } catch (err) {
        console.error("Failed to use selected file:", err);
        setError(`Failed to use "${file.name}"`);
      } finally {
        setIsCopying(false);
      }
      return;
    }
    if (!isOutput) {
      // Subfolder files (including files beneath a hidden folder) are not part
      // of LoadImage's top-level object_info choices. Name the input directory
      // explicitly so ComfyUI validates the existing file by path instead of
      // the control later mistaking it for a missing combo option.
      // `file.hidden` is the listing's own answer, folder inheritance
      // included — exact, where re-deriving it later from the widget value
      // would be a guess about which source a bare path belongs to.
      onPick?.(await resolveInputPathForFile(file, source), source, Boolean(file.hidden));
      return;
    }
    // Output files live outside the input folder a LoadImage node reads from, so
    // copy the selection in first and hand back the resulting input path.
    if (!isOutputFileSelectable(file.type, supportsVideoUpload)) return;
    setIsCopying(true);
    try {
      let value: string;
      if (uploadFolder === "input") {
        // Fast path: the backend copies the output file straight into the input
        // folder (shutil.copy2). The browser never downloads or re-uploads the
        // image bytes, so this is near-instant even for large files.
        value = await resolveInputPathForFile(file, source);
      } else {
        // The copy-to-input endpoint only targets the input directory, so for a
        // node that reads from a different folder we fall back to the slower
        // download + re-upload round-trip.
        const url = file.fullUrl;
        if (!url) throw new Error("No URL for output file");
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Server returned ${response.status}`);
        const blob = await response.blob();
        const uploadFile = new File([blob], file.name, {
          type: blob.type || "application/octet-stream",
        });
        const result = await uploadImageFile(uploadFile, { type: uploadFolder, overwrite: true });
        value = result.subfolder ? `${result.subfolder}/${result.name}` : result.name;
      }
      // Carry the favorite over to the copied input so it stays flagged in the
      // input tab (where it otherwise couldn't be favorited).
      const copiedId = `${uploadFolder}/${value}`;
      if (favoriteIds.includes(file.id) && !favoriteIds.includes(copiedId)) {
        toggleFavorite(copiedId);
      }
      onPick?.(value, "output", Boolean(file.hidden));
    } catch (err) {
      console.error("Failed to copy output file:", err);
      setError(uploadFailureMessage(err, `Failed to copy "${file.name}" to inputs`));
    } finally {
      setIsCopying(false);
    }
  };

  // Kept in a ref for the viewer's "Use this": that callback is registered once
  // when the viewer opens and must not act on a stale copy of this closure.
  const pickFileRef = useRef(pickFile);
  useEffect(() => {
    pickFileRef.current = pickFile;
  });

  // Same reason: the viewer asks which item is the committed one every time it
  // pages, long after the offer was registered.
  const selectionLocationRef = useRef(selectionLocation);
  useEffect(() => {
    selectionLocationRef.current = selectionLocation;
  });

  // A closed picker owns no offer. The viewer store also drops it when the
  // viewer itself closes; this covers the picker being dismissed underneath.
  useEffect(() => {
    if (open) return;
    setViewerPickAction(null);
  }, [open, setViewerPickAction]);
  useEffect(() => () => setViewerPickAction(null), [setViewerPickAction]);


  const displayedFiles = useMemo(() => {
    let result = searchResults ? projectInputSearchResults(searchResults, folder, source) : [...files];
    if (favoritesOnly) {
      result = result.filter((file) => favoriteIds.includes(file.id));
    }
    const pickableType = supportsVideoUpload ? "video" : "image";
    result = result.filter((file) => file.type === "folder" || file.type === pickableType);
    return sortInputPickerFiles(result, sortMode);
  }, [favoriteIds, favoritesOnly, files, folder, searchResults, sortMode, source, supportsVideoUpload]);

  const { folders, nonFolders } = useMemo(() => ({
    folders: displayedFiles.filter((file) => file.type === "folder"),
    nonFolders: displayedFiles.filter((file) => file.type !== "folder"),
  }), [displayedFiles]);

  const fileSections = useMemo(() => {
    const sections: Array<{ key: string; label: string; files: FileItem[] }> = [];
    for (const file of nonFolders) {
      let key: string;
      let label: string;
      if (sortMode.startsWith("name")) {
        key = file.name.trim().charAt(0).toUpperCase() || "#";
        label = `Starting with ${key}`;
      } else if (sortMode.startsWith("size")) {
        const roundedMb = (file.size ?? 0) < 1024 * 1024 ? 0 : Math.round((file.size ?? 0) / (1024 * 1024));
        key = roundedMb === 0 ? "<1MB" : `${roundedMb}MB`;
        label = key;
      } else {
        // Date grouping is only reachable under the created sort — the menu
        // offers name, created and size — so the headings key off the same
        // field the list is ordered by.
        const timestamp = file.createdDate ?? file.date;
        key = timestamp ? new Date(timestamp).toISOString().slice(0, 10) : "unknown";
        label = formatDateLabel(timestamp);
      }
      const last = sections[sections.length - 1];
      if (last?.key === key) last.files.push(file);
      else sections.push({ key, label, files: [file] });
    }
    return sections;
  }, [nonFolders, sortMode]);

  const navigateToFolder = (name: string) => {
    setFolder((current) => current ? `${current}/${name}` : name);
  };

  const openFileViewer = (file: FileItem) => {
    const previewableFiles = nonFolders.filter((candidate) => candidate.fullUrl);
    const index = previewableFiles.findIndex((candidate) => candidate.id === file.id);
    if (index < 0) return;
    const viewerImages = previewableFiles.map((candidate) => ({
      src: candidate.fullUrl!,
      displaySrc: candidate.type === "image"
        ? getScreenPreviewUrl(candidate.fullUrl!)
        : undefined,
      alt: candidate.name,
      mediaType: getMediaType(candidate.name),
      filename: candidate.name,
      file: candidate,
    }));
    // This is a fixed browse-list preview, not the queue-following gallery.
    setFollowQueue(false);
    // The viewer opened from here is still part of choosing a file: you page
    // through the same list at full size precisely so you can tell which one
    // you want. Offer to take the one on screen rather than making the user
    // close the viewer and find that thumbnail again. Routed through a ref so
    // the offer always runs the current `pickFile` rather than the closure
    // captured when the viewer opened.
    setViewerPickAction({
      label: t("Select current"),
      // Paging onto the file this widget already holds is not a change to
      // offer, it's the one to confirm — so the button says so, and the viewer
      // marks the item the way the grid marks it.
      selectedLabel: t("Keep selected"),
      isSelected: (item) => Boolean(
        item.file && selectionLocationRef.current?.fileId === item.file.id,
      ),
      canPick: (item) => Boolean(
        item.file && isOutputFileSelectable(item.file.type, supportsVideoUpload),
      ),
      onPick: (item) => {
        if (!item.file) return;
        setViewerState({ viewerOpen: false });
        void pickFileRef.current(item.file);
      },
    });
    setViewerState({
      viewerImages,
      viewerIndex: index,
      viewerScale: 1,
      viewerTranslate: { x: 0, y: 0 },
      viewerOpen: true,
    });
  };

  const crumbs = useMemo(() => {
    const result: Array<{ name: string; path: string | null }> = [
      { name: isOutput ? t("Outputs") : t("Inputs"), path: null },
    ];
    if (folder) {
      const parts = folder.split("/");
      parts.forEach((name, index) => result.push({
        name,
        path: parts.slice(0, index + 1).join("/"),
      }));
    }
    return result;
  }, [folder, isOutput, t]);

  const closeMenu = () => setMenuOpen(false);
  return (
    <FullscreenWidgetModal
      isOpen={open && !viewerOpen}
      title={title ?? t('Select {noun}', { noun: t(noun) })}
      onClose={onClose}
      background="opaque"
      zIndex={zIndex}
      layer={layer}
      fill
    >
        <div className="relative flex min-h-full flex-col gap-3" data-swipe-nav-ignore="true">
          {isCopying && (
            <div className="absolute inset-0 z-50 flex items-center justify-center bg-slate-950/70">
              <span className="text-sm text-slate-300">
                {workingLabel ?? (onPickFile ? t('Using file...') : t('Copying file...'))}
              </span>
            </div>
          )}
          {allowedSources.length > 1 && (
            <div className="input-picker-source-toggle flex shrink-0 rounded-lg border border-white/10 bg-slate-900/95 p-1 text-sm">
              {allowedSources.map((option) => {
                const active = source === option;
                return (
                  <button
                    key={option}
                    type="button"
                    onClick={() => switchSource(option)}
                    className={`flex-1 rounded-md px-3 py-1.5 font-medium transition-colors ${
                      active
                        ? "bg-cyan-500/20 text-cyan-200"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                    aria-pressed={active}
                  >
                    {option === "input" ? t("Inputs") : t("Outputs")}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex items-center overflow-hidden whitespace-nowrap rounded-lg border border-white/10 bg-slate-900/95 px-3 py-2 text-sm">
            {crumbs.map((crumb, index) => {
              const clickable = index < crumbs.length - 1;
              return (
                <div key={crumb.path ?? "root"} className="flex min-w-0 items-center">
                  {index > 0 && <span className="mx-1.5 shrink-0 text-slate-500">/</span>}
                  <button
                    type="button"
                    disabled={!clickable}
                    onClick={() => setFolder(crumb.path)}
                    className={`truncate ${clickable ? "text-cyan-300 hover:text-cyan-200" : "font-medium text-slate-100"}`}
                  >
                    {crumb.name}
                  </button>
                </div>
              );
            })}
          </div>

          {search.trim() && (
            <div className="text-xs text-slate-400">
              {(searchResults?.length ?? 0) === 1
                ? t('{count} total match', { count: searchResults?.length ?? 0 })
                : t('{count} total matches', { count: searchResults?.length ?? 0 })}
            </div>
          )}

          <OutputsFoldersSection
            folders={folders}
            sortMode={sortMode}
            foldersCollapsed={foldersCollapsed}
            toggleFoldersCollapsed={() => setFoldersCollapsed((current) => !current)}
            selectionMode={false}
            selectedIds={[]}
            favorites={favoriteIds}
            setCurrentFolder={navigateToFolder}
            handleOpen={() => {}}
            handleMenu={noop}
            toggleSelection={noop}
            showContextMenus={false}
          />

          <OutputsFilesSection
            fileSections={fileSections}
            collapsedSections={collapsedSections}
            viewMode={viewMode}
            selectionMode={false}
            selectedIds={selectionLocation ? [selectionLocation.fileId] : []}
            favorites={favoriteIds}
            rejected={rejectedIds}
            setCurrentFolder={navigateToFolder}
            handleOpen={(file) => void pickFile(file)}
            handleLongPressOpen={openFileViewer}
            handleMenu={noop}
            toggleSelection={noop}
            toggleSectionCollapsed={(key) => setCollapsedSections((current) => ({
              ...current,
              [key]: !current[key],
            }))}
            selectIds={noop}
            showContextMenus={false}
            sortMode={sortMode}
          />

          {isLoading && <div className="py-8 text-center text-sm text-slate-400">{t('Loading...')}</div>}
          {!isLoading && displayedFiles.length === 0 && (
            <div className="py-8 text-center text-sm text-slate-400">
              {t('No matching {type} {noun}s', { type: isOutput ? t('output') : t('input'), noun: t(noun) })}
            </div>
          )}

          {/* Search pinned to the bottom of the picker, in thumb reach; the modal
              tracks the visual viewport, so it rides above the keyboard. */}
          <div
            className="input-picker-toolbar sticky z-30 -mx-1 mt-auto flex items-center gap-2 bg-slate-950/95 px-1 py-2"
            style={{ bottom: "-1rem" }}
          >
            <SearchBar
              value={search}
              onChange={setSearch}
              onClear={() => setSearch("")}
              placeholder={isOutput ? t("Search outputs...") : t("Search inputs...")}
              className="min-w-0 flex-1"
              autoFocus
            />
            <div className="relative shrink-0">
              <ContextMenuButton
                buttonRef={menuButtonRef}
                onClick={() => setMenuOpen((current) => !current)}
                ariaLabel={t("Input picker options")}
                className="border border-white/10 bg-slate-900/95 text-slate-200 hover:bg-slate-800"
              />
              {menuOpen && (
                <div ref={menuRef} className="input-picker-menu absolute bottom-12 right-0 z-40 w-52">
                  <ContextMenuBuilder
                    items={[
                      {
                        key: "favorites",
                        label: t("Favorites Only"),
                        icon: <HeartIcon className="h-4 w-4" />,
                        rightSlot: favoritesOnly ? <CheckIcon className="h-4 w-4 text-cyan-300" /> : null,
                        onClick: () => {
                          const next = !favoritesOnly;
                          setFavoritesOnly(next);
                          // Favorites is a flat whole-tree view, so drop any
                          // folder/search scope when entering it.
                          if (next) {
                            setFolder(null);
                            setSearch("");
                            setSearchResults(null);
                          }
                        },
                      },
                      { type: "divider", key: "filter-sort-divider" },
                      {
                        key: "sort-name",
                        label: t("Sort by Name"),
                        rightSlot: sortDirection(sortMode, "name"),
                        onClick: () => setSortMode((current) => nextSortMode(current, "name")),
                      },
                      {
                        key: "sort-date",
                        label: t("Sort by Created Date"),
                        rightSlot: sortDirection(sortMode, "created"),
                        onClick: () => setSortMode((current) => nextSortMode(current, "created")),
                      },
                      {
                        key: "sort-size",
                        label: t("Sort by Size"),
                        rightSlot: sortDirection(sortMode, "size"),
                        onClick: () => setSortMode((current) => nextSortMode(current, "size")),
                      },
                      { type: "divider", key: "view-divider" },
                      {
                        key: "show-hidden",
                        label: showHidden ? t("Hide Hidden Files") : t("Show Hidden Files"),
                        icon: showHidden
                          ? <EyeOffIcon className="h-4 w-4" />
                          : <EyeIcon className="h-4 w-4" />,
                        onClick: () => {
                          toggleShowHidden();
                          closeMenu();
                        },
                        hidden: !hiddenControls,
                      },
                      {
                        key: "view-mode",
                        label: viewMode === "grid" ? t("List View") : t("Grid View"),
                        icon: viewMode === "grid"
                          ? <DocumentLinesIcon className="h-4 w-4" />
                          : <DiceIcon className="h-4 w-4" />,
                        onClick: () => {
                          setViewMode((current) => current === "grid" ? "list" : "grid");
                          closeMenu();
                        },
                      },
                    ]}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
    </FullscreenWidgetModal>
  );
}
