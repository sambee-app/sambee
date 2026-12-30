/**
 * useFileBrowserPane
 * ==================
 *
 * Encapsulates **all** per-pane state and logic for a single file-browser
 * panel: directory loading, caching, sorting, focus management, keyboard
 * navigation, file viewer state, CRUD dialogs, and the TanStack Virtual
 * virtualizer.
 *
 * The parent (Browser) component is responsible for:
 *  - Routing / URL synchronisation
 *  - WebSocket connection (delegates to handleDirectoryChanged)
 *  - Global UI (settings dialog, mobile drawer, help overlay)
 *  - Keyboard shortcut registration (reads handlers from this hook)
 *
 * Multiple instances of this hook can coexist for a dual-pane layout.
 */

import { elementScroll, observeElementOffset, useVirtualizer, type VirtualizerOptions } from "@tanstack/react-virtual";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { getLiveSearchMessage } from "../../components/FileBrowser/LiveSearchStatus";
import { useDirectorySearchProvider } from "../../components/FileBrowser/search";
import { formatNoticeTarget, NOTICE_DURATION_MS, type OperationNotice, useOperationError } from "../../components/OperationNotifications";
import type { NoteCommandId } from "../../config/viewerCommands";
import { translate } from "../../i18n";
import { authSession } from "../../services/authSession";
import { isClientTimeoutError, isLocalAbortError } from "../../services/backendAvailability";
import { isLocalDrive, normalizeLocalDrivePath } from "../../services/backendRouter";
import { browserHistoryService } from "../../services/browserHistoryService";
import { browserLinkTargetService } from "../../services/browserLinkTargetService";
import { publishMissingPhysicalFile, subscribeMissingPhysicalFiles } from "../../services/fileRecoveryEvents";
import { COMPANION_SEARCH_UPDATE_REQUIRED, type FilesystemSearchRequest } from "../../services/filesystemSearchContract";
import { type CompanionPairingErrorKind, getLocalDrivePairingErrorKind } from "../../services/localDrivePairing";
import { logger } from "../../services/logger";
import { publishRecentDirectoriesChanged } from "../../services/recentDirectoriesSync";
import { publishRecentFilesChanged } from "../../services/recentFilesSync";
import type { StorageBackendRegistry } from "../../services/storageContracts";
import { useSambeeTheme } from "../../theme";
import { FILE_BROWSER_ROW_HEIGHT, SEARCH_RESULTS_STACK_BELOW_PX } from "../../theme/constants";
import type { FileEntry, RecentFileValidationError } from "../../types";
import { FileType, isApiError } from "../../types";
import type { NativeSmbEditCapability } from "../../types/companionNativeEdit";
import { type ConnectionScope, matchesConnectionScope, matchesDirectoryCacheKey } from "../../types/connectionSettingsChange";
import { classifyFileFailure, type FileFailureKind, getApiErrorMessage, getStorageErrorCode } from "../../utils/apiErrors";
import { getNativeSmbCapabilityReasonKey } from "../../utils/companionNativeEdit";
import {
  getAllViewerIds,
  getCompatibleViewerIds,
  getFileTypeByExtension,
  isImageFile,
  isMarkdownFile,
  type ViewerId,
} from "../../utils/FileTypeRegistry";
import { getArchiveMemberUnavailableMessageKey, getFileRowIdentity, isShortcutFile } from "../../utils/fileEntries";
import { getConnectionById, isConnectionReadOnly } from "./access";
import { dispatchCompanionUri } from "./companionUriDispatch";
import {
  type ContentOperationReason,
  classifyDeleteFailure,
  createContentItem,
  deleteContentItems,
  getCreateContentItemAvailability,
  getNativeOpenAvailability,
  NativeOpenUnavailableError,
  openContentInNativeApp,
  removeNestedItems,
  renameContentItem,
  usesFileOnlyDelete,
} from "./contentOperations";
import {
  type BrowserItem,
  type ContentCapabilities,
  type ContentItemHandle,
  type ContentLocation,
  isVirtualItem,
  physicalItem,
  physicalItemHandle,
  physicalItemKey,
  physicalLocation,
  type VirtualItemHandle,
  virtualItem,
  virtualLocation,
} from "./contentProviders";
import {
  type FilesystemSearchRow,
  FilesystemSearchSessions,
  getSearchGalleryImages,
  isSearchResultFromSource,
} from "./filesystemSearchSessions";
import { isFileActionTarget } from "./itemActionAvailability";
import { sortBrowserItems } from "./itemOrdering";
import { useQuickNavIncludeDotDirectoriesPreference, writeSelectedConnectionIdPreference } from "./preferences";
import { getBrowseParentPath } from "./routing";
import {
  closeTabsInCollection,
  createInitialTabCollection,
  createTabAfterSelected,
  DEFAULT_TAB_VIEW_MODE,
  evictOverflowTabListings,
  evictTabSessionForSettingsChange,
  getAdjacentTabId,
  getDuplicateTabIdsToClose,
  getOtherTabIdsToClose,
  getPaneTabDisplayPath,
  getSelectedTabIdAfterClose,
  type PaneTabCollection,
  type PaneTabSummary,
  resolveClosingTabIds,
  restoreClosedTabsInCollection,
  selectTabInCollection,
  type TabSessionState,
  toPaneTabSummaries,
} from "./tabSessions";
import type {
  ArchiveLocation,
  BrowserOpenMode,
  CatalogConnectionStatus,
  DirectoryChange,
  FileBrowserPaneRecoverySnapshot,
  SortField,
  UseFileBrowserPaneConfig,
  UseFileBrowserPaneReturn,
  ViewInfo,
  ViewMode,
} from "./types";
import { getPreferredViewerId, setPreferredViewerId } from "./viewerPreferences";

// ============================================================================
// Constants
// ============================================================================

/** How long a cached directory listing is considered fresh. */
export const DIRECTORY_CACHE_TTL_MS = 30_000;
export const DIRECTORY_CACHE_STALE_MAX_AGE_MS = 5 * 60_000;
export const DIRECTORY_CACHE_MAX_ENTRIES = 32;

type CachedDirectory = { items: FileEntry[]; timestamp: number };

function cacheDirectoryListing(cache: Map<string, CachedDirectory>, key: string, value: CachedDirectory): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > DIRECTORY_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}
const INCREMENTAL_SEARCH_RESET_DELAY_MS = 1_000;

/**
 * After an explicit forced reload (e.g. delete / rename), WebSocket-triggered
 * reloads within this window are suppressed to avoid double-fetches.
 */
const RELOAD_DEDUP_WINDOW_MS = 2_000;
const REALTIME_REFRESH_INTERVAL_MS = 1_000;
const DIRECTORY_LOAD_GENERIC_ERROR = "Failed to load directory contents. Please try again.";
const DIRECTORY_LOAD_NETWORK_ERROR = "Failed to load files. Please check your connection settings.";
const DIRECTORY_LOAD_TIMEOUT_ERROR = "Directory listing timed out. The remote share took too long to respond.";
const ARCHIVE_LOAD_ERROR = "Archive contents could not be loaded.";
const ARCHIVE_MEMBER_OPEN_ERROR = "Archive member could not be opened.";
const ARCHIVE_LIST_PAGE_SIZE = 100;
const ARCHIVE_ROUTE_RESOLUTION_PAGE_SIZE = 500;
const VIRTUAL_PAGE_PRELOAD_THRESHOLD = 15;

const UNAVAILABLE_STORAGE_REGISTRY: StorageBackendRegistry = {
  resolveDirectory() {
    throw new Error("Storage services are unavailable");
  },
  resolveItem() {
    throw new Error("Storage services are unavailable");
  },
  getBackend() {
    throw new Error("Storage services are unavailable");
  },
  getCapabilities() {
    return {
      readable: false,
      writable: false,
      canList: false,
      canReadArchive: false,
      canEditText: false,
      preview: { imageConversion: false, imageResizing: false, pdfNormalization: false },
      canWriteFile: false,
      canResolveActivation: false,
      canOpenInNativeApp: false,
    };
  },
};

interface ResolvedRouteLocation {
  physicalPath: string;
  archiveLocation: ArchiveLocation | null;
  canonicalPath: string;
}

function getArchiveNavigationKey(location: ArchiveLocation): string {
  return `${location.providerId}\u0001${location.archivePath}\u0001${location.virtualPath}`;
}

function joinRoutePath(...parts: string[]): string {
  return parts.filter(Boolean).join("/");
}

function getResponseStatus(error: unknown): number | undefined {
  return isApiError(error) ? error.response?.status : undefined;
}

function getNativeOpenUnavailableMessage(reason: ContentOperationReason, syncCapability?: NativeSmbEditCapability): string {
  switch (reason) {
    case "unsupported-platform":
      return translate("fileBrowser.chrome.alerts.nativeSmbEditingUnsupported");
    case "companion-unavailable":
      return translate("fileBrowser.companionStatus.pairingHelp");
    case "read-only":
      return translate("fileBrowser.chrome.alerts.nativeOpenReadOnly");
    case "automatic-sync-unavailable": {
      const key = syncCapability?.state === "unavailable" ? getNativeSmbCapabilityReasonKey(syncCapability.code) : undefined;
      return translate(key ?? "fileBrowser.chrome.alerts.nativeOpenSyncUnavailable");
    }
    default:
      return translate("fileBrowser.chrome.alerts.fileFailure.unavailable");
  }
}

function getNativeLaunchFailureReason(error: unknown): string {
  if (isApiError(error)) {
    const detail = error.response?.data?.detail;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (
      typeof detail === "object" &&
      detail !== null &&
      "message" in detail &&
      typeof detail.message === "string" &&
      detail.message.trim()
    ) {
      return detail.message;
    }
    if (typeof error.response?.data?.code === "string") return error.response.data.code;
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Sambee Companion could not create or dispatch the native-edit request.";
}

export function shouldLoadNextVirtualPage({
  hasNextPage,
  isLoadingNextPage,
  lastRenderedIndex,
  loadedItemCount,
  scrollDirection,
  viewportIsUnderfilled,
}: {
  hasNextPage: boolean;
  isLoadingNextPage: boolean;
  lastRenderedIndex: number;
  loadedItemCount: number;
  scrollDirection: string | null;
  viewportIsUnderfilled: boolean | null;
}): boolean {
  if (!hasNextPage || isLoadingNextPage) {
    return false;
  }

  if (viewportIsUnderfilled === null) {
    return false;
  }

  if (viewportIsUnderfilled) {
    return true;
  }

  return scrollDirection === "forward" && lastRenderedIndex >= loadedItemCount - VIRTUAL_PAGE_PRELOAD_THRESHOLD;
}

const STALE_RECENT_FILE_CODES = new Set<RecentFileValidationError["code"]>([
  "recent_file_target_missing",
  "recent_file_target_not_file",
  "recent_file_invalid_path",
  "recent_file_connection_removed",
]);

type ActivationCurrentGuard = () => boolean;

type ListingFocusIntent =
  | { kind: "fresh" }
  | { kind: "restore-history" }
  | { kind: "return-to-item"; name: string }
  | { kind: "mutation"; name: string; afterRequestId: number };

type FocusUpdate = { index: number; id: number; scroll: "normal" | "skip" | "reveal" };
type PendingFocus = FocusUpdate & { revision: number } & ({ keyboard: false } | { keyboard: true; committedIdentity: string | null });
type PageScroll = { index: number; align: "start" | "end" };
type ListVirtualizerOptions = VirtualizerOptions<HTMLDivElement, Element>;
type ScrollObserver = { element: HTMLDivElement; report: (offset: number, isScrolling: boolean) => void };
type RefreshViewport = {
  element: HTMLDivElement | null;
  revision: number;
  offset: number;
  rowHeight: number;
  anchor: { identity: string; top: number } | null;
  active: { identity: string | null; index: number; visibility: "full" | "partial" | "none"; reveal: boolean };
};
type PhysicalLoadCommit = { generation: number; requestId: number; viewport: RefreshViewport | null };

const LAYOUT_ROUNDING_PX = 1 / 60;
const DOM_SCROLL_RANGE_ROUNDING_PX = 1;

function clampOffset(offset: number, min: number, max: number): number {
  return Math.min(Math.max(offset, min), max);
}

function readListViewport(element: HTMLDivElement) {
  const style = getComputedStyle(element);
  const top = Number.parseFloat(style.paddingTop) || 0;
  const bottom = Number.parseFloat(style.paddingBottom) || 0;
  const contentHeight = Number.parseFloat(style.height);
  const viewportHeight = contentHeight + top + bottom;
  // The list's bottom padding reserves the full overlay band, including the safe area.
  return { top, height: Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight - bottom) : 0 };
}

function readListScrollLimit(element: HTMLDivElement, beforeClamp = 0): number {
  const limit = Math.max(0, element.scrollHeight - element.clientHeight);
  const current = element.scrollTop;
  // Integer DOM dimensions can round the real limit in either direction.
  const atRoundedLimit = current >= 0 && Math.abs(current - limit) < DOM_SCROLL_RANGE_ROUNDING_PX;
  return atRoundedLimit && (current > limit || beforeClamp > limit) ? current : limit;
}

function isNewListScroll(element: HTMLDivElement, previous: number, actual: number): boolean {
  if (actual === previous) return false;
  const expected = clampOffset(previous, 0, readListScrollLimit(element));
  const tolerance = expected === previous ? LAYOUT_ROUNDING_PX : DOM_SCROLL_RANGE_ROUNDING_PX;
  // A manual scroll to the exact shrink limit before its event is indistinguishable from a clamp.
  return Math.abs(actual - expected) > tolerance;
}

function rowVisibility(top: number, rowHeight: number, offset: number, viewportHeight: number): RefreshViewport["active"]["visibility"] {
  const bottom = top + rowHeight;
  const viewportBottom = offset + viewportHeight;
  if (viewportHeight <= 0 || bottom <= offset + LAYOUT_ROUNDING_PX || top >= viewportBottom - LAYOUT_ROUNDING_PX) return "none";
  return top >= offset - LAYOUT_ROUNDING_PX && bottom <= viewportBottom + LAYOUT_ROUNDING_PX ? "full" : "partial";
}

function findRefreshRow(files: FileEntry[], identity: string | null, index: number): number {
  const match = identity === null ? -1 : files.findIndex((file) => getFileRowIdentity(file) === identity);
  return match >= 0 ? match : clampOffset(index, 0, Math.max(files.length - 1, 0));
}

function getRefreshOffset(
  element: HTMLDivElement,
  snapshot: RefreshViewport,
  files: FileEntry[],
  activeIndex: number,
  rowHeight: number
): number {
  const { anchor, active } = snapshot;
  const viewport = readListViewport(element);
  const limit = readListScrollLimit(element, snapshot.offset);
  let offset = snapshot.offset;
  if (files.length === 0 || viewport.height === 0) return clampOffset(offset, 0, limit);

  if (anchor) {
    const anchorIndex = files.findIndex((file) => getFileRowIdentity(file) === anchor.identity);
    if (anchorIndex >= 0) {
      offset += viewport.top + anchorIndex * rowHeight - anchor.top;
      offset += Math.max(0, snapshot.offset - anchor.top) * (rowHeight / snapshot.rowHeight - 1);
    }
  }
  offset = clampOffset(offset, 0, limit);

  const top = viewport.top + activeIndex * rowHeight;
  const visibility = rowVisibility(top, rowHeight, offset, viewport.height);
  if (
    active.reveal ||
    (active.visibility === "full" && visibility !== "full") ||
    (active.visibility === "partial" && visibility === "none")
  ) {
    const bottomAligned = top + rowHeight - viewport.height;
    offset = clampOffset(offset, Math.min(top, bottomAligned), Math.max(top, bottomAligned));
  }
  return clampOffset(offset, 0, limit);
}

type ReloadCurrentLocationOptions = {
  forceRefresh?: boolean;
  preserveVisibleContent?: boolean;
};

type PendingLocationReload = {
  connectionId: string;
  path: string;
  options: ReloadCurrentLocationOptions;
};

// ============================================================================
// Helpers
// ============================================================================

function toPhysicalItems(connectionId: string, path: string, entries: FileEntry[]): BrowserItem[] {
  const location = physicalLocation(connectionId, path);
  return entries.map((entry) => physicalItem(location, entry));
}

/** Gallery paths of a folder or ZIP listing. Do not use it for search rows: their files can be in subfolders. */
function getListingImages(items: readonly BrowserItem[], currentPath: string): string[] {
  return items
    .filter((item) => item.entry.type === "file" && isImageFile(item.entry.name))
    .map((item) => (isVirtualItem(item) ? item.handle.path : currentPath ? `${currentPath}/${item.entry.name}` : item.entry.name));
}

/** Follows a renamed row, or selects the nearest row that remains after a removal. */
function findSurvivingIdentity(
  previousFiles: readonly FileEntry[],
  focusedIndex: number,
  nextIdentities: ReadonlySet<string>,
  renamed: ReadonlyMap<string, string>
): string | null {
  const identities = previousFiles.map((file) => {
    const identity = getFileRowIdentity(file);
    return renamed.get(identity) ?? identity;
  });
  const survives = (identity: string) => nextIdentities.has(identity);
  return (
    identities.slice(Math.max(focusedIndex, 0)).find(survives) ?? identities.slice(0, Math.max(focusedIndex, 0)).findLast(survives) ?? null
  );
}

function getDeleteFailure(error: unknown, item: BrowserItem): { message: string; blocksRetry: boolean } {
  const { handle, entry } = item;
  const reason = classifyDeleteFailure(error, handle.location.connectionId, handle.path, { fileOnly: usesFileOnlyDelete(item) });
  const message = translate(`fileBrowser.confirmDelete.errors.${reason}`, { name: entry.name });
  return { message: reason === "failed" ? getApiErrorMessage(error, message) : message, blocksRetry: reason === "uncertain" };
}

function archiveLocationsMatch(left: ArchiveLocation | null, right: ArchiveLocation | null): boolean {
  return left?.providerId === right?.providerId && left?.archivePath === right?.archivePath && left?.virtualPath === right?.virtualPath;
}

/** Generate a unique viewer session id for logging. */
const createViewerSessionId = (): string => {
  const randomPart = Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${randomPart}`;
};

function getRecentFileValidationError(error: unknown): RecentFileValidationError | null {
  if (!isApiError(error)) return null;
  const detail = error.response?.data?.detail;
  if (
    typeof detail === "object" &&
    detail !== null &&
    "code" in detail &&
    "message" in detail &&
    typeof detail.code === "string" &&
    typeof detail.message === "string"
  ) {
    return detail as RecentFileValidationError;
  }
  return null;
}

function getApiErrorCode(error: unknown): string | null {
  return getStorageErrorCode(error);
}

function isMissingDirectory(error: unknown): boolean {
  return getApiErrorCode(error) === "directory_not_found";
}

function getDirectoryToastSummary(error: unknown): string | undefined {
  return isMissingDirectory(error) ? translate("fileBrowser.chrome.alerts.folderNotFoundSummary") : undefined;
}

function getFileToastSummary(kind: FileFailureKind): string | undefined {
  return kind === "missing" ? translate("fileBrowser.chrome.alerts.fileNotFoundSummary") : undefined;
}

function getDirectoryErrorMessage(error: unknown, path: string): string {
  if (isMissingDirectory(error)) {
    return translate("fileBrowser.chrome.alerts.folderNotFound", { name: path.split("/").at(-1) || "/" });
  }
  if (getApiErrorCode(error) === "directory_access_denied" || getResponseStatus(error) === 403) {
    return translate("fileBrowser.chrome.alerts.folderAccessDenied");
  }
  if (getApiErrorCode(error) === "not_a_directory") return translate("fileBrowser.chrome.alerts.notAFolder");
  if (getResponseStatus(error) === 404) return translate("fileBrowser.chrome.alerts.connectionUnavailable");
  if (isClientTimeoutError(error) || getResponseStatus(error) === 504) return DIRECTORY_LOAD_TIMEOUT_ERROR;
  return DIRECTORY_LOAD_GENERIC_ERROR;
}

function recordRecentHistoryEntry({
  connectionId,
  path,
  expectedType,
  record,
  hasItemType,
  publish,
  itemName,
}: {
  connectionId: string;
  path: string;
  expectedType: FileType;
  hasItemType: (connectionId: string, path: string, expectedType: FileType) => Promise<boolean>;
  record: (connectionId: string, path: string) => Promise<unknown>;
  publish: () => void;
  itemName: "directory" | "file";
}): void {
  if (isLocalDrive(connectionId)) {
    void hasItemType(connectionId, path, expectedType)
      .then((matchesExpectedType) => (matchesExpectedType ? record(connectionId, path).then(() => true) : false))
      .catch((error: unknown) => logger.warn(`Failed to qualify local recent ${itemName}`, { connectionId, path, error }, "browser"));
    return;
  }

  void Promise.resolve()
    .then(() => record(connectionId, path))
    .then(() => publish())
    .catch((error: unknown) => logger.warn(`Failed to record recent ${itemName}`, { connectionId, path, error }, "browser"));
}

// ============================================================================
// Hook
// ============================================================================

export function useFileBrowserPane(config: UseFileBrowserPaneConfig): UseFileBrowserPaneReturn {
  const {
    rowHeight: baseRowHeight,
    initialTabViewMode,
    connections = [],
    contentProviders,
    storageRegistry,
    history,
    linkTargets,
    disabled = false,
    isActive = true,
    onCompanionNativeOpenFeedback,
    isCompanionPaired = false,
    nativeSmbEditCapability,
    onNavigatePath,
    onNavigateConnection,
    onNavigateDirectory,
    onNavigateVirtualLocation,
    onResolveRouteLocation,
    onOpenViewer,
    isLocationMonitoredElsewhere,
    onDirectoryContentsChanged,
    onItemRemoved,
    onItemRenamed,
    getCatalogState,
    onTabSessionChange,
    maxInactiveRetainedTabListings = DIRECTORY_CACHE_MAX_ENTRIES,
  } = config;
  const getCatalogStateRef = React.useRef(getCatalogState);
  getCatalogStateRef.current = getCatalogState;
  const providerRegistry = contentProviders;

  const { currentTheme } = useSambeeTheme();

  // ──────────────────────────────────────────────────────────────────────────
  // Pane Tab Collection State
  // ──────────────────────────────────────────────────────────────────────────

  const initialTabCollectionRef = React.useRef<PaneTabCollection | null>(null);
  if (initialTabCollectionRef.current === null) {
    initialTabCollectionRef.current = createInitialTabCollection();
  }
  const tabCollectionRef = React.useRef<PaneTabCollection>(initialTabCollectionRef.current);
  const activeTabIdRef = React.useRef<string>(tabCollectionRef.current.selectedTabId);
  const [selectedTabId, setSelectedTabId] = useState<string>(tabCollectionRef.current.selectedTabId);
  const searchSessionsRef = React.useRef<FilesystemSearchSessions | null>(null);
  const summarizeTabs = useCallback(
    () => toPaneTabSummaries(tabCollectionRef.current, (searchSessionId) => searchSessionsRef.current?.get(searchSessionId)?.request),
    []
  );
  const [tabs, setTabs] = useState<PaneTabSummary[]>(summarizeTabs);
  const viewMode = tabs.find((tab) => tab.id === selectedTabId)?.viewMode ?? DEFAULT_TAB_VIEW_MODE;
  const setViewMode = useCallback(
    (mode: ViewMode) => {
      const session = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
      if (!session || session.viewMode === mode) return;
      session.viewMode = mode;
      setTabs(summarizeTabs());
    },
    [summarizeTabs]
  );

  useEffect(() => {
    if (initialTabViewMode === undefined || !tabs.some((tab) => tab.viewMode === undefined)) return;
    const collection = tabCollectionRef.current;
    let initialized = false;
    for (const session of collection.sessions.values()) {
      if (session.viewMode !== undefined) continue;
      session.viewMode = initialTabViewMode;
      initialized = true;
    }
    if (initialized) setTabs(summarizeTabs());
  }, [initialTabViewMode, summarizeTabs, tabs]);
  const [tabRevealToken, setTabRevealToken] = useState<number>(0);
  /** Restores list focus after a background tab closes, without a request to reveal the selected tab in the tab bar. */
  const [listFocusToken, setListFocusToken] = useState<number>(0);
  const [, setSearchRevision] = useState(0);
  const searchTabCounterRef = React.useRef(0);
  /** Old to new row identities, set only while a rename updates the search sessions. */
  const renamedSearchIdentitiesRef = React.useRef<ReadonlyMap<string, string>>(new Map());
  const activeSearchId = tabCollectionRef.current.sessions.get(selectedTabId)?.searchSessionId;
  const activeSearch = activeSearchId ? (searchSessionsRef.current?.get(activeSearchId) ?? null) : null;
  /** Reads the committed tab collection, so callers can use it in the same tick as a tab change. */
  const isSearchSelected = useCallback(
    () => tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId !== undefined,
    []
  );
  const hasOpenSearchTab = useCallback((tabId: string) => tabCollectionRef.current.sessions.get(tabId)?.searchSessionId !== undefined, []);
  const removeSearchResults = useCallback((targetConnectionId: string, path: string) => {
    searchSessionsRef.current?.removeItem(targetConnectionId, path);
  }, []);
  const renameSearchResult = useCallback((targetConnectionId: string, path: string, newName: string) => {
    const parent = getBrowseParentPath(path);
    renamedSearchIdentitiesRef.current = new Map([
      [physicalItemKey(targetConnectionId, path), physicalItemKey(targetConnectionId, parent ? `${parent}/${newName}` : newName)],
    ]);
    try {
      searchSessionsRef.current?.renameItem(targetConnectionId, path, newName);
    } finally {
      renamedSearchIdentitiesRef.current = new Map();
    }
  }, []);
  const tabActivationGenerationRef = React.useRef<number>(0);
  const listingTimestampRef = React.useRef<number | null>(null);
  const isLocationMonitoredElsewhereRef = React.useRef(isLocationMonitoredElsewhere);
  isLocationMonitoredElsewhereRef.current = isLocationMonitoredElsewhere;
  const onTabSessionChangeRef = React.useRef(onTabSessionChange);
  onTabSessionChangeRef.current = onTabSessionChange;
  const pendingTabViewportRestoreRef = React.useRef<{
    tabId: string;
    generation: number;
    scrollOffset: number;
    focusedIndex: number;
    focusedItemIdentity: string | null;
    selectedFiles: Set<string>;
    selectionAnchor: string | null;
    /** Scroll to the focused row, not to the saved offset. */
    revealFocus?: boolean;
  } | null>(null);
  const pendingListFocusRequestRef = React.useRef<{ tabId: string; generation: number } | null>(null);
  const pendingTabActivationLoadRef = React.useRef<{
    tabId: string;
    generation: number;
    mode: "skip" | "revalidate" | "load";
    forceRefresh?: boolean;
  } | null>(null);
  const pendingListingFocusRef = React.useRef<ListingFocusIntent | null>({ kind: "fresh" });
  const listingFocusGenerationRef = React.useRef(0);
  const provisionalPhysicalListingRef = React.useRef(false);
  const lastHandledPhysicalLoadRef = React.useRef(0);

  // ──────────────────────────────────────────────────────────────────────────
  // Core State
  // ──────────────────────────────────────────────────────────────────────────

  const [connectionId, setConnectionId] = useState<string>("");
  const [currentPath, setCurrentPath] = useState<string>("");
  const [archiveLocation, setArchiveLocation] = useState<ArchiveLocation | null>(null);
  const [archiveHasMore, setArchiveHasMore] = useState(false);
  const [archiveLoadingMore, setArchiveLoadingMore] = useState(false);
  const [archiveLoadFailed, setArchiveLoadFailed] = useState(false);
  const archiveLoadFailedRef = React.useRef(false);
  archiveLoadFailedRef.current = archiveLoadFailed;
  const hasArchiveListingRef = React.useRef(false);
  const [items, setItems] = useState<BrowserItem[]>([]);
  const [physicalLoadCommit, setPhysicalLoadCommit] = useState<PhysicalLoadCommit | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setOperationError, errorOccurrence] = useOperationError();
  const [notification, setNotification] = useState<OperationNotice | null>(null);
  const [searchNotifications, setSearchNotifications] = useState<(OperationNotice & { requiresCompanionUpdate?: boolean })[]>([]);
  const [searchAnnouncement, setSearchAnnouncement] = useState("");
  const [errorSeverity, setErrorSeverity] = useState<"warning" | "error">("error");
  const failedNavigationRetryRef = React.useRef<(() => void) | undefined>(undefined);
  const failedNoticeTarget = React.useRef<{ connectionId: string; path: string; label: string; summary?: string } | null>(null);
  const pendingNoticeTarget = React.useRef<typeof failedNoticeTarget.current>(null);
  const setError: React.Dispatch<React.SetStateAction<string | null>> = useCallback(
    (update) => {
      failedNoticeTarget.current = update === null ? null : pendingNoticeTarget.current;
      pendingNoticeTarget.current = null;
      if (update === null) {
        failedNavigationRetryRef.current = undefined;
      }
      setOperationError(update);
    },
    [setOperationError]
  );
  const identifyFailedTarget = useCallback(
    (connectionId: string, path: string, summary?: string) => {
      const name = getConnectionById(connections, connectionId)?.name;
      pendingNoticeTarget.current = { connectionId, path, label: formatNoticeTarget(name, path), summary };
    },
    [connections]
  );
  const [monitoredLocation, setMonitoredLocation] = useState<{ connectionId: string; path: string } | null>(null);
  const [directoryMonitorError, setDirectoryMonitorError, directoryMonitorErrorOccurrence] = useOperationError();
  const directoryMonitorErrorSummary = React.useRef<string | undefined>(undefined);
  useEffect(() => {
    if (archiveLocation || monitoredLocation?.connectionId !== connectionId || monitoredLocation.path !== currentPath) {
      setDirectoryMonitorError(null);
    }
  }, [connectionId, currentPath, archiveLocation, monitoredLocation, setDirectoryMonitorError]);
  useEffect(() => {
    if (error && !archiveLoadFailed)
      setNotification({
        id: "browser-operation",
        message: failedNoticeTarget.current?.summary ?? error,
        severity: errorSeverity,
        occurrence: errorOccurrence,
        onRetry: failedNavigationRetryRef.current,
        failureKey: failedNoticeTarget.current
          ? JSON.stringify([failedNoticeTarget.current.connectionId, failedNoticeTarget.current.path])
          : undefined,
        targetLabel: failedNoticeTarget.current?.label,
      });
    else setNotification((previous) => (previous?.id === "browser-operation" ? null : previous));
  }, [archiveLoadFailed, error, errorOccurrence, errorSeverity]);
  const [companionPairingError, setCompanionPairingError] = useState<{ kind: CompanionPairingErrorKind; message: string } | null>(null);
  const files = useMemo(() => items.map((item) => item.entry), [items]);

  // ──────────────────────────────────────────────────────────────────────────
  // UI Preferences
  // ──────────────────────────────────────────────────────────────────────────

  const [sortBy, setSortBy] = useState<SortField>("name");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [focus, setFocus] = useState<FocusUpdate>({ index: 0, id: 0, scroll: "normal" });
  const focusedIndex = focus.index;
  const [includeDotDirectoriesInQuickNav] = useQuickNavIncludeDotDirectoriesPreference();

  // ──────────────────────────────────────────────────────────────────────────
  // Selection State (multi-select)
  // ──────────────────────────────────────────────────────────────────────────

  /** Set of currently selected canonical file paths. */
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const selectionAnchorRef = React.useRef<string | null>(null);

  useEffect(() => {
    if (selectedFiles.size === 0) selectionAnchorRef.current = null;
  }, [selectedFiles]);

  // ──────────────────────────────────────────────────────────────────────────
  // Viewer State
  // ──────────────────────────────────────────────────────────────────────────

  const [viewInfo, setViewInfo] = useState<UseFileBrowserPaneReturn["viewInfo"]>(null);
  const viewInfoRef = React.useRef(viewInfo);
  viewInfoRef.current = viewInfo;
  const [browserViewerPickerState, setBrowserViewerPickerState] = useState<UseFileBrowserPaneReturn["browserViewerPickerState"]>(null);
  const browserViewerPickerConfirmationTokenRef = React.useRef(0);

  // ──────────────────────────────────────────────────────────────────────────
  // CRUD Dialog State
  // ──────────────────────────────────────────────────────────────────────────

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<BrowserItem[]>([]);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<UseFileBrowserPaneReturn["deleteError"]>(null);

  const [renameDialogOpen, setRenameDialogOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<BrowserItem | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createItemType, setCreateItemType] = useState<FileType>(FileType.DIRECTORY);
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // ──────────────────────────────────────────────────────────────────────────
  // Companion App State
  // ──────────────────────────────────────────────────────────────────────────

  const [openInAppLoading, setOpenInAppLoading] = useState(false);

  const currentContentLocation = useMemo<ContentLocation>(() => {
    if (archiveLocation) {
      return virtualLocation(
        archiveLocation.providerId,
        connectionId,
        physicalLocation(connectionId, archiveLocation.archivePath),
        archiveLocation.virtualPath
      );
    }
    return physicalLocation(connectionId, currentPath);
  }, [archiveLocation, connectionId, currentPath]);
  const providerCapabilities = providerRegistry.getCapabilities(currentContentLocation);
  // A search is not a location that can receive files. Its rows are physical items or ZIP members, so each action checks the item.
  const contentCapabilities: ContentCapabilities = activeSearchId
    ? {
        ...providerCapabilities,
        mutate: false,
        extract: false,
        openInNativeApp: providerRegistry.getCapabilities(physicalLocation(connectionId, "")).openInNativeApp,
      }
    : providerCapabilities;
  const contentOperationEnvironment = useMemo(
    () => ({
      isCompanionPaired,
      nativeSmbEditCapability,
      storageRegistry: storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY,
      history: history ?? browserHistoryService,
    }),
    [history, isCompanionPaired, nativeSmbEditCapability, storageRegistry]
  );
  const pendingRecentDirectoryVisitRef = React.useRef<{ connectionId: string; path: string } | null>(null);
  const pendingRecentDirectoryRecordRef = React.useRef<{ id: string; connectionId: string; path: string } | null>(null);
  const searchBufferRef = React.useRef<string>("");
  const searchTimeoutRef = React.useRef<number | null>(null);

  const clearIncrementalSearch = useCallback(() => {
    searchBufferRef.current = "";
    if (searchTimeoutRef.current !== null) {
      clearTimeout(searchTimeoutRef.current);
      searchTimeoutRef.current = null;
    }
  }, []);

  const recordRecentDirectoryVisit = useCallback(
    (targetConnectionId: string, path: string) => {
      if (!path) {
        return;
      }

      recordRecentHistoryEntry({
        connectionId: targetConnectionId,
        path,
        expectedType: FileType.DIRECTORY,
        hasItemType: (history ?? browserHistoryService).hasItemType,
        record: (history ?? browserHistoryService).recordRecentDirectory,
        publish: publishRecentDirectoriesChanged,
        itemName: "directory",
      });
    },
    [history]
  );

  const clearPendingRecentDirectoryVisit = useCallback((targetConnectionId: string, path: string) => {
    const pendingVisit = pendingRecentDirectoryVisitRef.current;
    if (pendingVisit?.connectionId === targetConnectionId && pendingVisit.path === path) {
      pendingRecentDirectoryVisitRef.current = null;
    }
  }, []);

  const recordRecentFileAttempt = useCallback(
    (targetConnectionId: string, path: string) => {
      recordRecentHistoryEntry({
        connectionId: targetConnectionId,
        path,
        expectedType: FileType.FILE,
        hasItemType: (history ?? browserHistoryService).hasItemType,
        record: (history ?? browserHistoryService).recordRecentFile,
        publish: publishRecentFilesChanged,
        itemName: "file",
      });
    },
    [history]
  );

  const removeRecentFileRecord = useCallback(
    async (recordId: string) => {
      try {
        await (history ?? browserHistoryService).removeRecentFile(recordId);
        publishRecentFilesChanged();
      } catch (error: unknown) {
        logger.warn("Failed to remove stale recent file", { recordId, error }, "browser");
      }
    },
    [history]
  );

  const transitionListingLocationRef = React.useRef<
    (nextConnectionId: string, nextPath: string, nextArchiveLocation: ArchiveLocation | null) => boolean
  >(() => false);
  const requestPhysicalNavigationRef = React.useRef<(connectionId: string, path: string, commit: () => void) => void>(() => {});
  const recoverMissingDirectoryRef = React.useRef<(connectionId: string, path: string) => Promise<void>>(async () => {});
  const navigationAbortRef = React.useRef<AbortController | null>(null);
  const pendingNavigationTargetRef = React.useRef<(DirectoryChange & { invalidated: boolean }) | null>(null);
  const [navigationPending, setNavigationPending] = useState(false);

  const prepareDirectoryTransition = useCallback(
    (nextConnectionId: string, nextPath: string): void => {
      const ownsPhysicalLocation =
        archiveLocationRef.current === null && connectionIdRef.current === nextConnectionId && currentPathRef.current === nextPath;

      if (!nextConnectionId && ownsPhysicalLocation) {
        setItems([]);
        setLoading(false);
        setError(null);
        return;
      }

      if (!ownsPhysicalLocation) {
        return;
      }

      const cacheKey = `${nextConnectionId}:${nextPath}`;
      const cached = directoryCache.current.get(cacheKey);
      const now = Date.now();

      setError(null);

      if (cached && now - cached.timestamp < DIRECTORY_CACHE_TTL_MS) {
        setItems(toPhysicalItems(nextConnectionId, nextPath, cached.items));
        setLoading(false);
        return;
      }

      setLoading(true);
    },
    [setError]
  );

  /** Opens a physical folder in a new tab; search-results tabs never load folder listings in place. */
  const openFolderTabRef = React.useRef<(connectionId: string, path: string) => void>(() => {});

  const navigateToPath = useCallback(
    (nextPath: string, intent?: ListingFocusIntent) => {
      const nextConnectionId = connectionIdRef.current;
      if (!nextConnectionId) {
        return;
      }

      const normalizedPath = normalizeLocalDrivePath(nextConnectionId, nextPath);
      if (tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) {
        openFolderTabRef.current(nextConnectionId, normalizedPath);
        return;
      }
      if (currentPathRef.current === normalizedPath && archiveLocationRef.current === null && !pendingRecentDirectoryRecordRef.current) {
        navigationAbortRef.current?.abort();
        return;
      }

      const origin = currentPathRef.current;
      const childName =
        archiveLocationRef.current === null && origin && getBrowseParentPath(origin) === normalizedPath
          ? origin.split("/").at(-1)
          : undefined;
      const focusIntent = intent ?? (childName ? { kind: "return-to-item", name: childName } : { kind: "fresh" });

      requestPhysicalNavigationRef.current(nextConnectionId, normalizedPath, () => {
        clearIncrementalSearch();
        pendingRecentDirectoryVisitRef.current = normalizedPath ? { connectionId: nextConnectionId, path: normalizedPath } : null;
        pendingLocationRef.current = { connectionId: nextConnectionId, path: normalizedPath };
        latestLocalActivationRequestIdRef.current += 1;
        transitionListingLocationRef.current(nextConnectionId, normalizedPath, null);
        pendingListingFocusRef.current = focusIntent;
        prepareDirectoryTransition(nextConnectionId, normalizedPath);
        setCurrentPath(normalizedPath);
        setViewInfo(null);
        onNavigatePath?.(normalizedPath);
      });
    },
    [clearIncrementalSearch, onNavigatePath, prepareDirectoryTransition]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Search Provider
  // ──────────────────────────────────────────────────────────────────────────

  const directorySearchProvider = useDirectorySearchProvider(
    connectionId,
    (path) => {
      navigateToPath(path, { kind: "fresh" });
    },
    {
      includeDotDirectories: includeDotDirectoriesInQuickNav,
      history,
      sourceRevision: config.sourceRevision,
      ...(config.quickNavigationScope && config.quickNavigationScope !== "connection"
        ? {
            scope: {
              path: archiveLocation ? archiveLocation.archivePath.split("/").slice(0, -1).join("/") : currentPath,
              mode: config.quickNavigationScope,
            },
          }
        : {}),
      getConnectionName: (targetConnectionId) => getConnectionById(connections, targetConnectionId)?.name ?? targetConnectionId,
      onNavigateDirectory: (targetConnectionId, path, recordId) => {
        if (tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) {
          openFolderTabRef.current(targetConnectionId, normalizeLocalDrivePath(targetConnectionId, path));
          return;
        }
        pendingRecentDirectoryRecordRef.current = recordId ? { id: recordId, connectionId: targetConnectionId, path } : null;
        if (targetConnectionId === connectionIdRef.current) {
          navigateToPath(path, { kind: "fresh" });
          return;
        }
        pendingRecentDirectoryVisitRef.current = { connectionId: targetConnectionId, path };
        onNavigateDirectory?.(targetConnectionId, path);
      },
    }
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Refs — DOM
  // ──────────────────────────────────────────────────────────────────────────

  const parentRef = React.useRef<HTMLDivElement>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);

  const [listContainerEl, setListContainerEl] = useState<HTMLDivElement | null>(null);
  const [isNarrowPane, setIsNarrowPane] = useState(false);
  const stackSearchResults = baseRowHeight === FILE_BROWSER_ROW_HEIGHT.MOBILE_PX || isNarrowPane;
  const rowHeight =
    activeSearchId && stackSearchResults && baseRowHeight === FILE_BROWSER_ROW_HEIGHT.DESKTOP_PX
      ? FILE_BROWSER_ROW_HEIGHT.DESKTOP_STACKED_SEARCH_PX
      : baseRowHeight;
  const listContainerRef = useCallback((node: HTMLDivElement | null) => {
    setListContainerEl((current) => (current === node ? current : node));
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // Refs — Performance / Async
  // ──────────────────────────────────────────────────────────────────────────

  const filesRef = React.useRef<FileEntry[]>([]);
  const itemsRef = React.useRef<BrowserItem[]>([]);
  const rawItemsRef = React.useRef<BrowserItem[]>([]);
  rawItemsRef.current = items;
  const loadingRef = React.useRef<boolean>(false);
  loadingRef.current = loading;
  const archiveHasMoreRef = React.useRef<boolean>(false);
  archiveHasMoreRef.current = archiveHasMore;
  const selectedFilesRef = React.useRef<Set<string>>(selectedFiles);
  selectedFilesRef.current = selectedFiles;
  const focusedIndexRef = React.useRef<number>(focusedIndex);
  useLayoutEffect(() => {
    focusedIndexRef.current = focusedIndex;
  }, [focusedIndex]);
  const sortByRef = React.useRef<SortField>(sortBy);
  sortByRef.current = sortBy;
  const sortDirectionRef = React.useRef<"asc" | "desc">(sortDirection);
  sortDirectionRef.current = sortDirection;
  const errorRef = React.useRef<string | null>(error);
  errorRef.current = error;
  const errorSeverityRef = React.useRef<"warning" | "error">(errorSeverity);
  errorSeverityRef.current = errorSeverity;
  const errorOccurrenceRef = React.useRef<number>(errorOccurrence);
  errorOccurrenceRef.current = errorOccurrence;
  const companionPairingErrorRef = React.useRef(companionPairingError);
  companionPairingErrorRef.current = companionPairingError;
  const directoryMonitorErrorRef = React.useRef<string | null>(directoryMonitorError);
  directoryMonitorErrorRef.current = directoryMonitorError;
  const directoryMonitorErrorOccurrenceRef = React.useRef<number>(directoryMonitorErrorOccurrence);
  directoryMonitorErrorOccurrenceRef.current = directoryMonitorErrorOccurrence;
  const disabledRef = React.useRef<boolean>(disabled);
  disabledRef.current = disabled;
  const lastKnownScrollOffsetRef = React.useRef<number>(0);
  const scrollObserverRef = React.useRef<ScrollObserver | null>(null);
  const viewportInputRef = React.useRef<{ revision: number; pageScroll: PageScroll | null }>({ revision: 0, pageScroll: null });
  const noteViewportInput = useCallback((pageScroll: PageScroll | null = null) => {
    const input = viewportInputRef.current;
    input.pageScroll = pageScroll;
    return ++input.revision;
  }, []);
  const recordListScroll = useCallback(
    (element: HTMLDivElement, offset: number) => {
      if (isNewListScroll(element, lastKnownScrollOffsetRef.current, offset)) noteViewportInput();
      lastKnownScrollOffsetRef.current = offset;
    },
    [noteViewportInput]
  );
  const writeListScroll = useCallback((offset: number) => {
    const element = parentRef.current;
    if (!element) return;
    element.scrollTop = offset;
    lastKnownScrollOffsetRef.current = element.scrollTop;
  }, []);
  const connectionIdRef = React.useRef<string>("");
  const currentPathRef = React.useRef<string>("");
  const archiveLocationRef = React.useRef<ArchiveLocation | null>(null);
  const archiveNextCursorRef = React.useRef<string | null>(null);
  const archiveLoadingMoreRef = React.useRef(false);
  const latestVirtualActivationIdRef = React.useRef(0);
  const pendingLocationRef = React.useRef<{ connectionId: string; path: string } | null>(null);
  const latestLocalActivationRequestIdRef = React.useRef(0);
  const loadPhysicalDirectoryRef = React.useRef<
    ((path: string, forceRefresh?: boolean, preserveVisibleContent?: boolean) => Promise<void>) | undefined
  >(undefined);
  const loadArchiveFilesRef = React.useRef<((location: ArchiveLocation, append?: boolean) => Promise<void>) | undefined>(undefined);
  const loadMoreVirtualItemsRef = React.useRef<() => void>(() => {});
  const latestLoadRequestIdRef = React.useRef(0);
  const directoryLoadAbortRef = React.useRef<AbortController | null>(null);
  const hasPhysicalListingRef = React.useRef(false);
  const realtimeRefreshPendingRef = React.useRef(false);
  const realtimeRefreshTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRealtimeRefreshRef = React.useRef<number | null>(null);
  const scheduleRealtimeRefreshRef = React.useRef<() => void>(() => {});
  const latestLinkTargetLoadRequestIdRef = React.useRef(0);
  const linkTargetLoadAbortRef = React.useRef<AbortController | null>(null);
  const pendingLocationReloadRef = React.useRef<PendingLocationReload | null>(null);

  useEffect(() => {
    archiveLocationRef.current = archiveLocation;
  }, [archiveLocation]);

  const getItemForEntry = useCallback((entry: FileEntry): BrowserItem | null => {
    const listedItem = itemsRef.current.find(
      (item) => item.entry === entry || getFileRowIdentity(item.entry) === getFileRowIdentity(entry)
    );
    if (listedItem) {
      return listedItem;
    }
    if (tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) return null;

    const archive = archiveLocationRef.current;
    if (archive) {
      return virtualItem(
        virtualLocation(
          archive.providerId,
          connectionIdRef.current,
          physicalLocation(connectionIdRef.current, archive.archivePath),
          archive.virtualPath
        ),
        entry
      );
    }

    return physicalItem(physicalLocation(connectionIdRef.current, currentPathRef.current), entry);
  }, []);

  useEffect(() => {
    const searches = new FilesystemSearchSessions();
    const announced = new Map<string, string>();
    const notified = new Set<string>();
    const appliedRows = new Map<string, readonly FilesystemSearchRow[]>();
    searchSessionsRef.current = searches;
    const unsubscribe = searches.subscribe(() => {
      for (const tab of tabCollectionRef.current.sessions.values()) {
        if (!tab.searchSessionId) continue;
        const search = searches.get(tab.searchSessionId);
        if (!search) continue;
        const searchState = `${search.status}:${search.terminal?.reason ?? ""}`;
        if (search.status !== "running" && announced.get(search.id) !== searchState) {
          announced.set(search.id, searchState);
          const failure = search.status === "interrupted" || search.terminal?.reason === "source_failure";
          const warning =
            !failure &&
            (search.terminal?.reason !== "complete" || Boolean(search.terminal?.counts.skipped) || Boolean(search.terminal?.skips.length));
          if (tab.id !== activeTabIdRef.current) {
            setSearchAnnouncement(
              `${tab.searchTitle ?? ""}: ${getLiveSearchMessage(search)} ${translate("fileBrowser.search.results.count", { count: search.rows.length })}`
            );
          }
          const noticeKey = `${search.id}:${failure ? "error" : "warning"}`;
          if ((failure || warning) && !notified.has(noticeKey)) {
            notified.add(noticeKey);
            const skips =
              search.terminal?.skips.map((skip) => translate(`fileBrowser.search.live.skips.${skip.reason}`, { count: skip.count })) ?? [];
            const remove = () => setSearchNotifications((notices) => notices.filter((notice) => notice.id !== search.id));
            setSearchNotifications((notices) => [
              ...notices,
              {
                id: search.id,
                message: [getLiveSearchMessage(search), ...skips].join(" "),
                severity: failure ? "error" : "warning",
                requiresCompanionUpdate: search.errorCode === COMPANION_SEARCH_UPDATE_REQUIRED,
                onDismiss: remove,
                onExpire: remove,
              },
            ]);
          }
        }
        const previousRows = appliedRows.get(search.id);
        if (previousRows === search.rows || (!previousRows && search.rows.length === 0)) continue;
        appliedRows.set(search.id, search.rows);
        const previousItems = tab.items;
        tab.items = search.rows.map((row) => row.item);

        const identities = new Set(tab.items.map((item) => item.key));
        const renamed = renamedSearchIdentitiesRef.current;
        const follow = (identity: string) => renamed.get(identity) ?? identity;
        if (tab.id !== activeTabIdRef.current) {
          const displayed = sortBrowserItems(previousItems, tab.sortBy, tab.sortDirection).map((item) => item.entry);
          const focusedIndex = displayed.findIndex((file) => getFileRowIdentity(file) === tab.focusedItemIdentity);
          tab.focusedItemIdentity = findSurvivingIdentity(
            displayed,
            focusedIndex >= 0 ? focusedIndex : tab.focusedIndex,
            identities,
            renamed
          );
          tab.selectedFiles = new Set([...tab.selectedFiles].map(follow).filter((identity) => identities.has(identity)));
          tab.selectionAnchor = tab.selectionAnchor && follow(tab.selectionAnchor);
          continue;
        }

        // A second update can arrive before React commits the first one. Continue from the pending state.
        const pending = pendingTabViewportRestoreRef.current;
        const uncommitted = pending?.tabId === tab.id && pending.generation === tabActivationGenerationRef.current ? pending : null;
        const displayed = uncommitted
          ? sortBrowserItems(previousItems, sortByRef.current, sortDirectionRef.current).map((item) => item.entry)
          : filesRef.current;
        const pendingIndex = uncommitted
          ? displayed.findIndex((file) => getFileRowIdentity(file) === uncommitted.focusedItemIdentity)
          : focusedIndexRef.current;
        const focusedIndex = uncommitted && pendingIndex < 0 ? uncommitted.focusedIndex : pendingIndex;
        const selected = uncommitted?.selectedFiles ?? selectedFilesRef.current;
        const anchor = uncommitted ? uncommitted.selectionAnchor : selectionAnchorRef.current;
        pendingTabViewportRestoreRef.current = {
          tabId: tab.id,
          generation: tabActivationGenerationRef.current,
          scrollOffset: uncommitted?.scrollOffset ?? parentRef.current?.scrollTop ?? 0,
          focusedIndex,
          focusedItemIdentity: findSurvivingIdentity(displayed, focusedIndex, identities, renamed),
          selectedFiles: new Set([...selected].map(follow)),
          selectionAnchor: anchor && follow(anchor),
        };
        rawItemsRef.current = tab.items;
        setItems(tab.items);
      }
      setSearchRevision((revision) => revision + 1);
    });
    return () => {
      unsubscribe();
      searches.dispose();
      if (searchSessionsRef.current === searches) searchSessionsRef.current = null;
    };
  }, []);

  const pendingFocusRef = React.useRef<PendingFocus | null>(null);
  const focusCommitRafRef = React.useRef<number | null>(null);
  const focusRequestIdRef = React.useRef(0);
  const committedRowHeightRef = React.useRef(rowHeight);

  const clearPendingFocus = useCallback(() => {
    if (focusCommitRafRef.current !== null) {
      cancelAnimationFrame(focusCommitRafRef.current);
      focusCommitRafRef.current = null;
    }
    pendingFocusRef.current = null;
  }, []);

  const replaceFocus = useCallback(
    (index: number, scroll: "normal" | "skip", revision = viewportInputRef.current.revision) => {
      const dispatched = pendingFocusRef.current !== null && focusCommitRafRef.current === null;
      clearPendingFocus();
      if (index === focusedIndexRef.current && !dispatched) return;
      const update: PendingFocus = { index, id: ++focusRequestIdRef.current, revision, scroll, keyboard: false };
      pendingFocusRef.current = update;
      setFocus(update);
    },
    [clearPendingFocus]
  );

  const resetListingFocus = useCallback(() => {
    listingFocusGenerationRef.current += 1;
    pendingListingFocusRef.current = null;
    provisionalPhysicalListingRef.current = false;
    noteViewportInput();
    replaceFocus(focusedIndexRef.current, "skip");
  }, [noteViewportInput, replaceFocus]);

  const currentViewIndexRef = React.useRef<number | null>(null);
  const currentViewImagesRef = React.useRef<string[] | undefined>(undefined);
  const lastDisplayedImagePathRef = React.useRef<string | null>(null);

  const [visibleRowCount, setVisibleRowCount] = useState(10);
  const visibleRowCountRef = React.useRef<number>(10);

  const navigationHistory = React.useRef<Map<string, { focusedIndex: number; scrollOffset: number; selectedFileName: string | null }>>(
    new Map()
  );
  const archiveNavigationHistory = React.useRef<
    Map<string, { focusedIndex: number; scrollOffset: number; selectedFileName: string | null }>
  >(new Map());
  const pendingArchiveRestoreRef = React.useRef<{
    key: string;
    state: { focusedIndex: number; scrollOffset: number; selectedFileName: string | null };
  } | null>(null);

  const directoryCache = React.useRef<Map<string, { items: FileEntry[]; timestamp: number }>>(new Map());
  const pendingSelectedFilesRestoreRef = React.useRef<Set<string> | null>(null);
  const lastAppliedRouteSyncTokenRef = React.useRef<number>(0);
  const routeLocationResolutionIdRef = React.useRef<number>(0);
  const routeResolutionsRef = React.useRef<
    Map<string, { connectionId: string; normalizedPath: string; activeResolutionId: number | null }>
  >(new Map());
  const startRouteResolutionRef = React.useRef<
    ((nextConnectionId: string, normalizedPath: string, originatingTabId: string) => void) | undefined
  >(undefined);
  const lastForceReloadRef = React.useRef<number>(0);
  const onResolveRouteLocationRef = React.useRef(onResolveRouteLocation);

  // ──────────────────────────────────────────────────────────────────────────
  // Ref Sync Effects
  // ──────────────────────────────────────────────────────────────────────────

  useEffect(() => {
    connectionIdRef.current = connectionId;
  }, [connectionId]);

  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  useEffect(() => {
    onResolveRouteLocationRef.current = onResolveRouteLocation;
  }, [onResolveRouteLocation]);

  const physicalRequestOwnsLocation = useCallback(
    (requestId: number, targetConnectionId: string, targetPath: string, targetTabId: string = activeTabIdRef.current): boolean => {
      return (
        activeTabIdRef.current === targetTabId &&
        tabCollectionRef.current.sessions.has(targetTabId) &&
        latestLoadRequestIdRef.current === requestId &&
        connectionIdRef.current === targetConnectionId &&
        currentPathRef.current === targetPath &&
        archiveLocationRef.current === null
      );
    },
    []
  );

  const archiveRequestOwnsLocation = useCallback(
    (
      requestId: number,
      abortController: AbortController,
      targetConnectionId: string,
      location: ArchiveLocation,
      targetTabId: string = activeTabIdRef.current
    ): boolean => {
      return (
        activeTabIdRef.current === targetTabId &&
        tabCollectionRef.current.sessions.has(targetTabId) &&
        latestLoadRequestIdRef.current === requestId &&
        directoryLoadAbortRef.current === abortController &&
        connectionIdRef.current === targetConnectionId &&
        archiveLocationsMatch(archiveLocationRef.current, location)
      );
    },
    []
  );

  const transitionListingLocation = useCallback(
    (nextConnectionId: string, nextPath: string, nextArchiveLocation: ArchiveLocation | null): boolean => {
      const locationChanged =
        connectionIdRef.current !== nextConnectionId ||
        currentPathRef.current !== nextPath ||
        !archiveLocationsMatch(archiveLocationRef.current, nextArchiveLocation);
      if (!locationChanged) {
        return false;
      }

      resetListingFocus();
      const prevConnectionId = connectionIdRef.current;
      const prevPath = currentPathRef.current;
      const prevArchive = archiveLocationRef.current;
      if (prevArchive === null && prevConnectionId) {
        const monitoredElsewhere = Boolean(isLocationMonitoredElsewhereRef.current?.(prevConnectionId, prevPath));
        if (!monitoredElsewhere) {
          for (const session of tabCollectionRef.current.sessions.values()) {
            if (
              session.id !== activeTabIdRef.current &&
              session.archiveLocation === null &&
              session.connectionId === prevConnectionId &&
              session.currentPath === prevPath &&
              session.hasPhysicalListing
            ) {
              session.unmonitoredWhileHidden = true;
            }
          }
        }
      }

      const archiveChanged =
        connectionIdRef.current !== nextConnectionId || !archiveLocationsMatch(archiveLocationRef.current, nextArchiveLocation);
      realtimeRefreshPendingRef.current = false;
      if (realtimeRefreshTimerRef.current !== null) {
        clearTimeout(realtimeRefreshTimerRef.current);
        realtimeRefreshTimerRef.current = null;
      }
      lastRealtimeRefreshRef.current = null;
      hasPhysicalListingRef.current = false;
      hasArchiveListingRef.current = false;
      archiveLoadFailedRef.current = false;
      setArchiveLoadFailed(false);
      routeResolutionsRef.current.delete(activeTabIdRef.current);
      listingTimestampRef.current = null;
      lastKnownScrollOffsetRef.current = 0;
      navigationAbortRef.current?.abort();
      directoryLoadAbortRef.current?.abort();
      directoryLoadAbortRef.current = null;
      latestLoadRequestIdRef.current += 1;
      linkTargetLoadAbortRef.current?.abort();
      linkTargetLoadAbortRef.current = null;
      latestLinkTargetLoadRequestIdRef.current += 1;
      connectionIdRef.current = nextConnectionId;
      currentPathRef.current = nextPath;
      archiveLocationRef.current = nextArchiveLocation;

      const pendingReload = pendingLocationReloadRef.current;
      if (
        pendingReload &&
        (pendingReload.connectionId !== nextConnectionId || pendingReload.path !== nextPath || nextArchiveLocation !== null)
      ) {
        pendingLocationReloadRef.current = null;
      }

      if (archiveChanged) {
        archiveNextCursorRef.current = null;
        archiveLoadingMoreRef.current = false;
        setArchiveHasMore(false);
        setArchiveLoadingMore(false);
      }

      return true;
    },
    [resetListingFocus]
  );

  useEffect(() => {
    transitionListingLocationRef.current = transitionListingLocation;
  }, [transitionListingLocation]);

  // ──────────────────────────────────────────────────────────────────────────
  // Focus Management
  // ──────────────────────────────────────────────────────────────────────────

  const getFocusTarget = useCallback(() => pendingFocusRef.current?.index ?? focusedIndexRef.current, []);

  const updateFocus = useCallback(
    (index: number, options?: { immediate?: boolean; pageAlign?: PageScroll["align"] }) => {
      const pending = pendingFocusRef.current;
      const dispatched = pending !== null && focusCommitRafRef.current === null;
      const pageScroll = options?.pageAlign ? { index, align: options.pageAlign } : null;
      const committedIndex = focusedIndexRef.current;
      const sameIndex = index === committedIndex;
      if (sameIndex && !pending && !pageScroll) return;

      if (!options?.immediate) {
        const element = parentRef.current;
        if (element) recordListScroll(element, element.scrollTop);
        if (pending?.index === index) {
          if (pending.revision === viewportInputRef.current.revision) return;
          if (pending.keyboard) {
            // Renew the reveal after intervening scroll input without sending the same focus update twice.
            pendingFocusRef.current = { ...pending, revision: noteViewportInput() };
            return;
          }
        }
      }
      const revision = noteViewportInput(pageScroll);
      if (options?.immediate) {
        replaceFocus(index, pageScroll ? "skip" : "normal", revision);
        return;
      }
      const committedRow = filesRef.current[committedIndex];
      const currentIdentity = committedRow ? getFileRowIdentity(committedRow) : null;
      const committedIdentity = pending?.keyboard ? pending.committedIdentity : currentIdentity;
      if (sameIndex && currentIdentity === committedIdentity) {
        // Replace a sent update without turning the cancellation into a reveal.
        if (dispatched) replaceFocus(index, "skip", revision);
        else clearPendingFocus();
        return;
      }

      const update: PendingFocus = {
        index,
        id: ++focusRequestIdRef.current,
        revision,
        scroll: sameIndex ? "reveal" : "normal",
        keyboard: true,
        committedIdentity,
      };
      pendingFocusRef.current = update;
      if (dispatched) {
        setFocus(update);
      } else if (focusCommitRafRef.current === null) {
        focusCommitRafRef.current = requestAnimationFrame(() => {
          focusCommitRafRef.current = null;
          const target = pendingFocusRef.current;
          if (target && (target.index !== focusedIndexRef.current || target.scroll === "reveal")) setFocus(target);
          else pendingFocusRef.current = null;
        });
      }
    },
    [clearPendingFocus, noteViewportInput, recordListScroll, replaceFocus]
  );

  const focusUserRow = useCallback(
    (index: number, options?: { immediate?: boolean; pageAlign?: PageScroll["align"] }) => {
      const intent = pendingListingFocusRef.current;
      if (
        filesRef.current[index] &&
        (intent?.kind === "mutation" ||
          (provisionalPhysicalListingRef.current && (intent?.kind === "return-to-item" || intent?.kind === "restore-history")))
      ) {
        // Cancel the restore before a refresh can race a queued keyboard move.
        pendingListingFocusRef.current = null;
      }
      updateFocus(index, options);
    },
    [updateFocus]
  );

  useLayoutEffect(() => clearPendingFocus, [clearPendingFocus]);

  const captureRefreshViewport = useCallback((): RefreshViewport => {
    const element = parentRef.current;
    const offset = element?.scrollTop ?? lastKnownScrollOffsetRef.current;
    if (element) recordListScroll(element, offset);
    const viewport = element ? readListViewport(element) : { top: 0, height: 0 };
    const files = filesRef.current;
    const height = committedRowHeightRef.current;
    const firstIndex = Math.max(0, Math.floor((offset - viewport.top + LAYOUT_ROUNDING_PX) / height));
    const first = files[firstIndex];
    const firstTop = viewport.top + firstIndex * height;
    const index = getFocusTarget();
    const active = files[index];
    const pending = pendingFocusRef.current;
    const revision = viewportInputRef.current.revision;
    return {
      element,
      offset,
      rowHeight: height,
      revision,
      anchor:
        first && rowVisibility(firstTop, height, offset, viewport.height) !== "none"
          ? { identity: getFileRowIdentity(first), top: firstTop }
          : null,
      active: {
        identity: active ? getFileRowIdentity(active) : null,
        index,
        visibility: active ? rowVisibility(viewport.top + index * height, height, offset, viewport.height) : "none",
        reveal: pending?.keyboard === true && pending.revision === revision,
      },
    };
  }, [getFocusTarget, recordListScroll]);

  // ──────────────────────────────────────────────────────────────────────────
  // Data Loading
  // ──────────────────────────────────────────────────────────────────────────

  const loadLocalLinkTargets = useCallback(
    (
      targetConnectionId: string,
      targetPath: string,
      sourceItems: FileEntry[],
      directoryRequestId: number,
      targetTabId: string = activeTabIdRef.current
    ): void => {
      if (!isLocalDrive(targetConnectionId) || !sourceItems.some((item) => item.link_kind && !item.link_target)) {
        return;
      }

      linkTargetLoadAbortRef.current?.abort();
      const abortController = new AbortController();
      linkTargetLoadAbortRef.current = abortController;
      const linkTargetRequestId = latestLinkTargetLoadRequestIdRef.current + 1;
      latestLinkTargetLoadRequestIdRef.current = linkTargetRequestId;
      const cacheKey = `${targetConnectionId}:${targetPath}`;

      void (linkTargets ?? browserLinkTargetService)
        .listLocalLinkTargets(targetConnectionId, targetPath, { signal: abortController.signal })
        .then((listing) => {
          const isCurrentRequest =
            !abortController.signal.aborted &&
            latestLinkTargetLoadRequestIdRef.current === linkTargetRequestId &&
            latestLoadRequestIdRef.current === directoryRequestId &&
            physicalRequestOwnsLocation(directoryRequestId, targetConnectionId, targetPath, targetTabId);
          if (!isCurrentRequest) {
            return;
          }

          const resolutionBySourcePath = new Map(listing.items.map((item) => [item.source_path, item]));
          setItems((currentItems) => {
            const stillCurrent =
              latestLinkTargetLoadRequestIdRef.current === linkTargetRequestId &&
              latestLoadRequestIdRef.current === directoryRequestId &&
              physicalRequestOwnsLocation(directoryRequestId, targetConnectionId, targetPath, targetTabId);
            if (!stillCurrent) {
              return currentItems;
            }

            const enrichedItems = currentItems.map((item) => {
              const linkTarget = resolutionBySourcePath.get(item.entry.path);
              return linkTarget ? { ...item, entry: { ...item.entry, link_target: linkTarget } } : item;
            });
            const cached = directoryCache.current.get(cacheKey);
            if (cached) {
              cacheDirectoryListing(directoryCache.current, cacheKey, {
                items: enrichedItems.map((item) => item.entry),
                timestamp: cached.timestamp,
              });
            }
            return enrichedItems;
          });
        })
        .catch((error: unknown) => {
          if (!abortController.signal.aborted && !isLocalAbortError(error)) {
            logger.warn(
              "Failed to load local link target metadata",
              { error, connectionId: targetConnectionId, path: targetPath },
              "browser"
            );
          }
        })
        .finally(() => {
          if (linkTargetLoadAbortRef.current === abortController) {
            linkTargetLoadAbortRef.current = null;
          }
        });
    },
    [linkTargets, physicalRequestOwnsLocation]
  );

  const loadPhysicalDirectory = useCallback(
    async (path: string, forceRefresh = false, preserveVisibleContent = false) => {
      const targetTabId = activeTabIdRef.current;
      const targetConnectionId = connectionIdRef.current;
      if (!targetConnectionId || archiveLocationRef.current !== null) return;
      const catalogState = getCatalogStateRef.current?.(targetConnectionId);
      if (catalogState && catalogState.status !== "ready") return;
      const tabResolution = routeResolutionsRef.current.get(targetTabId);
      if (tabResolution && tabResolution.activeResolutionId !== null) return;

      directoryLoadAbortRef.current?.abort();
      linkTargetLoadAbortRef.current?.abort();
      linkTargetLoadAbortRef.current = null;
      latestLinkTargetLoadRequestIdRef.current += 1;

      const abortController = new AbortController();
      directoryLoadAbortRef.current = abortController;

      const targetPath = path;
      const cacheKey = `${targetConnectionId}:${targetPath}`;
      const requestId = latestLoadRequestIdRef.current + 1;
      latestLoadRequestIdRef.current = requestId;
      const now = Date.now();

      if (!forceRefresh) {
        const cached = directoryCache.current.get(cacheKey);
        if (cached && now - cached.timestamp < DIRECTORY_CACHE_TTL_MS) {
          if (!physicalRequestOwnsLocation(requestId, targetConnectionId, targetPath, targetTabId)) {
            return;
          }
          provisionalPhysicalListingRef.current = false;
          setItems(toPhysicalItems(targetConnectionId, targetPath, cached.items));
          hasPhysicalListingRef.current = true;
          listingTimestampRef.current = cached.timestamp;
          const activeSession = tabCollectionRef.current.sessions.get(targetTabId);
          if (activeSession) {
            activeSession.invalidated = false;
            activeSession.unmonitoredWhileHidden = false;
            activeSession.evicted = false;
          }
          setMonitoredLocation({ connectionId: targetConnectionId, path: targetPath });
          directoryLoadAbortRef.current = null;
          setLoading(false);
          setError(null);
          loadLocalLinkTargets(targetConnectionId, targetPath, cached.items, requestId, targetTabId);
          const pendingVisit = pendingRecentDirectoryVisitRef.current;
          if (pendingVisit?.connectionId === targetConnectionId && pendingVisit.path === targetPath) {
            pendingRecentDirectoryVisitRef.current = null;
            recordRecentDirectoryVisit(targetConnectionId, targetPath);
          }
          return;
        }
      } else {
        directoryCache.current.delete(cacheKey);
      }

      const shouldKeepVisibleContent = preserveVisibleContent && hasPhysicalListingRef.current;
      if (physicalRequestOwnsLocation(requestId, targetConnectionId, targetPath, targetTabId)) {
        setLoading(!shouldKeepVisibleContent);
        setNavigationPending(true);
        setError(null);
        setCompanionPairingError(null);
      }
      abortController.signal.addEventListener(
        "abort",
        () => {
          if (directoryLoadAbortRef.current === abortController) setNavigationPending(false);
        },
        { once: true }
      );

      try {
        const providerLocation = physicalLocation(targetConnectionId, targetPath);
        const listing = await providerRegistry.get(providerLocation).list(providerLocation, { signal: abortController.signal });
        if (!physicalRequestOwnsLocation(requestId, targetConnectionId, targetPath, targetTabId)) {
          logger.debug(
            "Ignoring stale directory response",
            {
              requestTabId: targetTabId,
              requestConnectionId: targetConnectionId,
              requestPath: targetPath,
              currentConnectionId: connectionIdRef.current,
              currentPath: currentPathRef.current,
            },
            "browser"
          );
          return;
        }

        const fetchedAt = Date.now();
        const items = listing.items.map((item) => item.entry);
        if (!realtimeRefreshPendingRef.current) {
          cacheDirectoryListing(directoryCache.current, cacheKey, { items, timestamp: fetchedAt });
        }
        hasPhysicalListingRef.current = true;
        listingTimestampRef.current = fetchedAt;
        const activeSession = tabCollectionRef.current.sessions.get(targetTabId);
        if (activeSession) {
          activeSession.invalidated = false;
          activeSession.unmonitoredWhileHidden = false;
          activeSession.evicted = false;
        }
        setMonitoredLocation({ connectionId: targetConnectionId, path: targetPath });
        provisionalPhysicalListingRef.current = false;
        // Only a published response may restore the viewport. An aborted load never leaves a snapshot.
        setPhysicalLoadCommit({
          generation: listingFocusGenerationRef.current,
          requestId,
          viewport: shouldKeepVisibleContent ? captureRefreshViewport() : null,
        });
        setItems(listing.items);
        loadLocalLinkTargets(targetConnectionId, targetPath, items, requestId, targetTabId);
        const pendingVisit = pendingRecentDirectoryVisitRef.current;
        if (pendingVisit?.connectionId === targetConnectionId && pendingVisit.path === targetPath) {
          pendingRecentDirectoryVisitRef.current = null;
          recordRecentDirectoryVisit(targetConnectionId, targetPath);
        }
      } catch (err) {
        if (abortController.signal.aborted || isLocalAbortError(err)) {
          if (physicalRequestOwnsLocation(requestId, targetConnectionId, targetPath, targetTabId)) {
            clearPendingRecentDirectoryVisit(targetConnectionId, targetPath);
          }
          return;
        }

        if (!physicalRequestOwnsLocation(requestId, targetConnectionId, targetPath, targetTabId)) {
          logger.debug(
            "Ignoring stale directory error",
            {
              requestTabId: targetTabId,
              requestConnectionId: targetConnectionId,
              requestPath: targetPath,
              currentConnectionId: connectionIdRef.current,
              currentPath: currentPathRef.current,
            },
            "browser"
          );
          return;
        }

        clearPendingRecentDirectoryVisit(targetConnectionId, targetPath);
        const intent = pendingListingFocusRef.current;
        if (intent?.kind === "mutation" && requestId > intent.afterRequestId) {
          pendingListingFocusRef.current = null;
        }

        if (isMissingDirectory(err)) {
          setErrorSeverity("warning");
          failedNavigationRetryRef.current = undefined;
          directoryCache.current.delete(cacheKey);
          setMonitoredLocation(null);
          setItems([]);
          setSelectedFiles(new Set());
          hasPhysicalListingRef.current = false;
          listingTimestampRef.current = null;
          identifyFailedTarget(targetConnectionId, targetPath, getDirectoryToastSummary(err));
          setError(getDirectoryErrorMessage(err, targetPath));
          await recoverMissingDirectoryRef.current(targetConnectionId, targetPath);
          return;
        }

        logger.error("Error loading directory", { error: err, connectionId: targetConnectionId, path: targetPath }, "browser");

        const pairingErrorKind = getLocalDrivePairingErrorKind(targetConnectionId, err);
        let errorMessage = pairingErrorKind
          ? translate(
              pairingErrorKind === "signature"
                ? "fileBrowser.chrome.alerts.localDrivePairingRejected"
                : "fileBrowser.chrome.alerts.localDrivePairingRequired",
              {
                connection: getConnectionById(connections, targetConnectionId)?.name ?? targetConnectionId,
              }
            )
          : DIRECTORY_LOAD_GENERIC_ERROR;

        if (pairingErrorKind) {
          setCompanionPairingError({ kind: pairingErrorKind, message: errorMessage });
        } else if (isClientTimeoutError(err)) {
          errorMessage = DIRECTORY_LOAD_TIMEOUT_ERROR;
        } else if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
          const message = err.message;
          if (message.includes("Network Error") || message.includes("ECONNREFUSED") || ("code" in err && err.code === "ECONNREFUSED")) {
            errorMessage = DIRECTORY_LOAD_NETWORK_ERROR;
          } else if (isApiError(err)) {
            errorMessage = getDirectoryErrorMessage(err, targetPath);
          }
        } else if (isApiError(err)) {
          errorMessage = getDirectoryErrorMessage(err, targetPath);
        }

        identifyFailedTarget(targetConnectionId, targetPath, getDirectoryToastSummary(err));
        failedNavigationRetryRef.current = () => {
          void loadPhysicalDirectoryRef.current?.(targetPath, true, true);
        };
        setError(errorMessage);
      } finally {
        if (directoryLoadAbortRef.current === abortController) {
          directoryLoadAbortRef.current = null;
        }

        if (physicalRequestOwnsLocation(requestId, targetConnectionId, targetPath, targetTabId)) {
          setLoading(false);
          setNavigationPending(false);
          scheduleRealtimeRefreshRef.current();
        }
      }
    },
    [
      captureRefreshViewport,
      clearPendingRecentDirectoryVisit,
      connections,
      identifyFailedTarget,
      loadLocalLinkTargets,
      physicalRequestOwnsLocation,
      providerRegistry,
      recordRecentDirectoryVisit,
      setError,
    ]
  );

  useEffect(() => {
    loadPhysicalDirectoryRef.current = loadPhysicalDirectory;
  }, [loadPhysicalDirectory]);

  const loadArchiveFiles = useCallback(
    async (location: ArchiveLocation, append = false) => {
      const targetTabId = activeTabIdRef.current;
      const targetConnectionId = connectionIdRef.current;
      if (!targetConnectionId) {
        return;
      }
      const catalogState = getCatalogStateRef.current?.(targetConnectionId);
      if (catalogState && catalogState.status !== "ready") {
        return;
      }

      const cursor = append ? archiveNextCursorRef.current : null;
      if (append && (!cursor || archiveLoadingMoreRef.current)) {
        return;
      }

      directoryLoadAbortRef.current?.abort();
      const abortController = new AbortController();
      directoryLoadAbortRef.current = abortController;
      const requestId = latestLoadRequestIdRef.current + 1;
      latestLoadRequestIdRef.current = requestId;
      if (append) {
        archiveLoadingMoreRef.current = true;
        setArchiveLoadingMore(true);
      } else {
        archiveLoadingMoreRef.current = false;
        setArchiveLoadingMore(false);
        archiveNextCursorRef.current = null;
        setArchiveHasMore(false);
        hasArchiveListingRef.current = false;
        archiveLoadFailedRef.current = false;
        setArchiveLoadFailed(false);
        setLoading(true);
      }
      setError(null);

      try {
        const archiveVirtualLocation = virtualLocation(
          location.providerId,
          targetConnectionId,
          physicalLocation(targetConnectionId, location.archivePath),
          location.virtualPath
        );
        const listing = await providerRegistry.get(archiveVirtualLocation).list(archiveVirtualLocation, {
          cursor: cursor ?? undefined,
          pageSize: ARCHIVE_LIST_PAGE_SIZE,
          signal: abortController.signal,
        });
        if (!archiveRequestOwnsLocation(requestId, abortController, targetConnectionId, location, targetTabId)) {
          return;
        }

        archiveNextCursorRef.current = listing.nextCursor;
        setArchiveHasMore(archiveNextCursorRef.current !== null);
        hasArchiveListingRef.current = true;
        archiveLoadFailedRef.current = false;
        setArchiveLoadFailed(false);
        const activeSession = tabCollectionRef.current.sessions.get(targetTabId);
        if (activeSession) {
          activeSession.invalidated = false;
          activeSession.evicted = false;
          activeSession.archiveLoadFailed = false;
        }
        setItems((currentItems) => (append ? [...currentItems, ...listing.items] : listing.items));
        if (!append) {
          setBrowserViewerPickerState((previous) => {
            if (!previous?.virtualSource) {
              return previous;
            }

            const pickerItem = listing.items.find((item) => item.handle.path === previous.filePath);
            return pickerItem?.entry.is_readable ? previous : null;
          });
        }
      } catch (error: unknown) {
        if (abortController.signal.aborted || isLocalAbortError(error)) {
          return;
        }

        if (archiveRequestOwnsLocation(requestId, abortController, targetConnectionId, location, targetTabId)) {
          logger.error(
            "Error loading archive directory",
            { error, connectionId: targetConnectionId, archivePath: location.archivePath, virtualPath: location.virtualPath },
            "browser"
          );
          if (append) {
            failedNavigationRetryRef.current = () => {
              void loadArchiveFilesRef.current?.(location, true);
            };
          } else {
            hasArchiveListingRef.current = false;
            archiveLoadFailedRef.current = true;
            setArchiveLoadFailed(true);
            failedNavigationRetryRef.current = () => {
              void loadArchiveFilesRef.current?.(location, false);
            };
          }
          setError(ARCHIVE_LOAD_ERROR);
        }
      } finally {
        const ownsRequest = archiveRequestOwnsLocation(requestId, abortController, targetConnectionId, location, targetTabId);
        if (directoryLoadAbortRef.current === abortController) {
          directoryLoadAbortRef.current = null;
        }
        if (append && ownsRequest) {
          archiveLoadingMoreRef.current = false;
          setArchiveLoadingMore(false);
        } else if (!append && ownsRequest) {
          setLoading(false);
        }
        if (ownsRequest) {
          scheduleRealtimeRefreshRef.current();
        }
      }
    },
    [archiveRequestOwnsLocation, providerRegistry, setError]
  );

  useEffect(() => {
    loadArchiveFilesRef.current = loadArchiveFiles;
  }, [loadArchiveFiles]);

  const reloadCurrentLocationInternal = useCallback(
    async (options: ReloadCurrentLocationOptions = {}, recordForDirectoryDeduplication = true): Promise<void> => {
      const activeTabId = activeTabIdRef.current;
      if (tabCollectionRef.current.sessions.get(activeTabId)?.searchSessionId) return;
      if (options.forceRefresh && recordForDirectoryDeduplication) {
        lastForceReloadRef.current = Date.now();
      }

      const tabResolution = routeResolutionsRef.current.get(activeTabId);
      if (tabResolution && tabResolution.activeResolutionId !== null) return;
      if (tabResolution && tabResolution.connectionId === connectionIdRef.current) {
        const catalogState = getCatalogStateRef.current?.(tabResolution.connectionId);
        if (catalogState && catalogState.status !== "ready") return;
        loadingRef.current = true;
        setLoading(true);
        setError(null);
        startRouteResolutionRef.current?.(tabResolution.connectionId, tabResolution.normalizedPath, activeTabId);
        return;
      }

      const currentArchive = archiveLocationRef.current;
      if (currentArchive) {
        await loadArchiveFilesRef.current?.(currentArchive);
        return;
      }

      await loadPhysicalDirectoryRef.current?.(
        currentPathRef.current,
        options.forceRefresh ?? false,
        options.preserveVisibleContent ?? false
      );
    },
    [setError]
  );

  const reloadCurrentLocation = useCallback(
    (options: ReloadCurrentLocationOptions = {}): Promise<void> => reloadCurrentLocationInternal(options),
    [reloadCurrentLocationInternal]
  );

  const invalidateDirectoryListings = useCallback(({ connectionId, path }: DirectoryChange) => {
    directoryCache.current.delete(`${connectionId}:${path}`);
    const pendingNavigation = pendingNavigationTargetRef.current;
    if (pendingNavigation?.connectionId === connectionId && pendingNavigation.path === path) {
      pendingNavigation.invalidated = true;
    }

    for (const session of tabCollectionRef.current.sessions.values()) {
      if (session.searchSessionId || session.id === activeTabIdRef.current || session.connectionId !== connectionId) {
        continue;
      }
      const listedPath = session.archiveLocation ? getBrowseParentPath(session.archiveLocation.archivePath) : session.currentPath;
      if (listedPath === path) {
        session.invalidated = true;
      }
    }
  }, []);

  const scheduleRealtimeRefresh = useCallback(() => {
    if (!realtimeRefreshPendingRef.current || directoryLoadAbortRef.current !== null || realtimeRefreshTimerRef.current !== null) {
      return;
    }
    const catalogState = getCatalogStateRef.current?.(connectionIdRef.current);
    if (catalogState && catalogState.status !== "ready") {
      return;
    }

    const elapsed = lastRealtimeRefreshRef.current === null ? REALTIME_REFRESH_INTERVAL_MS : Date.now() - lastRealtimeRefreshRef.current;
    const delay = Math.max(0, REALTIME_REFRESH_INTERVAL_MS - elapsed);
    if (delay > 0) {
      realtimeRefreshTimerRef.current = setTimeout(() => {
        realtimeRefreshTimerRef.current = null;
        scheduleRealtimeRefreshRef.current();
      }, delay);
      return;
    }

    realtimeRefreshPendingRef.current = false;
    lastRealtimeRefreshRef.current = Date.now();
    void reloadCurrentLocationInternal({ forceRefresh: true, preserveVisibleContent: true }, false).catch((error: unknown) => {
      logger.error("Automatic directory refresh failed", { error }, "browser");
    });
  }, [reloadCurrentLocationInternal]);

  useEffect(() => {
    scheduleRealtimeRefreshRef.current = scheduleRealtimeRefresh;
  }, [scheduleRealtimeRefresh]);

  const seedDirectorySnapshot = useCallback(
    (targetConnectionId: string, targetPath: string, items: FileEntry[]) => {
      if (!targetConnectionId) {
        return;
      }

      const seededAt = Date.now();
      const snapshot = [...items];
      cacheDirectoryListing(directoryCache.current, `${targetConnectionId}:${targetPath}`, {
        items: snapshot,
        timestamp: seededAt,
      });

      if (connectionIdRef.current === targetConnectionId && currentPathRef.current === targetPath) {
        if (archiveLocationRef.current === null) {
          hasPhysicalListingRef.current = true;
          listingTimestampRef.current = seededAt;
          setItems(toPhysicalItems(connectionIdRef.current, currentPathRef.current, snapshot));
          setLoading(false);
          setError(null);
        }
      }
    },
    [setError]
  );

  // Sync active tab metadata into the collection summary list when location or sorting changes
  useEffect(() => {
    const activeSession = tabCollectionRef.current.sessions.get(selectedTabId);
    if (!activeSession) {
      return;
    }

    activeSession.connectionId = connectionId;
    activeSession.currentPath = currentPath;
    activeSession.archiveLocation = archiveLocation ? { ...archiveLocation } : null;
    activeSession.sortBy = sortBy;
    activeSession.sortDirection = sortDirection;
    setTabs((previous) => {
      const next = summarizeTabs();
      if (
        previous.length === next.length &&
        previous.every(
          (prevTab, idx) =>
            prevTab.id === next[idx]?.id &&
            prevTab.connectionId === next[idx]?.connectionId &&
            prevTab.currentPath === next[idx]?.currentPath &&
            archiveLocationsMatch(prevTab.archiveLocation, next[idx]?.archiveLocation ?? null) &&
            prevTab.sortBy === next[idx]?.sortBy &&
            prevTab.sortDirection === next[idx]?.sortDirection &&
            prevTab.viewMode === next[idx]?.viewMode
        )
      ) {
        return previous;
      }
      return next;
    });
  }, [archiveLocation, connectionId, currentPath, selectedTabId, sortBy, sortDirection, summarizeTabs]);

  // Load or revalidate files when the selected tab, connection, path, or archive location changes
  useEffect(() => {
    if (tabCollectionRef.current.sessions.get(selectedTabId)?.searchSessionId) {
      pendingTabActivationLoadRef.current = null;
      return;
    }
    if (!connectionId) {
      pendingTabActivationLoadRef.current = null;
      return;
    }
    const catalogState = getCatalogStateRef.current?.(connectionId);
    if (catalogState && catalogState.status !== "ready") {
      pendingTabActivationLoadRef.current = null;
      return;
    }

    const activationLoad = pendingTabActivationLoadRef.current;
    if (activationLoad && activationLoad.tabId === selectedTabId) {
      pendingTabActivationLoadRef.current = null;
      if (activationLoad.mode === "skip") {
        if (archiveLocation === null) {
          loadLocalLinkTargets(
            connectionId,
            currentPath,
            rawItemsRef.current.map((item) => item.entry),
            latestLoadRequestIdRef.current,
            selectedTabId
          );
        }
        return;
      }
      if (activationLoad.mode === "revalidate") {
        void reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
        return;
      }
      void reloadCurrentLocation({ forceRefresh: activationLoad.forceRefresh ?? false });
      return;
    }

    if (archiveLocation === null) {
      const pendingReload = pendingLocationReloadRef.current;
      const options =
        pendingReload?.connectionId === connectionId && pendingReload.path === currentPath ? pendingReload.options : undefined;
      pendingLocationReloadRef.current = null;
      void reloadCurrentLocation(options);
    } else {
      pendingLocationReloadRef.current = null;
      void reloadCurrentLocation();
    }
  }, [selectedTabId, archiveLocation, connectionId, currentPath, loadLocalLinkTargets, reloadCurrentLocation]);

  useEffect(() => {
    return () => {
      realtimeRefreshPendingRef.current = false;
      if (realtimeRefreshTimerRef.current !== null) {
        clearTimeout(realtimeRefreshTimerRef.current);
        realtimeRefreshTimerRef.current = null;
      }
      directoryLoadAbortRef.current?.abort();
      directoryLoadAbortRef.current = null;
      navigationAbortRef.current?.abort();
      linkTargetLoadAbortRef.current?.abort();
      linkTargetLoadAbortRef.current = null;
    };
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // Sort (computed)
  // ──────────────────────────────────────────────────────────────────────────

  const sortedItems = useMemo(() => sortBrowserItems(items, sortBy, sortDirection), [items, sortBy, sortDirection]);

  const sortedFiles = useMemo(() => sortedItems.map((item) => item.entry), [sortedItems]);
  // The other list refs keep the previous list until the layout effect. Action availability needs the rendered list.
  const renderedItemsRef = React.useRef(sortedItems);
  renderedItemsRef.current = sortedItems;

  /** Image files in display order — used for gallery mode. */
  const imageFiles = useMemo(() => {
    return getListingImages(sortedItems, currentPath);
  }, [sortedItems, currentPath]);

  useEffect(() => {
    setViewInfo((previous) => {
      if (
        !previous?.virtualSource ||
        previous.viewerId !== "image" ||
        previous.origin?.isSearch ||
        isSearchSelected() ||
        previous.virtualSource.location.source.path !== archiveLocationRef.current?.archivePath
      ) {
        return previous;
      }

      const nextImages = imageFiles;
      const imagesAreUnchanged =
        previous.images?.length === nextImages.length && previous.images.every((imagePath, index) => imagePath === nextImages[index]);
      if (imagesAreUnchanged) {
        return previous;
      }

      const currentIndex = Math.max(nextImages.indexOf(previous.path), 0);
      currentViewImagesRef.current = nextImages;
      currentViewIndexRef.current = currentIndex;
      return { ...previous, images: nextImages, currentIndex };
    });
  }, [imageFiles, isSearchSelected]);

  const getVirtualizerItemKey = useCallback(
    (index: number) => {
      const item = sortedItems[index];
      return item?.key ?? `${connectionId}:${currentPath}:${index}`;
    },
    [connectionId, currentPath, sortedItems]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Virtualizer
  // ──────────────────────────────────────────────────────────────────────────

  const observeListOffset = useCallback<ListVirtualizerOptions["observeElementOffset"]>(
    (instance, report) => {
      const element = instance.scrollElement;
      if (!element) return;
      const observer = { element, report };
      scrollObserverRef.current = observer;
      lastKnownScrollOffsetRef.current = element.scrollTop;
      const cleanup = observeElementOffset(instance, (offset, isScrolling) => {
        if (scrollObserverRef.current === observer && parentRef.current === element) recordListScroll(element, offset);
        report(offset, isScrolling);
      });
      return () => {
        cleanup?.();
        if (scrollObserverRef.current === observer) scrollObserverRef.current = null;
      };
    },
    [recordListScroll]
  );

  const scrollListElement = useCallback<ListVirtualizerOptions["scrollToFn"]>((offset, options, instance) => {
    elementScroll(offset, options, instance);
    const element = instance.scrollElement;
    if (element && parentRef.current === element) lastKnownScrollOffsetRef.current = element.scrollTop;
  }, []);

  const rowVirtualizer = useVirtualizer({
    count: sortedFiles.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
    getItemKey: getVirtualizerItemKey,
    observeElementOffset: observeListOffset,
    scrollToFn: scrollListElement,
    onChange: (virtualizer) => {
      if (archiveLocationRef.current === null) {
        return;
      }

      const virtualItems = virtualizer.getVirtualItems();
      const lastRenderedIndex = virtualItems.at(-1)?.index ?? -1;
      const viewportIsUnderfilled = virtualizer.scrollRect ? virtualizer.getTotalSize() <= virtualizer.scrollRect.height : null;
      if (
        shouldLoadNextVirtualPage({
          hasNextPage: archiveHasMore,
          isLoadingNextPage: archiveLoadingMoreRef.current,
          lastRenderedIndex,
          loadedItemCount: sortedItems.length,
          scrollDirection: virtualizer.scrollDirection,
          viewportIsUnderfilled,
        })
      ) {
        loadMoreVirtualItemsRef.current();
      }
    },
    enabled: !loading,
    useFlushSync: false,
  });

  const lastMeasuredLayoutRef = React.useRef<{ rowHeight: number; tabId: string } | null>(null);
  const [searchResizeScroll, setSearchResizeScroll] = useState<{ offset: number; rowHeight: number; tabId: string } | null>(null);

  useLayoutEffect(() => {
    const previous = lastMeasuredLayoutRef.current;
    lastMeasuredLayoutRef.current = { rowHeight, tabId: selectedTabId };
    committedRowHeightRef.current = rowHeight;
    if (previous?.rowHeight === rowHeight) return;

    const element = parentRef.current;
    if (element && activeSearchId && previous?.tabId === selectedTabId) {
      const { scrollTop, clientHeight } = element;
      const index = focusedIndexRef.current;
      // Keep the top result unless that would hide the visible keyboard focus.
      let offset = (scrollTop / previous.rowHeight) * rowHeight;
      if (
        index >= 0 &&
        listContainerEl?.contains(document.activeElement) &&
        index * previous.rowHeight >= scrollTop &&
        (index + 1) * previous.rowHeight <= scrollTop + clientHeight
      ) {
        offset = Math.max(offset, (index + 1) * rowHeight - clientHeight);
      }
      if (offset !== scrollTop) setSearchResizeScroll({ offset, rowHeight, tabId: selectedTabId });
    }

    rowVirtualizer.measure();
  }, [activeSearchId, listContainerEl, rowHeight, rowVirtualizer, selectedTabId]);

  useLayoutEffect(() => {
    if (!searchResizeScroll) return;
    // Restore after React commits the new list height so the browser uses the new scroll range.
    if (searchResizeScroll.rowHeight === rowHeight && searchResizeScroll.tabId === selectedTabId) {
      rowVirtualizer.scrollToOffset(searchResizeScroll.offset);
    }
    setSearchResizeScroll(null);
  }, [rowHeight, rowVirtualizer, searchResizeScroll, selectedTabId]);

  // Measure before restoring the viewport so the follow-up PageUp/PageDown state cannot scroll it again.
  useLayoutEffect(() => {
    const element = listContainerEl;
    if (!element) return;

    const updateVisibleRows = () => {
      const { width, height } = element.getBoundingClientRect();
      if (width > 0) setIsNarrowPane(width < SEARCH_RESULTS_STACK_BELOW_PX);
      const visibleRows = Math.floor(height / rowHeight);
      const newCount = visibleRows >= 5 ? visibleRows : 10;
      if (newCount !== visibleRowCountRef.current) {
        setVisibleRowCount(newCount);
        visibleRowCountRef.current = newCount;
      }
    };

    updateVisibleRows();
    const observer = new ResizeObserver(updateVisibleRows);
    observer.observe(element);

    return () => {
      observer.disconnect();
    };
  }, [listContainerEl, rowHeight]);

  // ──────────────────────────────────────────────────────────────────────────
  // Focus-Restore / Scroll Effects
  // ──────────────────────────────────────────────────────────────────────────

  const prevFocusedIndexRef = React.useRef<number>(0);
  const skipNextLayoutScrollRef = React.useRef<boolean>(false);
  const skipRefreshScrollRef = React.useRef(false);
  const lastKeyboardLayoutRef = React.useRef<{ focus: FocusUpdate; count: number; visibleRowCount: number } | null>(null);
  const lastRestoredPathRef = React.useRef<string | null>(null);

  // Keep filesRef updated and restore or reset focused index when files change.
  // This must run before paint so a newly entered directory cannot briefly render
  // with the previous directory's focused index or virtualizer window.
  useLayoutEffect(() => {
    const previousMove = pendingFocusRef.current;
    const previousIndex = previousMove?.index ?? focusedIndexRef.current;
    const previousFocused = filesRef.current[previousIndex];
    filesRef.current = sortedFiles;
    itemsRef.current = sortedItems;

    if (loading) {
      return;
    }

    const physicalLoad =
      physicalLoadCommit &&
      physicalLoadCommit.generation === listingFocusGenerationRef.current &&
      physicalLoadCommit.requestId > lastHandledPhysicalLoadRef.current
        ? physicalLoadCommit
        : null;
    if (physicalLoad) {
      lastHandledPhysicalLoadRef.current = physicalLoad.requestId;
    }

    const pendingTabRestore = pendingTabViewportRestoreRef.current;
    if (
      pendingTabRestore &&
      pendingTabRestore.tabId === activeTabIdRef.current &&
      pendingTabRestore.generation === tabActivationGenerationRef.current
    ) {
      pendingTabViewportRestoreRef.current = null;
      pendingListingFocusRef.current = null;

      let restoredFocusIndex = 0;
      if (sortedFiles.length > 0) {
        const byIdentity =
          pendingTabRestore.focusedItemIdentity !== null
            ? sortedFiles.findIndex((file: FileEntry) => getFileRowIdentity(file) === pendingTabRestore.focusedItemIdentity)
            : -1;
        restoredFocusIndex = byIdentity >= 0 ? byIdentity : Math.min(Math.max(pendingTabRestore.focusedIndex, 0), sortedFiles.length - 1);
      }

      if (pendingTabRestore.selectedFiles.size > 0) {
        const availablePaths = new Set(sortedFiles.map(getFileRowIdentity));
        const survivingSelections = new Set([...pendingTabRestore.selectedFiles].filter((path) => availablePaths.has(path)));
        setSelectedFiles(survivingSelections);
        selectionAnchorRef.current =
          pendingTabRestore.selectionAnchor && survivingSelections.has(pendingTabRestore.selectionAnchor)
            ? pendingTabRestore.selectionAnchor
            : null;
      }

      skipNextLayoutScrollRef.current = true;
      prevFocusedIndexRef.current = restoredFocusIndex;
      updateFocus(restoredFocusIndex, { immediate: true });
      if (pendingTabRestore.revealFocus && sortedFiles.length > 0) {
        rowVirtualizer.scrollToIndex(restoredFocusIndex, { align: "auto" });
        return;
      }
      writeListScroll(pendingTabRestore.scrollOffset);
      rowVirtualizer.scrollToOffset(pendingTabRestore.scrollOffset);
      return;
    }

    if (tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) {
      if (previousFocused) {
        const index = sortedFiles.findIndex((file) => getFileRowIdentity(file) === getFileRowIdentity(previousFocused));
        if (index >= 0 && index !== focusedIndexRef.current) updateFocus(index, { immediate: true });
      }
      return;
    }

    const applyFreshDirectoryEntry = () => {
      updateFocus(0, { immediate: true });
      writeListScroll(0);
      if (sortedFiles.length > 0) {
        rowVirtualizer.scrollToIndex(0, { align: "start" });
      }
    };

    const pendingArchiveRestore = pendingArchiveRestoreRef.current;
    const currentArchive = archiveLocationRef.current;
    if (pendingArchiveRestore && currentArchive && pendingArchiveRestore.key === getArchiveNavigationKey(currentArchive)) {
      const restoreIndex = pendingArchiveRestore.state.selectedFileName
        ? sortedFiles.findIndex((file: FileEntry) => file.name === pendingArchiveRestore.state.selectedFileName)
        : Math.min(pendingArchiveRestore.state.focusedIndex, Math.max(sortedFiles.length - 1, 0));
      pendingArchiveRestoreRef.current = null;
      archiveNavigationHistory.current.delete(pendingArchiveRestore.key);

      if (restoreIndex >= 0) {
        lastRestoredPathRef.current = currentPath;
        updateFocus(restoreIndex, { immediate: true });
        const restoreArchiveKey = pendingArchiveRestore.key;
        requestAnimationFrame(() => {
          if (
            parentRef.current &&
            archiveLocationRef.current &&
            getArchiveNavigationKey(archiveLocationRef.current) === restoreArchiveKey
          ) {
            writeListScroll(pendingArchiveRestore.state.scrollOffset);
          }
        });
        return;
      }
    }

    const entryIntent = pendingListingFocusRef.current;
    if (entryIntent?.kind === "restore-history") {
      const savedState = navigationHistory.current.get(currentPath);
      if (savedState) {
        const restoredIndex = savedState.selectedFileName
          ? sortedFiles.findIndex((f: FileEntry) => f.name === savedState.selectedFileName)
          : Math.min(savedState.focusedIndex, Math.max(sortedFiles.length - 1, 0));

        if (restoredIndex >= 0) {
          pendingListingFocusRef.current = null;
          lastRestoredPathRef.current = currentPath;
          updateFocus(restoredIndex, { immediate: true });
          const restorePath = currentPath;
          requestAnimationFrame(() => {
            if (parentRef.current && currentPathRef.current === restorePath) {
              writeListScroll(savedState.scrollOffset);
            }
          });
          navigationHistory.current.delete(currentPath);
          return;
        }

        if (!provisionalPhysicalListingRef.current) navigationHistory.current.delete(currentPath);
      }

      if (!provisionalPhysicalListingRef.current || !savedState) pendingListingFocusRef.current = null;
      applyFreshDirectoryEntry();
      return;
    }

    if (
      entryIntent?.kind === "return-to-item" ||
      (entryIntent?.kind === "mutation" && physicalLoad && physicalLoad.requestId > entryIntent.afterRequestId)
    ) {
      const restoreIndex = sortedFiles.findIndex((file) => file.name === entryIntent.name);
      if (restoreIndex >= 0) {
        pendingListingFocusRef.current = null;
        updateFocus(restoreIndex, { immediate: true });
        rowVirtualizer.scrollToIndex(restoreIndex, { align: "auto" });
        return;
      }

      if (!provisionalPhysicalListingRef.current) pendingListingFocusRef.current = null;
      if (entryIntent.kind === "return-to-item") {
        applyFreshDirectoryEntry();
        return;
      }
    }

    if (entryIntent?.kind === "fresh") {
      pendingListingFocusRef.current = null;
      applyFreshDirectoryEntry();
      return;
    }

    const snapshot = physicalLoad?.viewport;
    if (!snapshot) return;
    const element = parentRef.current;
    if (element && element === snapshot.element) recordListScroll(element, element.scrollTop);
    const input = viewportInputRef.current;
    const ownsViewport = element === snapshot.element && input.revision === snapshot.revision;
    skipRefreshScrollRef.current = true;

    if (!ownsViewport) {
      const identity = previousFocused ? getFileRowIdentity(previousFocused) : null;
      const index = findRefreshRow(sortedFiles, identity, previousIndex);
      if (previousMove && previousMove.revision > snapshot.revision && previousMove.revision === input.revision) {
        const queued = focusCommitRafRef.current !== null;
        if (index !== previousMove.index) {
          const remapped: PendingFocus = {
            ...previousMove,
            index,
            id: queued ? previousMove.id : ++focusRequestIdRef.current,
            // A different file can move into the committed index and still need a reveal.
            scroll: previousMove.keyboard ? "reveal" : previousMove.scroll,
          };
          pendingFocusRef.current = remapped;
          if (!queued) setFocus(remapped);
        } else if (!queued) {
          // This newer move can commit with the listing. Its normal scroll still owns the viewport.
          skipRefreshScrollRef.current = false;
        }
      } else {
        replaceFocus(index, "skip");
      }
      const page = input.pageScroll;
      if (page && input.revision > snapshot.revision && page.index !== index && sortedFiles.length > 0) {
        page.index = index;
        rowVirtualizer.scrollToIndex(index, { align: page.align });
      }
      return;
    }

    const index = findRefreshRow(sortedFiles, snapshot.active.identity, snapshot.active.index);
    replaceFocus(index, "skip");
    if (!element) return;
    const offset = getRefreshOffset(element, snapshot, sortedFiles, index, rowHeight);
    rowVirtualizer.cancelScroll();
    if (Math.abs(element.scrollTop - offset) > LAYOUT_ROUNDING_PX) writeListScroll(offset);
    const actualOffset = element.scrollTop;
    const observer = scrollObserverRef.current;
    if (observer?.element === element && actualOffset !== rowVirtualizer.scrollOffset) observer.report(actualOffset, false);
  }, [
    sortedFiles,
    sortedItems,
    currentPath,
    loading,
    physicalLoadCommit,
    rowHeight,
    recordListScroll,
    replaceFocus,
    updateFocus,
    rowVirtualizer,
    writeListScroll,
  ]);

  // Scroll focused item into view
  useLayoutEffect(() => {
    const skipRefresh = skipRefreshScrollRef.current;
    skipRefreshScrollRef.current = false;
    const visibleRows = visibleRowCountRef.current;
    const last = lastKeyboardLayoutRef.current;
    lastKeyboardLayoutRef.current = { focus, count: sortedFiles.length, visibleRowCount: visibleRows };
    if (!skipRefresh && last?.focus === focus && last.count === sortedFiles.length && last.visibleRowCount === visibleRows) return;
    const pending = pendingFocusRef.current;
    if (pending && focusCommitRafRef.current === null && pending.id !== focus.id) return;

    if (focusedIndex >= 0) {
      if (focusedIndex >= sortedFiles.length) {
        prevFocusedIndexRef.current = Math.max(sortedFiles.length - 1, 0);
        return;
      }

      const prev = prevFocusedIndexRef.current;
      const diff = focusedIndex - prev;
      const focusChanged = last?.focus !== focus;
      const sameIndex = last?.focus.index === focusedIndex || diff === 0;
      let scroll = focus.scroll;
      if (focusChanged && scroll === "reveal") {
        // Manual scrolling can occur after the frame dispatches and before React commits.
        const element = parentRef.current;
        if (element) recordListScroll(element, element.scrollTop);
        if (pending?.revision !== viewportInputRef.current.revision) scroll = "skip";
      }

      if (
        skipRefresh ||
        (focusChanged && (scroll === "skip" || (scroll === "normal" && sameIndex))) ||
        skipNextLayoutScrollRef.current ||
        lastRestoredPathRef.current === currentPathRef.current
      ) {
        skipNextLayoutScrollRef.current = false;
        lastRestoredPathRef.current = null;
        prevFocusedIndexRef.current = focusedIndex;
        return;
      }

      let align: "auto" | "center" | "end" | "start" = "auto";
      if (!focusChanged || !sameIndex) {
        if (diff >= visibleRows) {
          align = "end";
        } else if (diff <= -visibleRows) {
          align = "start";
        } else if (Math.abs(diff) !== 1) {
          align = diff > 0 ? "end" : "start";
        }
      }

      rowVirtualizer.scrollToIndex(focusedIndex, { align });
      prevFocusedIndexRef.current = focusedIndex;
    }
  });

  useLayoutEffect(() => {
    if (pendingFocusRef.current?.id === focus.id) pendingFocusRef.current = null;
  }, [focus.id]);

  const currentLocationKey = `${connectionId}:${currentPath}`;

  // Restore the active pane's list focus before a new directory listing is painted,
  // or when a committed tab/breadcrumb transition explicitly requested list focus.
  useLayoutEffect(() => {
    const focusRequest = pendingListFocusRequestRef.current;
    if (focusRequest && tabRevealToken >= 0 && listFocusToken >= 0) {
      if (
        focusRequest.tabId === selectedTabId &&
        focusRequest.tabId === activeTabIdRef.current &&
        focusRequest.generation === tabActivationGenerationRef.current &&
        listContainerEl?.isConnected &&
        !disabledRef.current &&
        !viewInfo
      ) {
        pendingListFocusRequestRef.current = null;
        listContainerEl.focus({ preventScroll: true });
        return;
      }
      if (focusRequest.tabId !== activeTabIdRef.current || focusRequest.generation !== tabActivationGenerationRef.current) {
        pendingListFocusRequestRef.current = null;
      }
    }

    if (currentLocationKey && isActive && listContainerEl?.isConnected && !viewInfo && !disabled) {
      listContainerEl.focus({ preventScroll: true });
    }
  }, [currentLocationKey, disabled, isActive, listContainerEl, listFocusToken, selectedTabId, tabRevealToken, viewInfo]);

  // ──────────────────────────────────────────────────────────────────────────
  // Connection Change
  // ──────────────────────────────────────────────────────────────────────────

  const handleConnectionChange = useCallback(
    (newConnectionId: string) => {
      if (newConnectionId === connectionId) return;
      if (isSearchSelected()) {
        openFolderTabRef.current(newConnectionId, "");
        return;
      }
      requestPhysicalNavigationRef.current(newConnectionId, "", () => {
        clearIncrementalSearch();
        const currentArchive = archiveLocationRef.current;
        if (currentArchive !== null) {
          latestVirtualActivationIdRef.current += 1;
          setArchiveLocation(null);
          archiveNavigationHistory.current.clear();
          pendingArchiveRestoreRef.current = null;
          setBrowserViewerPickerState((previous) => (previous?.virtualSource ? null : previous));
        }
        pendingLocationRef.current = {
          connectionId: newConnectionId,
          path: "",
        };
        latestLocalActivationRequestIdRef.current += 1;
        transitionListingLocation(newConnectionId, "", null);
        pendingListingFocusRef.current = { kind: "fresh" };
        prepareDirectoryTransition(newConnectionId, "");
        setConnectionId(newConnectionId);
        setCurrentPath("");
        setViewInfo(null);
        selectionAnchorRef.current = null;
        setSelectedFiles(new Set());
        navigationHistory.current.clear();
        writeSelectedConnectionIdPreference(newConnectionId);
        onNavigateConnection?.(newConnectionId);
      });
    },
    [clearIncrementalSearch, connectionId, isSearchSelected, onNavigateConnection, prepareDirectoryTransition, transitionListingLocation]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // File Click / Viewer
  // ──────────────────────────────────────────────────────────────────────────

  const handleViewIndexChange = useCallback(
    (index: number, options?: { updatePresentation?: boolean }) => {
      currentViewIndexRef.current = index;
      const current = viewInfoRef.current;
      if (!current?.images?.length) return;
      const nextPath = current.images[index] ?? current.path;
      if (!current.virtualSource && lastDisplayedImagePathRef.current !== nextPath) {
        recordRecentFileAttempt(current.connectionId ?? connectionIdRef.current, nextPath);
        lastDisplayedImagePathRef.current = nextPath;
      }
      if (options?.updatePresentation === false) return;
      setViewInfo((prev) => {
        if (!prev?.images || prev.images.length === 0) return prev;
        const nextPath = prev.images[index] ?? prev.path;
        if (prev.currentIndex === index && prev.path === nextPath) return prev;
        return { ...prev, currentIndex: index, path: nextPath };
      });
    },
    [recordRecentFileAttempt]
  );

  const pruneViewerImages = useCallback<UseFileBrowserPaneReturn["pruneViewerImages"]>((target, retainedPath) => {
    const current = viewInfoRef.current;
    if (
      current?.viewerId !== "image" ||
      current.virtualSource ||
      current.sessionId !== target.sessionId ||
      (current.connectionId ?? connectionIdRef.current) !== target.connectionId ||
      !current.images
    )
      return null;

    const index = current.images.indexOf(target.path);
    if (index < 0) return null;
    const images = current.images.filter((path) => path !== target.path);
    currentViewImagesRef.current = images;
    const retainedIndex = retainedPath === undefined ? -1 : images.indexOf(retainedPath);
    const currentIndex = retainedIndex >= 0 ? retainedIndex : Math.min(index, images.length - 1);
    currentViewIndexRef.current = currentIndex >= 0 ? currentIndex : null;
    const path = images[currentIndex];
    const next = path
      ? {
          ...current,
          path,
          images,
          currentIndex,
          fileSize: path === current.path ? current.fileSize : undefined,
          fileModifiedAt: path === current.path ? current.fileModifiedAt : undefined,
        }
      : null;
    setViewInfo(next);
    return next;
  }, []);

  const handleViewClose = useCallback(
    (deletedPath?: string) => {
      const images = currentViewImagesRef.current ?? viewInfo?.images;
      const indexFromRef = currentViewIndexRef.current ?? viewInfo?.currentIndex ?? null;

      let finalPath: string | undefined;
      if (images && images.length > 0) {
        const clampedIndex = indexFromRef !== null ? Math.min(Math.max(indexFromRef, 0), images.length - 1) : 0;
        finalPath = images[clampedIndex];
      } else if (viewInfo?.path) {
        finalPath = viewInfo.path;
      }

      const originTabId = viewInfo?.originTabId;
      setViewInfo(null);
      currentViewIndexRef.current = null;
      currentViewImagesRef.current = undefined;
      lastDisplayedImagePathRef.current = null;

      if (!finalPath || finalPath === deletedPath) return;

      if (viewInfo?.searchSessionId) {
        const search = searchSessionsRef.current?.get(viewInfo.searchSessionId);
        const viewedItem = search?.rows.find(
          ({ item }) =>
            item.handle.path === finalPath &&
            isSearchResultFromSource(item.handle, viewInfo.connectionId ?? connectionIdRef.current, viewInfo.virtualSource)
        )?.item;
        if (!viewedItem) return;

        if (originTabId && originTabId !== activeTabIdRef.current) {
          const originSession = tabCollectionRef.current.sessions.get(originTabId);
          if (originSession) originSession.focusedItemIdentity = viewedItem.key;
        } else {
          const targetIndex = sortedFiles.findIndex((file) => getFileRowIdentity(file) === viewedItem.key);
          if (targetIndex >= 0) updateFocus(targetIndex, { immediate: true });
        }
        return;
      }

      // The viewer was opened over a search, but not from a result. Do not move focus to a row with a similar path.
      if (originTabId ? hasOpenSearchTab(originTabId) : isSearchSelected()) return;

      if (originTabId && originTabId !== activeTabIdRef.current) {
        const originSession = tabCollectionRef.current.sessions.get(originTabId);
        if (originSession) {
          originSession.focusedItemIdentity = finalPath;
        }
        return;
      }

      const targetIndex = sortedFiles.findIndex((file: FileEntry) => {
        if (file.type !== "file") return false;
        const fullPath = viewInfo?.virtualSource ? file.path : currentPath ? `${currentPath}/${file.name}` : file.name;
        return fullPath === finalPath;
      });

      if (targetIndex >= 0) {
        updateFocus(targetIndex, { immediate: true });
      }
    },
    [currentPath, hasOpenSearchTab, isSearchSelected, viewInfo, sortedFiles, updateFocus]
  );

  const presentViewer = useCallback((info: ViewInfo) => {
    currentViewIndexRef.current = info.currentIndex ?? null;
    currentViewImagesRef.current = info.images;
    setViewInfo(info);
  }, []);

  /**
   * Rebuilds what a viewer entry showed when it was opened. It reads refs and the recorded search session only,
   * because the restored tab may not have rendered when the file metadata arrives.
   */
  const resolveViewerSource = useCallback<UseFileBrowserPaneReturn["resolveViewerSource"]>(
    (target, origin) => {
      const isImage = target.viewerId === "image";
      const withGallery = (images: string[]) => {
        const currentIndex = isImage ? images.indexOf(target.path) : -1;
        return currentIndex >= 0 ? { images, currentIndex } : {};
      };
      const originTab = origin?.isSearch ? tabCollectionRef.current.sessions.get(origin.tabId) : undefined;
      if (origin?.isSearch) {
        if (!originTab?.searchSessionId) return {};
        if (!origin.searchSessionId) return { originTabId: originTab.id };
        const rows = searchSessionsRef.current?.get(origin.searchSessionId)?.rows ?? [];
        const isActiveTab = originTab.id === activeTabIdRef.current;
        const items = sortBrowserItems(
          rows.map((row) => row.item),
          isActiveTab ? sortByRef.current : originTab.sortBy,
          isActiveTab ? sortDirectionRef.current : originTab.sortDirection
        );
        return {
          originTabId: originTab.id,
          searchSessionId: origin.searchSessionId,
          ...withGallery(getSearchGalleryImages(items, target.connectionId, target.virtualSource)),
        };
      }
      if (isSearchSelected()) return { originTabId: activeTabIdRef.current };
      if (target.virtualSource || connectionIdRef.current !== target.connectionId || archiveLocationRef.current) return {};
      return withGallery(
        getListingImages(sortBrowserItems(rawItemsRef.current, sortByRef.current, sortDirectionRef.current), currentPathRef.current)
      );
    },
    [isSearchSelected]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Keyboard Navigation Handlers
  // ──────────────────────────────────────────────────────────────────────────

  const handleNavigateDown = useCallback(() => {
    if (!listContainerEl) return;
    const activeElement = document.activeElement;
    if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;
    const index = getFocusTarget();
    if (filesRef.current[index]) focusUserRow(Math.min(index + 1, filesRef.current.length - 1));
  }, [getFocusTarget, focusUserRow, listContainerEl]);

  const handleArrowUp = useCallback(() => {
    if (!listContainerEl) return;
    const activeElement = document.activeElement;
    if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;
    const index = getFocusTarget();
    if (filesRef.current[index]) focusUserRow(Math.max(index - 1, 0));
  }, [getFocusTarget, focusUserRow, listContainerEl]);

  const handleHome = useCallback(() => {
    if (!listContainerEl) return;
    const activeElement = document.activeElement;
    if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;
    if (filesRef.current.length > 0) focusUserRow(0);
  }, [focusUserRow, listContainerEl]);

  const handleEnd = useCallback(() => {
    if (!listContainerEl) return;
    const activeElement = document.activeElement;
    if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;
    const fileCount = filesRef.current.length;
    if (fileCount > 0) focusUserRow(fileCount - 1);
  }, [focusUserRow, listContainerEl]);

  const handlePageDown = useCallback(
    (e?: KeyboardEvent) => {
      if (!listContainerEl) return;
      const activeElement = document.activeElement;
      if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;

      const index = getFocusTarget();
      if (!filesRef.current[index]) return;
      const newIndex = Math.min(index + visibleRowCount, filesRef.current.length - 1);

      if (e?.repeat) {
        focusUserRow(newIndex);
      } else {
        focusUserRow(newIndex, { immediate: true, pageAlign: "end" });
        rowVirtualizer.scrollToIndex(newIndex, { align: "end" });
      }
    },
    [getFocusTarget, visibleRowCount, focusUserRow, rowVirtualizer, listContainerEl]
  );

  const handlePageUp = useCallback(
    (e?: KeyboardEvent) => {
      if (!listContainerEl) return;
      const activeElement = document.activeElement;
      if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;

      const index = getFocusTarget();
      if (!filesRef.current[index]) return;
      const newIndex = Math.max(index - visibleRowCount, 0);

      if (e?.repeat) {
        focusUserRow(newIndex);
      } else {
        focusUserRow(newIndex, { immediate: true, pageAlign: "start" });
        rowVirtualizer.scrollToIndex(newIndex, { align: "start" });
      }
    },
    [getFocusTarget, visibleRowCount, focusUserRow, rowVirtualizer, listContainerEl]
  );

  const getFocusedFileForAction = useCallback(
    (options?: { requireListFocus?: boolean }) => {
      if (!listContainerEl) return null;

      const requireListFocus = options?.requireListFocus ?? true;
      if (requireListFocus) {
        const activeElement = document.activeElement;
        if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) {
          return null;
        }
      }

      return filesRef.current[focusedIndex] ?? null;
    },
    [focusedIndex, listContainerEl]
  );

  const openFileInViewer = useCallback(
    (
      file: FileEntry,
      filePath: string,
      mimeType: string,
      requestedViewerId?: ViewerId,
      targetConnectionId = connectionIdRef.current,
      virtualSource?: VirtualItemHandle,
      noteCommand?: NoteCommandId
    ) => {
      // Sambee cannot read the notes in an archive, so it shows a base from there as text.
      const viewerId = virtualSource && requestedViewerId === "base" ? "text" : requestedViewerId;
      const viewerSessionId = createViewerSessionId();
      const activeSearchId = tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId;
      const searchSessionId = file.browser_identity ? activeSearchId : undefined;
      const galleryImages = searchSessionId
        ? getSearchGalleryImages(itemsRef.current, targetConnectionId, virtualSource)
        : virtualSource
          ? sortedItems
              .filter(isVirtualItem)
              .filter((item) => item.entry.type === "file" && isImageFile(item.entry.name))
              .map((item) => item.handle.path)
          : imageFiles;
      const useImageGallery =
        (!activeSearchId || searchSessionId !== undefined) &&
        viewerId === "image" &&
        isImageFile(file.name) &&
        targetConnectionId === connectionIdRef.current &&
        galleryImages.includes(filePath);

      logger.info(
        "File selected for viewing",
        {
          path: filePath,
          fileName: file.name,
          size: file.size,
          mimeType,
          viewerId,
          isImage: useImageGallery,
          imageFilesCount: galleryImages.length,
          virtual: virtualSource !== undefined,
        },
        "viewer"
      );

      if (useImageGallery) {
        const imageIndex = galleryImages.indexOf(filePath);
        const effectiveIndex = Math.max(imageIndex, 0);
        currentViewIndexRef.current = effectiveIndex;
        currentViewImagesRef.current = galleryImages;
        lastDisplayedImagePathRef.current = null;
        (onOpenViewer ?? setViewInfo)({
          connectionId: targetConnectionId,
          path: filePath,
          fileSize: file.size,
          fileModifiedAt: file.modified_at,
          mimeType,
          viewerId,
          virtualSource,
          images: galleryImages,
          currentIndex: effectiveIndex,
          sessionId: viewerSessionId,
          originTabId: activeTabIdRef.current,
          searchSessionId,
        });
        return;
      }

      currentViewIndexRef.current = null;
      currentViewImagesRef.current = undefined;
      if (!virtualSource) {
        recordRecentFileAttempt(targetConnectionId, filePath);
      }
      (onOpenViewer ?? setViewInfo)({
        connectionId: targetConnectionId,
        path: filePath,
        fileSize: file.size,
        fileModifiedAt: file.modified_at,
        mimeType,
        viewerId,
        virtualSource,
        noteCommand,
        sessionId: viewerSessionId,
        originTabId: activeTabIdRef.current,
        searchSessionId,
      });
    },
    [imageFiles, onOpenViewer, recordRecentFileAttempt, sortedItems]
  );

  const openNativeFile = useCallback(
    async (
      file: FileEntry,
      options?: { forcePicker?: boolean },
      target?:
        | { connectionId: string; path: string; recentRecordId?: string; onResolvedDirectory?: (location: ContentLocation) => void }
        | { item: ContentItemHandle; recentRecordId?: string; onResolvedDirectory?: (location: ContentLocation) => void }
    ) => {
      if (file.type === "directory") return;
      const targetItem =
        target && "item" in target
          ? target.item
          : target && "connectionId" in target
            ? physicalItemHandle(target.connectionId, target.path)
            : connectionIdRef.current
              ? physicalItemHandle(connectionIdRef.current, currentPathRef.current ? `${currentPathRef.current}/${file.name}` : file.name)
              : null;
      if (!targetItem) return;

      const requestId = ++latestLocalActivationRequestIdRef.current;
      failedNavigationRetryRef.current = undefined;
      setError(null);
      setOpenInAppLoading(true);
      try {
        const themeJson = JSON.stringify({
          id: currentTheme.id,
          mode: currentTheme.mode,
          primary: {
            main: currentTheme.primary.main,
          },
        });
        const { companionUri, resolvedDirectory } = await openContentInNativeApp(
          {
            item: targetItem,
            forcePicker: options?.forcePicker,
            recentRecordId: target?.recentRecordId,
            themeJson,
            assumeLocalTargetResolved: !target || !("item" in target),
          },
          contentOperationEnvironment
        );
        if (requestId !== latestLocalActivationRequestIdRef.current) return;
        if (resolvedDirectory) {
          target?.onResolvedDirectory?.(resolvedDirectory);
          return;
        }
        if (companionUri) {
          dispatchCompanionUri(companionUri);
          onCompanionNativeOpenFeedback?.({ kind: "success" });
        }
        logger.info("Attempted native app dispatch", { file: file.name, forcePicker: options?.forcePicker ?? false }, "companion");
      } catch (err: unknown) {
        if (requestId !== latestLocalActivationRequestIdRef.current) return;
        const failure = classifyFileFailure(err, targetItem.path);
        if (failure.kind === "cancelled") return;
        if (failure.kind === "missing" && targetItem.kind === "physical") {
          publishMissingPhysicalFile({ connectionId: targetItem.location.connectionId, path: targetItem.path });
        }
        const unavailableMessage =
          err instanceof NativeOpenUnavailableError
            ? getNativeOpenUnavailableMessage(err.reason, contentOperationEnvironment.nativeSmbEditCapability)
            : undefined;
        const isSmbTarget = targetItem.kind === "physical" && !isLocalDrive(targetItem.location.connectionId);
        if (isSmbTarget && onCompanionNativeOpenFeedback) {
          onCompanionNativeOpenFeedback(
            unavailableMessage !== undefined
              ? { kind: "unavailable", message: unavailableMessage }
              : { kind: "error", reason: getNativeLaunchFailureReason(err) }
          );
        } else {
          if (unavailableMessage === undefined) {
            failedNavigationRetryRef.current = () => {
              void openNativeFile(file, options, {
                item: targetItem,
                recentRecordId: target?.recentRecordId,
                onResolvedDirectory: target?.onResolvedDirectory,
              });
            };
          }
          if (targetItem.kind === "physical")
            identifyFailedTarget(targetItem.location.connectionId, targetItem.path, getFileToastSummary(failure.kind));
          setError(unavailableMessage ?? failure.message);
        }
        logger.error(`Open in app failed: ${file.name}`, { error: err }, "companion");
      } finally {
        if (requestId === latestLocalActivationRequestIdRef.current) setOpenInAppLoading(false);
      }
    },
    [contentOperationEnvironment, currentTheme, identifyFailedTarget, onCompanionNativeOpenFeedback, setError]
  );

  const openBrowserViewerPicker = useCallback(
    async (
      file: FileEntry,
      filePath: string,
      mimeType: string,
      options?: {
        includeAllViewers?: boolean;
        connectionId?: string;
        virtualSource?: VirtualItemHandle;
        virtualActivationId?: number;
        isActivationCurrent?: ActivationCurrentGuard;
      }
    ) => {
      const compatibleViewerIds = getCompatibleViewerIds(file.name, mimeType);
      const preferredViewerId = await getPreferredViewerId(file.name, mimeType);
      if (options?.isActivationCurrent && !options.isActivationCurrent()) {
        logger.debug("Ignoring superseded local viewer picker", { filePath }, "browser");
        return;
      }
      const defaultViewerId = compatibleViewerIds[0] ?? null;
      const viewerIds =
        options?.includeAllViewers ||
        compatibleViewerIds.length === 0 ||
        (preferredViewerId !== null && !compatibleViewerIds.includes(preferredViewerId))
          ? getAllViewerIds()
          : compatibleViewerIds;

      listContainerEl?.focus({ preventScroll: true });
      setBrowserViewerPickerState({
        connectionId: options?.connectionId,
        fileName: file.name,
        filePath,
        mimeType,
        virtualSource: options?.virtualSource,
        virtualActivationId: options?.virtualActivationId,
        itemIdentity: file.browser_identity,
        viewerIds,
        compatibleViewerIds,
        defaultViewerId,
        preferredViewerId,
        showNativeOption: options?.virtualSource === undefined && compatibleViewerIds.length === 0,
      });
    },
    [listContainerEl]
  );

  const openFileWithAssociatedViewer = useCallback(
    (
      file: FileEntry,
      filePath: string,
      mimeType: string,
      targetConnectionId = connectionIdRef.current,
      isActivationCurrent?: ActivationCurrentGuard,
      virtualSource?: VirtualItemHandle,
      virtualActivationId?: number
    ) => {
      const compatibleViewerIds = getCompatibleViewerIds(file.name, mimeType);
      void getPreferredViewerId(file.name, mimeType).then((preferredViewerId) => {
        if (isActivationCurrent && !isActivationCurrent()) {
          logger.debug("Ignoring superseded local viewer activation", { filePath }, "browser");
          return;
        }
        if (preferredViewerId) {
          openFileInViewer(file, filePath, mimeType, preferredViewerId, targetConnectionId, virtualSource);
          return;
        }

        if (compatibleViewerIds.length === 0) {
          void openBrowserViewerPicker(file, filePath, mimeType, {
            connectionId: targetConnectionId,
            virtualSource,
            virtualActivationId,
            isActivationCurrent,
          });
          return;
        }

        if (compatibleViewerIds.length === 1) {
          openFileInViewer(file, filePath, mimeType, compatibleViewerIds[0], targetConnectionId, virtualSource);
          return;
        }

        void openBrowserViewerPicker(file, filePath, mimeType, {
          connectionId: targetConnectionId,
          virtualSource,
          virtualActivationId,
          isActivationCurrent,
        });
      });
    },
    [openBrowserViewerPicker, openFileInViewer]
  );

  const navigateToResolvedDirectory = useCallback(
    (sourceFile: FileEntry, targetConnectionId: string, targetPath: string) => {
      if (isSearchSelected()) {
        openFolderTabRef.current(targetConnectionId, targetPath);
        return;
      }
      if (targetConnectionId !== connectionIdRef.current) {
        onNavigateDirectory?.(targetConnectionId, targetPath);
        return;
      }

      const currentScrollOffset = parentRef.current?.scrollTop || 0;
      navigationHistory.current.set(currentPathRef.current, {
        focusedIndex,
        scrollOffset: currentScrollOffset,
        selectedFileName: sourceFile.name,
      });
      logger.info(
        "Navigating to resolved local directory",
        { from: currentPathRef.current, to: targetPath, source: sourceFile.name },
        "browser"
      );
      navigateToPath(targetPath, { kind: "fresh" });
    },
    [focusedIndex, isSearchSelected, navigateToPath, onNavigateDirectory]
  );

  const activateResolvedLocalTarget = useCallback(
    async (
      sourceFile: FileEntry,
      targetConnectionId: string,
      targetPath: string,
      targetFile: FileEntry,
      mode: BrowserOpenMode,
      recentRecordId?: string,
      isActivationCurrent?: ActivationCurrentGuard
    ) => {
      if (isActivationCurrent && !isActivationCurrent()) {
        return;
      }
      if (targetFile.type === FileType.DIRECTORY) {
        if (recentRecordId && !isShortcutFile(sourceFile)) {
          await removeRecentFileRecord(recentRecordId);
          if (isActivationCurrent && !isActivationCurrent()) return;
          identifyFailedTarget(targetConnectionId, targetPath);
          setError(classifyFileFailure({ response: { data: { code: "recent_file_target_not_file" } } }, targetPath).message);
          return;
        }
        navigateToResolvedDirectory(sourceFile, targetConnectionId, targetPath);
        return;
      }

      const mimeType = targetFile.mime_type || "application/octet-stream";
      if (mode === "associated-native-app") {
        await openNativeFile(targetFile, undefined, { connectionId: targetConnectionId, path: targetPath, recentRecordId });
        return;
      }
      if (mode === "force-native-picker") {
        await openNativeFile(targetFile, { forcePicker: true }, { connectionId: targetConnectionId, path: targetPath, recentRecordId });
        return;
      }
      if (mode === "force-viewer-picker") {
        await openBrowserViewerPicker(targetFile, targetPath, mimeType, {
          includeAllViewers: true,
          connectionId: targetConnectionId,
          isActivationCurrent,
        });
        return;
      }

      openFileWithAssociatedViewer(targetFile, targetPath, mimeType, targetConnectionId, isActivationCurrent);
    },
    [
      identifyFailedTarget,
      navigateToResolvedDirectory,
      openBrowserViewerPicker,
      openFileWithAssociatedViewer,
      openNativeFile,
      removeRecentFileRecord,
      setError,
    ]
  );

  const resolveAndActivateLocalEntry = useCallback(
    async (sourceFile: FileEntry, sourcePath: string, mode: BrowserOpenMode) => {
      const sourceConnectionId = connectionIdRef.current;
      if (!sourceConnectionId) return;
      const requestId = ++latestLocalActivationRequestIdRef.current;

      try {
        const source = (storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY).resolveItem({
          connectionId: sourceConnectionId,
          path: sourcePath,
        });
        const backend = (storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY).getBackend(source.target);
        if (!backend.resolveActivation) throw new Error("Local activation resolution is unavailable");
        const resolution = await backend.resolveActivation(source);
        if (requestId !== latestLocalActivationRequestIdRef.current) {
          logger.debug("Ignoring superseded local activation target", { sourceConnectionId, sourcePath }, "browser");
          return;
        }

        await activateResolvedLocalTarget(
          sourceFile,
          resolution.connectionId,
          resolution.path,
          resolution.item,
          mode,
          undefined,
          () => requestId === latestLocalActivationRequestIdRef.current
        );
      } catch (error: unknown) {
        if (requestId !== latestLocalActivationRequestIdRef.current) {
          return;
        }

        const failure = classifyFileFailure(error, sourcePath);
        if (failure.kind === "cancelled") return;
        if (failure.kind === "missing") publishMissingPhysicalFile({ connectionId: sourceConnectionId, path: sourcePath });
        identifyFailedTarget(sourceConnectionId, sourcePath, getFileToastSummary(failure.kind));
        setError(failure.message);
        logger.error("Failed to resolve local activation target", { sourceConnectionId, sourcePath, error }, "browser");
      }
    },
    [activateResolvedLocalTarget, identifyFailedTarget, storageRegistry, setError]
  );

  const openArchive = useCallback(
    (archivePath: string) => {
      const providerId = providerRegistry.getVirtualProviderIdForFilename(archivePath);
      if (!providerId) {
        setError(ARCHIVE_LOAD_ERROR);
        return;
      }
      latestVirtualActivationIdRef.current += 1;
      archiveNavigationHistory.current.clear();
      pendingArchiveRestoreRef.current = null;
      const nextLocation = { providerId, archivePath, virtualPath: "" };
      transitionListingLocation(connectionIdRef.current, currentPathRef.current, nextLocation);
      setArchiveLocation(nextLocation);
      setViewInfo(null);
      setSelectedFiles(new Set());
      updateFocus(0, { immediate: true });
      onNavigateVirtualLocation?.({ providerId, sourcePath: archivePath, virtualPath: "" });
    },
    [onNavigateVirtualLocation, providerRegistry, transitionListingLocation, updateFocus, setError]
  );

  const navigateArchiveToPath = useCallback(
    (virtualPath: string) => {
      const currentArchive = archiveLocationRef.current;
      if (!currentArchive || currentArchive.virtualPath === virtualPath) {
        return;
      }

      const currentPathPrefix = currentArchive.virtualPath ? `${currentArchive.virtualPath}/` : "";
      const enteredChildName = virtualPath.startsWith(currentPathPrefix)
        ? virtualPath.slice(currentPathPrefix.length).split("/")[0] || null
        : null;
      archiveNavigationHistory.current.set(getArchiveNavigationKey(currentArchive), {
        focusedIndex,
        scrollOffset: parentRef.current?.scrollTop ?? 0,
        selectedFileName: enteredChildName,
      });
      latestVirtualActivationIdRef.current += 1;
      const nextLocation = { ...currentArchive, virtualPath };
      const nextLocationKey = getArchiveNavigationKey(nextLocation);
      const savedState = archiveNavigationHistory.current.get(nextLocationKey);
      pendingArchiveRestoreRef.current = savedState ? { key: nextLocationKey, state: savedState } : null;
      transitionListingLocation(connectionIdRef.current, currentPathRef.current, nextLocation);
      setArchiveLocation(nextLocation);
      setSelectedFiles(new Set());
      updateFocus(0, { immediate: true });
      onNavigateVirtualLocation?.({
        providerId: nextLocation.providerId,
        sourcePath: nextLocation.archivePath,
        virtualPath: nextLocation.virtualPath,
      });
    },
    [focusedIndex, onNavigateVirtualLocation, transitionListingLocation, updateFocus]
  );

  const closeArchive = useCallback(() => {
    const currentArchive = archiveLocationRef.current;
    if (currentArchive === null) {
      return;
    }

    const targetConnectionId = connectionIdRef.current;
    const targetPath = currentPathRef.current;
    latestVirtualActivationIdRef.current += 1;
    requestPhysicalNavigationRef.current(targetConnectionId, targetPath, () => {
      const archiveName = currentArchive.archivePath.split("/").at(-1);
      transitionListingLocation(targetConnectionId, targetPath, null);
      pendingListingFocusRef.current = archiveName ? { kind: "return-to-item", name: archiveName } : { kind: "fresh" };
      setArchiveLocation(null);
      archiveNavigationHistory.current.clear();
      pendingArchiveRestoreRef.current = null;
      setSelectedFiles(new Set());
      onNavigateVirtualLocation?.(null);
    });
  }, [onNavigateVirtualLocation, transitionListingLocation]);

  const loadMoreArchive = useCallback(() => {
    const currentArchive = archiveLocationRef.current;
    if (currentArchive) {
      void loadArchiveFilesRef.current?.(currentArchive, true);
    }
  }, []);

  useEffect(() => {
    loadMoreVirtualItemsRef.current = loadMoreArchive;
    return () => {
      loadMoreVirtualItemsRef.current = () => {};
    };
  }, [loadMoreArchive]);

  const openArchiveMember = useCallback(
    (file: FileEntry, mode: BrowserOpenMode = "associated-viewer") => {
      if (!archiveLocationRef.current) {
        return;
      }

      // Nested archives cannot be listed from a virtual member source yet.
      if (file.type === FileType.FILE && providerRegistry.getVirtualProviderIdForFilename(file.name)) {
        return;
      }

      if (!file.is_readable) {
        const messageKey = getArchiveMemberUnavailableMessageKey(file);
        setError(messageKey ? translate(messageKey) : ARCHIVE_MEMBER_OPEN_ERROR);
        return;
      }

      const item = getItemForEntry(file);
      if (!item || !isVirtualItem(item)) {
        setError(ARCHIVE_MEMBER_OPEN_ERROR);
        return;
      }

      const activationId = latestVirtualActivationIdRef.current + 1;
      latestVirtualActivationIdRef.current = activationId;
      const isActivationCurrent = () => activationId === latestVirtualActivationIdRef.current;
      const mimeType = file.mime_type ?? getFileTypeByExtension(file.name)?.mimeTypes[0] ?? "application/octet-stream";
      if (mode === "force-viewer-picker") {
        void openBrowserViewerPicker(file, file.path, mimeType, {
          includeAllViewers: true,
          virtualSource: item.handle,
          virtualActivationId: activationId,
          isActivationCurrent,
        });
        return;
      }

      openFileWithAssociatedViewer(file, file.path, mimeType, connectionIdRef.current, isActivationCurrent, item.handle, activationId);
    },
    [getItemForEntry, openBrowserViewerPicker, openFileWithAssociatedViewer, providerRegistry, setError]
  );

  const openSearchFolderRef = React.useRef<(item: BrowserItem) => void>(() => {});
  const openItemParentRef = React.useRef<(item: BrowserItem) => void>(() => {});
  const openSearchResult = useCallback(
    (file: FileEntry, mode: BrowserOpenMode): boolean => {
      if (!tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) return false;
      const item = getItemForEntry(file);
      if (!item) return true;
      if (!file.is_readable) {
        const key = getArchiveMemberUnavailableMessageKey(file);
        setError(key ? translate(key) : translate("fileBrowser.search.live.unreadableItem"));
        return true;
      }
      if (file.type === FileType.DIRECTORY) {
        openSearchFolderRef.current(item);
        return true;
      }
      if (item.handle.kind === "physical" && providerRegistry.getVirtualProviderIdForFilename(file.name)) {
        openSearchFolderRef.current(item);
        return true;
      }
      if (mode === "associated-native-app" || mode === "force-native-picker") {
        if (item.handle.kind === "virtual") {
          setError(translate("fileBrowser.row.nativeOpenArchiveMember"));
          return true;
        }
        void openNativeFile(
          file,
          { forcePicker: mode === "force-native-picker" },
          {
            item: item.handle,
            onResolvedDirectory: (location) => navigateToResolvedDirectory(file, location.connectionId, location.path),
          }
        );
        return true;
      }
      if (item.handle.kind === "physical" && isLocalDrive(item.handle.location.connectionId) && isShortcutFile(file)) {
        // Resolve shortcuts only. Other results must keep their row identity for the gallery and for the return to the search.
        void resolveAndActivateLocalEntry(file, item.handle.path, mode);
        return true;
      }
      if (item.handle.kind === "virtual" && providerRegistry.getVirtualProviderIdForFilename(file.name)) {
        setError(translate("fileBrowser.search.live.nestedArchive"));
        return true;
      }
      const mimeType = file.mime_type ?? getFileTypeByExtension(file.name)?.mimeTypes[0] ?? "application/octet-stream";
      const virtualSource = item.handle.kind === "virtual" ? item.handle : undefined;
      const targetConnectionId = item.handle.location.connectionId;
      const tabId = activeTabIdRef.current;
      const isCurrent = () => activeTabIdRef.current === tabId && tabCollectionRef.current.sessions.has(tabId);
      if (mode === "force-viewer-picker") {
        void openBrowserViewerPicker(file, item.handle.path, mimeType, {
          includeAllViewers: true,
          connectionId: targetConnectionId,
          virtualSource,
          isActivationCurrent: isCurrent,
        });
      } else {
        openFileWithAssociatedViewer(file, item.handle.path, mimeType, targetConnectionId, isCurrent, virtualSource);
      }
      return true;
    },
    [
      getItemForEntry,
      navigateToResolvedDirectory,
      openBrowserViewerPicker,
      openFileWithAssociatedViewer,
      openNativeFile,
      providerRegistry,
      resolveAndActivateLocalEntry,
      setError,
    ]
  );

  /** Opens the real parent of a result in a folder tab and focuses the item there. */
  const openContainingFolder = useCallback(
    (file: FileEntry) => {
      const item = getItemForEntry(file);
      if (item && isSearchSelected()) openItemParentRef.current(item);
    },
    [getItemForEntry, isSearchSelected]
  );

  const handleOpenFileForFile = useCallback(
    (file: FileEntry, index: number | undefined, mode: BrowserOpenMode = "associated-viewer") => {
      if (openSearchResult(file, mode)) return;
      if (archiveLocationRef.current) {
        if (file.type === "directory") {
          navigateArchiveToPath(file.path);
        } else {
          openArchiveMember(file, mode);
        }
        return;
      }

      const filePath = currentPathRef.current ? `${currentPathRef.current}/${file.name}` : file.name;
      if (file.type === "file" && providerRegistry.getVirtualProviderIdForFilename(file.name)) {
        openArchive(filePath);
        return;
      }
      if (isLocalDrive(connectionIdRef.current)) {
        void resolveAndActivateLocalEntry(file, filePath, mode);
        return;
      }

      if (file.type === "directory") {
        const currentFocusedIndex = focusedIndexRef.current;
        if (index !== undefined) focusUserRow(index, { immediate: true });
        navigationHistory.current.set(currentPath, {
          focusedIndex: currentFocusedIndex,
          scrollOffset: parentRef.current?.scrollTop || 0,
          selectedFileName: file.name,
        });
        const newPath = currentPath ? `${currentPath}/${file.name}` : file.name;
        logger.info("Navigating to directory", { from: currentPath, to: newPath, directory: file.name }, "browser");
        navigateToPath(newPath, { kind: "fresh" });
        return;
      }

      const mimeType = file.mime_type || "application/octet-stream";

      if (mode === "associated-native-app") {
        void openNativeFile(file);
        return;
      }

      if (mode === "force-native-picker") {
        void openNativeFile(file, { forcePicker: true });
        return;
      }

      if (mode === "force-viewer-picker") {
        void openBrowserViewerPicker(file, filePath, mimeType, { includeAllViewers: true });
        return;
      }

      openFileWithAssociatedViewer(file, filePath, mimeType);
    },
    [
      currentPath,
      focusUserRow,
      navigateArchiveToPath,
      navigateToPath,
      openArchive,
      openArchiveMember,
      openNativeFile,
      openBrowserViewerPicker,
      openFileWithAssociatedViewer,
      providerRegistry,
      resolveAndActivateLocalEntry,
      openSearchResult,
    ]
  );

  const handleOpenInAppForFile = useCallback(
    async (file: FileEntry, _index: number | undefined, options?: { forcePicker?: boolean; reportUnavailable?: boolean }) => {
      if (!contentCapabilities.openInNativeApp && !options?.reportUnavailable) return;

      const item = getItemForEntry(file);
      let unavailableMessage: string;
      if (!isFileActionTarget(item?.entry ?? file)) {
        unavailableMessage = translate("fileBrowser.chrome.alerts.fileFailure.not_file");
      } else if (item && isVirtualItem(item)) {
        unavailableMessage = translate("fileBrowser.row.nativeOpenArchiveMember");
      } else if (
        !connectionId ||
        !item ||
        (!contentCapabilities.openInNativeApp && getNativeOpenAvailability(item.handle, contentOperationEnvironment).available)
      ) {
        unavailableMessage = translate("fileBrowser.chrome.alerts.fileFailure.unavailable");
      } else {
        await openNativeFile(item.entry, options, {
          item: item.handle,
          onResolvedDirectory: (location) => navigateToResolvedDirectory(file, location.connectionId, location.path),
        });
        return;
      }

      if (options?.reportUnavailable) {
        failedNavigationRetryRef.current = undefined;
        setError(unavailableMessage);
      }
    },
    [
      connectionId,
      contentCapabilities.openInNativeApp,
      contentOperationEnvironment,
      getItemForEntry,
      navigateToResolvedDirectory,
      openNativeFile,
      setError,
    ]
  );

  const handleFileClick = useCallback(
    (file: FileEntry, index?: number, mode: BrowserOpenMode = "associated-viewer") => {
      if (index !== undefined) focusUserRow(index, { immediate: true });
      if (mode === "associated-native-app" || mode === "force-native-picker") {
        void handleOpenInAppForFile(file, index, { forcePicker: mode === "force-native-picker", reportUnavailable: true });
        return;
      }
      handleOpenFileForFile(file, undefined, mode);
    },
    [focusUserRow, handleOpenFileForFile, handleOpenInAppForFile]
  );

  const handleOpenFileAtPath = useCallback(
    async (targetConnectionId: string, path: string, mode: BrowserOpenMode = "associated-viewer", recentRecordId?: string) => {
      const name = path.split("/").pop();
      if (!name || !path) return;
      let file = { name, type: "file", mime_type: "application/octet-stream" } as FileEntry;
      const requestId = recentRecordId ? ++latestLocalActivationRequestIdRef.current : undefined;
      const isActivationCurrent = () => requestId === undefined || requestId === latestLocalActivationRequestIdRef.current;

      if (recentRecordId) {
        if (isLocalDrive(targetConnectionId)) {
          try {
            const source = (storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY).resolveItem({ connectionId: targetConnectionId, path });
            const backend = (storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY).getBackend(source.target);
            if (!backend.resolveActivation) throw new Error("Local activation resolution is unavailable");
            const resolution = await backend.resolveActivation(source);
            if (!isActivationCurrent()) {
              logger.debug("Ignoring superseded recent local activation target", { targetConnectionId, path }, "browser");
              return;
            }
            await activateResolvedLocalTarget(
              file,
              resolution.connectionId,
              resolution.path,
              resolution.item,
              mode,
              recentRecordId,
              isActivationCurrent
            );
            return;
          } catch (error: unknown) {
            if (!isActivationCurrent()) {
              return;
            }
            const failure = classifyFileFailure(error, path);
            if (failure.kind === "missing" || failure.kind === "not_file") {
              await removeRecentFileRecord(recentRecordId);
            }
            if (failure.kind === "missing") publishMissingPhysicalFile({ connectionId: targetConnectionId, path });
            if (!isActivationCurrent()) return;
            identifyFailedTarget(targetConnectionId, path, getFileToastSummary(failure.kind));
            setError(failure.message);
            logger.warn("Recent local file could not be validated before opening", { targetConnectionId, path, error }, "browser");
            return;
          }
        } else {
          try {
            file = await (history ?? browserHistoryService).validateRecentFileTarget(recentRecordId);
            if (!isActivationCurrent()) {
              return;
            }
          } catch (error: unknown) {
            if (!isActivationCurrent()) {
              return;
            }
            const validationError = getRecentFileValidationError(error);
            if (validationError && STALE_RECENT_FILE_CODES.has(validationError.code)) {
              publishRecentFilesChanged();
            }
            const failure = classifyFileFailure(error, path);
            if (failure.kind === "missing") publishMissingPhysicalFile({ connectionId: targetConnectionId, path });
            identifyFailedTarget(targetConnectionId, path, getFileToastSummary(failure.kind));
            setError(failure.message);
            logger.warn("Recent file could not be validated before opening", { targetConnectionId, path, error }, "browser");
            return;
          }
        }
      }
      if (!isActivationCurrent()) {
        return;
      }
      const mimeType = file.mime_type || "application/octet-stream";

      if (mode === "associated-native-app") {
        void openNativeFile(file, undefined, { connectionId: targetConnectionId, path, recentRecordId });
        return;
      }
      if (mode === "force-native-picker") {
        void openNativeFile(file, { forcePicker: true }, { connectionId: targetConnectionId, path, recentRecordId });
        return;
      }
      if (mode === "force-viewer-picker") {
        void openBrowserViewerPicker(file, path, mimeType, {
          includeAllViewers: true,
          connectionId: targetConnectionId,
          isActivationCurrent,
        });
        return;
      }
      openFileWithAssociatedViewer(file, path, mimeType, targetConnectionId, isActivationCurrent);
    },
    [
      activateResolvedLocalTarget,
      identifyFailedTarget,
      openBrowserViewerPicker,
      openFileWithAssociatedViewer,
      openNativeFile,
      removeRecentFileRecord,
      storageRegistry,
      history,
      setError,
    ]
  );

  const handleOpenFile = useCallback(
    (options?: { requireListFocus?: boolean; mode?: BrowserOpenMode }) => {
      const file = getFocusedFileForAction(options);
      if (file) {
        handleOpenFileForFile(file, focusedIndex, options?.mode ?? "associated-viewer");
      }
    },
    [focusedIndex, getFocusedFileForAction, handleOpenFileForFile]
  );

  const runNoteCommand = useCallback(
    (command: NoteCommandId) => {
      const file = getFocusedFileForAction({ requireListFocus: false });
      const item = file && getItemForEntry(file);
      if (!file || item?.handle.kind !== "physical" || !isMarkdownFile(file.name)) return;
      const { location, path } = item.handle;
      openFileInViewer(
        file,
        path,
        file.mime_type || (getFileTypeByExtension(file.name)?.mimeTypes[0] ?? ""),
        "markdown",
        location.connectionId,
        undefined,
        command
      );
    },
    [getFocusedFileForAction, getItemForEntry, openFileInViewer]
  );

  const handleNavigateUpDirectory = useCallback(() => {
    if (tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) return;
    const currentArchive = archiveLocationRef.current;
    if (currentArchive) {
      if (!currentArchive.virtualPath) {
        closeArchive();
      } else {
        const parentPath = getBrowseParentPath(currentArchive.virtualPath);
        navigateArchiveToPath(parentPath);
      }
      return;
    }

    const pendingTarget = pendingNavigationTargetRef.current;
    const path = pendingTarget?.connectionId === connectionIdRef.current ? pendingTarget.path : currentPathRef.current;
    if (!path) return;
    const pathParts = path.split("/");
    const childDirectoryName = pathParts[pathParts.length - 1] || null;
    const parentPath = pathParts.slice(0, -1).join("/");

    if (childDirectoryName) {
      const existingParentHistory = navigationHistory.current.get(parentPath);
      navigationHistory.current.set(parentPath, {
        focusedIndex: existingParentHistory?.focusedIndex ?? 0,
        scrollOffset: existingParentHistory?.scrollOffset ?? 0,
        selectedFileName: childDirectoryName,
      });
    }

    navigateToPath(parentPath, childDirectoryName ? { kind: "return-to-item", name: childDirectoryName } : { kind: "fresh" });
  }, [closeArchive, navigateArchiveToPath, navigateToPath]);

  /**
   * handleNavigateUp — Called by toolbar / breadcrumb "up" button.
   * Unlike handleNavigateUpDirectory (used by keyboard shortcut),
   * this also checks whether navigation is possible.
   */
  const handleNavigateUp = useCallback(() => {
    handleNavigateUpDirectory();
  }, [handleNavigateUpDirectory]);

  const handleClose = useCallback(() => {
    setViewInfo(null);
    setBrowserViewerPickerState(null);
    selectionAnchorRef.current = null;
    setSelectedFiles(new Set());
  }, []);

  const handleFocusSearch = useCallback(() => {
    searchInputRef.current?.focus();
  }, []);

  const handleRefresh = useCallback(() => {
    void reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
  }, [reloadCurrentLocation]);

  const handleRetry = useCallback(() => {
    if (failedNavigationRetryRef.current) {
      failedNavigationRetryRef.current();
      return;
    }
    handleRefresh();
  }, [handleRefresh]);

  // ──────────────────────────────────────────────────────────────────────────
  // Selection (multi-select)
  // ──────────────────────────────────────────────────────────────────────────

  /** Toggle the focused file's selection. Insert / Space both trigger this. */
  const handleToggleSelection = useCallback(
    (_e?: KeyboardEvent) => {
      if (!listContainerEl) return;
      const activeElement = document.activeElement;
      if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;

      const files = filesRef.current;
      if (files.length === 0) return;

      const currentFile = files[focusedIndex];
      if (!currentFile) return;

      selectionAnchorRef.current = getFileRowIdentity(currentFile);
      setSelectedFiles((prev) => {
        const next = new Set(prev);
        if (next.has(getFileRowIdentity(currentFile))) {
          next.delete(getFileRowIdentity(currentFile));
        } else {
          next.add(getFileRowIdentity(currentFile));
        }
        if (next.size === 0) selectionAnchorRef.current = null;
        return next;
      });
    },
    [focusedIndex, listContainerEl]
  );

  const selectAndMoveFocus = useCallback(
    (direction: -1 | 1) => {
      if (!listContainerEl) return;
      const activeElement = document.activeElement;
      if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;

      const files = filesRef.current;
      const index = getFocusTarget();
      const currentFile = files[index];
      if (!currentFile) return;

      const identity = getFileRowIdentity(currentFile);
      selectionAnchorRef.current = identity;
      setSelectedFiles((previous) => new Set([...previous, identity]));
      focusUserRow(clampOffset(index + direction, 0, files.length - 1));
    },
    [getFocusTarget, focusUserRow, listContainerEl]
  );
  const handleSelectDown = useCallback(() => selectAndMoveFocus(1), [selectAndMoveFocus]);
  const handleSelectUp = useCallback(() => selectAndMoveFocus(-1), [selectAndMoveFocus]);

  const handleSelectToBoundary = useCallback(
    (boundary: "first" | "last") => {
      if (!listContainerEl) return;
      const activeElement = document.activeElement;
      if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;

      const displayed = filesRef.current;
      const startIndex = getFocusTarget();
      const currentFile = displayed[startIndex];
      if (!currentFile) return;

      const targetIndex = boundary === "first" ? 0 : displayed.length - 1;
      const range = displayed.slice(Math.min(startIndex, targetIndex), Math.max(startIndex, targetIndex) + 1);
      selectionAnchorRef.current = getFileRowIdentity(currentFile);
      setSelectedFiles((previous) => new Set([...previous, ...range.map(getFileRowIdentity)]));
      focusUserRow(targetIndex);
    },
    [getFocusTarget, focusUserRow, listContainerEl]
  );

  /** Select all files in the current directory (Ctrl+A). */
  const handleSelectAll = useCallback(() => {
    const allPaths = new Set(filesRef.current.map(getFileRowIdentity));
    const focused = filesRef.current[focusedIndex];
    selectionAnchorRef.current = focused ? getFileRowIdentity(focused) : null;
    setSelectedFiles(allPaths);
  }, [focusedIndex]);

  /** Clear all selections. */
  const handleClearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    setSelectedFiles(new Set());
  }, []);

  const removeSelectedPaths = useCallback((paths: readonly string[], targetTabId?: string) => {
    if (paths.length === 0) return;
    const removedPaths = new Set(paths);
    if (targetTabId && targetTabId !== activeTabIdRef.current) {
      const backgroundSession = tabCollectionRef.current.sessions.get(targetTabId);
      if (!backgroundSession || backgroundSession.selectedFiles.size === 0) return;
      const next = new Set([...backgroundSession.selectedFiles].filter((path) => !removedPaths.has(path)));
      backgroundSession.selectedFiles = next;
      if (next.size === 0 || (backgroundSession.selectionAnchor && removedPaths.has(backgroundSession.selectionAnchor))) {
        backgroundSession.selectionAnchor = null;
      }
      return;
    }

    setSelectedFiles((previous) => {
      const next = new Set([...previous].filter((path) => !removedPaths.has(path)));
      if (next.size === 0) selectionAnchorRef.current = null;
      return next.size === previous.size ? previous : next;
    });
  }, []);

  const selectItem = useCallback(
    (file: FileEntry, index: number) => {
      skipNextLayoutScrollRef.current = true;
      focusUserRow(index, { immediate: true });
      selectionAnchorRef.current = getFileRowIdentity(file);
      setSelectedFiles((previous) => new Set(previous).add(getFileRowIdentity(file)));
    },
    [focusUserRow]
  );

  const toggleItemSelection = useCallback(
    (file: FileEntry, index: number) => {
      skipNextLayoutScrollRef.current = true;
      focusUserRow(index, { immediate: true });
      selectionAnchorRef.current = getFileRowIdentity(file);
      setSelectedFiles((previous) => {
        const next = new Set(previous);
        if (next.has(getFileRowIdentity(file))) {
          next.delete(getFileRowIdentity(file));
        } else {
          next.add(getFileRowIdentity(file));
        }
        if (next.size === 0) selectionAnchorRef.current = null;
        return next;
      });
    },
    [focusUserRow]
  );

  const selectItemFromIcon = useCallback(
    (file: FileEntry, index: number, extend: boolean, _additive: boolean) => {
      skipNextLayoutScrollRef.current = true;
      focusUserRow(index, { immediate: true });
      const displayed = filesRef.current;
      const anchorIndex = displayed.findIndex((entry) => getFileRowIdentity(entry) === selectionAnchorRef.current);
      if (extend && anchorIndex !== -1) {
        const range = displayed.slice(Math.min(anchorIndex, index), Math.max(anchorIndex, index) + 1).map(getFileRowIdentity);
        setSelectedFiles((previous) => new Set([...previous, ...range]));
      } else if (extend) {
        selectionAnchorRef.current = getFileRowIdentity(file);
        setSelectedFiles((previous) => new Set(previous).add(getFileRowIdentity(file)));
      } else {
        selectionAnchorRef.current = getFileRowIdentity(file);
        setSelectedFiles((previous) => {
          const next = new Set(previous);
          if (next.has(getFileRowIdentity(file))) next.delete(getFileRowIdentity(file));
          else next.add(getFileRowIdentity(file));
          if (next.size === 0) selectionAnchorRef.current = null;
          return next;
        });
      }
    },
    [focusUserRow]
  );

  /**
   * Returns the effective selection for operations (copy, move, delete, etc.).
   * If files are explicitly selected, returns those in display order.
   * Otherwise returns the single focused file.
   */
  const getEffectiveSelection = useCallback(() => {
    if (selectedFiles.size > 0) {
      return renderedItemsRef.current.filter((item) => selectedFiles.has(getFileRowIdentity(item.entry)));
    }
    const focused = renderedItemsRef.current[focusedIndex];
    return focused ? [focused] : [];
  }, [selectedFiles, focusedIndex]);

  const getItemsByPaths = useCallback((paths: readonly string[]) => {
    const pathSet = new Set(paths);
    return renderedItemsRef.current.filter((item) => pathSet.has(getFileRowIdentity(item.entry)));
  }, []);

  const prevSelectionScopeRef = React.useRef<{ tabId: string; locationKey: string }>({
    tabId: activeTabIdRef.current,
    locationKey: `${connectionId}:${currentPath}:${archiveLocation?.archivePath ?? ""}:${archiveLocation?.virtualPath ?? ""}`,
  });

  // Clear selection when the directory or connection changes within the same tab
  useEffect(() => {
    const locationKey = `${connectionId}:${currentPath}:${archiveLocation?.archivePath ?? ""}:${archiveLocation?.virtualPath ?? ""}`;
    const prevScope = prevSelectionScopeRef.current;
    prevSelectionScopeRef.current = { tabId: selectedTabId, locationKey };

    if (prevScope.tabId !== selectedTabId) {
      return;
    }
    if (prevScope.locationKey === locationKey) {
      return;
    }

    if (pendingSelectedFilesRestoreRef.current !== null) {
      setSelectedFiles(new Set(pendingSelectedFilesRestoreRef.current));
      selectionAnchorRef.current = null;
      pendingSelectedFilesRestoreRef.current = null;
      return;
    }

    selectionAnchorRef.current = null;
    setSelectedFiles(new Set());
  }, [selectedTabId, currentPath, connectionId, archiveLocation?.archivePath, archiveLocation?.virtualPath]);

  useEffect(() => {
    if (loading) return;
    const currentPaths = new Set(files.map(getFileRowIdentity));
    setSelectedFiles((previous) => {
      if (previous.size === 0) return previous;
      const next = new Set([...previous].filter((path) => currentPaths.has(path)));
      if (next.size === 0) selectionAnchorRef.current = null;
      return next.size === previous.size ? previous : next;
    });
  }, [files, loading]);

  // ──────────────────────────────────────────────────────────────────────────
  // Delete
  // ──────────────────────────────────────────────────────────────────────────

  const canMutateItem = useCallback(
    ({ handle }: BrowserItem) =>
      handle.kind === "physical" &&
      providerRegistry.getCapabilities(handle.location).mutate &&
      !isConnectionReadOnly(getConnectionById(connections, handle.location.connectionId)),
    [connections, providerRegistry]
  );

  const openDeleteDialog = useCallback(
    (items: readonly BrowserItem[]) => {
      if (items.length === 0 || !items.every(canMutateItem)) return;
      setDeleteError(null);
      setDeleteTargets(removeNestedItems(items));
      setDeleteDialogOpen(true);
    },
    [canMutateItem]
  );

  const handleDeleteRequest = useCallback(
    (options?: { requireListFocus?: boolean }) => {
      if (getFocusedFileForAction(options)) openDeleteDialog(getEffectiveSelection());
    },
    [getEffectiveSelection, getFocusedFileForAction, openDeleteDialog]
  );

  const handleDeleteForFile = useCallback(
    (file: FileEntry, index: number) => {
      const item = getItemForEntry(file);
      if (!item || !canMutateItem(item)) return;
      focusUserRow(index, { immediate: true });
      openDeleteDialog([item]);
    },
    [canMutateItem, getItemForEntry, focusUserRow, openDeleteDialog]
  );

  const handleDeleteConfirm = useCallback(async () => {
    const capturedTargets = [...deleteTargets];
    if (capturedTargets.length === 0 || !capturedTargets.every(canMutateItem)) return;

    const deleted: BrowserItem[] = [];
    let failure: { error: unknown; target: BrowserItem } | null = null;
    setIsDeleting(true);
    setDeleteError(null);
    try {
      await deleteContentItems(capturedTargets, contentOperationEnvironment, {
        onDeleted: (target) => {
          deleted.push(target);
          (onItemRemoved ?? removeSearchResults)(target.handle.location.connectionId, target.handle.path);
        },
      });
    } catch (error: unknown) {
      // Deletion stops at the first error, so the failed item follows the last deleted item.
      failure = { error, target: capturedTargets[deleted.length]! };
    }

    setSelectedFiles((previous) => {
      const next = new Set(previous);
      for (const target of deleted) next.delete(getFileRowIdentity(target.entry));
      return next.size === previous.size ? previous : next;
    });

    // A failed recursive delete can remove a part of the folder, and a stale target shows that the list is out of date.
    const affectedLocations = new Map<string, ContentLocation>();
    for (const target of failure ? [...deleted, failure.target] : deleted) {
      const { location } = target.handle;
      affectedLocations.set(`${location.connectionId}:${location.path}`, location);
    }
    const activeLocationMatches =
      !isSearchSelected() &&
      archiveLocationRef.current === null &&
      affectedLocations.has(`${connectionIdRef.current}:${currentPathRef.current}`);
    if (activeLocationMatches) pendingListingFocusRef.current = null;
    for (const location of affectedLocations.values()) {
      if (onDirectoryContentsChanged) onDirectoryContentsChanged(location);
      else invalidateDirectoryListings({ connectionId: location.connectionId, path: location.path });
    }
    if (!onDirectoryContentsChanged && activeLocationMatches) {
      void reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
    }

    setIsDeleting(false);
    if (deleted.length > 0) {
      logger.info(`Deleted ${deleted.length} item(s).`, { paths: deleted.map((target) => target.handle.path) }, "file-browser");
    }
    if (failure) {
      const { error, target } = failure;
      setDeleteTargets(capturedTargets.slice(deleted.length));
      setDeleteError(getDeleteFailure(error, target));
      logger.error("Delete failed.", { error, path: target.handle.path, deleted: deleted.length }, "file-browser");
      return;
    }
    setDeleteDialogOpen(false);
    setDeleteTargets([]);
    if (activeLocationMatches) listContainerEl?.focus();
  }, [
    canMutateItem,
    contentOperationEnvironment,
    deleteTargets,
    invalidateDirectoryListings,
    isSearchSelected,
    listContainerEl,
    onDirectoryContentsChanged,
    onItemRemoved,
    reloadCurrentLocation,
    removeSearchResults,
  ]);

  const closeDeleteDialog = useCallback(() => {
    setDeleteDialogOpen(false);
    setDeleteTargets([]);
    setDeleteError(null);
  }, []);

  // Rename
  // ──────────────────────────────────────────────────────────────────────────

  const refreshAfterMutation = useCallback(
    (directory: DirectoryChange, focusGeneration: number, name: string, renamedEntry?: FileEntry) => {
      invalidateDirectoryListings(directory);

      const activeSession = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
      if (
        activeSession?.searchSessionId ||
        archiveLocationRef.current !== null ||
        connectionIdRef.current !== directory.connectionId ||
        currentPathRef.current !== directory.path
      ) {
        return;
      }

      const ownsFocus = focusGeneration === listingFocusGenerationRef.current;
      if (ownsFocus) {
        pendingListingFocusRef.current = { kind: "mutation", name, afterRequestId: latestLoadRequestIdRef.current };
        if (renamedEntry) {
          const previousIdentity = getFileRowIdentity(renamedEntry);
          const separatorIndex = Math.max(renamedEntry.path.lastIndexOf("/"), renamedEntry.path.lastIndexOf("\\"));
          const renamedPath = `${renamedEntry.path.slice(0, separatorIndex + 1)}${name}`;
          setSelectedFiles((previous) => {
            if (!previous.has(previousIdentity)) return previous;
            const next = new Set(previous);
            next.delete(previousIdentity);
            next.add(renamedPath);
            return next;
          });
        }
      }

      if (activeSession) activeSession.invalidated = true;
      void reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
      if (ownsFocus) listContainerEl?.focus();
    },
    [invalidateDirectoryListings, listContainerEl, reloadCurrentLocation]
  );

  const openRenameDialog = useCallback(
    (item: BrowserItem) => {
      if (!canMutateItem(item)) return;
      setRenameError(null);
      setRenameTarget(item);
      setRenameDialogOpen(true);
    },
    [canMutateItem]
  );

  const handleRenameRequest = useCallback(
    (options?: { requireListFocus?: boolean }) => {
      const file = getFocusedFileForAction(options);
      const item = file && getItemForEntry(file);
      if (item) openRenameDialog(item);
    },
    [getFocusedFileForAction, getItemForEntry, openRenameDialog]
  );

  const handleRenameConfirm = useCallback(
    async (newName: string) => {
      if (renameTarget?.handle.kind !== "physical" || !canMutateItem(renameTarget)) return;

      const { location, path } = renameTarget.handle;
      const fromSearch = isSearchSelected();
      setIsRenaming(true);
      setRenameError(null);
      const focusGeneration = listingFocusGenerationRef.current;
      try {
        await renameContentItem(renameTarget.handle, newName, contentOperationEnvironment);

        setRenameDialogOpen(false);
        setRenameTarget(null);
        logger.info(`Renamed: ${path} -> ${newName}`, undefined, "file-browser");
        (onItemRenamed ?? renameSearchResult)(location.connectionId, path, newName);
        if (fromSearch) onDirectoryContentsChanged?.(location);
        else refreshAfterMutation(location, focusGeneration, newName, renameTarget.entry);
      } catch (err: unknown) {
        const detail = getApiErrorMessage(err, "Failed to rename item.");
        setRenameError(detail);
        if (classifyDeleteFailure(err, location.connectionId, path, { fileOnly: false }) === "uncertain")
          onDirectoryContentsChanged?.(location);
        logger.error(`Rename failed: ${path}`, { error: err }, "file-browser");
      } finally {
        setIsRenaming(false);
      }
    },
    [
      canMutateItem,
      contentOperationEnvironment,
      isSearchSelected,
      onDirectoryContentsChanged,
      onItemRenamed,
      refreshAfterMutation,
      renameSearchResult,
      renameTarget,
    ]
  );

  const handleRenameForFile = useCallback(
    (file: FileEntry, index: number) => {
      const item = getItemForEntry(file);
      if (!item || !canMutateItem(item)) return;
      focusUserRow(index, { immediate: true });
      openRenameDialog(item);
    },
    [canMutateItem, getItemForEntry, focusUserRow, openRenameDialog]
  );

  const closeRenameDialog = useCallback(() => {
    setRenameDialogOpen(false);
    setRenameTarget(null);
    setRenameError(null);
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // Create Item
  // ──────────────────────────────────────────────────────────────────────────

  const handleNewDirectoryRequest = useCallback(() => {
    if (isSearchSelected()) return;
    if (!getCreateContentItemAvailability(currentContentLocation, contentOperationEnvironment).available) return;
    setCreateError(null);
    setCreateItemType(FileType.DIRECTORY);
    setCreateDialogOpen(true);
  }, [contentOperationEnvironment, currentContentLocation, isSearchSelected]);

  const handleNewFileRequest = useCallback(() => {
    if (isSearchSelected()) return;
    if (!getCreateContentItemAvailability(currentContentLocation, contentOperationEnvironment).available) return;
    setCreateError(null);
    setCreateItemType(FileType.FILE);
    setCreateDialogOpen(true);
  }, [contentOperationEnvironment, currentContentLocation, isSearchSelected]);

  const handleCreateConfirm = useCallback(
    async (name: string) => {
      if (
        currentContentLocation.kind !== "physical" ||
        !getCreateContentItemAvailability(currentContentLocation, contentOperationEnvironment).available
      ) {
        return;
      }

      setIsCreating(true);
      setCreateError(null);
      const focusGeneration = listingFocusGenerationRef.current;
      try {
        await createContentItem(
          currentContentLocation,
          name,
          createItemType === FileType.DIRECTORY ? "directory" : "file",
          contentOperationEnvironment
        );

        setCreateDialogOpen(false);
        logger.info(`Created ${createItemType}: ${name}`, undefined, "file-browser");
        refreshAfterMutation(currentContentLocation, focusGeneration, name);
      } catch (err: unknown) {
        const detail = getApiErrorMessage(err, "Failed to create item.");
        setCreateError(detail);
        logger.error(`Create failed: ${name}`, { error: err }, "file-browser");
      } finally {
        setIsCreating(false);
      }
    },
    [contentOperationEnvironment, createItemType, currentContentLocation, refreshAfterMutation]
  );

  const closeCreateDialog = useCallback(() => {
    setCreateDialogOpen(false);
    setCreateError(null);
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // Companion App
  // ──────────────────────────────────────────────────────────────────────────

  const handleOpenInApp = useCallback(
    async (options?: { forcePicker?: boolean }) => {
      if (!contentCapabilities.openInNativeApp || !connectionId) return;
      const file = filesRef.current[focusedIndex];
      if (!file || file.type === "directory") return;
      const item = getItemForEntry(file);
      if (!item) return;
      await openNativeFile(file, options, {
        item: item.handle,
        onResolvedDirectory: (location) => navigateToResolvedDirectory(file, location.connectionId, location.path),
      });
    },
    [connectionId, contentCapabilities.openInNativeApp, focusedIndex, getItemForEntry, navigateToResolvedDirectory, openNativeFile]
  );

  const closeBrowserViewerPicker = useCallback(() => {
    browserViewerPickerConfirmationTokenRef.current += 1;
    setBrowserViewerPickerState(null);
  }, []);

  const confirmBrowserViewerPicker = useCallback(
    async (selection: { viewerId: ViewerId | null; rememberSelection: boolean }) => {
      const pickerState = browserViewerPickerState;
      if (!pickerState) {
        return;
      }

      if (pickerState.virtualActivationId !== undefined && pickerState.virtualActivationId !== latestVirtualActivationIdRef.current) {
        setBrowserViewerPickerState(null);
        return;
      }

      // A file that was not opened from a result can have the same path as a result. It must not become one.
      const activeDirectoryFile = isSearchSelected()
        ? itemsRef.current.find((item) => item.key === pickerState.itemIdentity)?.entry
        : pickerState.virtualSource
          ? itemsRef.current.find(
              (item) =>
                item.handle.kind === "virtual" &&
                item.handle.path === pickerState.filePath &&
                item.handle.location.source.path === pickerState.virtualSource?.location.source.path &&
                item.handle.location.connectionId === pickerState.virtualSource?.location.connectionId
            )?.entry
          : itemsRef.current.find((item) => item.handle.kind === "physical" && item.handle.path === pickerState.filePath)?.entry;
      if (pickerState.virtualSource && !activeDirectoryFile?.is_readable) {
        const messageKey = activeDirectoryFile ? getArchiveMemberUnavailableMessageKey(activeDirectoryFile) : null;
        setError(messageKey ? translate(messageKey) : ARCHIVE_MEMBER_OPEN_ERROR);
        return;
      }

      const file = activeDirectoryFile ?? ({ name: pickerState.fileName, type: "file", mime_type: pickerState.mimeType } as FileEntry);
      if (file.type === "directory") {
        return;
      }
      const targetConnectionId = pickerState.connectionId ?? connectionIdRef.current;

      if (selection.viewerId === null) {
        if (pickerState.virtualSource) {
          return;
        }
        setBrowserViewerPickerState(null);
        await openNativeFile(file, undefined, { connectionId: targetConnectionId, path: pickerState.filePath });
        return;
      }

      if (selection.rememberSelection) {
        const confirmationToken = browserViewerPickerConfirmationTokenRef.current + 1;
        browserViewerPickerConfirmationTokenRef.current = confirmationToken;
        setBrowserViewerPickerState((current) => (current === pickerState ? { ...current, saving: true, saveError: null } : current));
        try {
          await setPreferredViewerId(file.name, pickerState.mimeType, selection.viewerId);
        } catch (error) {
          if (browserViewerPickerConfirmationTokenRef.current === confirmationToken) {
            setBrowserViewerPickerState((current) =>
              current
                ? { ...current, saving: false, saveError: error instanceof Error ? error.message : "Unable to save viewer preference." }
                : current
            );
          }
          return;
        }
        if (browserViewerPickerConfirmationTokenRef.current !== confirmationToken) {
          return;
        }
      }

      setBrowserViewerPickerState(null);
      openFileInViewer(file, pickerState.filePath, pickerState.mimeType, selection.viewerId, targetConnectionId, pickerState.virtualSource);
    },
    [browserViewerPickerState, isSearchSelected, openFileInViewer, openNativeFile, setError]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // WebSocket Integration
  // ──────────────────────────────────────────────────────────────────────────

  const handleDirectoryChanged = useCallback(
    (change: DirectoryChange, options?: { invalidateOnly?: boolean; confirmedAbsence?: boolean }) => {
      const { connectionId: changedConnectionId, path: changedPath } = change;
      invalidateDirectoryListings(change);

      if (options?.invalidateOnly) return;
      if (tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId) return;

      if (changedConnectionId !== connectionIdRef.current || changedPath !== currentPathRef.current) {
        return;
      }

      if (!options?.confirmedAbsence && Date.now() - lastForceReloadRef.current < RELOAD_DEDUP_WINDOW_MS) {
        logger.info("Skipping redundant WebSocket reload (recent forced reload)", undefined, "websocket");
        return;
      }

      realtimeRefreshPendingRef.current = true;
      scheduleRealtimeRefresh();
    },
    [invalidateDirectoryListings, scheduleRealtimeRefresh]
  );

  useEffect(
    () =>
      subscribeMissingPhysicalFiles(({ connectionId, path }) => {
        const parent = path.split("/").slice(0, -1).join("/");
        handleDirectoryChanged({ connectionId, path: parent }, { confirmedAbsence: true });
      }),
    [handleDirectoryChanged]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Cache Management
  // ──────────────────────────────────────────────────────────────────────────

  const clearCaches = useCallback(() => {
    directoryCache.current.clear();
    navigationHistory.current.clear();
    for (const session of tabCollectionRef.current.sessions.values()) {
      if (session.id !== activeTabIdRef.current) {
        session.invalidated = true;
      }
    }
  }, []);

  const invalidateConnectionCache = useCallback((targetConnectionId: string) => {
    for (const key of directoryCache.current.keys()) {
      if (key.startsWith(`${targetConnectionId}:`)) {
        directoryCache.current.delete(key);
      }
    }
    for (const session of tabCollectionRef.current.sessions.values()) {
      if (session.id !== activeTabIdRef.current && session.connectionId === targetConnectionId) {
        session.invalidated = true;
      }
    }
  }, []);

  const captureRecoverySnapshot = useCallback((): FileBrowserPaneRecoverySnapshot | null => {
    if (
      !connectionIdRef.current ||
      tabCollectionRef.current.sessions.get(activeTabIdRef.current)?.searchSessionId ||
      loadingRef.current ||
      errorRef.current ||
      archiveLoadFailedRef.current ||
      (archiveLocationRef.current ? !hasArchiveListingRef.current : !hasPhysicalListingRef.current)
    ) {
      return null;
    }

    const focusedFileName = filesRef.current[focusedIndex]?.name ?? null;
    const currentScrollOffset = parentRef.current?.scrollTop ?? lastKnownScrollOffsetRef.current;
    const currentArchive = archiveLocationRef.current;

    return {
      tabId: activeTabIdRef.current,
      connectionId: connectionIdRef.current,
      path: currentPathRef.current,
      archiveLocation: currentArchive ? { ...currentArchive } : null,
      items: [...files],
      sortBy,
      sortDirection,
      focusedIndex,
      focusedFileName,
      selectedFileNames: Array.from(selectedFiles),
      viewInfo: viewInfo
        ? {
            ...viewInfo,
            images: viewInfo.images ? [...viewInfo.images] : undefined,
          }
        : null,
      scrollOffset: currentScrollOffset,
    };
  }, [files, focusedIndex, selectedFiles, sortBy, sortDirection, viewInfo]);

  const restoreRecoverySnapshot = useCallback(
    (snapshot: FileBrowserPaneRecoverySnapshot | null) => {
      if (!snapshot?.connectionId) {
        return;
      }

      if (snapshot.tabId && snapshot.tabId !== activeTabIdRef.current) {
        if (tabCollectionRef.current.orderedIds.length === 1 && !connectionIdRef.current) {
          const singleSession = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
          if (singleSession) {
            tabCollectionRef.current.sessions.delete(activeTabIdRef.current);
            singleSession.id = snapshot.tabId;
            tabCollectionRef.current.sessions.set(snapshot.tabId, singleSession);
            tabCollectionRef.current.orderedIds = [snapshot.tabId];
            tabCollectionRef.current.selectedTabId = snapshot.tabId;
            tabCollectionRef.current.mruIds = [snapshot.tabId];
            activeTabIdRef.current = snapshot.tabId;
            setSelectedTabId(snapshot.tabId);
          }
        } else {
          return;
        }
      }

      const normalizedPath = normalizeLocalDrivePath(snapshot.connectionId, snapshot.path);
      if (connectionIdRef.current !== snapshot.connectionId || currentPathRef.current !== normalizedPath) {
        clearIncrementalSearch();
      }

      const nextCacheKey = `${snapshot.connectionId}:${snapshot.path}`;
      const nextItems = [...snapshot.items];
      const restoredArchiveLocation = snapshot.archiveLocation ?? null;
      const restoredBrowserItems = restoredArchiveLocation
        ? nextItems.map((entry) =>
            virtualItem(
              virtualLocation(
                restoredArchiveLocation.providerId,
                snapshot.connectionId,
                physicalLocation(snapshot.connectionId, restoredArchiveLocation.archivePath),
                restoredArchiveLocation.virtualPath
              ),
              entry
            )
          )
        : toPhysicalItems(snapshot.connectionId, snapshot.path, nextItems);
      const restoredViewInfo = snapshot.viewInfo?.virtualSource && !restoredArchiveLocation ? null : snapshot.viewInfo;
      const nextFocusedIndex = Math.max(snapshot.focusedIndex, 0);
      const nextSelectedFiles = new Set(snapshot.selectedFileNames);
      const restoredAt = Date.now();
      pendingLocationRef.current = null;
      pendingSelectedFilesRestoreRef.current = nextSelectedFiles;

      latestVirtualActivationIdRef.current += 1;
      const locationChanged = transitionListingLocation(snapshot.connectionId, normalizedPath, restoredArchiveLocation);
      if (!locationChanged) {
        resetListingFocus();
        directoryLoadAbortRef.current?.abort();
        directoryLoadAbortRef.current = null;
        latestLoadRequestIdRef.current += 1;
        linkTargetLoadAbortRef.current?.abort();
        linkTargetLoadAbortRef.current = null;
        latestLinkTargetLoadRequestIdRef.current += 1;
      }
      pendingListingFocusRef.current = { kind: "restore-history" };
      archiveNavigationHistory.current.clear();
      pendingArchiveRestoreRef.current = null;

      cacheDirectoryListing(directoryCache.current, nextCacheKey, {
        items: nextItems,
        timestamp: restoredAt,
      });

      navigationHistory.current.clear();
      navigationHistory.current.set(snapshot.path, {
        focusedIndex: nextFocusedIndex,
        scrollOffset: Math.max(snapshot.scrollOffset, 0),
        selectedFileName: snapshot.focusedFileName,
      });

      currentViewIndexRef.current = snapshot.viewInfo?.currentIndex ?? null;
      currentViewImagesRef.current = snapshot.viewInfo?.images ? [...snapshot.viewInfo.images] : undefined;

      setSortBy(snapshot.sortBy);
      setSortDirection(snapshot.sortDirection);
      updateFocus(nextFocusedIndex, { immediate: true });
      setSelectedFiles(nextSelectedFiles);
      setViewInfo(
        restoredViewInfo
          ? {
              ...restoredViewInfo,
              images: restoredViewInfo.images ? [...restoredViewInfo.images] : undefined,
            }
          : null
      );
      latestLocalActivationRequestIdRef.current += 1;
      setConnectionId(snapshot.connectionId);
      setCurrentPath(normalizedPath);
      setArchiveLocation(restoredArchiveLocation);
      setArchiveHasMore(false);
      setArchiveLoadingMore(false);
      hasPhysicalListingRef.current = restoredArchiveLocation === null;
      hasArchiveListingRef.current = restoredArchiveLocation !== null;
      archiveLoadFailedRef.current = false;
      setArchiveLoadFailed(false);
      listingTimestampRef.current = restoredArchiveLocation === null ? restoredAt : null;
      lastKnownScrollOffsetRef.current = Math.max(snapshot.scrollOffset, 0);
      setItems(restoredBrowserItems);
      setLoading(false);
      setError(null);
    },
    [clearIncrementalSearch, resetListingFocus, transitionListingLocation, setError, updateFocus]
  );

  const applyResolvedLocation = useCallback(
    (nextConnectionId: string, normalizedPath: string, nextArchiveLocation: ArchiveLocation | null, preserveViewer = false) => {
      const physicalLocationChanged = connectionIdRef.current !== nextConnectionId || currentPathRef.current !== normalizedPath;
      const currentArchiveLocation = archiveLocationRef.current;
      const archiveLocationChanged =
        physicalLocationChanged ||
        currentArchiveLocation?.providerId !== nextArchiveLocation?.providerId ||
        currentArchiveLocation?.archivePath !== nextArchiveLocation?.archivePath ||
        currentArchiveLocation?.virtualPath !== nextArchiveLocation?.virtualPath;
      const archiveSourceChanged =
        currentArchiveLocation?.providerId !== nextArchiveLocation?.providerId ||
        currentArchiveLocation?.archivePath !== nextArchiveLocation?.archivePath;
      const pendingLocation = pendingLocationRef.current;
      const matchedPendingLocation =
        pendingLocation !== null && pendingLocation.connectionId === nextConnectionId && pendingLocation.path === normalizedPath;
      if (pendingLocation) {
        if (matchedPendingLocation) {
          pendingLocationRef.current = null;
        } else {
          return;
        }
      }

      if (archiveLocationChanged) {
        latestVirtualActivationIdRef.current += 1;
        if (!preserveViewer) setViewInfo(null);
        setSelectedFiles(new Set());
        updateFocus(0, { immediate: true });
        if (archiveSourceChanged) {
          archiveNavigationHistory.current.clear();
          pendingArchiveRestoreRef.current = null;
        }
        if (nextArchiveLocation === null) {
          setBrowserViewerPickerState((previous) => (previous?.virtualSource ? null : previous));
        }
      }

      const connectionChanged = connectionIdRef.current !== nextConnectionId;

      if (physicalLocationChanged || archiveLocationChanged) {
        transitionListingLocation(nextConnectionId, normalizedPath, nextArchiveLocation);
      }

      if (archiveLocationChanged) {
        setArchiveLocation(nextArchiveLocation);
      }

      if (connectionChanged) {
        if (!nextConnectionId) setMonitoredLocation(null);
        clearIncrementalSearch();
        pendingListingFocusRef.current = { kind: "fresh" };
        latestLocalActivationRequestIdRef.current += 1;
        if (nextArchiveLocation === null) {
          prepareDirectoryTransition(nextConnectionId, normalizedPath);
        }
        setConnectionId(nextConnectionId);
        setCurrentPath(normalizedPath);
        if (!preserveViewer) setViewInfo(null);
        setSelectedFiles(new Set());
        navigationHistory.current.clear();
        if (nextConnectionId) {
          writeSelectedConnectionIdPreference(nextConnectionId);
        }
        return;
      }

      if (physicalLocationChanged) {
        clearIncrementalSearch();
        if (!matchedPendingLocation) {
          pendingListingFocusRef.current = { kind: "restore-history" };
        }
        latestLocalActivationRequestIdRef.current += 1;
        if (nextArchiveLocation === null) {
          prepareDirectoryTransition(nextConnectionId, normalizedPath);
        }
        setCurrentPath(normalizedPath);
        if (!preserveViewer) setViewInfo(null);
        setSelectedFiles(new Set());
      }
    },
    [clearIncrementalSearch, prepareDirectoryTransition, transitionListingLocation, updateFocus]
  );

  const applyCatalogWaitOrFailure = useCallback(
    (
      targetConnectionId: string,
      targetPath: string,
      catalogState: Exclude<CatalogConnectionStatus, { status: "ready" }>,
      options?: { isArchive?: boolean }
    ) => {
      setNavigationPending(false);
      rawItemsRef.current = [];
      setItems([]);
      hasPhysicalListingRef.current = false;
      hasArchiveListingRef.current = false;
      setMonitoredLocation(null);
      if (catalogState.status === "pending") {
        archiveLoadFailedRef.current = false;
        setArchiveLoadFailed(false);
        loadingRef.current = true;
        setLoading(true);
        setError(null);
      } else {
        const isArchive = Boolean(options?.isArchive);
        archiveLoadFailedRef.current = isArchive;
        setArchiveLoadFailed(isArchive);
        loadingRef.current = false;
        setLoading(false);
        identifyFailedTarget(targetConnectionId, targetPath);
        failedNavigationRetryRef.current = catalogState.onRetry;
        setErrorSeverity("error");
        setError(catalogState.error);
      }
    },
    [identifyFailedTarget, setError]
  );

  requestPhysicalNavigationRef.current = (targetConnectionId, targetPath, commit) => {
    const originatingTabId = activeTabIdRef.current;
    failedNavigationRetryRef.current = undefined;
    setCompanionPairingError(null);
    setErrorSeverity("error");
    latestLocalActivationRequestIdRef.current += 1;
    navigationAbortRef.current?.abort();
    navigationAbortRef.current = null;
    directoryLoadAbortRef.current?.abort();
    const targetCatalogState = getCatalogStateRef.current?.(targetConnectionId);
    if (targetCatalogState && targetCatalogState.status !== "ready") {
      commit();
      if (
        activeTabIdRef.current !== originatingTabId ||
        connectionIdRef.current !== targetConnectionId ||
        currentPathRef.current !== targetPath ||
        archiveLocationRef.current !== null
      ) {
        return;
      }
      applyCatalogWaitOrFailure(targetConnectionId, targetPath, targetCatalogState);
      return;
    }
    const cached = directoryCache.current.get(`${targetConnectionId}:${targetPath}`);
    const cacheAge = cached ? Date.now() - cached.timestamp : Number.POSITIVE_INFINITY;
    if (cached && cacheAge < DIRECTORY_CACHE_STALE_MAX_AGE_MS && pendingRecentDirectoryRecordRef.current === null) {
      commit();
      if (
        activeTabIdRef.current !== originatingTabId ||
        connectionIdRef.current !== targetConnectionId ||
        currentPathRef.current !== targetPath ||
        archiveLocationRef.current !== null
      )
        return;
      provisionalPhysicalListingRef.current = cacheAge >= DIRECTORY_CACHE_TTL_MS;
      setItems(toPhysicalItems(targetConnectionId, targetPath, cached.items));
      hasPhysicalListingRef.current = true;
      listingTimestampRef.current = cached.timestamp;
      setMonitoredLocation({ connectionId: targetConnectionId, path: targetPath });
      setLoading(false);
      setError(null);
      if (provisionalPhysicalListingRef.current) {
        pendingLocationReloadRef.current = {
          connectionId: targetConnectionId,
          path: targetPath,
          options: { forceRefresh: true, preserveVisibleContent: true },
        };
        setNavigationPending(true);
      }
      return;
    }
    const controller = new AbortController();
    navigationAbortRef.current = controller;
    const pendingTarget = { connectionId: targetConnectionId, path: targetPath, invalidated: false };
    pendingNavigationTargetRef.current = pendingTarget;
    setNavigationPending(true);
    const finishNavigation = () => {
      if (navigationAbortRef.current !== controller) return;
      pendingNavigationTargetRef.current = null;
      setNavigationPending(false);
    };
    controller.signal.addEventListener("abort", finishNavigation, { once: true });
    latestLoadRequestIdRef.current += 1;
    setLoading(!hasPhysicalListingRef.current && archiveLocationRef.current === null);
    setError(null);
    const location = physicalLocation(targetConnectionId, targetPath);
    void providerRegistry
      .get(location)
      .list(location, { signal: controller.signal })
      .then(
        (listing) => {
          if (controller.signal.aborted || activeTabIdRef.current !== originatingTabId) return;
          if (pendingTarget.invalidated) {
            // The listing started before a write to its destination completed.
            requestPhysicalNavigationRef.current(targetConnectionId, targetPath, commit);
            return;
          }
          const fetchedAt = Date.now();
          cacheDirectoryListing(directoryCache.current, `${targetConnectionId}:${targetPath}`, {
            items: listing.items.map((item) => item.entry),
            timestamp: fetchedAt,
          });
          commit();
          if (
            activeTabIdRef.current !== originatingTabId ||
            connectionIdRef.current !== targetConnectionId ||
            currentPathRef.current !== targetPath ||
            archiveLocationRef.current !== null
          ) {
            setLoading(false);
            return;
          }
          pendingRecentDirectoryRecordRef.current = null;
          hasPhysicalListingRef.current = true;
          listingTimestampRef.current = fetchedAt;
          setMonitoredLocation({ connectionId: targetConnectionId, path: targetPath });
          setItems(listing.items);
          setLoading(false);
        },
        (failure: unknown) => {
          if (controller.signal.aborted || isLocalAbortError(failure) || activeTabIdRef.current !== originatingTabId) return;
          clearPendingRecentDirectoryVisit(targetConnectionId, targetPath);
          directoryCache.current.delete(`${targetConnectionId}:${targetPath}`);
          const record = pendingRecentDirectoryRecordRef.current;
          pendingRecentDirectoryRecordRef.current = null;
          if (isMissingDirectory(failure) && record?.connectionId === targetConnectionId && record.path === targetPath) {
            void Promise.resolve()
              .then(() => (history ?? browserHistoryService).removeRecentDirectory(record.id))
              .then(publishRecentDirectoriesChanged)
              .catch((error: unknown) => {
                logger.warn("Failed to remove a missing recent directory", { error, recordId: record.id }, "browser");
              });
          }
          const pairingKind = getLocalDrivePairingErrorKind(targetConnectionId, failure);
          const message = pairingKind
            ? translate(
                pairingKind === "signature"
                  ? "fileBrowser.chrome.alerts.localDrivePairingRejected"
                  : "fileBrowser.chrome.alerts.localDrivePairingRequired",
                { connection: getConnectionById(connections, targetConnectionId)?.name ?? targetConnectionId }
              )
            : getDirectoryErrorMessage(failure, targetPath);
          if (pairingKind) setCompanionPairingError({ kind: pairingKind, message });
          identifyFailedTarget(targetConnectionId, targetPath, getDirectoryToastSummary(failure));
          setError(message);
          setErrorSeverity(isMissingDirectory(failure) ? "warning" : "error");
          failedNavigationRetryRef.current = () => requestPhysicalNavigationRef.current(targetConnectionId, targetPath, commit);
          setLoading(false);
          if (
            isMissingDirectory(failure) &&
            connectionIdRef.current === targetConnectionId &&
            currentPathRef.current === targetPath &&
            archiveLocationRef.current === null
          ) {
            hasPhysicalListingRef.current = false;
            listingTimestampRef.current = null;
            setMonitoredLocation(null);
            setItems([]);
            setSelectedFiles(new Set());
            void recoverMissingDirectoryRef.current(targetConnectionId, targetPath);
            return;
          }
          onResolveRouteLocationRef.current?.(currentPathRef.current, archiveLocationRef.current);
        }
      )
      .finally(finishNavigation);
  };

  recoverMissingDirectoryRef.current = async (targetConnectionId, missingPath) => {
    const originatingTabId = activeTabIdRef.current;
    navigationAbortRef.current?.abort();
    const controller = new AbortController();
    navigationAbortRef.current = controller;
    let parent = missingPath;
    while (parent && !controller.signal.aborted) {
      parent = getBrowseParentPath(parent);
      const location = physicalLocation(targetConnectionId, parent);
      try {
        const listing = await providerRegistry.get(location).list(location, { signal: controller.signal });
        if (controller.signal.aborted || activeTabIdRef.current !== originatingTabId) return;
        const fetchedAt = Date.now();
        cacheDirectoryListing(directoryCache.current, `${targetConnectionId}:${parent}`, {
          items: listing.items.map((item) => item.entry),
          timestamp: fetchedAt,
        });
        pendingLocationRef.current = null;
        applyResolvedLocation(targetConnectionId, parent, null, true);
        hasPhysicalListingRef.current = true;
        listingTimestampRef.current = fetchedAt;
        setMonitoredLocation({ connectionId: targetConnectionId, path: parent });
        setDirectoryMonitorError(null);
        setNotification({
          id: "browser-recovery",
          duration: NOTICE_DURATION_MS.information,
          message: translate("fileBrowser.chrome.alerts.folderRecoveredSummary", {
            parent: parent || "/",
          }),
          targetLabel: formatNoticeTarget(getConnectionById(connections, targetConnectionId)?.name, missingPath),
          severity: "warning",
          occurrence: errorOccurrence,
        });
        setItems(listing.items);
        setLoading(false);
        onResolveRouteLocationRef.current?.(parent, null);
        return;
      } catch (failure: unknown) {
        if (controller.signal.aborted || isLocalAbortError(failure) || activeTabIdRef.current !== originatingTabId) return;
        const code = getApiErrorCode(failure);
        identifyFailedTarget(targetConnectionId, parent, getDirectoryToastSummary(failure));
        setError(getDirectoryErrorMessage(failure, parent));
        if (!isMissingDirectory(failure) && code !== "directory_access_denied" && code !== "not_a_directory") break;
      }
    }
    if (!controller.signal.aborted && activeTabIdRef.current === originatingTabId) {
      failedNavigationRetryRef.current = () => {
        void reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
      };
      setLoading(false);
    }
  };

  const resolveArchiveRouteLocation = useCallback(
    async (
      targetConnectionId: string,
      archivePath: string,
      providerId: ArchiveLocation["providerId"],
      virtualSegments: string[]
    ): Promise<ResolvedRouteLocation> => {
      let virtualPath = "";

      for (const segment of virtualSegments) {
        let cursor: string | undefined;
        let matchingEntry: { name: string; type: FileType } | undefined;
        do {
          const location = virtualLocation(providerId, targetConnectionId, physicalLocation(targetConnectionId, archivePath), virtualPath);
          const listing = await providerRegistry.get(location).list(location, {
            cursor,
            pageSize: ARCHIVE_ROUTE_RESOLUTION_PAGE_SIZE,
          });
          matchingEntry = listing.items.find((item) => item.entry.name === segment)?.entry;
          cursor = listing.nextCursor ?? undefined;
        } while (!matchingEntry && cursor);

        if (!matchingEntry || matchingEntry.type !== FileType.DIRECTORY) {
          break;
        }
        virtualPath = joinRoutePath(virtualPath, segment);
      }

      if (virtualSegments.length === 0) {
        const location = virtualLocation(providerId, targetConnectionId, physicalLocation(targetConnectionId, archivePath), "");
        await providerRegistry.get(location).list(location, { pageSize: ARCHIVE_ROUTE_RESOLUTION_PAGE_SIZE });
      }

      const physicalPath = getBrowseParentPath(archivePath);
      const archiveLocation = { providerId, archivePath, virtualPath };
      return {
        physicalPath,
        archiveLocation,
        canonicalPath: joinRoutePath(archivePath, virtualPath),
      };
    },
    [providerRegistry]
  );

  const resolveRouteLocation = useCallback(
    async (targetConnectionId: string, targetPath: string): Promise<ResolvedRouteLocation> => {
      const getItemInfo = async (path: string) => {
        const item = (storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY).resolveItem({ connectionId: targetConnectionId, path });
        return (storageRegistry ?? UNAVAILABLE_STORAGE_REGISTRY).getBackend(item.target).getInfo(item);
      };
      const segments = targetPath.split("/").filter(Boolean);
      let physicalPath = "";

      for (const [index, segment] of segments.entries()) {
        const candidatePath = joinRoutePath(physicalPath, segment);
        const providerId = providerRegistry.getVirtualProviderIdForFilename(candidatePath);
        if (!providerId) {
          physicalPath = candidatePath;
          continue;
        }

        let info: { type: FileType };
        try {
          info = await getItemInfo(candidatePath);
        } catch (error: unknown) {
          if (getResponseStatus(error) === 404) {
            let existingPath = physicalPath;
            while (existingPath) {
              try {
                const existingInfo = await getItemInfo(existingPath);
                if (existingInfo.type === FileType.DIRECTORY) {
                  break;
                }
              } catch (ancestorError: unknown) {
                if (getResponseStatus(ancestorError) !== 404) {
                  throw ancestorError;
                }
              }
              existingPath = getBrowseParentPath(existingPath);
            }
            return { physicalPath: existingPath, archiveLocation: null, canonicalPath: existingPath };
          }
          throw error;
        }

        if (info.type === FileType.DIRECTORY) {
          physicalPath = candidatePath;
          continue;
        }

        try {
          return await resolveArchiveRouteLocation(targetConnectionId, candidatePath, providerId, segments.slice(index + 1));
        } catch (error: unknown) {
          const status = getResponseStatus(error);
          if (status === 404 || status === 422) {
            return { physicalPath, archiveLocation: null, canonicalPath: physicalPath };
          }
          throw error;
        }
      }

      return { physicalPath: targetPath, archiveLocation: null, canonicalPath: targetPath };
    },
    [providerRegistry, resolveArchiveRouteLocation, storageRegistry]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Tab Session Transactions
  // ──────────────────────────────────────────────────────────────────────────

  const requestListFocus = useCallback(() => {
    const generation = tabActivationGenerationRef.current;
    pendingListFocusRequestRef.current = { tabId: activeTabIdRef.current, generation };
    if (listContainerEl?.isConnected && !disabledRef.current && !viewInfoRef.current) {
      pendingListFocusRequestRef.current = null;
      listContainerEl.focus({ preventScroll: true });
    } else {
      setTabRevealToken((token) => token + 1);
    }
  }, [listContainerEl]);

  const captureActiveTabSessionIntoCollection = useCallback(
    (incomingSession?: Pick<TabSessionState, "connectionId" | "currentPath" | "archiveLocation">) => {
      const currentSession = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
      if (!currentSession) {
        return;
      }

      const outgoingConnectionId = connectionIdRef.current;
      const outgoingPath = currentPathRef.current;
      const outgoingArchive = archiveLocationRef.current ? { ...archiveLocationRef.current } : null;
      const staysVisibleInSamePane =
        incomingSession !== undefined &&
        outgoingArchive === null &&
        incomingSession.archiveLocation === null &&
        incomingSession.connectionId === outgoingConnectionId &&
        incomingSession.currentPath === outgoingPath;
      const monitoredElsewhere =
        outgoingArchive === null && outgoingConnectionId !== ""
          ? Boolean(isLocationMonitoredElsewhereRef.current?.(outgoingConnectionId, outgoingPath))
          : false;
      const unmonitoredWhileHidden =
        outgoingArchive === null && hasPhysicalListingRef.current
          ? currentSession.unmonitoredWhileHidden || (!staysVisibleInSamePane && !monitoredElsewhere)
          : false;

      const currentFocusedIndex = focusedIndexRef.current;
      const currentFocusedFile = filesRef.current[currentFocusedIndex];
      const currentScrollOffset = parentRef.current ? parentRef.current.scrollTop : lastKnownScrollOffsetRef.current;

      tabCollectionRef.current.sessions.set(activeTabIdRef.current, {
        ...currentSession,
        connectionId: outgoingConnectionId,
        currentPath: outgoingPath,
        archiveLocation: outgoingArchive,
        items: [...rawItemsRef.current],
        hasPhysicalListing: hasPhysicalListingRef.current,
        hasArchiveListing: outgoingArchive !== null && hasArchiveListingRef.current,
        archiveLoadFailed: outgoingArchive !== null && archiveLoadFailedRef.current,
        listingTimestamp: listingTimestampRef.current,
        invalidated: currentSession.invalidated,
        unmonitoredWhileHidden,
        evicted: false,
        archiveNextCursor: archiveNextCursorRef.current,
        archiveHasMore: archiveHasMoreRef.current,
        selectedFiles: new Set(selectedFilesRef.current),
        selectionAnchor: selectionAnchorRef.current,
        focusedIndex: currentFocusedIndex,
        focusedItemIdentity: currentFocusedFile ? getFileRowIdentity(currentFocusedFile) : currentSession.focusedItemIdentity,
        scrollOffset: currentScrollOffset,
        sortBy: sortByRef.current,
        sortDirection: sortDirectionRef.current,
        navigationHistory: new Map(navigationHistory.current),
        archiveNavigationHistory: new Map(archiveNavigationHistory.current),
        error: errorRef.current,
        errorSeverity: errorSeverityRef.current,
        errorOccurrence: errorOccurrenceRef.current,
        failedTarget: failedNoticeTarget.current ? { ...failedNoticeTarget.current } : null,
        companionPairingError: companionPairingErrorRef.current ? { ...companionPairingErrorRef.current } : null,
        directoryMonitorError: directoryMonitorErrorRef.current,
        directoryMonitorErrorSummary: directoryMonitorErrorSummary.current,
        directoryMonitorErrorOccurrence: directoryMonitorErrorOccurrenceRef.current,
      });
    },
    []
  );

  const applyActivatedTabSession = useCallback(
    (session: TabSessionState, options?: { focusList?: boolean; notifyRoute?: boolean; selectionChanged?: boolean }) => {
      clearIncrementalSearch();
      realtimeRefreshPendingRef.current = false;
      if (realtimeRefreshTimerRef.current !== null) {
        clearTimeout(realtimeRefreshTimerRef.current);
        realtimeRefreshTimerRef.current = null;
      }
      lastRealtimeRefreshRef.current = null;
      pendingNavigationTargetRef.current = null;
      pendingLocationRef.current = null;
      pendingLocationReloadRef.current = null;
      pendingArchiveRestoreRef.current = null;
      resetListingFocus();
      pendingSelectedFilesRestoreRef.current = null;
      pendingRecentDirectoryVisitRef.current = null;
      pendingRecentDirectoryRecordRef.current = null;
      browserViewerPickerConfirmationTokenRef.current += 1;
      setBrowserViewerPickerState(null);

      navigationAbortRef.current?.abort();
      navigationAbortRef.current = null;
      directoryLoadAbortRef.current?.abort();
      directoryLoadAbortRef.current = null;
      linkTargetLoadAbortRef.current?.abort();
      linkTargetLoadAbortRef.current = null;
      latestLoadRequestIdRef.current += 1;
      latestLinkTargetLoadRequestIdRef.current += 1;
      latestLocalActivationRequestIdRef.current += 1;
      latestVirtualActivationIdRef.current += 1;
      routeLocationResolutionIdRef.current += 1;
      const outgoingResolution = routeResolutionsRef.current.get(activeTabIdRef.current);
      if (outgoingResolution && outgoingResolution.activeResolutionId !== null) {
        routeResolutionsRef.current.set(activeTabIdRef.current, { ...outgoingResolution, activeResolutionId: null });
      }
      archiveLoadingMoreRef.current = false;
      setArchiveLoadingMore(false);
      setNavigationPending(false);

      const generation = tabActivationGenerationRef.current + 1;
      tabActivationGenerationRef.current = generation;
      activeTabIdRef.current = session.id;

      const nextArchive = session.archiveLocation ? { ...session.archiveLocation } : null;
      const now = Date.now();
      let nextItems: BrowserItem[] = [];
      let nextHasPhysical = false;
      let nextHasArchive = false;
      let nextArchiveLoadFailed = false;
      let nextListingTimestamp: number | null = null;
      let nextArchiveCursor: string | null = null;
      let nextArchiveHasMore = false;
      let nextLoading = false;
      let loadMode: "skip" | "revalidate" | "load" = "skip";
      let forceRefresh = false;
      let catalogOverrideError: string | null = null;
      let catalogOverrideRetry: (() => void) | undefined;

      const catalogState =
        !session.searchSessionId && session.connectionId ? (getCatalogStateRef.current?.(session.connectionId) ?? null) : null;

      if (session.searchSessionId) {
        nextItems = [...session.items];
        loadMode = "skip";
      } else if (!session.connectionId) {
        loadMode = "skip";
      } else if (catalogState?.status === "pending") {
        nextLoading = true;
        loadMode = "skip";
      } else if (catalogState?.status === "failed") {
        nextLoading = false;
        loadMode = "skip";
        catalogOverrideError = catalogState.error;
        catalogOverrideRetry = catalogState.onRetry;
        nextArchiveLoadFailed = nextArchive !== null;
      } else if (nextArchive !== null) {
        if (session.hasArchiveListing && !session.invalidated && !session.evicted) {
          nextItems = [...session.items];
          nextHasArchive = true;
          nextArchiveCursor = session.archiveNextCursor;
          nextArchiveHasMore = session.archiveHasMore;
          loadMode = "skip";
        } else if (session.archiveLoadFailed && session.error && !session.invalidated && !session.evicted) {
          nextArchiveLoadFailed = true;
          loadMode = "skip";
        } else {
          nextLoading = true;
          loadMode = "load";
          forceRefresh = session.invalidated;
        }
      } else {
        const monitoredElsewhere = Boolean(isLocationMonitoredElsewhereRef.current?.(session.connectionId, session.currentPath));
        const needsRevalidation = session.invalidated || (session.unmonitoredWhileHidden && !monitoredElsewhere);

        if (session.hasPhysicalListing && !session.evicted && session.listingTimestamp !== null) {
          const age = now - session.listingTimestamp;
          if (!needsRevalidation && age < DIRECTORY_CACHE_TTL_MS) {
            nextItems = [...session.items];
            nextHasPhysical = true;
            nextListingTimestamp = session.listingTimestamp;
            loadMode = "skip";
          } else if (age < DIRECTORY_CACHE_STALE_MAX_AGE_MS) {
            nextItems = [...session.items];
            nextHasPhysical = true;
            nextListingTimestamp = session.listingTimestamp;
            loadMode = "revalidate";
          } else {
            nextLoading = true;
            loadMode = "load";
            forceRefresh = true;
          }
        } else {
          const cacheKey = `${session.connectionId}:${session.currentPath}`;
          const cached = directoryCache.current.get(cacheKey);
          if (!needsRevalidation && cached && now - cached.timestamp < DIRECTORY_CACHE_TTL_MS) {
            nextItems = toPhysicalItems(session.connectionId, session.currentPath, cached.items);
            nextHasPhysical = true;
            nextListingTimestamp = cached.timestamp;
            loadMode = "skip";
          } else if (session.error && !session.invalidated && !session.evicted) {
            loadMode = "skip";
          } else {
            nextLoading = true;
            loadMode = "load";
            forceRefresh = session.invalidated;
          }
        }
      }

      const previousConnectionId = connectionIdRef.current;
      connectionIdRef.current = session.connectionId;
      currentPathRef.current = session.currentPath;
      archiveLocationRef.current = nextArchive;
      hasPhysicalListingRef.current = nextHasPhysical;
      hasArchiveListingRef.current = nextHasArchive;
      archiveLoadFailedRef.current = nextArchiveLoadFailed;
      listingTimestampRef.current = nextListingTimestamp;
      archiveNextCursorRef.current = nextArchiveCursor;
      lastKnownScrollOffsetRef.current = session.scrollOffset;
      navigationHistory.current = new Map(session.navigationHistory);
      archiveNavigationHistory.current = new Map(session.archiveNavigationHistory);
      selectionAnchorRef.current = session.selectionAnchor;

      pendingTabViewportRestoreRef.current = {
        tabId: session.id,
        generation,
        scrollOffset: session.scrollOffset,
        focusedIndex: session.focusedIndex,
        focusedItemIdentity: session.focusedItemIdentity,
        selectedFiles: new Set(session.selectedFiles),
        selectionAnchor: session.selectionAnchor,
      };
      pendingTabActivationLoadRef.current = {
        tabId: session.id,
        generation,
        mode: loadMode,
        forceRefresh,
      };
      if (options?.focusList !== false) {
        pendingListFocusRequestRef.current = { tabId: session.id, generation };
      }

      failedNoticeTarget.current = session.failedTarget ? { ...session.failedTarget } : null;
      pendingNoticeTarget.current = session.failedTarget ? { ...session.failedTarget } : null;
      setErrorSeverity(catalogOverrideError !== null ? "error" : session.errorSeverity);
      failedNavigationRetryRef.current =
        catalogOverrideError !== null
          ? catalogOverrideRetry
          : nextArchiveLoadFailed && nextArchive
            ? () => {
                void loadArchiveFilesRef.current?.(nextArchive, false);
              }
            : undefined;
      setOperationError(
        catalogOverrideError !== null
          ? catalogOverrideError
          : loadMode === "load" || catalogState?.status === "pending"
            ? null
            : session.error
      );
      setArchiveLoadFailed(nextArchiveLoadFailed);
      setCompanionPairingError(
        catalogOverrideError !== null || loadMode === "load" || catalogState?.status === "pending"
          ? null
          : session.companionPairingError
            ? { ...session.companionPairingError }
            : null
      );
      directoryMonitorErrorSummary.current = session.directoryMonitorErrorSummary;
      setDirectoryMonitorError(nextArchive === null ? session.directoryMonitorError : null);
      setMonitoredLocation(
        !session.searchSessionId && (nextArchive !== null || nextHasPhysical) && session.connectionId
          ? { connectionId: session.connectionId, path: session.currentPath }
          : null
      );

      rawItemsRef.current = nextItems;
      loadingRef.current = nextLoading;
      archiveHasMoreRef.current = nextArchiveHasMore;
      selectedFilesRef.current = new Set(session.selectedFiles);
      sortByRef.current = session.sortBy;
      sortDirectionRef.current = session.sortDirection;

      setSelectedTabId(session.id);
      setTabRevealToken((token) => token + 1);
      setConnectionId(session.connectionId);
      setCurrentPath(session.currentPath);
      setArchiveLocation(nextArchive);
      setArchiveHasMore(nextArchiveHasMore);
      setSortBy(session.sortBy);
      setSortDirection(session.sortDirection);
      setSelectedFiles(new Set(session.selectedFiles));
      replaceFocus(session.focusedIndex, "skip");
      setItems(nextItems);
      setLoading(nextLoading);
      setTabs(summarizeTabs());

      if (session.connectionId && session.connectionId !== previousConnectionId) {
        writeSelectedConnectionIdPreference(session.connectionId);
      }

      if (options?.notifyRoute !== false) {
        onTabSessionChangeRef.current?.({
          selectedTabId: session.id,
          connectionId: session.connectionId,
          currentPath: session.currentPath,
          archiveLocation: nextArchive,
          selectionChanged: options?.selectionChanged ?? true,
        });
      }
    },
    [clearIncrementalSearch, replaceFocus, resetListingFocus, setDirectoryMonitorError, setOperationError, summarizeTabs]
  );

  const createTab = useCallback(
    (options?: { focusList?: boolean; notifyRoute?: boolean }): string | null => {
      if (!connectionIdRef.current) {
        return null;
      }

      const outgoingArchive = archiveLocationRef.current ? { ...archiveLocationRef.current } : null;
      captureActiveTabSessionIntoCollection({
        connectionId: connectionIdRef.current,
        currentPath: currentPathRef.current,
        archiveLocation: outgoingArchive,
      });

      const activeSession = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
      const now = Date.now();
      const canSeedPhysical =
        outgoingArchive === null &&
        hasPhysicalListingRef.current &&
        !activeSession?.invalidated &&
        listingTimestampRef.current !== null &&
        now - listingTimestampRef.current < DIRECTORY_CACHE_TTL_MS;
      const canSeedArchive =
        !activeSession?.searchSessionId &&
        outgoingArchive !== null &&
        hasArchiveListingRef.current &&
        !loadingRef.current &&
        !activeSession?.invalidated;

      const { collection, createdTab } = createTabAfterSelected(tabCollectionRef.current, {
        seedListing:
          canSeedPhysical || canSeedArchive
            ? {
                items: [...rawItemsRef.current],
                hasPhysicalListing: canSeedPhysical,
                hasArchiveListing: canSeedArchive,
                listingTimestamp: canSeedPhysical ? listingTimestampRef.current : null,
                archiveNextCursor: canSeedArchive ? archiveNextCursorRef.current : null,
                archiveHasMore: canSeedArchive ? archiveHasMoreRef.current : false,
              }
            : undefined,
        maxInactiveRetained: maxInactiveRetainedTabListings,
      });

      tabCollectionRef.current = collection;
      applyActivatedTabSession(createdTab, {
        focusList: options?.focusList ?? true,
        notifyRoute: options?.notifyRoute ?? true,
        selectionChanged: true,
      });
      return createdTab.id;
    },
    [applyActivatedTabSession, captureActiveTabSessionIntoCollection, maxInactiveRetainedTabListings]
  );

  const startFilesystemSearch = useCallback(
    (query: string, options: Pick<FilesystemSearchRequest, "case_sensitive" | "folder_depth" | "item_type" | "search_archives">) => {
      const searches = searchSessionsRef.current;
      const connection = connectionIdRef.current;
      if (!searches || !connection) return;
      const activeTab = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
      const prior = activeTab?.searchSessionId ? searches.get(activeTab.searchSessionId) : undefined;
      const archive = archiveLocationRef.current;
      const request: FilesystemSearchRequest = {
        version: 1,
        source: { kind: isLocalDrive(connection) ? "local" : "smb", id: connection },
        root:
          prior?.request.root ??
          (archive
            ? { kind: "archive", path: archive.archivePath, member_path: archive.virtualPath }
            : { kind: "directory", path: currentPathRef.current }),
        query,
        ...options,
      };
      const searchId = searches.start(request);
      captureActiveTabSessionIntoCollection();
      const { collection, createdTab } = createTabAfterSelected(tabCollectionRef.current, {
        maxInactiveRetained: maxInactiveRetainedTabListings,
      });
      createdTab.searchSessionId = searchId;
      searchTabCounterRef.current += 1;
      createdTab.searchTitle = translate("fileBrowser.search.live.title", { number: searchTabCounterRef.current });
      collection.sessions.set(createdTab.id, createdTab);
      tabCollectionRef.current = collection;
      applyActivatedTabSession(createdTab, { focusList: true, notifyRoute: false });
    },
    [applyActivatedTabSession, captureActiveTabSessionIntoCollection, maxInactiveRetainedTabListings]
  );

  const openLocationTab = useCallback(
    (
      targetConnectionId: string,
      targetPath: string,
      targetArchive: ArchiveLocation | null,
      options?: { focusedItemPath?: string; fromRoute?: boolean }
    ) => {
      captureActiveTabSessionIntoCollection();
      const { collection, createdTab } = createTabAfterSelected(tabCollectionRef.current, {
        maxInactiveRetained: maxInactiveRetainedTabListings,
      });
      createdTab.connectionId = targetConnectionId;
      createdTab.currentPath = targetPath;
      createdTab.archiveLocation = targetArchive;
      createdTab.focusedItemIdentity = options?.focusedItemPath ?? null;
      collection.sessions.set(createdTab.id, createdTab);
      tabCollectionRef.current = collection;
      applyActivatedTabSession(createdTab, { focusList: !options?.fromRoute, notifyRoute: !options?.fromRoute });
      if (options?.focusedItemPath && pendingTabViewportRestoreRef.current) pendingTabViewportRestoreRef.current.revealFocus = true;
    },
    [applyActivatedTabSession, captureActiveTabSessionIntoCollection, maxInactiveRetainedTabListings]
  );

  openSearchFolderRef.current = (item) => {
    const handle = item.handle;
    const targetConnectionId = handle.location.connectionId;
    if (handle.kind === "virtual") {
      openLocationTab(targetConnectionId, getBrowseParentPath(handle.location.source.path), {
        providerId: handle.location.providerId,
        archivePath: handle.location.source.path,
        virtualPath: handle.path,
      });
    } else if (item.entry.type === FileType.DIRECTORY) {
      openLocationTab(targetConnectionId, handle.path, null);
    } else {
      openLocationTab(targetConnectionId, getBrowseParentPath(handle.path), {
        providerId: "zip",
        archivePath: handle.path,
        virtualPath: "",
      });
    }
  };

  openItemParentRef.current = ({ handle }) => {
    const { connectionId: targetConnectionId } = handle.location;
    const parent = getBrowseParentPath(handle.path);
    if (handle.kind === "physical") {
      openLocationTab(targetConnectionId, parent, null, { focusedItemPath: handle.path });
      return;
    }
    const { providerId, source } = handle.location;
    openLocationTab(
      targetConnectionId,
      getBrowseParentPath(source.path),
      { providerId, archivePath: source.path, virtualPath: parent },
      { focusedItemPath: handle.path }
    );
  };

  openFolderTabRef.current = (targetConnectionId, targetPath) => {
    openLocationTab(targetConnectionId, targetPath, null);
    // Tab activation clears pending visits; set it again so the deferred load records the quick-navigation visit.
    pendingRecentDirectoryVisitRef.current = targetPath ? { connectionId: targetConnectionId, path: targetPath } : null;
  };

  const selectTab = useCallback(
    (tabId: string, options?: { focusList?: boolean; notifyRoute?: boolean }): boolean => {
      const targetSession = tabCollectionRef.current.sessions.get(tabId);
      if (!targetSession) {
        return false;
      }

      if (tabId === activeTabIdRef.current) {
        setTabRevealToken((token) => token + 1);
        if (options?.focusList !== false) {
          requestListFocus();
        }
        if (options?.notifyRoute) {
          onTabSessionChangeRef.current?.({
            selectedTabId: tabId,
            connectionId: connectionIdRef.current,
            currentPath: currentPathRef.current,
            archiveLocation: archiveLocationRef.current ? { ...archiveLocationRef.current } : null,
            selectionChanged: false,
          });
        }
        return true;
      }

      captureActiveTabSessionIntoCollection(targetSession);
      const { collection } = selectTabInCollection(tabCollectionRef.current, tabId, maxInactiveRetainedTabListings);
      tabCollectionRef.current = collection;
      const nextSession = collection.sessions.get(tabId)!;
      applyActivatedTabSession(nextSession, {
        focusList: options?.focusList ?? true,
        notifyRoute: options?.notifyRoute ?? true,
        selectionChanged: true,
      });
      return true;
    },
    [applyActivatedTabSession, captureActiveTabSessionIntoCollection, maxInactiveRetainedTabListings, requestListFocus]
  );

  const selectAdjacentTab = useCallback(
    (direction: "previous" | "next", options?: { focusList?: boolean }): string => {
      const targetTabId = getAdjacentTabId(tabCollectionRef.current.orderedIds, activeTabIdRef.current, direction);
      selectTab(targetTabId, { focusList: options?.focusList ?? true, notifyRoute: targetTabId !== activeTabIdRef.current });
      return targetTabId;
    },
    [selectTab]
  );

  const closeTabs = useCallback<UseFileBrowserPaneReturn["closeTabs"]>(
    (tabIds, options) => {
      const current = tabCollectionRef.current;
      const closingIds = resolveClosingTabIds(current, tabIds);
      if (closingIds.has(activeTabIdRef.current)) {
        captureActiveTabSessionIntoCollection(current.sessions.get(getSelectedTabIdAfterClose(current, closingIds)));
      }

      const result = closeTabsInCollection(tabCollectionRef.current, closingIds);
      if (!result.closed) {
        return { closed: false };
      }
      for (const searchSessionId of result.closedSearchSessionIds) searchSessionsRef.current?.close(searchSessionId);
      for (const tabId of result.closedTabIds) routeResolutionsRef.current.delete(tabId);

      tabCollectionRef.current = evictOverflowTabListings(result.collection, maxInactiveRetainedTabListings);
      if (result.selectionChanged) {
        const replacementSession = tabCollectionRef.current.sessions.get(tabCollectionRef.current.selectedTabId)!;
        applyActivatedTabSession(replacementSession, {
          focusList: options?.focusList ?? true,
          notifyRoute: options?.notifyRoute ?? true,
          selectionChanged: true,
        });
      } else {
        setTabs(summarizeTabs());
        setListFocusToken((token) => token + 1);
      }

      const { entries, totalClosedCount, closedSearchCount, selectionChanged } = result;
      return { closed: true, entries, totalClosedCount, closedSearchCount, selectionChanged };
    },
    [applyActivatedTabSession, captureActiveTabSessionIntoCollection, maxInactiveRetainedTabListings, summarizeTabs]
  );

  const closeTab = useCallback<UseFileBrowserPaneReturn["closeTab"]>((tabId, options) => closeTabs([tabId], options), [closeTabs]);

  const closeSearchTabs = useCallback<UseFileBrowserPaneReturn["closeSearchTabs"]>(
    (matches, options) => {
      const searchTabIds = [...tabCollectionRef.current.sessions.values()]
        .filter((tab) => {
          if (!tab.searchSessionId) return false;
          return matches(searchSessionsRef.current?.get(tab.searchSessionId)?.request.source.id ?? tab.connectionId);
        })
        .map((tab) => tab.id);
      closeTabs(searchTabIds, { focusList: false, notifyRoute: options?.notifyRoute });
    },
    [closeTabs]
  );

  useEffect(() => {
    const clearSearches = () => {
      setSearchNotifications([]);
      setSearchAnnouncement("");
      closeSearchTabs(() => true);
    };
    const unsubscribeIdentity = authSession.subscribeToIdentity(clearSearches);
    const unsubscribeClear = authSession.subscribeToClear(clearSearches);
    return () => {
      unsubscribeIdentity();
      unsubscribeClear();
    };
  }, [closeSearchTabs]);

  const evictConnectionListings = useCallback(
    (scope: ConnectionScope) => {
      for (const key of directoryCache.current.keys()) {
        if (matchesDirectoryCacheKey(key, scope)) {
          directoryCache.current.delete(key);
        }
      }

      if (pendingNavigationTargetRef.current && matchesConnectionScope(pendingNavigationTargetRef.current.connectionId, scope)) {
        pendingNavigationTargetRef.current = null;
        navigationAbortRef.current?.abort();
        navigationAbortRef.current = null;
        setNavigationPending(false);
      }
      for (const [tabId, resolution] of routeResolutionsRef.current.entries()) {
        if (matchesConnectionScope(resolution.connectionId, scope)) {
          if (resolution.activeResolutionId !== null) {
            routeLocationResolutionIdRef.current += 1;
          }
          routeResolutionsRef.current.set(tabId, { ...resolution, activeResolutionId: null });
        }
      }
      if (pendingLocationRef.current && matchesConnectionScope(pendingLocationRef.current.connectionId, scope)) {
        pendingLocationRef.current = null;
      }
      if (pendingLocationReloadRef.current && matchesConnectionScope(pendingLocationReloadRef.current.connectionId, scope)) {
        pendingLocationReloadRef.current = null;
      }

      const activeId = activeTabIdRef.current;
      const sessions = tabCollectionRef.current.sessions;

      for (const session of sessions.values()) {
        if (!session.searchSessionId && session.id !== activeId && matchesConnectionScope(session.connectionId, scope)) {
          sessions.set(session.id, evictTabSessionForSettingsChange(session));
        }
      }

      const activeSession = sessions.get(activeId);
      if (activeSession && !activeSession.searchSessionId && matchesConnectionScope(connectionIdRef.current, scope)) {
        sessions.set(activeId, evictTabSessionForSettingsChange(activeSession));
        realtimeRefreshPendingRef.current = false;
        if (realtimeRefreshTimerRef.current !== null) {
          clearTimeout(realtimeRefreshTimerRef.current);
          realtimeRefreshTimerRef.current = null;
        }
        lastRealtimeRefreshRef.current = null;
        if (!pendingNavigationTargetRef.current || matchesConnectionScope(pendingNavigationTargetRef.current.connectionId, scope)) {
          navigationAbortRef.current?.abort();
          navigationAbortRef.current = null;
        }
        directoryLoadAbortRef.current?.abort();
        directoryLoadAbortRef.current = null;
        linkTargetLoadAbortRef.current?.abort();
        linkTargetLoadAbortRef.current = null;
        latestLoadRequestIdRef.current += 1;
        latestLinkTargetLoadRequestIdRef.current += 1;
        latestLocalActivationRequestIdRef.current += 1;
        latestVirtualActivationIdRef.current += 1;
        setNavigationPending(false);

        hasPhysicalListingRef.current = false;
        hasArchiveListingRef.current = false;
        listingTimestampRef.current = null;
        archiveNextCursorRef.current = null;
        archiveHasMoreRef.current = false;
        archiveLoadingMoreRef.current = false;
        archiveLoadFailedRef.current = false;
        setArchiveHasMore(false);
        setArchiveLoadingMore(false);
        setArchiveLoadFailed(false);

        rawItemsRef.current = [];
        setItems([]);
        setMonitoredLocation(null);
        directoryMonitorErrorSummary.current = undefined;
        setDirectoryMonitorError(null);

        selectedFilesRef.current = new Set();
        setSelectedFiles(new Set());
        selectionAnchorRef.current = null;
        pendingSelectedFilesRestoreRef.current = null;
        pendingTabViewportRestoreRef.current = null;
        pendingTabActivationLoadRef.current = null;
        pendingArchiveRestoreRef.current = null;
        pendingRecentDirectoryVisitRef.current = null;
        pendingRecentDirectoryRecordRef.current = null;
        setPhysicalLoadCommit(null);
        resetListingFocus();

        setCompanionPairingError(null);
        setError(null);
        loadingRef.current = true;
        setLoading(true);
      }

      closeSearchTabs((connectionId) => matchesConnectionScope(connectionId, scope));
    },
    [closeSearchTabs, resetListingFocus, setDirectoryMonitorError, setError]
  );

  const applyCatalogFailure = useCallback(
    (scope: ConnectionScope, message: string, onRetry: () => void): boolean => {
      const activeSession = tabCollectionRef.current.sessions.get(activeTabIdRef.current);
      if (!activeSession || activeSession.searchSessionId || !matchesConnectionScope(connectionIdRef.current, scope)) {
        return false;
      }

      directoryLoadAbortRef.current?.abort();
      directoryLoadAbortRef.current = null;
      navigationAbortRef.current?.abort();
      navigationAbortRef.current = null;
      linkTargetLoadAbortRef.current?.abort();
      linkTargetLoadAbortRef.current = null;
      latestLoadRequestIdRef.current += 1;
      latestLinkTargetLoadRequestIdRef.current += 1;
      setNavigationPending(false);

      listingTimestampRef.current = null;
      archiveNextCursorRef.current = null;
      archiveHasMoreRef.current = false;
      archiveLoadingMoreRef.current = false;
      setArchiveHasMore(false);
      setArchiveLoadingMore(false);

      selectedFilesRef.current = new Set();
      setSelectedFiles(new Set());
      selectionAnchorRef.current = null;

      const isArchive = archiveLocationRef.current !== null;
      tabCollectionRef.current.sessions.set(activeTabIdRef.current, {
        ...evictTabSessionForSettingsChange(activeSession),
        archiveLoadFailed: isArchive,
      });

      applyCatalogWaitOrFailure(
        connectionIdRef.current,
        currentPathRef.current,
        { status: "failed", error: message, onRetry },
        { isArchive }
      );
      return true;
    },
    [applyCatalogWaitOrFailure]
  );

  const restoreClosedTabs = useCallback<UseFileBrowserPaneReturn["restoreClosedTabs"]>(
    (entries, { selectRestored, focusList = true, notifyRoute = true }) => {
      if (selectRestored) captureActiveTabSessionIntoCollection(entries[0]?.session);
      const { collection, restoredTabs } = restoreClosedTabsInCollection(tabCollectionRef.current, entries, {
        selectRestored,
        maxInactiveRetained: maxInactiveRetainedTabListings,
      });
      tabCollectionRef.current = collection;
      const selectedTab = selectRestored ? restoredTabs[0] : undefined;
      if (selectedTab) {
        applyActivatedTabSession(selectedTab, { focusList, notifyRoute, selectionChanged: true });
      } else {
        setTabs(summarizeTabs());
        if (focusList) requestListFocus();
      }
      return restoredTabs.map((tab) => tab.id);
    },
    [applyActivatedTabSession, captureActiveTabSessionIntoCollection, maxInactiveRetainedTabListings, requestListFocus, summarizeTabs]
  );

  const hydrateTabs = useCallback(
    (collection: PaneTabCollection, options?: { focusList?: boolean }) => {
      const bounded = evictOverflowTabListings(collection, maxInactiveRetainedTabListings);
      tabCollectionRef.current = bounded;
      const selectedSession = bounded.sessions.get(bounded.selectedTabId);
      if (!selectedSession) {
        return;
      }
      applyActivatedTabSession(selectedSession, {
        focusList: options?.focusList ?? false,
        notifyRoute: false,
        selectionChanged: true,
      });
    },
    [applyActivatedTabSession, maxInactiveRetainedTabListings]
  );

  const startRouteResolution = useCallback(
    (nextConnectionId: string, normalizedPath: string, originatingTabId: string, preserveViewer = false) => {
      const resolutionId = routeLocationResolutionIdRef.current + 1;
      routeLocationResolutionIdRef.current = resolutionId;
      latestLocalActivationRequestIdRef.current += 1;
      routeResolutionsRef.current.set(originatingTabId, {
        connectionId: nextConnectionId,
        normalizedPath,
        activeResolutionId: resolutionId,
      });

      void resolveRouteLocation(nextConnectionId, normalizedPath)
        .then((resolvedLocation) => {
          const currentEntry = routeResolutionsRef.current.get(originatingTabId);
          if (resolutionId !== routeLocationResolutionIdRef.current || activeTabIdRef.current !== originatingTabId) {
            if (currentEntry?.activeResolutionId === resolutionId) {
              routeResolutionsRef.current.set(originatingTabId, { ...currentEntry, activeResolutionId: null });
            }
            return;
          }

          routeResolutionsRef.current.delete(originatingTabId);
          const alreadyAtPhysicalTarget =
            resolvedLocation.archiveLocation === null &&
            archiveLocationRef.current === null &&
            connectionIdRef.current === nextConnectionId &&
            currentPathRef.current === resolvedLocation.physicalPath;
          applyResolvedLocation(nextConnectionId, resolvedLocation.physicalPath, resolvedLocation.archiveLocation, preserveViewer);
          if (alreadyAtPhysicalTarget && !hasPhysicalListingRef.current) {
            void loadPhysicalDirectoryRef.current?.(resolvedLocation.physicalPath, true, false);
          }
          if (resolvedLocation.canonicalPath !== normalizedPath) {
            onResolveRouteLocationRef.current?.(resolvedLocation.physicalPath, resolvedLocation.archiveLocation);
          }
        })
        .catch((error: unknown) => {
          const currentEntry = routeResolutionsRef.current.get(originatingTabId);
          if (currentEntry?.activeResolutionId === resolutionId) {
            routeResolutionsRef.current.set(originatingTabId, { ...currentEntry, activeResolutionId: null });
          }
          if (
            resolutionId !== routeLocationResolutionIdRef.current ||
            activeTabIdRef.current !== originatingTabId ||
            isLocalAbortError(error)
          ) {
            return;
          }

          logger.error("Error resolving browser route", { error, connectionId: nextConnectionId, path: normalizedPath }, "browser");
          routeResolutionsRef.current.set(originatingTabId, {
            connectionId: nextConnectionId,
            normalizedPath,
            activeResolutionId: null,
          });
          loadingRef.current = false;
          setLoading(false);
          identifyFailedTarget(nextConnectionId, normalizedPath);
          failedNavigationRetryRef.current = () => {
            loadingRef.current = true;
            setLoading(true);
            setError(null);
            startRouteResolutionRef.current?.(nextConnectionId, normalizedPath, originatingTabId);
          };
          setErrorSeverity("error");
          setError(DIRECTORY_LOAD_GENERIC_ERROR);
        });
    },
    [applyResolvedLocation, identifyFailedTarget, resolveRouteLocation, setError]
  );
  startRouteResolutionRef.current = startRouteResolution;

  const applyLocation = useCallback(
    (
      nextConnectionId: string,
      nextPath: string,
      routeSyncToken?: number,
      options?: { targetTabId?: string | null; preserveViewer?: boolean }
    ) => {
      if (routeSyncToken !== undefined) {
        if (routeSyncToken < lastAppliedRouteSyncTokenRef.current) {
          return;
        }

        lastAppliedRouteSyncTokenRef.current = routeSyncToken;
      }

      const preserveViewer = options?.preserveViewer ?? false;
      const normalizedPath = normalizeLocalDrivePath(nextConnectionId, nextPath);
      const { sessions, mruIds } = tabCollectionRef.current;
      const recordedTabId = options?.targetTabId;
      let targetTabId = recordedTabId && sessions.has(recordedTabId) && !hasOpenSearchTab(recordedTabId) ? recordedTabId : undefined;
      if (!targetTabId && isSearchSelected()) {
        // A folder route never applies to a search tab, and it must not move an unrelated folder tab.
        const folderTabIds = mruIds.filter((id) => !hasOpenSearchTab(id)).reverse();
        targetTabId = nextConnectionId
          ? folderTabIds.find((id) => {
              const tab = sessions.get(id);
              return tab?.connectionId === nextConnectionId && getPaneTabDisplayPath(tab) === normalizedPath;
            })
          : folderTabIds[0];
        if (!targetTabId) openLocationTab(nextConnectionId, normalizedPath, null, { fromRoute: true });
      }
      if (targetTabId && targetTabId !== activeTabIdRef.current) {
        captureActiveTabSessionIntoCollection(sessions.get(targetTabId));
        const { collection } = selectTabInCollection(tabCollectionRef.current, targetTabId, maxInactiveRetainedTabListings);
        tabCollectionRef.current = collection;
        applyActivatedTabSession(collection.sessions.get(targetTabId)!, {
          focusList: false,
          notifyRoute: false,
          selectionChanged: true,
        });
      }

      const originatingTabId = activeTabIdRef.current;
      const isSameResolvedArchive =
        archiveLocationRef.current !== null &&
        connectionIdRef.current === nextConnectionId &&
        joinRoutePath(archiveLocationRef.current.archivePath, archiveLocationRef.current.virtualPath) === normalizedPath;
      if (isSameResolvedArchive) {
        navigationAbortRef.current?.abort();
        navigationAbortRef.current = null;
        if (routeResolutionsRef.current.has(originatingTabId)) {
          routeLocationResolutionIdRef.current += 1;
          routeResolutionsRef.current.delete(originatingTabId);
        }
        return;
      }

      const existingResolution = routeResolutionsRef.current.get(originatingTabId);
      if (
        existingResolution &&
        existingResolution.connectionId === nextConnectionId &&
        existingResolution.normalizedPath === normalizedPath &&
        existingResolution.activeResolutionId !== null
      ) {
        return;
      }

      navigationAbortRef.current?.abort();
      navigationAbortRef.current = null;
      routeLocationResolutionIdRef.current += 1;
      routeResolutionsRef.current.delete(originatingTabId);

      const targetCatalogState = nextConnectionId ? getCatalogStateRef.current?.(nextConnectionId) : undefined;
      const hasArchiveCandidate = normalizedPath
        .split("/")
        .filter(Boolean)
        .some((_, index, segments) => providerRegistry.getVirtualProviderIdForFilename(segments.slice(0, index + 1).join("/")) !== null);

      if (targetCatalogState && targetCatalogState.status !== "ready") {
        applyResolvedLocation(nextConnectionId, normalizedPath, null, preserveViewer);
        if (hasArchiveCandidate) {
          // Defer archive vs directory resolution until the catalog is ready instead of assuming a .zip segment is an archive.
          routeResolutionsRef.current.set(originatingTabId, {
            connectionId: nextConnectionId,
            normalizedPath,
            activeResolutionId: null,
          });
        }
        applyCatalogWaitOrFailure(nextConnectionId, normalizedPath, targetCatalogState);
        return;
      }

      if (!hasArchiveCandidate) {
        if (
          nextConnectionId &&
          hasPhysicalListingRef.current &&
          (connectionIdRef.current !== nextConnectionId || currentPathRef.current !== normalizedPath)
        ) {
          requestPhysicalNavigationRef.current(nextConnectionId, normalizedPath, () => {
            applyResolvedLocation(nextConnectionId, normalizedPath, null, preserveViewer);
          });
          return;
        }
        applyResolvedLocation(nextConnectionId, normalizedPath, null, preserveViewer);
        return;
      }

      startRouteResolution(nextConnectionId, normalizedPath, originatingTabId, preserveViewer);
    },
    [
      applyActivatedTabSession,
      applyCatalogWaitOrFailure,
      applyResolvedLocation,
      captureActiveTabSessionIntoCollection,
      hasOpenSearchTab,
      isSearchSelected,
      maxInactiveRetainedTabListings,
      openLocationTab,
      providerRegistry,
      startRouteResolution,
    ]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Incremental Search (keydown handler)
  // ──────────────────────────────────────────────────────────────────────────

  useEffect(() => {
    const handleKeyDown = (e?: KeyboardEvent) => {
      if (!e) return;

      if (disabled || viewInfo) return;
      if (e.defaultPrevented) return;

      const target = e.target as HTMLElement;
      const isInInput = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;

      if (isInInput) {
        const input = target as HTMLInputElement;

        // Quick-bar inputs own their keyboard interaction. File-list handlers
        // must not react while focus remains inside the quick bar.
        if (input.dataset["quickBarInput"] === "true") {
          return;
        }

        const allowedKeysInInput = ["?", "Escape"];
        if (allowedKeysInInput.includes(e.key)) return;
        return;
      }

      if (viewInfo) return;

      // Incremental search — only when file list has focus
      if (!listContainerEl) return;
      const activeElement = document.activeElement;
      if (activeElement !== listContainerEl && !listContainerEl.contains(activeElement)) return;

      const currentFiles = filesRef.current;
      const fileCount = currentFiles.length;

      const shortcutKeys = ["?", "Escape"];
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== " " && !shortcutKeys.includes(e.key) && fileCount > 0) {
        e.preventDefault();

        if (searchTimeoutRef.current) {
          clearTimeout(searchTimeoutRef.current);
        }

        searchBufferRef.current += e.key.toLowerCase();

        const index = currentFiles.findIndex((f: FileEntry) => f.name.toLowerCase().startsWith(searchBufferRef.current));
        if (index !== -1) {
          focusUserRow(index);
        }

        searchTimeoutRef.current = window.setTimeout(() => {
          searchBufferRef.current = "";
          searchTimeoutRef.current = null;
        }, INCREMENTAL_SEARCH_RESET_DELAY_MS);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [disabled, viewInfo, focusUserRow, listContainerEl]);

  useEffect(() => {
    if (!listContainerEl) return;

    // Capture before a focused file-list control can consume Escape.
    const handleFileListKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearIncrementalSearch();
      }
    };

    listContainerEl.addEventListener("keydown", handleFileListKeyDownCapture, { capture: true });
    return () => {
      listContainerEl.removeEventListener("keydown", handleFileListKeyDownCapture, { capture: true });
    };
  }, [clearIncrementalSearch, listContainerEl]);

  /** Reads the live location and sorting of the active tab, also before React renders a change. */
  const getTabSummaries = () =>
    summarizeTabs().map((tab) =>
      tab.id === activeTabIdRef.current
        ? {
            ...tab,
            connectionId: connectionIdRef.current,
            currentPath: currentPathRef.current,
            archiveLocation: archiveLocationRef.current,
            sortBy: sortByRef.current,
            sortDirection: sortDirectionRef.current,
          }
        : tab
    );

  // ──────────────────────────────────────────────────────────────────────────
  // Return
  // ──────────────────────────────────────────────────────────────────────────

  return {
    // Pane tabs
    tabs,
    getTabSummaries,
    getBulkCloseTabIds: (scope) =>
      scope === "duplicates"
        ? getDuplicateTabIdsToClose(getTabSummaries(), activeTabIdRef.current)
        : getOtherTabIdsToClose(tabCollectionRef.current, activeTabIdRef.current),
    selectedTabId,
    isSearchTab: Boolean(activeSearchId),
    isSearchSelected,
    hasOpenSearchTab,
    removeSearchResults,
    renameSearchResult,
    openContainingFolder,
    stackSearchResults,
    searchSession: activeSearch,
    startFilesystemSearch,
    selectedTabIdRef: activeTabIdRef,
    tabRevealToken,
    createTab,
    selectTab,
    selectAdjacentTab,
    closeTab,
    closeTabs,
    restoreClosedTabs,
    hydrateTabs,
    requestListFocus,

    // Core state
    connectionId,
    setConnectionId,
    currentPath,
    setCurrentPath,
    currentLocation: currentContentLocation,
    archiveLocation,
    contentCapabilities,
    archiveHasMore,
    archiveLoadingMore,
    files,
    loading,
    navigationPending,
    error,
    errorOccurrence,
    notification,
    searchNotifications,
    searchAnnouncement,
    dismissNotification: () => {
      setNotification(null);
      if (hasPhysicalListingRef.current) setError(null);
    },
    monitoredLocation,
    directoryUnavailable: !hasPhysicalListingRef.current && archiveLocation === null,
    listingFailed: archiveLocation !== null && archiveLoadFailed,
    setError,
    companionPairingError: error !== null && error === companionPairingError?.message ? companionPairingError.kind : null,

    // UI preferences
    sortBy,
    setSortBy,
    sortDirection,
    setSortDirection,
    viewMode,
    setViewMode,
    focusedIndex,

    // Selection (multi-select)
    selectedFiles,
    handleToggleSelection,
    handleSelectDown,
    handleSelectUp,
    handleSelectToBoundary,
    handleSelectAll,
    handleClearSelection,
    removeSelectedPaths,
    selectItem,
    toggleItemSelection,
    selectItemFromIcon,
    getItemsByPaths,
    getEffectiveSelection,

    // Computed
    sortedFiles,
    imageFiles,
    directorySearchProvider,

    // Viewer
    viewInfo,
    setViewInfo,
    browserViewerPickerState,

    // Dialog state
    deleteDialogOpen,
    deleteTargets,
    isDeleting,
    deleteError,
    renameDialogOpen,
    renameTarget,
    isRenaming,
    renameError,
    createDialogOpen,
    createItemType,
    isCreating,
    createError,
    openInAppLoading,

    // Refs
    parentRef,
    searchInputRef,
    listContainerRef,
    listContainerEl,
    filesRef,
    connectionIdRef,
    currentPathRef,
    archiveLocationRef,

    // Virtualizer
    rowVirtualizer,

    // Navigation
    handleFileClick,
    handleConnectionChange,
    handleNavigateDown,
    handleArrowUp,
    handleHome,
    handleEnd,
    handlePageDown,
    handlePageUp,
    handleOpenFile,
    runNoteCommand,
    handleOpenFileForFile,
    handleOpenFileAtPath,
    openArchive,
    navigateArchiveToPath,
    loadMoreArchive,
    closeArchive,
    navigateToPath,
    handleNavigateUpDirectory,
    handleNavigateUp,
    handleClose,
    handleFocusSearch,
    handleRefresh,
    handleRetry,
    reloadCurrentLocation,

    // Viewer
    presentViewer,
    resolveViewerSource,
    handleViewIndexChange,
    pruneViewerImages,
    handleViewClose,
    closeBrowserViewerPicker,
    confirmBrowserViewerPicker,

    // CRUD dialogs
    handleDeleteRequest,
    handleDeleteItems: openDeleteDialog,
    handleDeleteConfirm,
    closeDeleteDialog,
    handleDeleteForFile,
    handleRenameRequest,
    handleRenameConfirm,
    handleRenameForFile,
    closeRenameDialog,
    handleNewDirectoryRequest,
    handleNewFileRequest,
    handleCreateConfirm,
    closeCreateDialog,

    // Companion
    handleOpenInApp,
    handleOpenInAppForFile,

    // WebSocket
    handleDirectoryChanged,
    directoryMonitorError,
    directoryMonitorErrorSummary: directoryMonitorError ? directoryMonitorErrorSummary.current : undefined,
    directoryMonitorErrorOccurrence,
    handleDirectorySubscribed: (change) => {
      if (change.connectionId !== connectionIdRef.current || change.path !== currentPathRef.current || archiveLocationRef.current) return;
      setDirectoryMonitorError(null);
    },
    handleDirectorySubscriptionError: (change, code) => {
      if (change.connectionId !== connectionIdRef.current || change.path !== currentPathRef.current || archiveLocationRef.current) return;
      failedNavigationRetryRef.current = () => {
        void reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
      };
      const failure = { response: { data: { code } } };
      const pairingKind =
        classifyFileFailure(failure, change.path).kind === "pairing" ? getLocalDrivePairingErrorKind(change.connectionId, failure) : null;
      if (pairingKind) {
        const message = translate(
          pairingKind === "signature"
            ? "fileBrowser.chrome.alerts.localDrivePairingRejected"
            : "fileBrowser.chrome.alerts.localDrivePairingRequired",
          { connection: getConnectionById(connections, change.connectionId)?.name ?? change.connectionId }
        );
        setCompanionPairingError({ kind: pairingKind, message });
        identifyFailedTarget(change.connectionId, change.path);
        setError(message);
        setDirectoryMonitorError(null);
      } else {
        directoryMonitorErrorSummary.current = getDirectoryToastSummary(failure);
        setDirectoryMonitorError(
          code === "directory_timeout"
            ? translate("fileBrowser.chrome.alerts.directoryMonitoringTimeout")
            : getDirectoryErrorMessage(failure, change.path)
        );
      }
    },

    // Cache
    clearCaches,
    invalidateConnectionCache,
    evictConnectionListings,
    closeSearchTabs,
    applyCatalogFailure,
    seedDirectorySnapshot,
    applyLocation,
    captureRecoverySnapshot,
    restoreRecoverySnapshot,
  };
}
