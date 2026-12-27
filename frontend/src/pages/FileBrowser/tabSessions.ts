import { formatConnectionPath } from "../../components/FileBrowser/formatConnectionPath";
import type { FilesystemSearchRequest } from "../../services/filesystemSearchContract";
import type { CompanionPairingErrorKind } from "../../services/localDrivePairing";
import { randomUuid } from "../../utils/randomUuid";
import type { BrowserItem } from "./contentProviders";
import type { ArchiveLocation, NavigationHistoryEntry, PaneId, SortField, ViewMode } from "./types";

/** Default cap on inactive tab sessions retaining full item listings per pane. */
export const DEFAULT_MAX_INACTIVE_RETAINED_TAB_LISTINGS = 32;
export const DEFAULT_TAB_SORT_FIELD = "name";
export const DEFAULT_TAB_SORT_DIRECTION = "asc";
export const DEFAULT_TAB_VIEW_MODE: ViewMode = "list";

export interface TabDisplayOptions {
  sortBy: SortField;
  sortDirection: "asc" | "desc";
  /** Unset until a new or older tab receives its initial view mode. */
  viewMode?: ViewMode;
}

/** Lightweight public summary of a tab in a pane's ordered collection. */
export interface PaneTabSummary extends TabDisplayOptions {
  id: string;
  connectionId: string;
  currentPath: string;
  archiveLocation: ArchiveLocation | null;
  searchTitle?: string;
  /** Request of a live search tab, for display only. The location fields above stay unchanged for browsing. */
  searchRequest?: PaneTabSearchRequest;
}

export type PaneTabSearchRequest = Pick<FilesystemSearchRequest, "query" | "source" | "root">;

/** Complete browsing state owned by an individual tab session. */
export interface TabSessionState extends TabDisplayOptions {
  id: string;
  connectionId: string;
  currentPath: string;
  archiveLocation: ArchiveLocation | null;
  items: BrowserItem[];
  hasPhysicalListing: boolean;
  hasArchiveListing: boolean;
  listingTimestamp: number | null;
  invalidated: boolean;
  unmonitoredWhileHidden: boolean;
  evicted: boolean;
  archiveLoadFailed?: boolean;
  archiveNextCursor: string | null;
  archiveHasMore: boolean;
  selectedFiles: Set<string>;
  selectionAnchor: string | null;
  focusedIndex: number;
  focusedItemIdentity: string | null;
  scrollOffset: number;
  navigationHistory: Map<string, NavigationHistoryEntry>;
  archiveNavigationHistory: Map<string, NavigationHistoryEntry>;
  error: string | null;
  errorSeverity: "warning" | "error";
  errorOccurrence: number;
  failedTarget: { connectionId: string; path: string; label: string; summary?: string } | null;
  companionPairingError: { kind: CompanionPairingErrorKind; message: string } | null;
  directoryMonitorError: string | null;
  directoryMonitorErrorSummary?: string;
  directoryMonitorErrorOccurrence: number;
  searchSessionId?: string;
  searchTitle?: string;
}

function tabDisplayOptions({ sortBy, sortDirection, viewMode }: TabDisplayOptions): TabDisplayOptions {
  return { sortBy, sortDirection, ...(viewMode === undefined ? {} : { viewMode }) };
}

/** Ordered tab collection and per-tab session map for one pane. */
export interface PaneTabCollection {
  orderedIds: string[];
  selectedTabId: string;
  sessions: Map<string, TabSessionState>;
  /** Least-recently-used to most-recently-used tab IDs. */
  mruIds: string[];
}

export interface ClosedPaneTabEntry {
  /** Position in the tab strip, without closed search tabs because Undo does not restore them. */
  insertionIndex: number;
  session: TabSessionState;
}

/** Result of one close action for one or more tabs. */
export interface ClosedPaneTabs {
  /** Closed folder tabs in ascending `insertionIndex` order. Never contains search tabs. */
  entries: readonly ClosedPaneTabEntry[];
  /** All closed tabs, including search tabs. */
  totalClosedCount: number;
  /** Closed search tabs. Undo cannot restore them. */
  closedSearchCount: number;
}

/** Workspace-level undo record for the most recent close action. */
export interface ClosedPaneTabRecord extends ClosedPaneTabs {
  paneId: PaneId;
  /** True for a single-tab close: Undo selects the restored tab. False for a bulk close: Undo keeps the active tab, pane, and layout. */
  selectRestored: boolean;
  occurrence: number;
}

function cloneHistoryMap(source: ReadonlyMap<string, NavigationHistoryEntry>): Map<string, NavigationHistoryEntry> {
  const next = new Map<string, NavigationHistoryEntry>();
  for (const [key, entry] of source.entries()) {
    next.set(key, { ...entry });
  }
  return next;
}

/** Deeply clones mutable collections inside a tab session so sessions never alias state. */
export function cloneTabSessionState(session: TabSessionState): TabSessionState {
  return {
    ...session,
    archiveLocation: session.archiveLocation ? { ...session.archiveLocation } : null,
    items: [...session.items],
    selectedFiles: new Set(session.selectedFiles),
    navigationHistory: cloneHistoryMap(session.navigationHistory),
    archiveNavigationHistory: cloneHistoryMap(session.archiveNavigationHistory),
    failedTarget: session.failedTarget ? { ...session.failedTarget } : null,
    companionPairingError: session.companionPairingError ? { ...session.companionPairingError } : null,
  };
}

/** Creates a clean tab session with independent empty selection, history, and scroll state. */
export function createEmptyTabSession(id: string = randomUuid(), overrides: Partial<TabSessionState> = {}): TabSessionState {
  return {
    id,
    connectionId: "",
    currentPath: "",
    archiveLocation: null,
    items: [],
    hasPhysicalListing: false,
    hasArchiveListing: false,
    listingTimestamp: null,
    invalidated: false,
    unmonitoredWhileHidden: false,
    evicted: false,
    archiveNextCursor: null,
    archiveHasMore: false,
    selectedFiles: new Set(),
    selectionAnchor: null,
    focusedIndex: 0,
    focusedItemIdentity: null,
    scrollOffset: 0,
    sortBy: DEFAULT_TAB_SORT_FIELD,
    sortDirection: DEFAULT_TAB_SORT_DIRECTION,
    navigationHistory: new Map(),
    archiveNavigationHistory: new Map(),
    error: null,
    errorSeverity: "error",
    errorOccurrence: 0,
    failedTarget: null,
    companionPairingError: null,
    directoryMonitorError: null,
    directoryMonitorErrorSummary: undefined,
    directoryMonitorErrorOccurrence: 0,
    ...overrides,
    ...(overrides.archiveLocation !== undefined
      ? { archiveLocation: overrides.archiveLocation ? { ...overrides.archiveLocation } : null }
      : {}),
    ...(overrides.items !== undefined ? { items: [...overrides.items] } : {}),
    ...(overrides.selectedFiles !== undefined ? { selectedFiles: new Set(overrides.selectedFiles) } : {}),
    ...(overrides.navigationHistory !== undefined ? { navigationHistory: cloneHistoryMap(overrides.navigationHistory) } : {}),
    ...(overrides.archiveNavigationHistory !== undefined
      ? { archiveNavigationHistory: cloneHistoryMap(overrides.archiveNavigationHistory) }
      : {}),
  };
}

function touchMru(mruIds: readonly string[], validIds: ReadonlySet<string>, activeId: string): string[] {
  const filtered = mruIds.filter((id) => validIds.has(id) && id !== activeId);
  for (const id of validIds) {
    if (id !== activeId && !filtered.includes(id)) {
      filtered.unshift(id);
    }
  }
  filtered.push(activeId);
  return filtered;
}

function hasRetainedListing(session: TabSessionState): boolean {
  return session.items.length > 0 || session.hasPhysicalListing || session.hasArchiveListing;
}

/**
 * Bounds retained item arrays across inactive tabs in a pane while keeping lightweight
 * location, selection, focus, scroll, and history metadata intact for reload on activation.
 */
export function evictOverflowTabListings(
  collection: PaneTabCollection,
  maxInactiveRetained: number = DEFAULT_MAX_INACTIVE_RETAINED_TAB_LISTINGS
): PaneTabCollection {
  const limit = Math.max(0, maxInactiveRetained);
  const inactiveWithListings = collection.mruIds.filter((id) => {
    if (id === collection.selectedTabId) return false;
    const session = collection.sessions.get(id);
    if (session?.searchSessionId) return false;
    return session ? hasRetainedListing(session) : false;
  });

  if (inactiveWithListings.length <= limit) {
    return collection;
  }

  const sessions = new Map(collection.sessions);
  const evictCount = inactiveWithListings.length - limit;
  for (let index = 0; index < evictCount; index += 1) {
    const victimId = inactiveWithListings[index];
    if (!victimId) continue;
    const victim = sessions.get(victimId);
    if (!victim) continue;
    sessions.set(victimId, {
      ...victim,
      items: [],
      hasPhysicalListing: false,
      hasArchiveListing: false,
      listingTimestamp: null,
      archiveNextCursor: null,
      archiveHasMore: false,
      evicted: true,
    });
  }

  return {
    ...collection,
    sessions,
  };
}

/**
 * Evicts a tab session after a connection-settings or pairing change.
 * Clears retained rows, listing flags, ZIP cursor, selection, anchor, and errors
 * while preserving safe tab metadata such as location, sort order, and view mode.
 */
export function evictTabSessionForSettingsChange(session: TabSessionState): TabSessionState {
  return {
    ...session,
    items: [],
    hasPhysicalListing: false,
    hasArchiveListing: false,
    listingTimestamp: null,
    invalidated: true,
    evicted: true,
    archiveLoadFailed: false,
    archiveNextCursor: null,
    archiveHasMore: false,
    selectedFiles: new Set(),
    selectionAnchor: null,
    error: null,
    errorSeverity: "error",
    failedTarget: null,
    companionPairingError: null,
    directoryMonitorError: null,
    directoryMonitorErrorSummary: undefined,
  };
}

/** Creates an initial single-tab collection for a pane. */
export function createInitialTabCollection(initialTabId: string = randomUuid()): PaneTabCollection {
  const session = createEmptyTabSession(initialTabId);
  return {
    orderedIds: [session.id],
    selectedTabId: session.id,
    sessions: new Map([[session.id, session]]),
    mruIds: [session.id],
  };
}

/**
 * Inserts a new tab immediately after the currently selected tab, copying its committed
 * location and display options while starting at the top with no selected items.
 */
export function createTabAfterSelected(
  collection: PaneTabCollection,
  options?: {
    id?: string;
    seedListing?: {
      items: BrowserItem[];
      hasPhysicalListing: boolean;
      hasArchiveListing: boolean;
      listingTimestamp: number | null;
      archiveNextCursor: string | null;
      archiveHasMore: boolean;
    };
    maxInactiveRetained?: number;
  }
): { collection: PaneTabCollection; createdTab: TabSessionState } {
  const selectedSession = collection.sessions.get(collection.selectedTabId) ?? collection.sessions.values().next().value;
  if (!selectedSession) {
    const fallback = createInitialTabCollection(options?.id);
    return { collection: fallback, createdTab: fallback.sessions.get(fallback.selectedTabId)! };
  }

  const newId = options?.id && !collection.sessions.has(options.id) ? options.id : randomUuid();
  const seed = options?.seedListing;
  const createdTab = createEmptyTabSession(newId, {
    connectionId: selectedSession.connectionId,
    currentPath: selectedSession.currentPath,
    archiveLocation: selectedSession.archiveLocation ? { ...selectedSession.archiveLocation } : null,
    ...tabDisplayOptions(selectedSession),
    items: seed ? [...seed.items] : [],
    hasPhysicalListing: seed?.hasPhysicalListing ?? false,
    hasArchiveListing: seed?.hasArchiveListing ?? false,
    listingTimestamp: seed?.listingTimestamp ?? null,
    archiveNextCursor: seed?.archiveNextCursor ?? null,
    archiveHasMore: seed?.archiveHasMore ?? false,
  });

  const selectedIndex = Math.max(0, collection.orderedIds.indexOf(collection.selectedTabId));
  const orderedIds = [
    ...collection.orderedIds.slice(0, selectedIndex + 1),
    createdTab.id,
    ...collection.orderedIds.slice(selectedIndex + 1),
  ];
  const sessions = new Map(collection.sessions);
  sessions.set(createdTab.id, createdTab);
  const validIds = new Set(orderedIds);
  const nextCollection = evictOverflowTabListings(
    {
      orderedIds,
      selectedTabId: createdTab.id,
      sessions,
      mruIds: touchMru(collection.mruIds, validIds, createdTab.id),
    },
    options?.maxInactiveRetained
  );

  return { collection: nextCollection, createdTab };
}

/** Selects an existing tab in the collection without changing tab order. */
export function selectTabInCollection(
  collection: PaneTabCollection,
  targetTabId: string,
  maxInactiveRetained?: number
): { collection: PaneTabCollection; changed: boolean } {
  if (!collection.sessions.has(targetTabId)) {
    return { collection, changed: false };
  }
  if (collection.selectedTabId === targetTabId) {
    return { collection, changed: false };
  }

  const validIds = new Set(collection.orderedIds);
  const nextCollection = evictOverflowTabListings(
    {
      ...collection,
      selectedTabId: targetTabId,
      mruIds: touchMru(collection.mruIds, validIds, targetTabId),
    },
    maxInactiveRetained
  );
  return { collection: nextCollection, changed: true };
}

/** Returns the wrapped preceding or following tab ID in a pane's ordered tab strip. */
export function getAdjacentTabId(orderedIds: readonly string[], selectedTabId: string, direction: "previous" | "next"): string {
  if (orderedIds.length === 0) {
    return selectedTabId;
  }
  if (orderedIds.length === 1) {
    return orderedIds[0]!;
  }

  const currentIndex = orderedIds.indexOf(selectedTabId);
  const baseIndex = Math.max(currentIndex, 0);
  const delta = direction === "previous" ? -1 : 1;
  const nextIndex = (baseIndex + delta + orderedIds.length) % orderedIds.length;
  return orderedIds[nextIndex]!;
}

export type CloseTabsResult =
  | { closed: false; collection: PaneTabCollection }
  | ({
      closed: true;
      collection: PaneTabCollection;
      closedTabIds: string[];
      closedSearchSessionIds: string[];
      selectionChanged: boolean;
    } & ClosedPaneTabs);

type TabLocation = Pick<PaneTabSummary, "connectionId" | "currentPath" | "archiveLocation" | "searchTitle">;

function isSearchTab(tab: Pick<PaneTabSummary, "searchTitle">): boolean {
  return tab.searchTitle !== undefined;
}

export function getLastFolderTabId(tabs: Iterable<Pick<PaneTabSummary, "id" | "searchTitle">>): string | null {
  let folderTabId: string | null = null;
  for (const tab of tabs) {
    if (isSearchTab(tab)) continue;
    if (folderTabId !== null) return null;
    folderTabId = tab.id;
  }
  return folderTabId;
}

/** The folder tab that stays open when an action would otherwise close all folder tabs. */
function getMostRecentFolderTabId({ mruIds, orderedIds, sessions }: PaneTabCollection): string | null {
  const isFolderTab = (id: string) => {
    const session = sessions.get(id);
    return session !== undefined && !isSearchTab(session);
  };
  return mruIds.findLast(isFolderTab) ?? orderedIds.find(isFolderTab) ?? null;
}

/**
 * Identifies the folder or archive location of a tab. Tabs with the same key are duplicates.
 * Returns `null` for a live search tab and for a tab without a location, which are never duplicates.
 */
export function getPaneTabLocationKey(tab: TabLocation): string | null {
  if (isSearchTab(tab) || !tab.connectionId) return null;
  const normalizePath = (path: string) => path.split("/").filter(Boolean).join("/");
  const archive = tab.archiveLocation;
  return JSON.stringify([
    tab.connectionId,
    normalizePath(tab.currentPath),
    ...(archive ? [archive.providerId, normalizePath(archive.archivePath), normalizePath(archive.virtualPath)] : []),
  ]);
}

/** Returns the duplicate tabs to close, in strip order. The selected tab, or else the first tab, of each location stays open. */
export function getDuplicateTabIdsToClose(tabs: readonly (TabLocation & Pick<PaneTabSummary, "id">)[], selectedTabId: string): string[] {
  const keptTabIds = new Map<string, string>();
  const keys = new Map(tabs.map((tab) => [tab.id, getPaneTabLocationKey(tab)]));
  for (const [id, key] of keys) {
    if (key !== null && (id === selectedTabId || !keptTabIds.has(key))) keptTabIds.set(key, id);
  }
  return tabs.flatMap(({ id }) => {
    const key = keys.get(id) ?? null;
    return key !== null && keptTabIds.get(key) !== id ? [id] : [];
  });
}

/** Counts the tabs that close when `selectedTabId` stays open. One folder tab stays open next to a selected search tab. */
export function getOtherClosableTabCount(tabs: readonly Pick<PaneTabSummary, "id" | "searchTitle">[], selectedTabId: string): number {
  const selectedTab = tabs.find((tab) => tab.id === selectedTabId);
  const keptTabCount = selectedTab && isSearchTab(selectedTab) ? 2 : 1;
  return Math.max(0, tabs.length - keptTabCount);
}

/** Returns all tabs to close, in strip order, while `keepTabId` and at least one folder tab stay open. */
export function getOtherTabIdsToClose(collection: PaneTabCollection, keepTabId: string): string[] {
  const keepTab = collection.sessions.get(keepTabId);
  if (!keepTab) return [];
  const protectedTabId = isSearchTab(keepTab) ? getMostRecentFolderTabId(collection) : null;
  return collection.orderedIds.filter((id) => id !== keepTabId && id !== protectedTabId);
}

/** Limits a close request to existing tabs and keeps at least one folder tab open. */
export function resolveClosingTabIds(collection: PaneTabCollection, targetTabIds: Iterable<string>): ReadonlySet<string> {
  const closingIds = new Set<string>();
  for (const id of targetTabIds) {
    if (collection.sessions.has(id)) closingIds.add(id);
  }
  const keepsFolderTab = [...collection.sessions.values()].some((session) => !isSearchTab(session) && !closingIds.has(session.id));
  if (!keepsFolderTab) {
    const protectedTabId = getMostRecentFolderTabId(collection);
    if (protectedTabId === null) return new Set();
    closingIds.delete(protectedTabId);
  }
  return closingIds;
}

/** Returns the selected tab after a close: the nearest open tab on the left, or else the first open tab. */
export function getSelectedTabIdAfterClose({ orderedIds, selectedTabId }: PaneTabCollection, closingIds: ReadonlySet<string>): string {
  if (!closingIds.has(selectedTabId)) return selectedTabId;
  const isOpen = (id: string) => !closingIds.has(id);
  return orderedIds.slice(0, orderedIds.indexOf(selectedTabId)).findLast(isOpen) ?? orderedIds.find(isOpen) ?? selectedTabId;
}

/** Closes one or more tabs in one step and records the folder tabs for Undo. At least one folder tab stays open. */
export function closeTabsInCollection(collection: PaneTabCollection, targetTabIds: Iterable<string>): CloseTabsResult {
  const closingIds = resolveClosingTabIds(collection, targetTabIds);
  if (closingIds.size === 0) {
    return { closed: false, collection };
  }

  const entries: ClosedPaneTabEntry[] = [];
  const closedSearchSessionIds: string[] = [];
  const orderedIds: string[] = [];
  const sessions = new Map(collection.sessions);
  let closedSearchCount = 0;
  let restorableIndex = 0;
  for (const id of collection.orderedIds) {
    const session = collection.sessions.get(id);
    if (!closingIds.has(id) || !session) {
      orderedIds.push(id);
    } else {
      sessions.delete(id);
      if (isSearchTab(session)) {
        closedSearchCount += 1;
        if (session.searchSessionId) closedSearchSessionIds.push(session.searchSessionId);
        // Undo does not restore this tab, so it must not shift the positions of the later tabs.
        continue;
      }
      entries.push({ insertionIndex: restorableIndex, session: cloneTabSessionState(session) });
    }
    restorableIndex += 1;
  }

  const selectedTabId = getSelectedTabIdAfterClose(collection, closingIds);
  const selectionChanged = selectedTabId !== collection.selectedTabId;
  const mruIds = collection.mruIds.filter((id) => !closingIds.has(id));

  return {
    closed: true,
    collection: {
      orderedIds,
      selectedTabId,
      sessions,
      mruIds: selectionChanged ? touchMru(mruIds, new Set(orderedIds), selectedTabId) : mruIds,
    },
    closedTabIds: [...closingIds],
    closedSearchSessionIds,
    selectionChanged,
    entries,
    totalClosedCount: closingIds.size,
    closedSearchCount,
  };
}

/**
 * Restores closed folder tabs at their former positions (clamped to current collection bounds)
 * and marks their content for revalidation rather than treating stale data as fresh.
 * `entries` must be in ascending `insertionIndex` order.
 */
export function restoreClosedTabsInCollection(
  collection: PaneTabCollection,
  entries: readonly ClosedPaneTabEntry[],
  options: { selectRestored: boolean; maxInactiveRetained?: number }
): { collection: PaneTabCollection; restoredTabs: TabSessionState[] } {
  const orderedIds = [...collection.orderedIds];
  const sessions = new Map(collection.sessions);
  const restoredTabs = entries.map(({ insertionIndex, session }) => {
    const restoredTab: TabSessionState = {
      ...cloneTabSessionState(session),
      id: sessions.has(session.id) ? randomUuid() : session.id,
      invalidated: true,
      unmonitoredWhileHidden: true,
    };
    // `splice` clamps an index after the end, but counts a negative index from the end.
    orderedIds.splice(Math.max(0, insertionIndex), 0, restoredTab.id);
    sessions.set(restoredTab.id, restoredTab);
    return restoredTab;
  });
  if (restoredTabs.length === 0) {
    return { collection, restoredTabs };
  }

  const selectedTabId = options.selectRestored ? restoredTabs[0]!.id : collection.selectedTabId;
  const nextCollection = evictOverflowTabListings(
    {
      orderedIds,
      selectedTabId,
      sessions,
      mruIds: touchMru(collection.mruIds, new Set(orderedIds), selectedTabId),
    },
    options.maxInactiveRetained
  );

  return { collection: nextCollection, restoredTabs };
}

/** Builds a validated collection from restored tab sessions, guaranteeing >= 1 tab and valid selection. */
export function hydrateTabCollection(
  entries: readonly TabSessionState[],
  selectedTabId: string,
  maxInactiveRetained?: number
): PaneTabCollection {
  const sessions = new Map<string, TabSessionState>();
  const orderedIds: string[] = [];

  for (const entry of entries) {
    if (!entry.id || sessions.has(entry.id)) {
      continue;
    }
    orderedIds.push(entry.id);
    sessions.set(entry.id, cloneTabSessionState(entry));
  }

  if (orderedIds.length === 0) {
    return createInitialTabCollection();
  }

  const resolvedSelectedId = sessions.has(selectedTabId) ? selectedTabId : orderedIds[0]!;
  const validIds = new Set(orderedIds);
  return evictOverflowTabListings(
    {
      orderedIds,
      selectedTabId: resolvedSelectedId,
      sessions,
      mruIds: touchMru(orderedIds, validIds, resolvedSelectedId),
    },
    maxInactiveRetained
  );
}

/** Maps a pane's ordered tab collection to lightweight UI/persistence summaries. */
export function toPaneTabSummaries(
  collection: PaneTabCollection,
  getSearchRequest?: (searchSessionId: string) => PaneTabSearchRequest | undefined
): PaneTabSummary[] {
  return collection.orderedIds.flatMap((id) => {
    const session = collection.sessions.get(id);
    if (!session) return [];
    const searchRequest = session.searchSessionId ? getSearchRequest?.(session.searchSessionId) : undefined;
    return [
      {
        id: session.id,
        connectionId: session.connectionId,
        currentPath: session.currentPath,
        archiveLocation: session.archiveLocation ? { ...session.archiveLocation } : null,
        ...tabDisplayOptions(session),
        searchTitle: session.searchTitle,
        ...(searchRequest ? { searchRequest: { query: searchRequest.query, source: searchRequest.source, root: searchRequest.root } } : {}),
      },
    ];
  });
}

/** Returns the display path (including archive virtual path when inside an archive) for a tab. */
export function getPaneTabDisplayPath(tab: Pick<PaneTabSummary, "currentPath" | "archiveLocation">): string {
  if (tab.archiveLocation) {
    return [tab.archiveLocation.archivePath, tab.archiveLocation.virtualPath].filter(Boolean).join("/");
  }
  return tab.currentPath;
}

/**
 * Computes the compact visible tab label:
 * - Inside an archive folder: the current virtual folder name (or archive filename at archive root).
 * - In a physical subfolder: the current folder name.
 * - At a connection or drive root: the connection or drive name.
 */
export function getPaneTabLabel(
  tab: Pick<PaneTabSummary, "connectionId" | "currentPath" | "archiveLocation" | "searchTitle">,
  connectionName: string
): string {
  if (tab.searchTitle) return tab.searchTitle;
  if (tab.archiveLocation) {
    const activeArchivePath = tab.archiveLocation.virtualPath || tab.archiveLocation.archivePath;
    const segments = activeArchivePath.split("/").filter(Boolean);
    if (segments.length > 0) {
      return segments[segments.length - 1]!;
    }
  }

  const pathSegments = tab.currentPath.split("/").filter(Boolean);
  if (pathSegments.length > 0) {
    return pathSegments[pathSegments.length - 1]!;
  }

  return connectionName || tab.connectionId;
}

/** Computes the complete connection and path string for tooltips and accessible names. */
export function getPaneTabFullLocation(
  tab: Pick<PaneTabSummary, "connectionId" | "currentPath" | "archiveLocation" | "searchTitle">,
  connectionName: string
): string {
  if (tab.searchTitle) return tab.searchTitle;
  const displayPath = getPaneTabDisplayPath(tab);
  return formatConnectionPath(connectionName || tab.connectionId, displayPath);
}
