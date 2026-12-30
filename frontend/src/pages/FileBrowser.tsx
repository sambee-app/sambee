/**
 * FileBrowser Component — Page-Level Orchestrator
 * =================================================
 *
 * Coordinates one or two file-browser panes with page-level concerns:
 * - Connection management and loading
 * - URL synchronisation (browser history, back/forward — both panes)
 * - WebSocket connection for real-time directory change notifications
 * - Keyboard shortcut registration (routed to the active pane)
 * - Global dialogs (settings, help)
 * - Responsive layout decisions
 * - Dual-pane layout toggle and pane focus management
 *
 * All per-pane state (directory listing, sorting, focus, caching, viewer,
 * virtualizer, CRUD dialogs, etc.) is delegated to `useFileBrowserPane`.
 * Per-pane rendering is handled by `FileBrowserPane`.
 *
 * @see useFileBrowserPane — manages all per-pane state and logic
 * @see FileBrowserPane — renders a single pane's UI (breadcrumbs, file list, etc.)
 */

import { AppBar, Box, Button, Container, Divider, Menu, MenuItem, Toolbar, Typography, useMediaQuery, useTheme } from "@mui/material";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { type Location, type NavigateFunction, type NavigateOptions, type To, useLocation, useNavigate, useParams } from "react-router-dom";
import { parentFolder } from "../bases/noteFiles";
import { deleteObsoleteNoteData } from "../bases/noteIndexClient";
import { ArchiveExtractDialog, type ArchiveExtractionScope } from "../components/FileBrowser/ArchiveExtractDialog";
import { ArchiveOperationProgress } from "../components/FileBrowser/ArchiveOperationProgress";
import type { CompactItemAction } from "../components/FileBrowser/CompactItemActionsMenu";
import { CompanionStatusDialog } from "../components/FileBrowser/CompanionStatusDialog";
import CopyMoveDialog, { type CopyMoveMode } from "../components/FileBrowser/CopyMoveDialog";
import { DesktopToolbar, type ToolbarQuickBarProps } from "../components/FileBrowser/DesktopToolbar";
import { DialogOperationContext } from "../components/FileBrowser/DialogOperationContext";
import type { CompanionLifecycleStatus } from "../components/FileBrowser/FileBrowserAlerts";
import { FileBrowserAlerts, FileBrowserStatus } from "../components/FileBrowser/FileBrowserAlerts";
import { FileOperationsToolbar } from "../components/FileBrowser/FileOperationsToolbar";
import { formatConnectionPath } from "../components/FileBrowser/formatConnectionPath";
import { DEFAULT_LIVE_SEARCH_OPTIONS } from "../components/FileBrowser/LiveSearchOptions";
import { LiveSearchStatus } from "../components/FileBrowser/LiveSearchStatus";
import { MobileToolbar } from "../components/FileBrowser/MobileToolbar";
import NameInputDialog from "../components/FileBrowser/NameInputDialog";
import {
  type ConflictDecision,
  type ConflictResolution,
  OverwriteResolutionDialog,
} from "../components/FileBrowser/OverwriteConflictDialog";
import { SecondaryActionStrip } from "../components/FileBrowser/SecondaryActionStrip";
import { StatusBar } from "../components/FileBrowser/StatusBar";
import { useBrowserCommandsProvider } from "../components/FileBrowser/search";
import { useFileSearchProvider } from "../components/FileBrowser/search/useFileSearchProvider";
import {
  type NavigationItemType,
  type NavigationScope,
  useNavigationSearchProvider,
} from "../components/FileBrowser/search/useNavigationSearchProvider";
import { STATUS_BAR_STRINGS } from "../components/FileBrowser/statusBarStrings";
import { SystemHealthDialog } from "../components/HealthMonitoring/SystemHealthDialog";
import { KeyboardShortcutsHelp } from "../components/KeyboardShortcutsHelp";
import HamburgerMenu from "../components/Mobile/HamburgerMenu";
import { MobileSettingsDrawer } from "../components/Mobile/MobileSettingsDrawer";
import { NOTICE_DURATION_MS, OperationNotificationProvider, OperationNotifications } from "../components/OperationNotifications";
import SettingsDialog from "../components/Settings/SettingsDialog";
import { DEFAULT_SETTINGS_CATEGORY } from "../components/Settings/settingsNavigation";
import { useNativeSharing } from "../components/Sharing/useNativeSharing";
import { getEnabledBrowserCommands } from "../config/browserCommands";
import { BROWSER_SHORTCUTS, COMMON_SHORTCUTS, COPY_MOVE_SHORTCUTS, PANE_SHORTCUTS, SELECTION_SHORTCUTS } from "../config/keyboardShortcuts";
import { useCompanion } from "../hooks/useCompanion";
import { useCompanionNativeEditStatus } from "../hooks/useCompanionNativeEditStatus";
import { useCompanionStatusAvailability } from "../hooks/useCompanionStatusAvailability";
import { type KeyboardShortcut, useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { type ViewerLeaveGuard, WorkspaceNavigationGuard } from "../hooks/useRoutedViewerEditing";
import { useSystemHealthMonitoring } from "../hooks/useSystemHealthMonitoring";
import { signOutCurrentBrowser } from "../services/accountSession";
import { AuthSessionError, authSession, MAX_REFRESH_DELAY_MS } from "../services/authSession";
import { getBackendAvailabilitySnapshot, subscribeBackendAvailability, useBackendAvailability } from "../services/backendAvailability";
import { subscribeBackendRecoveryConfirmed, subscribeBackendRecoveryReconnect } from "../services/backendRecoveryEvents";
import { getBackendAuthCheck, getBackendProbeSequence, hasSuccessfulBackendProbe, probeBackend } from "../services/backendRecoveryProbe";
import { isLocalDrive, mergeConnections } from "../services/backendRouter";
import { createBrowserContentServices } from "../services/browserContentServices";
import {
  clearBrowserRecoverySnapshot,
  loadBrowserRecoverySnapshot,
  saveBrowserRecoverySnapshot,
} from "../services/browserRecoverySnapshot";
import { companionSession } from "../services/companionSession";
import { publishDirectoryChange } from "../services/directoryChangeEvents";
import {
  hasForegroundArchiveWork,
  loadForegroundArchiveOperation,
  requestForegroundArchiveCancellation,
} from "../services/foregroundArchiveOperation";
import { logger } from "../services/logger";
import { loginPath } from "../services/oidcAuth";
import { RECENT_DIRECTORIES_CHANGED_EVENT } from "../services/recentDirectoriesSync";
import { RECENT_FILES_CHANGED_EVENT } from "../services/recentFilesSync";
import {
  getReadyRequestCredentials,
  getRequestCredentials,
  invalidateAnonymousAuthPolicy,
  type RequestCredentials,
} from "../services/requestCredentials";
import { scheduleRuntimeWarmup } from "../services/runtimeWarmup";
import { buildServerWebSocketUrl } from "../services/serverWebsocket";
import type { ContentTransferResult, TargetResolutionPolicy } from "../services/storageContracts";
import { getConfirmedCurrentUserSetting, refreshCurrentUserSettings } from "../services/userSettingsStore";
import { FILE_BROWSER_ROW_HEIGHT } from "../theme/constants";
import { getMobileViewportShellSx, mobileSafeAreaAppBarSx, mobileSafeAreaToolbarSx, SAFE_AREA_INSET } from "../theme/mobileShell";
import type { ConflictInfo, Connection, DriveInfo, FileEntry } from "../types";
import { FileType, isApiError } from "../types";
import { type ConnectionScope, type ConnectionSettingsChange, matchesConnectionScope } from "../types/connectionSettingsChange";
import { getApiErrorMessage, getStorageErrorCode } from "../utils/apiErrors";
import { openExternalUrl } from "../utils/externalLinks";
import { isMarkdownFile } from "../utils/FileTypeRegistry";
import { getFileRowIdentity } from "../utils/fileEntries";
import { compareLocalizedStrings } from "../utils/localeFormatting";
import { createShareFile, supportsNativeShare } from "../utils/nativeShare";
import { isCompanionDesktopPlatform } from "../utils/platform";
import { randomUuid } from "../utils/randomUuid";
import { getConnectionById, isConnectionReadOnly, isConnectionWritable } from "./FileBrowser/access";
import { captureDropEntries, manifestFromDrop, manifestFromFiles } from "./FileBrowser/browserUploadManifest";
import {
  areSameContentLocations,
  type ContentOperationExecution,
  type ContentOperationReason,
  cancelForegroundArchiveOperationOnPageHide,
  executeTransfer,
  executeTransferTree,
  getArchiveExtractionAvailability,
  getCommonArchiveLocation,
  getCreateContainerAvailability,
  getCreateContentItemAvailability,
  getLocationDisplayName,
  getTransferAvailability,
  hasForegroundArchiveOperationWork,
  isPartialContainerOutputError,
  isSearchResultItem,
  recoverInterruptedArchiveOperation,
  recoverInterruptedPhysicalTransfer,
  removeNestedItems,
  startArchiveExtraction,
  startCreateContainer,
} from "./FileBrowser/contentOperations";
import type {
  ArchiveExtractionConflict,
  ArchiveExtractionExecution,
  ArchiveExtractionOutcome,
  ArchiveExtractionSummary,
  BrowserItem,
  ContentItemHandle,
  ContentLocation,
  PhysicalLocation,
  VirtualLocation,
} from "./FileBrowser/contentProviders";
import { isDirectory, physicalLocation, readContent, virtualLocation } from "./FileBrowser/contentProviders";
import { FileBrowserPane } from "./FileBrowser/FileBrowserPane";
import {
  type CapturedDestination,
  createFileOperationActions,
  type FileOperationAction,
  type FileOperationActionId,
  type FileOperationInvocationContext,
  type FileOperationPolicyContext,
  type FileOperationSurface,
} from "./FileBrowser/fileOperationActions";
import { formatFileSize } from "./FileBrowser/formatters";
import { getItemActionAvailability } from "./FileBrowser/itemActionAvailability";
import {
  readFileBrowserPaneModePreference,
  readSelectedConnectionIdPreference,
  setFileBrowserPaneModePreference,
  shouldUseTouchSelectionControls,
  shouldUseTouchTabControls,
  useQuickBarKeyboardHints,
  useQuickBarShortcutHintVisibilityPreference,
  useTouchFriendlyFileSelectionPreference,
} from "./FileBrowser/preferences";
import {
  type BrowseRouteState,
  type BrowseRouteTarget,
  buildBrowseRouteTarget,
  getBrowseParentPath,
  parseBrowseLocation,
  parseBrowseRoute,
  resolveBrowseRouteState,
  resolveBrowseRouteTarget,
  serializeBrowseRoute,
  VIEWER_QUERY_KEYS,
  WORKSPACE_COPY_QUERY_KEY,
} from "./FileBrowser/routing";
import {
  type ClosedPaneTabEntry,
  type ClosedPaneTabRecord,
  DEFAULT_TAB_VIEW_MODE,
  evictTabSessionForSettingsChange,
  getAdjacentTabId,
  getDuplicateTabIdsToClose,
  getLastFolderTabId,
  getOtherClosableTabCount,
} from "./FileBrowser/tabSessions";
import type {
  ArchiveLocation,
  BulkTabCloseScope,
  CatalogConnectionStatus,
  CompanionNativeOpenFeedback,
  DirectoryChange,
  PaneId,
  PaneMode,
  ViewerOrigins,
  ViewInfo,
  ViewMode,
  VirtualRouteLocation,
} from "./FileBrowser/types";
import { ACTIVE_PANE_QUERY_KEY, ACTIVE_PANE_STORAGE_KEY, RIGHT_PANE_QUERY_KEY } from "./FileBrowser/types";
import { useBrowserDownload } from "./FileBrowser/useBrowserDownload";
import { useBrowserUpload } from "./FileBrowser/useBrowserUpload";
import { useFileBrowserPane } from "./FileBrowser/useFileBrowserPane";
import { useWorkspaceTabClaim, useWorkspaceTabUserScope, WorkspaceTabClaimContext } from "./FileBrowser/useWorkspaceTabClaim";
import { WorkspaceViewer, type WorkspaceViewerHandle } from "./FileBrowser/WorkspaceViewer";
import {
  getStoredWorkspaceRoute,
  type PaneTabHistoryMetadata,
  readPaneTabHistoryState,
  resolveRestoredWorkspaceTabs,
  stageWorkspaceCopy,
  withPaneTabHistoryState,
} from "./FileBrowser/workspaceTabStorage";

// ============================================================================
// Main Component
// ============================================================================

const FULL_ARCHIVE_EXTRACTION_SCOPE: ArchiveExtractionScope = { kind: "archive" };

const SERVER_WEBSOCKET_RECONNECT_DELAYS_MS = [500, 1_000, 2_000, 5_000, 10_000, 20_000, 30_000] as const;
const SERVER_WEBSOCKET_CONNECT_TIMEOUT_MS = 5_000;
const SERVER_WEBSOCKET_PONG_TIMEOUT_MS = 2_000;
const SERVER_WEBSOCKET_PING_MIN_INTERVAL_MS = 250;
const SERVER_WEBSOCKET_STABILITY_MS = 30_000;
const WEBSOCKET_POLICY_VIOLATION_CODE = 1008;
const COMPANION_WEBSOCKET_RECONNECT_DELAY_MS = 5_000;
const COMPANION_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
const DIRECTORY_SUBSCRIPTION_ACK_TIMEOUT_MS = 30_000;
const TRANSFER_NOTICE_AUTOHIDE_MS = NOTICE_DURATION_MS.information;
const NATIVE_EDIT_ACKNOWLEDGMENT_MS = 3_000;

const COMPANION_STATUS_QUERY_PARAM = "companion_status";
const IGNORED_REALTIME_MESSAGE_TYPES = new Set(["subscribed", "unsubscribed"]);
const COPY_MOVE_FILE_CONFLICT_ACTIONS: readonly ConflictResolution[] = ["skip", "overwrite", "overwrite-older", "rename"];
const COPY_MOVE_DIRECTORY_CONFLICT_ACTIONS: readonly ConflictResolution[] = ["skip", "rename"];
const TEXT_ENTRY_SELECTOR = 'input, textarea, select, [contenteditable="true"]';
type CopyMoveConflictPolicy = TargetResolutionPolicy;
type FileListShortcutAction = FileOperationActionId;
type FileListShortcutUnavailableReason =
  | "no-focused-item"
  | "no-selection"
  | "dual-pane-required"
  | "archive-content-immutable"
  | "encrypted-archive-member"
  | "unsupported-archive-compression"
  | "read-only-location"
  | "unsupported-source"
  | "unsupported-destination"
  | "companion-unavailable"
  | "share-files-only"
  | "share-unsupported"
  | "interaction-blocked"
  | "search-results-location"
  | "search-refresh"
  | "search-destination"
  | "search-mixed-sources"
  | "search-archive-members"
  | "search-download-sources";
type FileListShortcutAvailability = { available: true } | { available: false; reason: FileListShortcutUnavailableReason };
type UnavailableShortcutNotice = { id: number; message: string };
type FileShareState = { status: "preparing"; count: number } | { status: "ready" | "sharing"; files: File[] };
type RecoveryPhase = "pending" | "awaiting-route" | "ready";

const AVAILABLE_FILE_LIST_SHORTCUT: FileListShortcutAvailability = { available: true };

const SEARCH_UNAVAILABLE_MESSAGE_KEYS = {
  "search-results-location": "fileBrowser.unavailableShortcuts.searchResultsLocation",
  "search-refresh": "fileBrowser.unavailableShortcuts.searchRefresh",
  "search-destination": "fileBrowser.unavailableShortcuts.searchDestination",
  "search-mixed-sources": "fileBrowser.unavailableShortcuts.searchMixedSources",
  "search-archive-members": "fileBrowser.unavailableShortcuts.searchArchiveMembers",
  "search-download-sources": "fileBrowser.unavailableShortcuts.searchDownloadSources",
} as const;

function isSearchUnavailableReason(reason: FileListShortcutUnavailableReason): reason is keyof typeof SEARCH_UNAVAILABLE_MESSAGE_KEYS {
  return reason in SEARCH_UNAVAILABLE_MESSAGE_KEYS;
}

function unavailableFileListShortcut(reason: FileListShortcutUnavailableReason): FileListShortcutAvailability {
  return { available: false, reason };
}

function mapContentOperationReason(reason: ContentOperationReason | undefined): FileListShortcutUnavailableReason {
  switch (reason) {
    case "empty-selection":
      return "no-selection";
    case "read-only":
      return "read-only-location";
    case "unsupported-destination":
      return "unsupported-destination";
    case "companion-unavailable":
      return "companion-unavailable";
    default:
      return "unsupported-source";
  }
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function joinPath(parent: string, child: string): string {
  return parent ? `${parent}/${child}` : child;
}

export function getCopyMoveConflictActions(conflict: ConflictInfo | null): readonly ConflictResolution[] {
  if (conflict?.incoming_file.type === FileType.FILE && conflict.existing_file.type === FileType.FILE) {
    return COPY_MOVE_FILE_CONFLICT_ACTIONS;
  }
  return COPY_MOVE_DIRECTORY_CONFLICT_ACTIONS;
}

export function targetResolutionPolicyForConflictResolution(resolution: ConflictResolution): TargetResolutionPolicy {
  if (resolution === "skip") return "skip";
  if (resolution === "overwrite") return "replace";
  if (resolution === "overwrite-older") return "replace_older";
  return "ask";
}

type CopyMoveTransferErrorKey =
  | "fileBrowser.copyMove.errorCompanionUpdateRequired"
  | "fileBrowser.copyMove.errorWebSocketUpgradeBlocked"
  | "fileBrowser.copyMove.errorConnectionFailed"
  | "fileBrowser.copyMove.errorDestinationBusy"
  | "fileBrowser.copyMove.errorAuthTemporarilyUnavailable"
  | "fileBrowser.copyMove.errorAuthFailed"
  | "fileBrowser.copyMove.errorPermissionDenied"
  | "fileBrowser.copyMove.errorGeneric";

export function formatCopyMoveTransferFailure(
  result: Extract<ContentTransferResult, { status: "failed" }>,
  translate: (key: CopyMoveTransferErrorKey) => string
): string {
  if (result.error.code === "unavailable" && result.error.reason === "companion-update-required") {
    return translate("fileBrowser.copyMove.errorCompanionUpdateRequired");
  }
  if (result.error.code === "transport" && result.error.category) {
    switch (result.error.category) {
      case "websocket_upgrade_blocked":
        return translate("fileBrowser.copyMove.errorWebSocketUpgradeBlocked");
      case "connection_failed":
        return translate("fileBrowser.copyMove.errorConnectionFailed");
      case "destination_busy":
        return translate("fileBrowser.copyMove.errorDestinationBusy");
      case "auth_failed":
        return result.error.retryable
          ? translate("fileBrowser.copyMove.errorAuthTemporarilyUnavailable")
          : translate("fileBrowser.copyMove.errorAuthFailed");
      case "permission_denied":
        return translate("fileBrowser.copyMove.errorPermissionDenied");
      default:
        return result.error.detail || translate("fileBrowser.copyMove.errorGeneric");
    }
  }
  return `Content transfer failed: ${result.error.code}`;
}

type RealtimeMessage =
  | { type: "directory_changed"; change: DirectoryChange }
  | { type: "subscribed" | "subscription_error"; change: DirectoryChange; requestId: string; code?: string }
  | { type: "transfer_progress"; transferAttemptId: string; bytesTransferred: number; totalBytes: number | null; itemName: string }
  | { type: "pong" | "ignored" };

function parseRealtimeMessage(rawMessage: unknown): RealtimeMessage | null {
  if (typeof rawMessage !== "string") {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(rawMessage);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const message = parsed as Record<string, unknown>;
    if (
      (message["type"] === "subscribed" || message["type"] === "error") &&
      typeof message["request_id"] === "string" &&
      typeof message["connection_id"] === "string" &&
      typeof message["path"] === "string"
    ) {
      return {
        type: message["type"] === "error" ? "subscription_error" : "subscribed",
        change: { connectionId: message["connection_id"], path: message["path"] },
        requestId: message["request_id"],
        code: typeof message["code"] === "string" ? message["code"] : undefined,
      };
    }
    if (message["type"] === "pong") return { type: "pong" };
    if (typeof message["type"] === "string" && IGNORED_REALTIME_MESSAGE_TYPES.has(message["type"])) {
      return { type: "ignored" };
    }
    if (
      message["type"] === "directory_changed" &&
      typeof message["connection_id"] === "string" &&
      message["connection_id"].length > 0 &&
      typeof message["path"] === "string"
    ) {
      return { type: "directory_changed", change: { connectionId: message["connection_id"], path: message["path"] } };
    }
    if (
      message["type"] === "transfer_progress" &&
      typeof message["bytes_transferred"] === "number" &&
      typeof message["transfer_attempt_id"] === "string"
    ) {
      return {
        type: "transfer_progress",
        transferAttemptId: message["transfer_attempt_id"],
        bytesTransferred: message["bytes_transferred"],
        totalBytes: typeof message["total_bytes"] === "number" ? message["total_bytes"] : null,
        itemName: typeof message["item_name"] === "string" ? message["item_name"] : "",
      };
    }
  } catch {
    return null;
  }

  return null;
}

const toVirtualRouteLocation = (archiveLocation: ArchiveLocation | null): VirtualRouteLocation | null => {
  if (!archiveLocation) {
    return null;
  }

  return {
    providerId: archiveLocation.providerId,
    sourcePath: archiveLocation.archivePath,
    virtualPath: archiveLocation.virtualPath,
  };
};

function getSafeWebSocketLogUrl(wsUrl: string): string {
  try {
    const url = new URL(wsUrl);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-websocket-url";
  }
}

function parseCompanionLifecycleStatus(rawStatus: string | null): CompanionLifecycleStatus | null {
  switch (rawStatus) {
    case "renewal_required":
    case "auth_failed":
    case "lock_lost":
    case "recovery_required":
      return rawStatus;
    default:
      return null;
  }
}

interface DirectorySubscription {
  connectionId: string;
  path: string;
}

function getDirectorySubscriptionKey({ connectionId, path }: DirectorySubscription): string {
  return `${connectionId}:${path}`;
}

function createDirectorySubscriptionMap(subscriptions: DirectorySubscription[]): Map<string, DirectorySubscription> {
  return new Map(subscriptions.map((subscription) => [getDirectorySubscriptionKey(subscription), subscription]));
}

function diffDirectorySubscriptions(
  previousSubscriptions: Map<string, DirectorySubscription>,
  nextSubscriptions: Map<string, DirectorySubscription>
): {
  removedSubscriptions: DirectorySubscription[];
  addedSubscriptions: DirectorySubscription[];
} {
  const removedSubscriptions: DirectorySubscription[] = [];
  const addedSubscriptions: DirectorySubscription[] = [];

  for (const [key, subscription] of previousSubscriptions) {
    if (!nextSubscriptions.has(key)) {
      removedSubscriptions.push(subscription);
    }
  }

  for (const [key, subscription] of nextSubscriptions) {
    if (!previousSubscriptions.has(key)) {
      addedSubscriptions.push(subscription);
    }
  }

  return {
    removedSubscriptions,
    addedSubscriptions,
  };
}

function collectDirectorySubscriptions({
  left,
  right,
  viewed,
  isDualMode,
  includeLocalDrives,
}: {
  left: DirectorySubscription;
  right: DirectorySubscription;
  viewed: DirectorySubscription;
  isDualMode: boolean;
  includeLocalDrives: boolean;
}): DirectorySubscription[] {
  const subscriptions: DirectorySubscription[] = [];
  const seen = new Set<string>();

  const maybeAdd = ({ connectionId, path }: DirectorySubscription) => {
    if (!connectionId || isLocalDrive(connectionId) !== includeLocalDrives) {
      return;
    }

    const key = `${connectionId}:${path}`;
    if (seen.has(key)) {
      return;
    }

    seen.add(key);
    subscriptions.push({ connectionId, path });
  };

  maybeAdd(left);

  if (isDualMode) {
    maybeAdd(right);
  }

  maybeAdd(viewed);

  return subscriptions;
}

/** What a pane shows when no search covers it: a folder and the tab that shows it. */
interface PaneFolderBinding {
  target: BrowseRouteTarget;
  tabId: string | null;
}

function isSameFolderTarget(left: BrowseRouteTarget, right: BrowseRouteTarget): boolean {
  const serialize = (target: BrowseRouteTarget) => serializeBrowseRoute({ left: target, right: null, activePaneId: "left" });
  return serialize(left) === serialize(right);
}

/** Compares folder bindings, not router keys. An entry without a recorded tab matches each tab at its folder. */
function isSameFolderBinding(previous: PaneFolderBinding | null, next: PaneFolderBinding | null): boolean {
  if (!previous || !next) return previous === next;
  return isSameFolderTarget(previous.target, next.target) && (next.tabId === null || next.tabId === previous.tabId);
}

interface BrowserWorkspaceProps {
  params: { targetType?: string; targetId?: string; "*"?: string };
  location: Pick<Location, "pathname" | "search" | "hash">;
  getLocation: () => Location;
  navigate: NavigateFunction;
}

type CatalogRefreshState = {
  smb: {
    pendingIds: Set<string>;
    failedIds: Set<string>;
    error: string | null;
    occurrence: number;
    noticeDismissed: boolean;
  };
  localDrives: {
    status: "ready" | "pending" | "failed";
    error: string | null;
    occurrence: number;
    noticeDismissed: boolean;
  };
};

const INITIAL_CATALOG_REFRESH_STATE: CatalogRefreshState = {
  smb: { pendingIds: new Set(), failedIds: new Set(), error: null, occurrence: 0, noticeDismissed: false },
  localDrives: { status: "ready", error: null, occurrence: 0, noticeDismissed: false },
};

const BrowserWorkspace = React.memo(function BrowserWorkspace({ params, location, getLocation, navigate }: BrowserWorkspaceProps) {
  // Track renders for performance monitoring
  const renderCountRef = React.useRef(0);
  React.useEffect(() => {
    renderCountRef.current++;
    if (renderCountRef.current % 10 === 0) {
      logger.debug("Browser component render count", { renders: renderCountRef.current }, "browser-perf");
    }
  });

  const actualLocation = getLocation();
  const searchParams = useMemo(() => new URLSearchParams(actualLocation.search), [actualLocation.search]);
  const currentRoute = useMemo(
    () => parseBrowseRoute({ targetType: params.targetType, targetId: params.targetId, path: params["*"], searchParams }),
    [params.targetType, params.targetId, params["*"], searchParams]
  );
  const theme = useTheme();
  const { t } = useTranslation();
  const appClaim = React.useContext(WorkspaceTabClaimContext);
  const isWorkspaceCopy = appClaim?.isCopy ?? false;
  const initialRecoverySnapshotRef = React.useRef(
    isWorkspaceCopy || searchParams.has(WORKSPACE_COPY_QUERY_KEY)
      ? null
      : loadBrowserRecoverySnapshot(location.pathname + actualLocation.search)
  );
  const standaloneClaim = useWorkspaceTabClaim(currentRoute, appClaim === undefined);
  const workspaceClaim = appClaim === undefined ? standaloneClaim : appClaim;
  const [paneTabsHydrated, setPaneTabsHydrated] = useState(false);
  const hasHydratedPaneTabsRef = React.useRef(false);
  const unresolvedTabTargetsRef = React.useRef<Map<string, BrowseRouteTarget>>(new Map());
  const hasHydratedRecoverySnapshotRef = React.useRef(false);
  const hasStartedInitialConnectionLoadRef = React.useRef(false);
  const workspaceMountedRef = React.useRef(false);
  const [recoveryPhase, setRecoveryPhase] = useState<RecoveryPhase>(() =>
    initialRecoverySnapshotRef.current === null ? "ready" : "pending"
  );
  const [closedTabRecord, setClosedTabRecord] = useState<ClosedPaneTabRecord | null>(null);
  const canUndoCloseTab = closedTabRecord !== null && closedTabRecord.entries.length > 0;
  const [tabStorageUnavailableNotice, setTabStorageUnavailableNotice] = useState(false);
  const [workspaceCopyNotice, setWorkspaceCopyNotice] = useState<"copyOpenFailed" | "copyRestoreFailed" | null>(null);
  useEffect(() => {
    if (workspaceClaim?.notifyUnavailable) setTabStorageUnavailableNotice(true);
    if (workspaceClaim?.copyFailed) setWorkspaceCopyNotice("copyRestoreFailed");
  }, [workspaceClaim]);

  // ──────────────────────────────────────────────────────────────────────────
  // Responsive Design
  // ──────────────────────────────────────────────────────────────────────────

  // Detect screen size and input method for responsive behavior
  const useCompactLayout = useMediaQuery(theme.breakpoints.down("sm"));
  const hasCoarsePrimaryPointer = useMediaQuery("(pointer: coarse)");
  const hasCoarseAnyPointer = useMediaQuery("(any-pointer: coarse)");
  const hasHoverNone = useMediaQuery("(hover: none)");
  const [quickBarShortcutHintVisibility] = useQuickBarShortcutHintVisibilityPreference();
  const [touchFriendlyFileSelection] = useTouchFriendlyFileSelectionPreference();
  const useTouchSelectionControls = shouldUseTouchSelectionControls(touchFriendlyFileSelection, useCompactLayout, hasCoarsePrimaryPointer);
  const useTouchTabControls = shouldUseTouchTabControls({
    preference: touchFriendlyFileSelection,
    hasCoarseAnyPointer,
    hasHoverNone,
  });
  const showQuickBarKeyboardHints = useQuickBarKeyboardHints(quickBarShortcutHintVisibility, useCompactLayout);

  // Use explicit layout density rather than pointer heuristics so row sizing stays stable.
  const rowHeight = useCompactLayout
    ? FILE_BROWSER_ROW_HEIGHT.MOBILE_PX
    : useTouchSelectionControls
      ? FILE_BROWSER_ROW_HEIGHT.TOUCH_PX
      : FILE_BROWSER_ROW_HEIGHT.DESKTOP_PX;

  // Track if keyboard is being used for navigation (for proper focus styling)
  // Touch selection controls start without a focus indicator; keyboard layouts show focus on load.
  const [isUsingKeyboard, setIsUsingKeyboard] = useState(!useTouchSelectionControls);

  // ──────────────────────────────────────────────────────────────────────────
  // Global Page State
  // ──────────────────────────────────────────────────────────────────────────

  const [connections, setConnections] = useState<Connection[]>(() => initialRecoverySnapshotRef.current?.connections ?? []);
  const confirmedConnectionsRef = React.useRef<Connection[]>(connections);
  const confirmedDrivesRef = React.useRef<DriveInfo[]>([]);
  const smbCatalogSeqRef = React.useRef(0);
  const companionCatalogSeqRef = React.useRef(0);
  const [catalogRefreshState, setCatalogRefreshState] = useState<CatalogRefreshState>(INITIAL_CATALOG_REFRESH_STATE);
  const catalogRefreshStateRef = React.useRef<CatalogRefreshState>(catalogRefreshState);
  const updateCatalogRefreshState = useCallback((updater: (current: CatalogRefreshState) => CatalogRefreshState) => {
    const next = updater(catalogRefreshStateRef.current);
    catalogRefreshStateRef.current = next;
    setCatalogRefreshState(next);
    return next;
  }, []);
  const catalogSnapshotBlocked =
    catalogRefreshState.smb.pendingIds.size > 0 ||
    catalogRefreshState.smb.failedIds.size > 0 ||
    catalogRefreshState.localDrives.status !== "ready";
  const refreshSmbCatalogRef = React.useRef<() => Promise<void>>(async () => undefined);
  const refreshLocalDrivesCatalogRef = React.useRef<(options: { clearDrives: boolean }) => Promise<void>>(async () => undefined);
  useEffect(() => {
    if (catalogRefreshStateRef.current.smb.pendingIds.size === 0) {
      confirmedConnectionsRef.current = connections;
    }
  }, [connections]);
  const getCatalogState = useCallback(
    (connectionId: string): CatalogConnectionStatus => {
      const state = catalogRefreshStateRef.current;
      if (isLocalDrive(connectionId)) {
        if (state.localDrives.status === "pending") return { status: "pending" };
        if (state.localDrives.status === "failed") {
          return {
            status: "failed",
            error: state.localDrives.error ?? t("settings.connectionManagement.notifications.loadFailed"),
            onRetry: () => {
              void refreshLocalDrivesCatalogRef.current({ clearDrives: false });
            },
          };
        }
        return { status: "ready" };
      }
      if (state.smb.pendingIds.has(connectionId)) return { status: "pending" };
      if (state.smb.failedIds.has(connectionId)) {
        return {
          status: "failed",
          error: state.smb.error ?? t("settings.connectionManagement.notifications.loadFailed"),
          onRetry: () => {
            void refreshSmbCatalogRef.current();
          },
        };
      }
      return { status: "ready" };
    },
    [t]
  );
  const [loadingConnections, setLoadingConnections] = useState(() => initialRecoverySnapshotRef.current === null);
  const [bootstrapConnectionError, setBootstrapConnectionError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const mobileMenuTriggerRef = React.useRef<HTMLElement | null>(null);
  const [systemHealthDialogOpen, setSystemHealthDialogOpen] = useState(false);
  const [systemHealthRestoreFocusEl, setSystemHealthRestoreFocusEl] = useState<HTMLElement | null>(null);
  const [companionStatusDialogOpen, setCompanionStatusDialogOpen] = useState(false);
  const [companionStatusRestoreFocusEl, setCompanionStatusRestoreFocusEl] = useState<HTMLElement | null>(null);
  const settingsOpen = Boolean(currentRoute.settings) && !useCompactLayout;
  const mobileSettingsOpen = Boolean(currentRoute.settings) && useCompactLayout;
  const settingsInitialCategory =
    currentRoute.settings && currentRoute.settings !== "main" ? currentRoute.settings : DEFAULT_SETTINGS_CATEGORY;
  const mobileSettingsInitialView = currentRoute.settings ?? "main";
  const [showHelp, setShowHelp] = useState(false);
  const [quickBarMode, setQuickBarMode] = useState<"navigate" | "commands" | "file-search">("navigate");
  const [liveSearchOptions, setLiveSearchOptions] = useState(DEFAULT_LIVE_SEARCH_OPTIONS);
  const [quickBarActivationToken, setQuickBarActivationToken] = useState(0);
  const [quickBarRefreshToken, setQuickBarRefreshToken] = useState(0);
  const [quickBarPaneId, setQuickBarPaneId] = useState<PaneId>("left");
  const [nativeEditNotice, setNativeEditNotice] = useState<{
    feedback: CompanionNativeOpenFeedback;
    occurrence: number;
    expiresAt?: number;
  } | null>(null);
  const [unavailableShortcutNotice, setUnavailableShortcutNotice] = useState<UnavailableShortcutNotice | null>(null);
  const [transferNotice, setTransferNotice] = useState("");
  const nativeSharing = useNativeSharing("file-list");
  const [fileShareState, setFileShareState] = useState<FileShareState | null>(null);
  const fileShareRequestRef = React.useRef<{
    controller: AbortController;
    paneId: PaneId;
    tabId: string;
    location: ContentLocation;
    selectedPaths: string[] | null;
  } | null>(null);
  const pendingUploadPickerRef = React.useRef<HTMLInputElement | null>(null);
  const uploadTriggerRef = React.useRef<HTMLElement | null>(null);
  const uploadMenuFocusRef = React.useRef<HTMLElement | null>(null);
  const uploadMenuOpenId = React.useRef(0);
  const [uploadMenu, setUploadMenu] = useState<{ anchor: HTMLElement | null; paneId: PaneId; destination: PhysicalLocation } | null>(null);
  const backendAvailability = useBackendAvailability();

  // ── Companion detection & drive management ──────────────────────────────
  const companion = useCompanion();
  useEffect(() => {
    if (catalogRefreshStateRef.current.localDrives.status !== "pending") {
      confirmedDrivesRef.current = companion.drives;
    }
  }, [companion.drives]);
  const companionNativeEdit = useCompanionNativeEditStatus(companion, isCompanionDesktopPlatform());
  const companionInstallerAvailable = useCompanionStatusAvailability();
  const companionDetected = companion.status !== "unavailable" && companion.status !== "detecting";
  const companionStatusAvailable = companionInstallerAvailable || companionDetected;
  const nativeSmbEditAvailability =
    companionNativeEdit.nativeSmbEditCapability.state === "checking" &&
    (!companionNativeEdit.scope || companionNativeEdit.status.status !== "checking")
      ? "unavailable"
      : companionNativeEdit.nativeSmbEditCapability.state;
  const nativeEditNoticeOccurrenceRef = React.useRef(0);
  const showCompanionNativeOpenFeedback = useCallback((feedback: CompanionNativeOpenFeedback) => {
    nativeEditNoticeOccurrenceRef.current += 1;
    setNativeEditNotice({
      feedback,
      occurrence: nativeEditNoticeOccurrenceRef.current,
      expiresAt: feedback.kind === "success" ? Date.now() + NATIVE_EDIT_ACKNOWLEDGMENT_MS : undefined,
    });
  }, []);
  const dismissNativeEditNotice = () => setNativeEditNotice((current) => (current === nativeEditNotice ? null : current));
  const openCompanionStatus = useCallback((restoreFocusEl: HTMLElement | null) => {
    setCompanionStatusRestoreFocusEl(restoreFocusEl);
    setCompanionStatusDialogOpen(true);
  }, []);

  /** Server connections merged with companion-provided local drives. */
  const allConnections = useMemo(() => mergeConnections(connections, companion.drives), [connections, companion.drives]);
  const [browserContentServices] = useState(() => createBrowserContentServices(allConnections));
  const { startDownload, cancelDownload, isDownloading, showDownloadNotice, downloadKind } = useBrowserDownload(
    browserContentServices.providers,
    t,
    setTransferNotice
  );
  const storageSnapshot = useSyncExternalStore(
    browserContentServices.subscribe,
    browserContentServices.getSnapshot,
    browserContentServices.getSnapshot
  );

  useEffect(() => {
    browserContentServices.updateConnections(allConnections);
  }, [allConnections, browserContentServices]);

  useEffect(() => {
    const status =
      companion.status === "paired"
        ? "paired"
        : companion.status === "detecting" || companion.status === "pending_local_approval"
          ? "pairing"
          : companion.status === "unavailable"
            ? "unavailable"
            : "unpaired";
    browserContentServices.updateCompanionSnapshot({
      status,
      revision: companionSession.getSnapshot().revision,
      drives: companion.drives.map((drive) => ({ driveId: drive.id, name: drive.name, path: "" })),
      error: null,
    });
  }, [browserContentServices, companion.drives, companion.status]);

  useEffect(() => () => browserContentServices.dispose(), [browserContentServices]);

  // ──────────────────────────────────────────────────────────────────────────
  // Copy / Move Dialog State
  // ──────────────────────────────────────────────────────────────────────────

  const [copyMoveDialogOpen, setCopyMoveDialogOpen] = useState(false);
  const [copyMoveMode, setCopyMoveMode] = useState<CopyMoveMode>("copy");
  const [copyMoveItems, setCopyMoveItems] = useState<BrowserItem[]>([]);
  const [copyMoveSourcePaneId, setCopyMoveSourcePaneId] = useState<PaneId>("left");
  const [copyMoveSourceTabId, setCopyMoveSourceTabId] = useState<string>("");
  const [copyMoveDestination, setCopyMoveDestination] = useState<ContentLocation | null>(null);
  const [copyMoveDestinationLabel, setCopyMoveDestinationLabel] = useState("");
  const [copyMoveSameDirectory, setCopyMoveSameDirectory] = useState<"all" | "some" | null>(null);
  const [copyMoveProcessing, setCopyMoveProcessing] = useState(false);
  const [copyMoveProgress, setCopyMoveProgress] = useState<{ current: number; total: number } | undefined>();
  const [copyMoveTransferProgress, setCopyMoveTransferProgress] = useState<{
    bytesTransferred: number;
    totalBytes: number | null;
    itemName: string;
  } | null>(null);
  const [copyMoveError, setCopyMoveError] = useState<string | null>(null);
  const [copyMoveWarning, setCopyMoveWarning] = useState<string | null>(null);
  const copyMoveAbortControllerRef = React.useRef<AbortController | null>(null);
  const activeTransferAttemptRef = React.useRef<string | null>(null);

  const [archiveCreateContext, setArchiveCreateContext] = useState<{
    sources: ContentItemHandle[];
    destination: ContentLocation;
    destinationLabel: string;
    destinationPaneId: PaneId;
  } | null>(null);
  const [archiveCreateError, setArchiveCreateError] = useState<string | null>(null);
  const [isCreatingArchive, setIsCreatingArchive] = useState(false);
  const [isCancellingArchiveCreation, setIsCancellingArchiveCreation] = useState(false);
  const archiveCreationExecutionRef = React.useRef<ContentOperationExecution | null>(null);
  const [archiveExtractionContext, setArchiveExtractionContext] = useState<{
    location: VirtualLocation;
    extractionScope: ArchiveExtractionScope;
    memberBasePath: string;
    destinationParent: PhysicalLocation;
    destinationPaneId: PaneId;
    usesSiblingDirectory: boolean;
    destination: PhysicalLocation | null;
    destinationLabel: string;
    archiveName: string;
    /** Full path of the archive. Set only for search results, which can contain archives with the same name. */
    archiveLocation: string | undefined;
    initialDestinationName: string;
  } | null>(null);
  const [archiveExtractionError, setArchiveExtractionError] = useState<string | null>(null);
  const [isExtractingArchive, setIsExtractingArchive] = useState(false);
  const [isCancellingArchiveExtraction, setIsCancellingArchiveExtraction] = useState(false);
  const [archiveExtractionConflicts, setArchiveExtractionConflicts] = useState<ArchiveExtractionConflict[] | null>(null);
  const [archiveExtractionMemberError, setArchiveExtractionMemberError] = useState<{
    memberPath: string;
    targetPath: string;
    message: string;
    partialOutput: boolean;
  } | null>(null);
  const [archiveExtractionProgress, setArchiveExtractionProgress] = useState<ArchiveExtractionSummary | null>(null);
  const [archiveExtractionAllowedActions, setArchiveExtractionAllowedActions] = useState<
    Array<"skip" | "skip_all" | "replace" | "replace_all" | "replace_older" | "rename">
  >([]);
  const [isSubmittingArchiveExtractionDecision, setIsSubmittingArchiveExtractionDecision] = useState(false);
  const archiveExtractionExecutionRef = React.useRef<ArchiveExtractionExecution | null>(null);
  const [archiveExtractionNotice, setArchiveExtractionNotice] = useState<string | null>(null);
  const archiveWorkflowDialogOpen = archiveCreateContext !== null || archiveExtractionContext !== null;

  useEffect(() => {
    void recoverInterruptedArchiveOperation(browserContentServices.archiveOperations).then((interrupted) => {
      if (interrupted) setArchiveExtractionNotice(t("fileBrowser.archive.interruptedAfterReload"));
    });
    void recoverInterruptedPhysicalTransfer();

    const handlePageHide = () => {
      cancelForegroundArchiveOperationOnPageHide(browserContentServices.archiveOperations);
      const extraction = archiveExtractionExecutionRef.current;
      if (extraction) {
        void extraction.cancel();
      } else {
        const operation = loadForegroundArchiveOperation();
        if (operation) requestForegroundArchiveCancellation(operation.operationId);
      }
    };
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      if (hasForegroundArchiveOperationWork(browserContentServices.archiveOperations) || hasForegroundArchiveWork()) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [browserContentServices.archiveOperations, t]);

  // Overwrite conflict dialog state
  const [conflictDialogOpen, setConflictDialogOpen] = useState(false);
  const [conflictInfo, setConflictInfo] = useState<ConflictInfo | null>(null);
  const [conflictProgress, setConflictProgress] = useState<{ current: number; total: number; conflictsSoFar: number } | undefined>();
  const [treeConflictAllowsApplyToAll, setTreeConflictAllowsApplyToAll] = useState(false);
  /** Ref holding the resolve function of a Promise used to pause the processing loop while the conflict dialog is open. */
  const conflictResolveRef = React.useRef<((value: ConflictDecision | null) => void) | null>(null);
  const resolveCopyMoveConflict = useCallback((decision: ConflictDecision | null) => {
    const resolve = conflictResolveRef.current;
    conflictResolveRef.current = null;
    resolve?.(decision);
  }, []);

  useEffect(() => {
    const unsubscribe = authSession.subscribeToIdentity(() => {
      setConflictDialogOpen(false);
      setConflictInfo(null);
      setTreeConflictAllowsApplyToAll(false);
      resolveCopyMoveConflict(null);
    });
    return () => {
      unsubscribe();
      resolveCopyMoveConflict(null);
    };
  }, [resolveCopyMoveConflict]);

  // ──────────────────────────────────────────────────────────────────────────
  // Dual-Pane State
  // ──────────────────────────────────────────────────────────────────────────

  /** Layout mode: single pane or side-by-side dual pane. */
  const [paneMode, setPaneMode] = useState<PaneMode>(() => {
    // If the URL contains a p2 query parameter, activate dual mode automatically
    const urlP2 = new URLSearchParams(window.location.search).get(RIGHT_PANE_QUERY_KEY);
    if (urlP2) return "dual";
    return readFileBrowserPaneModePreference();
  });

  /** Which pane is currently active (receives keyboard input and toolbar actions). */
  const [activePaneId, setActivePaneId] = useState<PaneId>(() => {
    // If the URL specifies an active pane, use it
    const urlActive = new URLSearchParams(window.location.search).get(ACTIVE_PANE_QUERY_KEY);
    if (urlActive === "2") return "right";
    if (urlActive === "1") return "left";
    // Otherwise fall back to localStorage
    const saved = localStorage.getItem(ACTIVE_PANE_STORAGE_KEY);
    return saved === "right" ? "right" : "left";
  });

  const companionLifecycleStatus = useMemo(
    () => parseCompanionLifecycleStatus(searchParams.get(COMPANION_STATUS_QUERY_PARAM)),
    [searchParams]
  );
  const resolvedRoute = useMemo(() => resolveBrowseRouteState(currentRoute, allConnections), [allConnections, currentRoute]);

  const leftPathNavigateRef = React.useRef<(path: string) => void>(() => undefined);
  const rightPathNavigateRef = React.useRef<(path: string) => void>(() => undefined);
  const leftConnectionNavigateRef = React.useRef<(connectionId: string) => void>(() => undefined);
  const rightConnectionNavigateRef = React.useRef<(connectionId: string) => void>(() => undefined);
  const leftDirectoryNavigateRef = React.useRef<(connectionId: string, path: string) => void>(() => undefined);
  const rightDirectoryNavigateRef = React.useRef<(connectionId: string, path: string) => void>(() => undefined);
  const leftVirtualLocationNavigateRef = React.useRef<(location: VirtualRouteLocation | null) => void>(() => undefined);
  const rightVirtualLocationNavigateRef = React.useRef<(location: VirtualRouteLocation | null) => void>(() => undefined);
  const leftRouteLocationResolveRef = React.useRef<(path: string, archiveLocation: ArchiveLocation | null) => void>(() => undefined);
  const rightRouteLocationResolveRef = React.useRef<(path: string, archiveLocation: ArchiveLocation | null) => void>(() => undefined);
  const leftTabSessionChangeRef = React.useRef<
    (event: {
      selectedTabId: string;
      connectionId: string;
      currentPath: string;
      archiveLocation: ArchiveLocation | null;
      selectionChanged: boolean;
    }) => void
  >(() => undefined);
  const rightTabSessionChangeRef = React.useRef<
    (event: {
      selectedTabId: string;
      connectionId: string;
      currentPath: string;
      archiveLocation: ArchiveLocation | null;
      selectionChanged: boolean;
    }) => void
  >(() => undefined);
  const pendingPaneFocusRef = React.useRef<PaneId | null>(null);
  const tabHistoryByLocationKeyRef = React.useRef<Map<string, PaneTabHistoryMetadata>>(new Map());
  const routeSyncTokenRef = React.useRef(0);
  /**
   * The folder binding of each pane in the current history entry, updated when the app writes a route and when it restores an
   * entry. A search tab does not change it. A hidden right pane keeps its last binding.
   */
  const folderBindingsRef = React.useRef<Record<PaneId, PaneFolderBinding | null>>({ left: null, right: null });
  const lastRouteSyncRef = React.useRef<readonly unknown[]>([]);
  const [viewerOrigins] = useState<ViewerOrigins>(() => new Map());
  const requestPaneRestorationRef = React.useRef<() => void>(() => undefined);
  const requestPaneRestoration = useCallback(() => requestPaneRestorationRef.current(), []);
  const openViewerRef = React.useRef<(paneId: PaneId, info: ViewInfo) => void>(() => undefined);
  const refreshCapturedContentLocationRef = React.useRef<(location: ContentLocation | null) => void>(() => undefined);
  const removeSearchResults = useCallback((connectionId: string, path: string) => {
    leftPaneRef.current.removeSearchResults(connectionId, path);
    rightPaneRef.current.removeSearchResults(connectionId, path);
  }, []);
  const renameSearchResults = useCallback((connectionId: string, path: string, newName: string) => {
    leftPaneRef.current.renameSearchResult(connectionId, path, newName);
    rightPaneRef.current.renameSearchResult(connectionId, path, newName);
  }, []);
  const workspaceRef = React.useRef<WorkspaceViewerHandle | null>(null);

  // WebSocket for real-time directory updates (server)
  const [serverDirectoryWs, setServerDirectoryWs] = useState<WebSocket | null>(null);
  const serverAppliedSubscriptionsRef = React.useRef<Map<string, DirectorySubscription>>(new Map());
  const subscriptionRequestsRef = React.useRef(new Map<string, { socket: WebSocket; requestId: string; timeoutId: number }>());
  const acknowledgedSubscriptionsRef = React.useRef(new Map<string, WebSocket>());

  // WebSocket for real-time directory updates (companion / local drives)
  const companionWsRef = React.useRef<WebSocket | null>(null);
  const companionReconnectRef = React.useRef<number | null>(null);
  const [companionDirectoryWs, setCompanionDirectoryWs] = useState<WebSocket | null>(null);
  const companionAppliedSubscriptionsRef = React.useRef<Map<string, DirectorySubscription>>(new Map());

  // ──────────────────────────────────────────────────────────────────────────
  // Pane Hooks — all per-pane state and logic
  // ──────────────────────────────────────────────────────────────────────────

  // Left pane — always present, synced with URL
  const [navigationScope, setNavigationScope] = useState<NavigationScope>("connection");
  const [navigationItemType, setNavigationItemType] = useState<NavigationItemType>("all");
  const [initialTabViewMode, setInitialTabViewMode] = useState<ViewMode>();
  const leftPane = useFileBrowserPane({
    connections: allConnections,
    contentProviders: browserContentServices.providers,
    storageRegistry: browserContentServices.registry,
    history: browserContentServices.history,
    quickNavigationScope: navigationScope,
    sourceRevision: storageSnapshot.capabilityRevision,
    linkTargets: browserContentServices.linkTargets,
    rowHeight,
    initialTabViewMode,
    disabled: settingsOpen || mobileSettingsOpen,
    isActive: activePaneId === "left",
    isCompanionPaired: companion.status === "paired",
    nativeSmbEditCapability: companionNativeEdit.nativeSmbEditCapability,
    onCompanionNativeOpenFeedback: showCompanionNativeOpenFeedback,
    onNavigatePath: (path) => leftPathNavigateRef.current(path),
    onNavigateConnection: (connectionId) => leftConnectionNavigateRef.current(connectionId),
    onNavigateDirectory: (connectionId, path) => leftDirectoryNavigateRef.current(connectionId, path),
    onNavigateVirtualLocation: (location) => leftVirtualLocationNavigateRef.current(location),
    onResolveRouteLocation: (path, archiveLocation) => leftRouteLocationResolveRef.current(path, archiveLocation),
    onOpenViewer: (info) => openViewerRef.current("left", info),
    isLocationMonitoredElsewhere: (connectionId, path) =>
      Boolean(
        isDualModeRef.current &&
          rightPaneRef.current.monitoredLocation?.connectionId === connectionId &&
          rightPaneRef.current.monitoredLocation.path === path
      ),
    onDirectoryContentsChanged: (location) => refreshCapturedContentLocationRef.current(location),
    onItemRemoved: removeSearchResults,
    onItemRenamed: renameSearchResults,
    getCatalogState,
    onTabSessionChange: (event) => leftTabSessionChangeRef.current(event),
  });

  // Right pane — always instantiated (React hooks rule: no conditional hooks),
  // but only renders in dual mode. Disabled when not in dual mode.
  const rightPane = useFileBrowserPane({
    connections: allConnections,
    contentProviders: browserContentServices.providers,
    storageRegistry: browserContentServices.registry,
    history: browserContentServices.history,
    quickNavigationScope: navigationScope,
    sourceRevision: storageSnapshot.capabilityRevision,
    linkTargets: browserContentServices.linkTargets,
    rowHeight,
    initialTabViewMode,
    disabled: settingsOpen || mobileSettingsOpen || paneMode === "single",
    isActive: activePaneId === "right" && paneMode === "dual",
    isCompanionPaired: companion.status === "paired",
    nativeSmbEditCapability: companionNativeEdit.nativeSmbEditCapability,
    onCompanionNativeOpenFeedback: showCompanionNativeOpenFeedback,
    onNavigatePath: (path) => rightPathNavigateRef.current(path),
    onNavigateConnection: (connectionId) => rightConnectionNavigateRef.current(connectionId),
    onNavigateDirectory: (connectionId, path) => rightDirectoryNavigateRef.current(connectionId, path),
    onNavigateVirtualLocation: (location) => rightVirtualLocationNavigateRef.current(location),
    onResolveRouteLocation: (path, archiveLocation) => rightRouteLocationResolveRef.current(path, archiveLocation),
    onOpenViewer: (info) => openViewerRef.current("right", info),
    isLocationMonitoredElsewhere: (connectionId, path) =>
      Boolean(leftPaneRef.current.monitoredLocation?.connectionId === connectionId && leftPaneRef.current.monitoredLocation.path === path),
    onDirectoryContentsChanged: (location) => refreshCapturedContentLocationRef.current(location),
    onItemRemoved: removeSearchResults,
    onItemRenamed: renameSearchResults,
    getCatalogState,
    onTabSessionChange: (event) => rightTabSessionChangeRef.current(event),
  });
  const leftPaneRef = React.useRef(leftPane);
  const rightPaneRef = React.useRef(rightPane);
  leftPaneRef.current = leftPane;
  rightPaneRef.current = rightPane;
  const [viewerLeaveGuard, setViewerLeaveGuard] = useState<ViewerLeaveGuard | null>(null);
  openViewerRef.current = (paneId, info) => workspaceRef.current?.openViewer(paneId, info);

  /**
   * Active pane — the pane that receives keyboard input and toolbar actions.
   * In single-pane mode, always the left pane. In dual mode, whichever has focus.
   */
  const isDualMode = paneMode === "dual" && !useCompactLayout;
  const isDualModeRef = React.useRef(isDualMode);
  isDualModeRef.current = isDualMode;
  const effectiveActivePaneId = isDualMode ? activePaneId : "left";
  const effectiveActivePaneIdRef = React.useRef(effectiveActivePaneId);
  effectiveActivePaneIdRef.current = effectiveActivePaneId;
  const activePane = effectiveActivePaneId === "left" ? leftPane : rightPane;
  const getPaneForId = useCallback((paneId: PaneId) => (paneId === "left" ? leftPaneRef.current : rightPaneRef.current), []);
  const cancelFileShare = useCallback(() => {
    fileShareRequestRef.current?.controller.abort();
    fileShareRequestRef.current = null;
    setFileShareState(null);
  }, []);
  useEffect(() => {
    const request = fileShareRequestRef.current;
    if (!request || fileShareState?.status === "sharing") return;
    const pane = request.paneId === "left" ? leftPane : rightPane;
    if (
      pane.selectedTabId !== request.tabId ||
      !areSameContentLocations(pane.currentLocation, request.location) ||
      (request.selectedPaths &&
        (pane.selectedFiles.size !== request.selectedPaths.length || request.selectedPaths.some((path) => !pane.selectedFiles.has(path))))
    ) {
      cancelFileShare();
    }
  }, [cancelFileShare, fileShareState?.status, leftPane, rightPane]);
  useEffect(
    () => () => {
      fileShareRequestRef.current?.controller.abort();
      fileShareRequestRef.current = null;
    },
    []
  );
  const contentOperationEnvironment = useMemo(
    () => ({
      isCompanionPaired: companion.status === "paired",
      nativeSmbEditCapability: companionNativeEdit.nativeSmbEditCapability,
      storageRegistry: browserContentServices.registry,
      archiveOperations: browserContentServices.archiveOperations,
      history: browserContentServices.history,
    }),
    [
      browserContentServices.archiveOperations,
      browserContentServices.history,
      browserContentServices.registry,
      companion.status,
      companionNativeEdit.nativeSmbEditCapability,
    ]
  );
  const {
    startBrowserUpload,
    cancelUpload,
    deferDirectoryChange,
    resolveUploadConflict,
    uploadConflict,
    uploadProgress,
    uploadPreparing,
    uploadSessionActive,
  } = useBrowserUpload({
    blocked: copyMoveDialogOpen || conflictDialogOpen,
    connections: allConnections,
    environment: contentOperationEnvironment,
    getPaneForId,
    registry: browserContentServices.registry,
    resolvePolicy: targetResolutionPolicyForConflictResolution,
    showNotice: setTransferNotice,
    t,
  });
  const getOperationPolicyContext = useCallback(
    (paneId: PaneId = effectiveActivePaneIdRef.current): FileOperationPolicyContext => {
      const pane = getPaneForId(paneId);
      const focusedFile = pane.sortedFiles[pane.focusedIndex];
      const focusedItem = focusedFile ? pane.getItemsByPaths([getFileRowIdentity(focusedFile)])[0] : undefined;
      return { paneId, items: pane.getEffectiveSelection(), focusedItem };
    },
    [getPaneForId]
  );
  const getCapturedDestination = useCallback(
    (paneId: PaneId): CapturedDestination => {
      const destinationPaneId: PaneId = isDualModeRef.current ? (paneId === "left" ? "right" : "left") : paneId;
      const destinationPane = getPaneForId(destinationPaneId);
      return { paneId: destinationPaneId, location: destinationPane.isSearchSelected() ? null : destinationPane.currentLocation };
    },
    [getPaneForId]
  );
  const activateOperationPane = useCallback((paneId: PaneId) => {
    if (isDualModeRef.current) setActivePaneId(paneId);
  }, []);

  const handleFileOperationDialogExited = useCallback(() => {
    if (!useCompactLayout) {
      activePane.listContainerEl?.focus({ preventScroll: true });
    }
  }, [activePane.listContainerEl, useCompactLayout]);
  const quickBarPane = quickBarPaneId === "right" && isDualMode ? rightPane : leftPane;
  const quickBarInputRef = quickBarPane.searchInputRef;
  const activeHealthConnections = useMemo(
    () => (isDualMode ? [leftPane.connectionId, rightPane.connectionId] : [leftPane.connectionId]),
    [isDualMode, leftPane.connectionId, rightPane.connectionId]
  );
  const systemHealth = useSystemHealthMonitoring({
    authenticated: true,
    activeConnectionIds: activeHealthConnections,
    dialogOpen: systemHealthDialogOpen,
    companionStatus: companion.status,
    companionLifecycleStatus,
  });

  useEffect(() => {
    if (!systemHealth.visible && systemHealthDialogOpen) {
      setSystemHealthDialogOpen(false);
    }
  }, [systemHealth.visible, systemHealthDialogOpen]);

  const openSystemHealth = useCallback((restoreFocusEl: HTMLElement | null) => {
    setSystemHealthRestoreFocusEl(restoreFocusEl);
    setSystemHealthDialogOpen(true);
  }, []);

  const viewerOverlayOpen = Boolean(leftPane.viewInfo || rightPane.viewInfo);
  const browserOverlayOpen =
    settingsOpen ||
    mobileSettingsOpen ||
    drawerOpen ||
    showHelp ||
    systemHealthDialogOpen ||
    companionStatusDialogOpen ||
    viewerOverlayOpen ||
    leftPane.deleteDialogOpen ||
    leftPane.renameDialogOpen ||
    leftPane.createDialogOpen ||
    rightPane.deleteDialogOpen ||
    rightPane.renameDialogOpen ||
    rightPane.createDialogOpen ||
    copyMoveDialogOpen ||
    conflictDialogOpen ||
    uploadConflict !== null ||
    archiveWorkflowDialogOpen;
  const handleBrowserEscape = useCallback(() => {
    activePane.handleClose();
    activePane.listContainerEl?.focus({ preventScroll: true });
  }, [activePane]);
  const handleBrowserKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "Escape" || event.defaultPrevented || browserOverlayOpen) {
        return;
      }

      const target = event.target;
      if (!(target instanceof Element) || !event.currentTarget.contains(target) || target.closest(TEXT_ENTRY_SELECTOR)) {
        return;
      }

      event.preventDefault();
      handleBrowserEscape();
    },
    [browserOverlayOpen, handleBrowserEscape]
  );
  const isBrowserBrowsing = !settingsOpen && !mobileSettingsOpen && !activePane.viewInfo;
  const activePaneFocusedFile = activePane.focusedIndex >= 0 ? activePane.sortedFiles[activePane.focusedIndex] : undefined;
  const quickBarFocusedFile = quickBarPane.focusedIndex >= 0 ? quickBarPane.sortedFiles[quickBarPane.focusedIndex] : undefined;
  const activePaneIsArchive = !activePane.isSearchTab && activePane.archiveLocation !== null;
  const activePaneFocusedItem = activePaneFocusedFile
    ? activePane.getItemsByPaths([getFileRowIdentity(activePaneFocusedFile)])[0]
    : undefined;
  const quickBarFocusedItem = quickBarFocusedFile ? quickBarPane.getItemsByPaths([getFileRowIdentity(quickBarFocusedFile)])[0] : undefined;
  const activePaneCanOpenInApp = getItemActionAvailability({
    item: activePaneFocusedItem,
    nativeAppCapability: activePane.contentCapabilities.openInNativeApp,
    isCompanionPaired: companion.status === "paired",
    environment: contentOperationEnvironment,
  }).canOpenInNativeApp;
  const quickBarCanOpenInApp = getItemActionAvailability({
    item: quickBarFocusedItem,
    nativeAppCapability: quickBarPane.contentCapabilities.openInNativeApp,
    isCompanionPaired: companion.status === "paired",
    environment: contentOperationEnvironment,
  }).canOpenInNativeApp;
  const getArchiveExtractionShortcutAvailability = useCallback(
    (source: VirtualLocation, destination: ContentLocation | null): FileListShortcutAvailability => {
      if (!destination) return unavailableFileListShortcut("search-destination");
      if (destination.kind !== "physical") {
        return unavailableFileListShortcut("unsupported-destination");
      }
      if (isConnectionReadOnly(getConnectionById(allConnections, destination.connectionId))) {
        return unavailableFileListShortcut("read-only-location");
      }
      const availability = getArchiveExtractionAvailability(browserContentServices.providers, source, destination);
      if (availability.available) {
        return AVAILABLE_FILE_LIST_SHORTCUT;
      }
      return unavailableFileListShortcut(availability.reason === "invalid-destination" ? "read-only-location" : "unsupported-source");
    },
    [allConnections, browserContentServices.providers]
  );
  const getArchiveExtractionSourceForContext = useCallback(
    (context: FileOperationPolicyContext): VirtualLocation | null => {
      const focusedItem = context.focusedItem;
      if (!focusedItem || focusedItem.entry.type !== FileType.FILE || focusedItem.handle.kind !== "physical") return null;
      const providerId = browserContentServices.providers.getVirtualProviderIdForFilename(focusedItem.entry.name);
      if (!providerId) return null;
      const source = virtualLocation(
        providerId,
        focusedItem.handle.location.connectionId,
        physicalLocation(focusedItem.handle.location.connectionId, focusedItem.handle.path),
        ""
      );
      return browserContentServices.providers.getCapabilities(source).extract ? source : null;
    },
    [browserContentServices.providers]
  );
  const getFileListShortcutAvailability = useCallback(
    (action: FileListShortcutAction, context: FileOperationPolicyContext = getOperationPolicyContext()): FileListShortcutAvailability => {
      const sourcePane = getPaneForId(context.paneId);
      const isSearch = sourcePane.isSearchSelected();
      if (isSearch && (action === "new-directory" || action === "new-file" || action === "upload" || action === "create-archive")) {
        return unavailableFileListShortcut("search-results-location");
      }
      if ((action === "copy" || action === "move") && uploadSessionActive) {
        return unavailableFileListShortcut("interaction-blocked");
      }
      if (action === "refresh") {
        if (isSearch) return unavailableFileListShortcut("search-refresh");
        return isBrowserBrowsing ? AVAILABLE_FILE_LIST_SHORTCUT : unavailableFileListShortcut("interaction-blocked");
      }

      // Search rows have different parents, so their actions use the real location of each item.
      // Rename applies to the focused item, even if other items are checked.
      const sourceItem = action === "rename" ? context.focusedItem : (context.items[0] ?? context.focusedItem);
      const sourceLocation = (isSearch && sourceItem?.handle.location) || sourcePane.currentLocation;
      const sourceIsArchive = sourceLocation.kind === "virtual";
      const sourcePaneReadOnly =
        !browserContentServices.providers.getCapabilities(sourceLocation).mutate ||
        isConnectionReadOnly(getConnectionById(allConnections, sourceLocation.connectionId));
      const destination = getCapturedDestination(context.paneId).location;
      const archiveExtractionSource = getArchiveExtractionSourceForContext(context);

      if (action === "delete" || action === "rename") {
        if (isSearch) {
          const targets = action === "delete" || !context.focusedItem ? context.items : [context.focusedItem];
          if (targets.length === 0) return unavailableFileListShortcut("no-focused-item");
          if (targets.some((item) => item.handle.kind === "virtual")) return unavailableFileListShortcut("search-archive-members");
        } else if (sourceIsArchive) return unavailableFileListShortcut("archive-content-immutable");
        if (sourcePaneReadOnly) return unavailableFileListShortcut("read-only-location");
        return context.focusedItem ? AVAILABLE_FILE_LIST_SHORTCUT : unavailableFileListShortcut("no-focused-item");
      }

      if (action === "new-directory" || action === "new-file") {
        if (sourceIsArchive) return unavailableFileListShortcut("archive-content-immutable");
        const availability = getCreateContentItemAvailability(sourceLocation, contentOperationEnvironment);
        return availability.available
          ? AVAILABLE_FILE_LIST_SHORTCUT
          : unavailableFileListShortcut(mapContentOperationReason(availability.reason));
      }

      if (action === "upload") {
        if (uploadSessionActive || copyMoveDialogOpen || conflictDialogOpen) return unavailableFileListShortcut("interaction-blocked");
        if (sourceIsArchive) return unavailableFileListShortcut("archive-content-immutable");
        if (sourcePaneReadOnly) return unavailableFileListShortcut("read-only-location");
        if (sourceLocation.kind !== "physical" || !isConnectionWritable(getConnectionById(allConnections, sourceLocation.connectionId)))
          return unavailableFileListShortcut("unsupported-destination");
        if (isLocalDrive(sourceLocation.connectionId) && !contentOperationEnvironment.isCompanionPaired)
          return unavailableFileListShortcut("companion-unavailable");
        return AVAILABLE_FILE_LIST_SHORTCUT;
      }

      if (action === "share") {
        if (!useCompactLayout || !supportsNativeShare()) return unavailableFileListShortcut("share-unsupported");
        if (fileShareState) return unavailableFileListShortcut("interaction-blocked");
        const selected = context.items.length ? context.items : context.focusedItem ? [context.focusedItem] : [];
        if (!selected.length) return unavailableFileListShortcut("no-selection");
        if (selected.some((item) => item.entry.type !== FileType.FILE || item.entry.link_target?.target?.type === FileType.DIRECTORY))
          return unavailableFileListShortcut("share-files-only");
        if (selected.some((item) => !item.entry.is_readable)) return unavailableFileListShortcut("unsupported-source");
        if (isLocalDrive(sourceLocation.connectionId) && !contentOperationEnvironment.isCompanionPaired)
          return unavailableFileListShortcut("companion-unavailable");
        return browserContentServices.providers.getCapabilities(sourceLocation).read
          ? AVAILABLE_FILE_LIST_SHORTCUT
          : unavailableFileListShortcut("unsupported-source");
      }

      if (action === "download") {
        if (isDownloading) return unavailableFileListShortcut("interaction-blocked");
        const selected = context.items.length ? context.items : context.focusedItem ? [context.focusedItem] : [];
        if (!selected.length) return unavailableFileListShortcut("no-selection");
        if (selected.some((item) => !item.entry.is_readable)) return unavailableFileListShortcut("unsupported-source");
        if (isLocalDrive(sourceLocation.connectionId) && !contentOperationEnvironment.isCompanionPaired)
          return unavailableFileListShortcut("companion-unavailable");
        if (selected.length === 1 && selected[0]!.entry.type === FileType.FILE) {
          return selected[0]!.handle.kind === "physical" || selected[0]!.handle.location.providerId === "zip"
            ? AVAILABLE_FILE_LIST_SHORTCUT
            : unavailableFileListShortcut("unsupported-source");
        }
        const sourcesReason = isSearch ? "search-download-sources" : "unsupported-source";
        if (selected.some((item) => item.handle.kind !== sourceLocation.kind)) return unavailableFileListShortcut(sourcesReason);
        if (sourceLocation.kind === "virtual") {
          if (
            sourceLocation.providerId !== "zip" ||
            selected.some(
              (item) =>
                item.handle.kind !== "virtual" ||
                item.handle.location.providerId !== "zip" ||
                item.handle.location.source.path !== sourceLocation.source.path ||
                getBrowseParentPath(item.handle.path) !== sourceLocation.path
            )
          )
            return unavailableFileListShortcut(sourcesReason);
          return AVAILABLE_FILE_LIST_SHORTCUT;
        }
        if (
          selected.some(
            (item) =>
              item.handle.location.connectionId !== sourceLocation.connectionId ||
              getBrowseParentPath(item.handle.path) !== sourceLocation.path
          )
        )
          return unavailableFileListShortcut(sourcesReason);
        return AVAILABLE_FILE_LIST_SHORTCUT;
      }

      if (action === "copy" || action === "move") {
        if (!isDualMode) return unavailableFileListShortcut("dual-pane-required");
        if (context.items.length === 0) return unavailableFileListShortcut("no-selection");
        if (!destination) return unavailableFileListShortcut("search-destination");
        const memberCount = context.items.filter((item) => item.handle.kind === "virtual").length;
        if (memberCount > 0) {
          if (action === "move") return unavailableFileListShortcut(isSearch ? "search-archive-members" : "archive-content-immutable");
          const archiveLocation = getCommonArchiveLocation(context.items);
          if (!archiveLocation) return unavailableFileListShortcut("search-mixed-sources");
          const unavailableMember = context.items.find((item) => !item.entry.is_readable);
          if (unavailableMember)
            return unavailableFileListShortcut(
              unavailableMember.entry.archive_entry_state === "blocked" ? "encrypted-archive-member" : "unsupported-archive-compression"
            );
          return getArchiveExtractionShortcutAvailability(archiveLocation, destination);
        }
        const unavailable = context.items
          .map((item) => getTransferAvailability({ kind: action, source: item.handle, destination }, contentOperationEnvironment))
          .find((availability) => !availability.available);
        return unavailable ? unavailableFileListShortcut(mapContentOperationReason(unavailable.reason)) : AVAILABLE_FILE_LIST_SHORTCUT;
      }

      if (action === "create-archive") {
        if (!destination) return unavailableFileListShortcut("search-destination");
        const availability = getCreateContainerAvailability(
          { sources: context.items.map((item) => item.handle), destination },
          contentOperationEnvironment
        );
        return availability.available
          ? AVAILABLE_FILE_LIST_SHORTCUT
          : unavailableFileListShortcut(mapContentOperationReason(availability.reason));
      }

      if (!context.focusedItem) return unavailableFileListShortcut("no-selection");
      if (archiveExtractionSource === null) return unavailableFileListShortcut("unsupported-source");
      const extractionDestination = isDualMode
        ? destination
        : physicalLocation(archiveExtractionSource.source.connectionId, getBrowseParentPath(archiveExtractionSource.source.path));
      return getArchiveExtractionShortcutAvailability(archiveExtractionSource, extractionDestination);
    },
    [
      allConnections,
      browserContentServices.providers,
      contentOperationEnvironment,
      conflictDialogOpen,
      copyMoveDialogOpen,
      getArchiveExtractionSourceForContext,
      getArchiveExtractionShortcutAvailability,
      getCapturedDestination,
      getOperationPolicyContext,
      getPaneForId,
      isBrowserBrowsing,
      isDualMode,
      isDownloading,
      fileShareState,
      uploadSessionActive,
      useCompactLayout,
    ]
  );
  const getUnavailableShortcutMessage = useCallback(
    (action: FileListShortcutAction, reason: FileListShortcutUnavailableReason): string => {
      if (isSearchUnavailableReason(reason)) return t(SEARCH_UNAVAILABLE_MESSAGE_KEYS[reason]);
      if (reason === "dual-pane-required") return t("fileBrowser.unavailableShortcuts.dualPaneRequired");
      if (reason === "archive-content-immutable") return t("fileBrowser.unavailableShortcuts.archiveContentImmutable");
      if (reason === "encrypted-archive-member") return t("fileBrowser.archiveMembers.encrypted");
      if (reason === "unsupported-archive-compression") return t("fileBrowser.archiveMembers.unsupportedCompression");
      if (reason === "read-only-location") return t("fileBrowser.unavailableShortcuts.readOnlyLocation");
      if (reason === "companion-unavailable") return t("fileBrowser.unavailableShortcuts.companionUnavailable");
      if (reason === "interaction-blocked") return t("fileBrowser.unavailableShortcuts.interactionBlocked");
      if (reason === "share-files-only") return t("fileBrowser.share.filesOnly");
      if (reason === "share-unsupported") return t("viewer.share.unsupported");
      if (reason === "no-focused-item")
        return t(`fileBrowser.unavailableShortcuts.${action === "delete" ? "selectItemToDelete" : "selectItemToRename"}`);
      if (reason === "no-selection") {
        if (action === "share") return t("fileBrowser.share.selectFiles");
        if (action === "download") return t("fileBrowser.unavailableShortcuts.selectItemsToDownload");
        if (action === "create-archive") return t("fileBrowser.unavailableShortcuts.selectItemsToArchive");
        if (action === "extract-archive") return t("fileBrowser.unavailableShortcuts.selectArchiveToExtract");
        return t(`fileBrowser.unavailableShortcuts.${action === "move" ? "selectItemsToMove" : "selectItemsToCopy"}`);
      }
      if (action === "extract-archive" && reason === "unsupported-source")
        return t("fileBrowser.unavailableShortcuts.selectArchiveToExtract");
      if (action === "copy" && activePaneIsArchive) return t("fileBrowser.unavailableShortcuts.archiveExtractionUnavailable");
      return t(`fileBrowser.unavailableShortcuts.${reason === "unsupported-destination" ? "destinationUnavailable" : "sourceUnavailable"}`);
    },
    [activePaneIsArchive, t]
  );
  const isActiveFileListKeyboardTarget = useCallback((): boolean => {
    if (
      settingsOpen ||
      mobileSettingsOpen ||
      drawerOpen ||
      showHelp ||
      systemHealthDialogOpen ||
      viewerOverlayOpen ||
      activePane.deleteDialogOpen ||
      activePane.renameDialogOpen ||
      activePane.createDialogOpen ||
      copyMoveDialogOpen ||
      conflictDialogOpen ||
      archiveWorkflowDialogOpen
    ) {
      return false;
    }
    const activeElement = document.activeElement;
    const listContainer = activePane.listContainerEl;
    return Boolean(
      listContainer && activeElement instanceof Element && (activeElement === listContainer || listContainer.contains(activeElement))
    );
  }, [
    activePane.createDialogOpen,
    activePane.deleteDialogOpen,
    activePane.listContainerEl,
    activePane.renameDialogOpen,
    archiveWorkflowDialogOpen,
    conflictDialogOpen,
    copyMoveDialogOpen,
    drawerOpen,
    mobileSettingsOpen,
    settingsOpen,
    showHelp,
    systemHealthDialogOpen,
    viewerOverlayOpen,
  ]);
  const handleUnavailableShortcut = useCallback(
    (action: FileListShortcutAction, event: KeyboardEvent): boolean => {
      if (event.repeat || !isActiveFileListKeyboardTarget()) return false;
      const availability = getFileListShortcutAvailability(action);
      if (availability.available) return false;
      const message = getUnavailableShortcutMessage(action, availability.reason);
      setUnavailableShortcutNotice((current) => ({ id: (current?.id ?? 0) + 1, message }));
      return true;
    },
    [getFileListShortcutAvailability, getUnavailableShortcutMessage, isActiveFileListKeyboardTarget]
  );
  const viewingPane = leftPane.viewInfo ? leftPane : rightPane;
  const viewedFile = viewingPane.viewInfo;
  const followsChanges = (viewedFile?.viewerId === "markdown" || viewedFile?.viewerId === "text") && !viewedFile.virtualSource;
  const viewedConnectionId = followsChanges ? (viewedFile.connectionId ?? viewingPane.connectionId) : "";
  const viewedFolderPath = followsChanges ? parentFolder(viewedFile.path) : "";
  /** A link can open a file in a folder that no pane shows. */
  const viewedFolder = useMemo(
    () => ({ connectionId: viewedConnectionId, path: viewedFolderPath }),
    [viewedConnectionId, viewedFolderPath]
  );
  const hasVisibleLocalDrive =
    Boolean(viewedConnectionId && isLocalDrive(viewedConnectionId)) ||
    Boolean(leftPane.connectionId && isLocalDrive(leftPane.connectionId)) ||
    Boolean(isDualMode && rightPane.connectionId && isLocalDrive(rightPane.connectionId));

  useEffect(() => {
    if ((!isDualMode || !rightPane.connectionId) && quickBarPaneId === "right") {
      setQuickBarPaneId("left");
    }
  }, [isDualMode, quickBarPaneId, rightPane.connectionId]);

  useEffect(() => {
    const refreshQuickBarHistory = () => {
      if ((quickBarMode === "file-search" || quickBarMode === "navigate") && document.activeElement === quickBarInputRef.current) {
        setQuickBarRefreshToken((current) => current + 1);
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") {
        refreshQuickBarHistory();
      }
    };
    window.addEventListener(RECENT_FILES_CHANGED_EVENT, refreshQuickBarHistory);
    window.addEventListener(RECENT_DIRECTORIES_CHANGED_EVENT, refreshQuickBarHistory);
    window.addEventListener("focus", refreshQuickBarHistory);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.removeEventListener(RECENT_FILES_CHANGED_EVENT, refreshQuickBarHistory);
      window.removeEventListener(RECENT_DIRECTORIES_CHANGED_EVENT, refreshQuickBarHistory);
      window.removeEventListener("focus", refreshQuickBarHistory);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [quickBarInputRef, quickBarMode]);

  const refreshVisiblePanesAfterRecovery = useCallback(() => {
    if (leftPane.connectionIdRef.current) {
      void leftPane.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
    }

    if (paneMode === "dual" && rightPane.connectionIdRef.current) {
      void rightPane.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
    }
  }, [leftPane, paneMode, rightPane]);

  const refreshPanesOnAvailability = React.useEffectEvent(refreshVisiblePanesAfterRecovery);

  useEffect(() => {
    let previousStatus = getBackendAvailabilitySnapshot().status;
    return subscribeBackendAvailability(() => {
      const currentStatus = getBackendAvailabilitySnapshot().status;
      const recovered = currentStatus === "available" && previousStatus !== "available";
      previousStatus = currentStatus;
      if (recovered) refreshPanesOnAvailability();
    });
  }, []);

  useEffect(() => {
    return subscribeBackendRecoveryConfirmed(({ availabilityChanged }) => {
      if (!availabilityChanged) refreshVisiblePanesAfterRecovery();
    });
  }, [refreshVisiblePanesAfterRecovery]);

  const restoreInitialRecoverySnapshot = useCallback(() => {
    const snapshot = initialRecoverySnapshotRef.current;
    if (!snapshot || !workspaceClaim || hasHydratedRecoverySnapshotRef.current) {
      return;
    }

    hasHydratedRecoverySnapshotRef.current = true;

    const savedTabsRecord = workspaceClaim.record;
    if (!hasHydratedPaneTabsRef.current) {
      hasHydratedPaneTabsRef.current = true;
      if (savedTabsRecord) {
        const mergedRecoveryConnections = mergeConnections(snapshot.connections, companion.drives);
        const restoredTabs = resolveRestoredWorkspaceTabs(
          savedTabsRecord,
          currentRoute,
          mergedRecoveryConnections,
          workspaceClaim.fromClosed
        );
        unresolvedTabTargetsRef.current = restoredTabs.unresolvedTargets;
        leftPane.hydrateTabs(restoredTabs.left, { focusList: false });
        if (restoredTabs.right) {
          rightPane.hydrateTabs(restoredTabs.right, { focusList: false });
        }
      }
    }
    workspaceClaim.markHydrated();
    setPaneTabsHydrated(true);

    if (snapshot.routeUrl === getLocation().pathname + getLocation().search) {
      if (snapshot.left) leftPane.restoreRecoverySnapshot(snapshot.left);
      if (snapshot.right) rightPane.restoreRecoverySnapshot(snapshot.right);
    }
    setRecoveryPhase("ready");
  }, [companion.drives, currentRoute, getLocation, leftPane, rightPane, workspaceClaim]);

  useEffect(() => {
    restoreInitialRecoverySnapshot();
  }, [restoreInitialRecoverySnapshot]);

  useEffect(() => {
    if (catalogSnapshotBlocked) {
      return;
    }
    const leftSnapshot = leftPane.captureRecoverySnapshot();
    if (!leftSnapshot || leftPane.loading || leftPane.error || leftPane.listingFailed) {
      return;
    }

    const leftTarget = buildBrowseRouteTarget(
      leftSnapshot.connectionId,
      leftSnapshot.path,
      allConnections,
      toVirtualRouteLocation(leftSnapshot.archiveLocation ?? null)
    );
    if (!leftTarget) {
      return;
    }

    const rightSnapshot =
      paneMode === "dual" && !rightPane.loading && !rightPane.error && !rightPane.listingFailed
        ? rightPane.captureRecoverySnapshot()
        : null;
    const rightTarget =
      rightSnapshot === null
        ? null
        : buildBrowseRouteTarget(
            rightSnapshot.connectionId,
            rightSnapshot.path,
            allConnections,
            toVirtualRouteLocation(rightSnapshot.archiveLocation ?? null)
          );

    const paneRoute = { left: leftTarget, right: rightTarget, activePaneId: rightTarget ? activePaneId : ("left" as const) };
    if (
      serializeBrowseRoute(paneRoute) !==
      serializeBrowseRoute({ left: currentRoute.left, right: currentRoute.right, activePaneId: currentRoute.activePaneId })
    )
      return;
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: getLocation().pathname + getLocation().search,
      activePaneId: rightTarget ? activePaneId : "left",
      paneMode: rightTarget ? "dual" : "single",
      connections,
      left: { ...leftSnapshot, viewInfo: null },
      right: rightSnapshot ? { ...rightSnapshot, viewInfo: null } : null,
    });
  }, [
    activePaneId,
    allConnections,
    catalogSnapshotBlocked,
    connections,
    currentRoute,
    getLocation,
    leftPane.error,
    leftPane.listingFailed,
    leftPane.loading,
    paneMode,
    rightPane.error,
    rightPane.listingFailed,
    rightPane.loading,
    leftPane,
    rightPane,
  ]);

  // ──────────────────────────────────────────────────────────────────────────
  // API & Data Loading (Global)
  // ──────────────────────────────────────────────────────────────────────────

  /** The tabs of a history entry. The lookup is newer than the state: it has the tab that the last visit really used. */
  const readEntryTabs = useCallback(
    ({ key, state }: Location) => tabHistoryByLocationKeyRef.current.get(key) ?? readPaneTabHistoryState(state),
    []
  );

  const getFolderTabId = useCallback(
    (paneId: PaneId): string => {
      const pane = getPaneForId(paneId);
      if (!pane.isSearchSelected()) return pane.selectedTabIdRef.current;
      return (
        folderBindingsRef.current[paneId]?.tabId ??
        pane.getTabSummaries().find((tab) => tab.searchTitle === undefined)?.id ??
        pane.selectedTabIdRef.current
      );
    },
    [getPaneForId]
  );

  const getPaneTabMetadata = useCallback(
    (hasRightPane: boolean): PaneTabHistoryMetadata => ({
      leftTabId: getFolderTabId("left"),
      rightTabId: hasRightPane ? getFolderTabId("right") : null,
    }),
    [getFolderTabId]
  );

  const navigateToBrowseState = useCallback(
    (nextRoute: BrowseRouteState, options?: { replace?: boolean; tabMetadata?: PaneTabHistoryMetadata }) => {
      const actualLocation = getLocation();
      const actualRoute = parseBrowseRoute({ ...params, path: params["*"], searchParams: new URLSearchParams(actualLocation.search) });
      const nextUrl = serializeBrowseRoute({
        ...nextRoute,
        extraSearch: nextRoute.extraSearch ?? currentRoute.extraSearch,
        ...(options?.replace
          ? { viewer: nextRoute.viewer ?? actualRoute.viewer, settings: nextRoute.settings ?? currentRoute.settings }
          : {}),
      });
      const nextMeta = options?.tabMetadata ?? getPaneTabMetadata(nextRoute.right !== null);
      const recordFolderBindings = () => {
        // A pane that shows a folder is already at its new binding. The user can select a search before the route commits.
        for (const [paneId, tabId] of [
          ["left", nextMeta.leftTabId],
          ["right", nextMeta.rightTabId],
        ] as const) {
          const target = nextRoute[paneId];
          if (target && !getPaneForId(paneId).isSearchSelected()) folderBindingsRef.current[paneId] = { target, tabId };
        }
      };
      const currentUrl = actualLocation.pathname + actualLocation.search;
      if (currentUrl === nextUrl) {
        if (options?.replace) {
          recordFolderBindings();
          const existingMeta = readPaneTabHistoryState(actualLocation.state);
          const metaMatches =
            existingMeta !== null && existingMeta.leftTabId === nextMeta.leftTabId && existingMeta.rightTabId === nextMeta.rightTabId;
          tabHistoryByLocationKeyRef.current.set(actualLocation.key, nextMeta);
          if (!metaMatches) {
            navigate(nextUrl + actualLocation.hash, {
              replace: true,
              state: withPaneTabHistoryState(actualLocation.state, nextMeta),
            });
          }
        }
        return;
      }

      recordFolderBindings();
      navigate(nextUrl + actualLocation.hash, {
        replace: options?.replace ?? false,
        state: withPaneTabHistoryState(actualLocation.state, nextMeta),
      });
    },
    [currentRoute, getLocation, getPaneForId, getPaneTabMetadata, navigate, params]
  );

  /** The folder target that a route records for a pane. A search root is not a folder location. */
  const getPaneFolderTarget = useCallback(
    (paneId: PaneId): BrowseRouteTarget | null => {
      const pane = getPaneForId(paneId);
      if (pane.isSearchSelected()) return folderBindingsRef.current[paneId]?.target ?? null;
      return buildBrowseRouteTarget(
        pane.connectionIdRef.current,
        pane.currentPathRef.current,
        allConnections,
        toVirtualRouteLocation(pane.archiveLocationRef.current)
      );
    },
    [allConnections, getPaneForId]
  );

  const getCurrentLeftTarget = useCallback(() => getPaneFolderTarget("left"), [getPaneFolderTarget]);

  const getCurrentRightTarget = useCallback(
    () => (paneMode === "dual" ? getPaneFolderTarget("right") : null),
    [getPaneFolderTarget, paneMode]
  );

  /** The folder that a pane shows. It is null while a search covers the folder. */
  const getSettledPaneTarget = useCallback(
    (paneId: PaneId) => {
      const pane = paneId === "left" ? leftPane : rightPane;
      if (pane.isSearchTab || pane.loading || pane.error) return null;
      const target = paneId === "left" ? getCurrentLeftTarget() : getCurrentRightTarget();
      const routeTarget = paneId === "left" ? currentRoute.left : currentRoute.right;
      return target && routeTarget && isSameFolderTarget(target, routeTarget) ? target : null;
    },
    [currentRoute.left, currentRoute.right, getCurrentLeftTarget, getCurrentRightTarget, leftPane, rightPane]
  );
  const canCopyWorkspace = (paneId: PaneId) =>
    !browserOverlayOpen && paneTabsHydrated && Boolean(getPaneForId(paneId).isSearchTab || getSettledPaneTarget(paneId));
  const canOpenLocationInNewTab = canCopyWorkspace(effectiveActivePaneId);
  const canOpenQuickBarLocationInNewTab = canCopyWorkspace(quickBarPaneId === "right" && isDualMode ? "right" : "left");
  const canMatchPaneLocations = !browserOverlayOpen && isDualMode && Boolean(getSettledPaneTarget("left") && getSettledPaneTarget("right"));

  const handleOpenLocationInNewTab = useCallback(() => {
    if (browserOverlayOpen || !paneTabsHydrated) return;
    const url = stageWorkspaceCopy({
      paneMode,
      activePaneId,
      leftTabs: leftPane.getTabSummaries(),
      leftSelectedTabId: leftPane.selectedTabIdRef.current,
      rightTabs: rightPane.getTabSummaries(),
      rightSelectedTabId: rightPane.selectedTabIdRef.current,
      connections: allConnections,
      fallbackTargets: unresolvedTabTargetsRef.current,
    });
    if (url) openExternalUrl(url);
    else setWorkspaceCopyNotice("copyOpenFailed");
  }, [activePaneId, allConnections, browserOverlayOpen, leftPane, paneMode, paneTabsHydrated, rightPane]);

  const handleMatchPaneLocation = useCallback(
    (destinationPaneId: PaneId) => {
      if (!canMatchPaneLocations) return;
      if (areSameContentLocations(getPaneForId("left").currentLocation, getPaneForId("right").currentLocation)) return;
      const source = getSettledPaneTarget(destinationPaneId === "left" ? "right" : "left");
      if (!source) return;
      navigateToBrowseState({ left: source, right: source, activePaneId: effectiveActivePaneId });
    },
    [canMatchPaneLocations, effectiveActivePaneId, getPaneForId, getSettledPaneTarget, navigateToBrowseState]
  );

  const handleUnavailableLocationShortcut = useCallback(
    (event: KeyboardEvent, requiresDualPane: boolean): boolean => {
      if (event.repeat || !isActiveFileListKeyboardTarget()) return false;
      const message = t(
        requiresDualPane && !isDualMode
          ? "fileBrowser.unavailableShortcuts.dualPaneRequired"
          : "fileBrowser.unavailableShortcuts.locationUnavailable"
      );
      setUnavailableShortcutNotice((current) => ({ id: (current?.id ?? 0) + 1, message }));
      return true;
    },
    [isActiveFileListKeyboardTarget, isDualMode, t]
  );

  const navigateLeftPane = useCallback(
    (connectionId: string, path: string, options?: { replace?: boolean; activePaneId?: PaneId }) => {
      const leftTarget = buildBrowseRouteTarget(connectionId, path, allConnections);
      if (!leftTarget) {
        navigate("/browse", { replace: options?.replace ?? false });
        return;
      }

      const rightTarget =
        getCurrentRightTarget() ??
        (!currentRoute.left && !useCompactLayout && readFileBrowserPaneModePreference() === "dual" ? leftTarget : null);
      navigateToBrowseState(
        {
          left: leftTarget,
          right: rightTarget,
          activePaneId: rightTarget ? (options?.activePaneId ?? activePaneId) : "left",
        },
        options
      );
    },
    [activePaneId, allConnections, currentRoute.left, getCurrentRightTarget, navigate, navigateToBrowseState, useCompactLayout]
  );

  const navigateRightPane = useCallback(
    (connectionId: string, path: string, options?: { replace?: boolean; activePaneId?: PaneId }) => {
      const leftTarget = getCurrentLeftTarget();
      const rightTarget = buildBrowseRouteTarget(connectionId, path, allConnections);
      if (!leftTarget || !rightTarget) {
        return;
      }

      navigateToBrowseState(
        {
          left: leftTarget,
          right: rightTarget,
          activePaneId: options?.activePaneId ?? activePaneId,
        },
        options
      );
    },
    [activePaneId, allConnections, getCurrentLeftTarget, navigateToBrowseState]
  );

  const navigateLeftVirtualLocation = useCallback(
    (virtualLocation: VirtualRouteLocation | null) => {
      const leftTarget = buildBrowseRouteTarget(
        leftPane.connectionIdRef.current,
        leftPane.currentPathRef.current,
        allConnections,
        virtualLocation
      );
      if (!leftTarget) {
        return;
      }

      const rightTarget = getCurrentRightTarget();
      navigateToBrowseState({ left: leftTarget, right: rightTarget, activePaneId: "left" });
    },
    [allConnections, getCurrentRightTarget, leftPane, navigateToBrowseState]
  );

  const navigateRightVirtualLocation = useCallback(
    (virtualLocation: VirtualRouteLocation | null) => {
      const leftTarget = getCurrentLeftTarget();
      const rightTarget = buildBrowseRouteTarget(
        rightPane.connectionIdRef.current,
        rightPane.currentPathRef.current,
        allConnections,
        virtualLocation
      );
      if (!leftTarget || !rightTarget) {
        return;
      }

      navigateToBrowseState({ left: leftTarget, right: rightTarget, activePaneId: "right" });
    },
    [allConnections, getCurrentLeftTarget, navigateToBrowseState, rightPane]
  );

  const resolveLeftRouteLocation = useCallback(
    (path: string, archiveLocation: ArchiveLocation | null) => {
      const leftTarget = buildBrowseRouteTarget(
        leftPane.connectionIdRef.current,
        path,
        allConnections,
        toVirtualRouteLocation(archiveLocation)
      );
      if (!leftTarget) {
        return;
      }

      navigateToBrowseState({ left: leftTarget, right: getCurrentRightTarget(), activePaneId }, { replace: true });
    },
    [activePaneId, allConnections, getCurrentRightTarget, leftPane, navigateToBrowseState]
  );

  const resolveRightRouteLocation = useCallback(
    (path: string, archiveLocation: ArchiveLocation | null) => {
      const leftTarget = getCurrentLeftTarget();
      const rightTarget = buildBrowseRouteTarget(
        rightPane.connectionIdRef.current,
        path,
        allConnections,
        toVirtualRouteLocation(archiveLocation)
      );
      if (!leftTarget || !rightTarget) {
        return;
      }

      navigateToBrowseState({ left: leftTarget, right: rightTarget, activePaneId }, { replace: true });
    },
    [activePaneId, allConnections, getCurrentLeftTarget, navigateToBrowseState, rightPane]
  );

  const replaceActivePaneInRoute = useCallback(
    (nextActivePaneId: PaneId) => {
      const leftTarget = getCurrentLeftTarget();
      const rightTarget = getCurrentRightTarget();
      if (!leftTarget || !rightTarget) {
        return;
      }

      setActivePaneId(nextActivePaneId);
      navigateToBrowseState(
        {
          left: leftTarget,
          right: rightTarget,
          activePaneId: nextActivePaneId,
        },
        { replace: true }
      );
    },
    [getCurrentLeftTarget, getCurrentRightTarget, navigateToBrowseState]
  );

  leftPathNavigateRef.current = (path) => {
    const connectionId = leftPane.connectionIdRef.current;
    if (!connectionId) {
      return;
    }

    navigateLeftPane(connectionId, path, { activePaneId: "left" });
  };

  rightPathNavigateRef.current = (path) => {
    const connectionId = rightPane.connectionIdRef.current;
    if (!connectionId) {
      return;
    }

    navigateRightPane(connectionId, path, { activePaneId: "right" });
  };

  leftConnectionNavigateRef.current = (connectionId) => {
    navigateLeftPane(connectionId, "", { activePaneId: paneMode === "dual" ? activePaneId : "left" });
  };

  rightConnectionNavigateRef.current = (connectionId) => {
    navigateRightPane(connectionId, "", { activePaneId: "right" });
  };

  leftDirectoryNavigateRef.current = (connectionId, path) => {
    navigateLeftPane(connectionId, path, { activePaneId: "left" });
  };

  rightDirectoryNavigateRef.current = (connectionId, path) => {
    navigateRightPane(connectionId, path, { activePaneId: "right" });
  };

  leftVirtualLocationNavigateRef.current = navigateLeftVirtualLocation;
  rightVirtualLocationNavigateRef.current = navigateRightVirtualLocation;
  leftRouteLocationResolveRef.current = resolveLeftRouteLocation;
  rightRouteLocationResolveRef.current = resolveRightRouteLocation;

  leftTabSessionChangeRef.current = ({ selectedTabId }) => {
    const leftTarget = getCurrentLeftTarget() ?? unresolvedTabTargetsRef.current.get(selectedTabId);
    if (!leftTarget) {
      return;
    }
    const rightTarget = getCurrentRightTarget();
    navigateToBrowseState(
      {
        left: leftTarget,
        right: rightTarget,
        activePaneId: rightTarget ? activePaneId : "left",
      },
      { replace: true }
    );
  };

  rightTabSessionChangeRef.current = ({ selectedTabId }) => {
    if (paneMode !== "dual") {
      return;
    }
    const leftTarget = getCurrentLeftTarget();
    const rightTarget = getCurrentRightTarget() ?? unresolvedTabTargetsRef.current.get(selectedTabId);
    if (!leftTarget || !rightTarget) {
      return;
    }
    navigateToBrowseState({ left: leftTarget, right: rightTarget, activePaneId }, { replace: true });
  };

  const leftApplyLocation = leftPane.applyLocation;
  const rightApplyLocation = rightPane.applyLocation;
  const leftListContainerEl = leftPane.listContainerEl;
  const rightListContainerEl = rightPane.listContainerEl;

  const seedRightPaneFromLeftIfSameDirectory = useCallback(() => {
    const leftConnectionId = leftPane.connectionIdRef.current;
    const leftPath = leftPane.currentPathRef.current;

    if (!leftConnectionId || leftPane.isSearchSelected() || leftPane.loading || leftPane.error) {
      return;
    }

    rightPane.seedDirectorySnapshot(leftConnectionId, leftPath, leftPane.files);
  }, [
    leftPane.connectionIdRef,
    leftPane.currentPathRef,
    leftPane.error,
    leftPane.files,
    leftPane.isSearchSelected,
    leftPane.loading,
    rightPane,
  ]);

  const reconcileBootstrapRoute = useCallback(
    (loadedConnections: Connection[], persistedSelectedConnectionId: string | null) => {
      if ((params.targetType || params.targetId) && !currentRoute.left) {
        navigate("/browse", { replace: true });
        return;
      }

      if (currentRoute.left?.kind === "smb" && !loadedConnections.some((connection) => connection.slug === currentRoute.left?.targetId)) {
        navigate("/browse", { replace: true });
        return;
      }

      if (currentRoute.right?.kind === "smb" && !loadedConnections.some((connection) => connection.slug === currentRoute.right?.targetId)) {
        navigateToBrowseState(
          {
            left: currentRoute.left,
            right: null,
            activePaneId: "left",
          },
          { replace: true }
        );
        return;
      }

      if (currentRoute.left) {
        return;
      }

      const savedTabsRecord = workspaceClaim?.record;
      if (savedTabsRecord) {
        const savedRoute = getStoredWorkspaceRoute(savedTabsRecord);
        if (resolveBrowseRouteTarget(savedRoute.left, loadedConnections)) {
          const rightTarget = resolveBrowseRouteTarget(savedRoute.right, loadedConnections) ? savedRoute.right : null;
          navigateToBrowseState(
            {
              left: savedRoute.left,
              right: rightTarget,
              activePaneId: rightTarget ? savedRoute.activePaneId : "left",
            },
            {
              replace: true,
              tabMetadata: {
                leftTabId: savedTabsRecord.left.selectedTabId,
                rightTabId: rightTarget ? (savedTabsRecord.right?.selectedTabId ?? null) : null,
              },
            }
          );
          return;
        }
      }

      const savedConnectionId = persistedSelectedConnectionId ?? readSelectedConnectionIdPreference();
      const autoSelectedConnectionId =
        savedConnectionId &&
        (isLocalDrive(savedConnectionId) || loadedConnections.some((connection) => connection.id === savedConnectionId))
          ? savedConnectionId
          : loadedConnections[0]?.id;

      if (autoSelectedConnectionId) {
        const target = buildBrowseRouteTarget(autoSelectedConnectionId, "", mergeConnections(loadedConnections, companion.drives));
        navigateToBrowseState(
          {
            left: target,
            right: !useCompactLayout && readFileBrowserPaneModePreference() === "dual" ? target : null,
            activePaneId: "left",
          },
          { replace: true }
        );
      }
    },
    [
      companion.drives,
      currentRoute.left,
      currentRoute.right,
      navigate,
      navigateToBrowseState,
      params.targetId,
      params.targetType,
      useCompactLayout,
      workspaceClaim,
    ]
  );

  const [bootstrapRoute, setBootstrapRoute] = useState<{ connections: Connection[]; selectedConnectionId: string | null } | null>(null);
  useEffect(() => {
    if (!workspaceClaim || !bootstrapRoute) return;
    reconcileBootstrapRoute(bootstrapRoute.connections, bootstrapRoute.selectedConnectionId);
    setBootstrapRoute(null);
    setLoadingConnections(false);
  }, [bootstrapRoute, reconcileBootstrapRoute, workspaceClaim]);

  /**
   * loadConnections
   *
   * `bootstrap` is allowed to change route/loading UI for a cold start.
   * `background-revalidate` refreshes connection metadata without disturbing the current browser UI.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: setConnectionId and setError are stable React state setters from the pane hook
  const loadConnections = useCallback(
    async (mode: "bootstrap" | "background-revalidate") => {
      const preserveVisibleUi = mode === "background-revalidate";
      let bootstrapNeedsReconcile = false;
      const requestLogin = () => {
        if (!workspaceMountedRef.current) return;
        const current = getLocation();
        navigate(loginPath(current.pathname + current.search), {
          replace: new URLSearchParams(current.search).has(WORKSPACE_COPY_QUERY_KEY),
        });
      };

      try {
        if (!preserveVisibleUi) {
          setLoadingConnections(true);
          setBootstrapConnectionError(null);
        }

        const token = authSession.getAccessToken();
        if (!token && !isWorkspaceCopy) {
          const { isAuthRequired } = await import("../services/authConfig");
          const authRequired = await isAuthRequired();
          if (!workspaceMountedRef.current) return;
          if (authRequired) {
            if (!preserveVisibleUi) {
              requestLogin();
            }
            return;
          }
        }

        await logger.initializeBackendTracing();

        await refreshCurrentUserSettings();
        const persistedSelectedConnectionId = getConfirmedCurrentUserSetting("browser.selected_connection_id") ?? null;
        const legacyViewMode = getConfirmedCurrentUserSetting("browser.file_browser_view_mode") ?? DEFAULT_TAB_VIEW_MODE;
        setInitialTabViewMode((current) => current ?? legacyViewMode);

        const smbSeqAtStart = smbCatalogSeqRef.current;
        const data = await browserContentServices.connections.getConnections();
        if (!workspaceMountedRef.current) return;
        if (smbCatalogSeqRef.current !== smbSeqAtStart || catalogRefreshStateRef.current.smb.pendingIds.size > 0) {
          return;
        }
        confirmedConnectionsRef.current = data;
        setConnections(data);
        void deleteObsoleteNoteData(data.map((connection) => connection.id));

        if (preserveVisibleUi) {
          return;
        }

        bootstrapNeedsReconcile = true;
        setBootstrapRoute({ connections: data, selectedConnectionId: persistedSelectedConnectionId });
      } catch (err: unknown) {
        logger.error("Error loading connections", { error: err }, "browser");
        if (preserveVisibleUi || !workspaceMountedRef.current) return;
        if (isApiError(err)) {
          if (err.response?.status === 401) {
            requestLogin();
          } else if (err.response?.status === 403) {
            setBootstrapConnectionError("Access denied. Please contact an administrator to configure connections.");
          } else {
            setBootstrapConnectionError(t("settings.connectionManagement.notifications.loadFailed"));
          }
        } else {
          setBootstrapConnectionError(t("settings.connectionManagement.notifications.loadFailed"));
        }
      } finally {
        if (workspaceMountedRef.current && !preserveVisibleUi && !bootstrapNeedsReconcile) {
          setLoadingConnections(false);
        }
      }
    },
    [getLocation, isWorkspaceCopy, navigate, t]
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Component Lifecycle Effects
  // ──────────────────────────────────────────────────────────────────────────

  useEffect(() => {
    scheduleRuntimeWarmup();
  }, []);

  useLayoutEffect(() => {
    workspaceMountedRef.current = true;
    return () => {
      workspaceMountedRef.current = false;
    };
  }, []);

  // Initial load - run once on mount.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally run only once on mount to avoid aborting requests
  useEffect(() => {
    if (hasStartedInitialConnectionLoadRef.current) {
      return;
    }

    hasStartedInitialConnectionLoadRef.current = true;
    const initialLoadMode = initialRecoverySnapshotRef.current !== null ? "background-revalidate" : "bootstrap";
    void loadConnections(initialLoadMode);
  }, []);

  /**
   * Makes the one restoration decision for each pane: select the search that a viewer entry was opened from, keep the
   * selected search if the folder binding did not change, or restore the folder. A repeated call for the same entry
   * does nothing, so the viewer can request the decision before the effect of the same navigation runs.
   */
  const syncRoute = (
    nextResolvedRoute: typeof resolvedRoute,
    applyLeft: typeof leftApplyLocation,
    applyRight: typeof rightApplyLocation
  ) => {
    if (!workspaceClaim) return;
    const latestLocation = getLocation();
    const entryRoute = parseBrowseLocation(latestLocation);
    const entryTabs = hasHydratedPaneTabsRef.current ? readEntryTabs(latestLocation) : null;
    const getNextBinding = (paneId: PaneId): PaneFolderBinding | null => {
      const target = entryRoute[paneId];
      return target ? { target, tabId: (paneId === "left" ? entryTabs?.leftTabId : entryTabs?.rightTabId) ?? null } : null;
    };
    const nextBindings = { left: getNextBinding("left"), right: getNextBinding("right") };

    const origin = viewerOrigins.get(latestLocation.key);
    const originPane = origin && getPaneForId(origin.paneId);
    const isOriginSelected =
      !origin ||
      !originPane ||
      (origin.isSearch && originPane.hasOpenSearchTab(origin.tabId)
        ? originPane.selectedTabIdRef.current === origin.tabId
        : !originPane.isSearchSelected());
    const syncInputs = [nextResolvedRoute, applyLeft, applyRight, workspaceClaim];
    const isApplied =
      isOriginSelected &&
      syncInputs.every((input, index) => input === lastRouteSyncRef.current[index]) &&
      isSameFolderBinding(folderBindingsRef.current.left, nextBindings.left) &&
      (nextBindings.right === null || isSameFolderBinding(folderBindingsRef.current.right, nextBindings.right));
    if (isApplied) return;
    lastRouteSyncRef.current = syncInputs;

    if (!hasHydratedPaneTabsRef.current && nextResolvedRoute.left) {
      hasHydratedPaneTabsRef.current = true;
      const savedTabsRecord = workspaceClaim.record;
      if (savedTabsRecord) {
        const restoredTabs = resolveRestoredWorkspaceTabs(savedTabsRecord, currentRoute, allConnections, workspaceClaim.fromClosed);
        unresolvedTabTargetsRef.current = restoredTabs.unresolvedTargets;
        leftPaneRef.current.hydrateTabs(restoredTabs.left, { focusList: false });
        if (restoredTabs.right) {
          rightPaneRef.current.hydrateTabs(restoredTabs.right, { focusList: false });
        }
      }
      workspaceClaim.markHydrated();
      setPaneTabsHydrated(true);
    }

    const routeSyncToken = routeSyncTokenRef.current + 1;
    routeSyncTokenRef.current = routeSyncToken;

    const restorePane = (paneId: PaneId, restoreFolder: (options: { targetTabId?: string | null; preserveViewer: boolean }) => void) => {
      const pane = getPaneForId(paneId);
      const nextBinding = nextBindings[paneId];
      if (origin?.paneId === paneId) {
        if (origin.isSearch && pane.hasOpenSearchTab(origin.tabId)) {
          if (pane.selectedTabIdRef.current !== origin.tabId) pane.selectTab(origin.tabId, { focusList: false, notifyRoute: false });
          return;
        }
      } else if (pane.isSearchSelected() && isSameFolderBinding(folderBindingsRef.current[paneId], nextBinding)) {
        return;
      }
      restoreFolder({ targetTabId: nextBinding?.tabId, preserveViewer: entryRoute.viewer?.paneId === paneId });
    };

    if (nextResolvedRoute.left || !leftPaneRef.current.connectionIdRef.current.startsWith("missing-smb:")) {
      restorePane("left", (restoreOptions) =>
        applyLeft(nextResolvedRoute.left?.connectionId ?? "", nextResolvedRoute.left?.path ?? "", routeSyncToken, restoreOptions)
      );
    }
    const resolvedRight = nextResolvedRoute.right;
    if (resolvedRight) {
      restorePane("right", (restoreOptions) => applyRight(resolvedRight.connectionId, resolvedRight.path, routeSyncToken, restoreOptions));
    }

    const nextPaneMode: PaneMode = nextResolvedRoute.right ? "dual" : "single";
    const nextActivePaneId: PaneId = nextResolvedRoute.right ? nextResolvedRoute.activePaneId : "left";

    setPaneMode((currentPaneMode) => (currentPaneMode === nextPaneMode ? currentPaneMode : nextPaneMode));
    setActivePaneId((currentActivePaneId) => (currentActivePaneId === nextActivePaneId ? currentActivePaneId : nextActivePaneId));

    if (nextResolvedRoute.left && !useCompactLayout) {
      setFileBrowserPaneModePreference(nextPaneMode);
    }
    try {
      localStorage.setItem(ACTIVE_PANE_STORAGE_KEY, nextActivePaneId);
    } catch (error) {
      logger.debug("Cannot store the active pane preference", { error }, "browser");
    }

    // Record the tab that shows the folder now. The tab in the entry can be closed.
    for (const paneId of ["left", "right"] as const) {
      const binding = nextBindings[paneId];
      if (!binding) continue;
      const pane = getPaneForId(paneId);
      const tabId = pane.isSearchSelected()
        ? (binding.tabId ?? folderBindingsRef.current[paneId]?.tabId ?? null)
        : pane.selectedTabIdRef.current;
      folderBindingsRef.current[paneId] = { target: binding.target, tabId };
    }
    const { left, right } = folderBindingsRef.current;
    if (nextResolvedRoute.left && left?.tabId) {
      tabHistoryByLocationKeyRef.current.set(latestLocation.key, {
        leftTabId: left.tabId,
        rightTabId: nextResolvedRoute.right ? (right?.tabId ?? null) : null,
      });
    }

    if (pendingPaneFocusRef.current !== nextActivePaneId) {
      pendingPaneFocusRef.current = null;
    }
  };
  requestPaneRestorationRef.current = () => {
    if (!loadingConnections && recoveryPhase === "ready") syncRoute(resolvedRoute, leftApplyLocation, rightApplyLocation);
  };
  const syncResolvedRoute = React.useEffectEvent(syncRoute);

  // A background refresh can remove a connection without a settings change. The results of its searches are then unusable.
  // This effect must run before route synchronization, which keeps a selected search or restores the folder.
  useEffect(() => {
    if (loadingConnections || recoveryPhase !== "ready") return;
    const isUnavailable = (connectionId: string) => !allConnections.some((connection) => connection.id === connectionId);
    for (const pane of [leftPaneRef.current, rightPaneRef.current]) pane.closeSearchTabs(isUnavailable, { notifyRoute: false });
  }, [allConnections, loadingConnections, recoveryPhase]);

  useEffect(() => {
    if (!workspaceClaim || loadingConnections || recoveryPhase !== "ready") {
      return;
    }

    syncResolvedRoute(resolvedRoute, leftApplyLocation, rightApplyLocation);
  }, [leftApplyLocation, loadingConnections, recoveryPhase, resolvedRoute, rightApplyLocation, workspaceClaim]);

  const persistWorkspace = useCallback(() => {
    if (!workspaceClaim || !paneTabsHydrated || loadingConnections || recoveryPhase !== "ready" || !currentRoute.left) return;
    workspaceClaim.save(
      {
        paneMode,
        activePaneId,
        leftTabs: leftPane.tabs,
        leftSelectedTabId: leftPane.selectedTabId,
        rightTabs: rightPane.tabs,
        rightSelectedTabId: rightPane.selectedTabId,
        connections: allConnections,
        fallbackTargets: unresolvedTabTargetsRef.current,
      },
      (notify) => {
        if (notify) setTabStorageUnavailableNotice(true);
      }
    );
  }, [
    activePaneId,
    allConnections,
    currentRoute,
    leftPane.selectedTabId,
    leftPane.tabs,
    loadingConnections,
    paneMode,
    paneTabsHydrated,
    recoveryPhase,
    rightPane.selectedTabId,
    rightPane.tabs,
    workspaceClaim,
  ]);
  useEffect(() => {
    persistWorkspace();
    window.addEventListener("pagehide", persistWorkspace);
    return () => window.removeEventListener("pagehide", persistWorkspace);
  }, [persistWorkspace]);

  useEffect(() => {
    if (pendingPaneFocusRef.current !== activePaneId) {
      return;
    }

    window.setTimeout(() => {
      if (activePaneId === "right") {
        rightListContainerEl?.focus();
      } else {
        leftListContainerEl?.focus();
      }

      pendingPaneFocusRef.current = null;
    }, 0);
  }, [activePaneId, leftListContainerEl, rightListContainerEl]);

  // ──────────────────────────────────────────────────────────────────────────
  // WebSocket Real-Time Updates
  // ──────────────────────────────────────────────────────────────────────────

  const handleRealtimeDirectoryChange = (change: DirectoryChange) => {
    publishDirectoryChange(change);
    const deferReload = deferDirectoryChange(change.connectionId, change.path);
    leftPane.handleDirectoryChanged(change, { invalidateOnly: deferReload });
    rightPane.handleDirectoryChanged(change, { invalidateOnly: deferReload });
  };

  const handleSubscriptionReply = (ws: WebSocket, message: RealtimeMessage) => {
    if (message.type !== "subscribed" && message.type !== "subscription_error") return;
    const key = getDirectorySubscriptionKey(message.change);
    const request = subscriptionRequestsRef.current.get(key);
    if (request?.socket !== ws || request.requestId !== message.requestId) return;
    const requested = isLocalDrive(message.change.connectionId)
      ? companionAppliedSubscriptionsRef.current
      : serverAppliedSubscriptionsRef.current;
    if (!requested.has(key)) return;
    window.clearTimeout(request.timeoutId);
    if (message.type === "subscribed") {
      acknowledgedSubscriptionsRef.current.set(key, ws);
      // The folder could change before the subscription, for example while the connection was lost.
      publishDirectoryChange(message.change);
      leftPaneRef.current.handleDirectorySubscribed?.(message.change);
      rightPaneRef.current.handleDirectorySubscribed?.(message.change);
      return;
    }
    requested.delete(key);
    subscriptionRequestsRef.current.delete(key);
    acknowledgedSubscriptionsRef.current.delete(key);
    if (message.code === "directory_not_found") handleRealtimeDirectoryChange(message.change);
    else {
      leftPaneRef.current.handleDirectorySubscriptionError?.(message.change, message.code);
      rightPaneRef.current.handleDirectorySubscriptionError?.(message.change, message.code);
    }
  };

  const clearSocketSubscriptions = (socket: WebSocket) => {
    for (const [key, request] of subscriptionRequestsRef.current) {
      if (request.socket !== socket) continue;
      window.clearTimeout(request.timeoutId);
      subscriptionRequestsRef.current.delete(key);
      acknowledgedSubscriptionsRef.current.delete(key);
    }
  };

  const requestDirectorySubscription = React.useEffectEvent((socket: WebSocket, sub: DirectorySubscription) => {
    const requestId = randomUuid();
    const timeoutId = window.setTimeout(
      () =>
        handleSubscriptionReply(socket, {
          type: "subscription_error",
          change: sub,
          requestId,
          code: "directory_timeout",
        }),
      DIRECTORY_SUBSCRIPTION_ACK_TIMEOUT_MS
    );
    subscriptionRequestsRef.current.set(getDirectorySubscriptionKey(sub), { socket, requestId, timeoutId });
    socket.send(JSON.stringify({ action: "subscribe", connection_id: sub.connectionId, path: sub.path, request_id: requestId }));
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: The server notification owner lives for the workspace. Its pane handlers use stable refs.
  useEffect(() => {
    interface Attempt {
      socket: WebSocket;
      credentials: RequestCredentials;
      connectDeadline: number;
      connectTimer?: number;
      expiryTimer?: number;
      pingTimer?: number;
      pingDeadline?: number;
      lastPingAt?: number;
      openedAt?: number;
    }

    const lifetime = new AbortController();
    let activeAttempt: Attempt | null = null;
    let preparation: AbortController | null = null;
    let queuedWake: string | null = null;
    let retryTimer: number | null = null;
    let failures = 0;
    let backendAvailable = getBackendAvailabilitySnapshot().status === "available";
    let requiredProbeSequence = backendAvailable ? null : getBackendProbeSequence();

    const scheduleRetry = (reason: string, countFailure = true) => {
      if (lifetime.signal.aborted || retryTimer !== null) return;
      const delay = SERVER_WEBSOCKET_RECONNECT_DELAYS_MS[Math.min(failures, SERVER_WEBSOCKET_RECONNECT_DELAYS_MS.length - 1)];
      if (countFailure) failures += 1;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        wake(reason);
      }, delay);
    };

    const clearAttempt = (attempt: Attempt) => {
      if (activeAttempt !== attempt) return;
      activeAttempt = null;
      const { socket } = attempt;
      window.clearTimeout(attempt.connectTimer);
      window.clearTimeout(attempt.expiryTimer);
      window.clearTimeout(attempt.pingTimer);
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      clearSocketSubscriptions(socket);
      serverAppliedSubscriptionsRef.current = new Map();
      setServerDirectoryWs((current) => (current === socket ? null : current));
      if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) socket.close();
    };

    const failAttempt = (attempt: Attempt, reason: string, policyViolation = false) => {
      if (activeAttempt !== attempt) return;
      if (attempt.openedAt !== undefined && Date.now() - attempt.openedAt >= SERVER_WEBSOCKET_STABILITY_MS) failures = 0;
      if (attempt.credentials.token === null && (attempt.openedAt === undefined || policyViolation)) {
        invalidateAnonymousAuthPolicy();
      }
      requiredProbeSequence = getBackendProbeSequence();
      clearAttempt(attempt);
      logger.warn("WebSocket disconnected; retry scheduled", { reason }, "websocket");
      scheduleRetry(reason);
    };

    const hasAccess = ({ credentials: { epoch, token, deadline } }: Attempt) =>
      authSession.getIdentity().epoch === epoch &&
      (deadline === null || deadline > Date.now()) &&
      (token === null ? getReadyRequestCredentials(epoch)?.token === null : authSession.getAccessToken() !== null);

    const armExpiry = (attempt: Attempt) => {
      if (activeAttempt !== attempt || attempt.credentials.deadline === null) return;
      const remaining = attempt.credentials.deadline - Date.now();
      if (remaining <= 0) {
        wake("credential-expiry");
      } else {
        attempt.expiryTimer = window.setTimeout(() => armExpiry(attempt), Math.min(remaining, MAX_REFRESH_DELAY_MS));
      }
    };

    const openConnection = (credentials: RequestCredentials, reason: string) => {
      const wsUrl = buildServerWebSocketUrl(window.location, credentials.token);
      const wsLogUrl = getSafeWebSocketLogUrl(wsUrl);

      logger.info("Connecting to WebSocket", { wsUrl: wsLogUrl, reason }, "websocket");
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        if (credentials.token === null) invalidateAnonymousAuthPolicy();
        requiredProbeSequence = getBackendProbeSequence();
        logger.warn("Could not start the WebSocket connection", { wsUrl: wsLogUrl }, "websocket");
        scheduleRetry("socket-construction");
        return;
      }
      const attempt: Attempt = { socket: ws, credentials, connectDeadline: Date.now() + SERVER_WEBSOCKET_CONNECT_TIMEOUT_MS };
      activeAttempt = attempt;
      attempt.connectTimer = window.setTimeout(() => failAttempt(attempt, "connect-timeout"), SERVER_WEBSOCKET_CONNECT_TIMEOUT_MS);
      armExpiry(attempt);

      ws.onopen = () => {
        if (activeAttempt !== attempt) return;
        if (!hasAccess(attempt) || Date.now() >= attempt.connectDeadline) {
          wake("late-open");
          return;
        }
        window.clearTimeout(attempt.connectTimer);
        attempt.openedAt = Date.now();
        if (backendAvailable) requiredProbeSequence = null;
        logger.info("WebSocket connected", { wsUrl: wsLogUrl }, "websocket");
        setServerDirectoryWs(ws);
      };

      ws.onmessage = (event) => {
        if (activeAttempt !== attempt || attempt.openedAt === undefined) return;
        if (!hasAccess(attempt)) {
          wake("credentials-changed");
          return;
        }
        const message = parseRealtimeMessage(event.data);
        if (!message) {
          logger.warn("Ignoring malformed WebSocket message", undefined, "websocket");
          return;
        }
        if (message.type === "pong") {
          if (attempt.pingDeadline !== undefined && Date.now() >= attempt.pingDeadline) {
            failAttempt(attempt, "pong-timeout");
            return;
          }
          window.clearTimeout(attempt.pingTimer);
          attempt.pingDeadline = undefined;
          return;
        }
        handleSubscriptionReply(ws, message);
        if (
          message.type === "directory_changed" &&
          acknowledgedSubscriptionsRef.current.get(getDirectorySubscriptionKey(message.change)) === ws
        ) {
          handleRealtimeDirectoryChange(message.change);
        } else if (message.type === "transfer_progress") {
          if (message.transferAttemptId === activeTransferAttemptRef.current && message.bytesTransferred >= 0) {
            setCopyMoveTransferProgress({
              bytesTransferred: message.bytesTransferred,
              totalBytes: message.totalBytes,
              itemName: message.itemName,
            });
          }
        }
      };

      ws.onerror = () => failAttempt(attempt, "socket-error");
      ws.onclose = (event) => failAttempt(attempt, "socket-close", event.code === WEBSOCKET_POLICY_VIOLATION_CODE);
    };

    const prepareConnection = async (reason: string) => {
      const controller = new AbortController();
      preparation = controller;
      const { signal } = controller;
      const { epoch } = authSession.getIdentity();
      const isAvailable = () => getBackendAvailabilitySnapshot().status === "available";
      try {
        const credentials = await getRequestCredentials(epoch, {
          signal,
          renew: document.visibilityState === "visible",
          respectRefreshSchedule: true,
        });
        if (signal.aborted || !credentials || !isAvailable()) return;

        const authCheck = getBackendAuthCheck(credentials);
        if (authCheck === "rejected") return;
        if (
          authCheck === "required" ||
          (requiredProbeSequence !== null && !hasSuccessfulBackendProbe(credentials, requiredProbeSequence))
        ) {
          const result = await probeBackend(credentials, signal);
          if (signal.aborted || !isAvailable()) return;
          const current = getReadyRequestCredentials(epoch);
          if (!current || current.token !== credentials.token) {
            queuedWake ??= "credentials-recheck";
            return;
          }
          if (!result.ok) {
            if (result.status === 401) {
              if (credentials.token === null) invalidateAnonymousAuthPolicy();
              if (document.visibilityState !== "visible") return;
            }
            scheduleRetry("probe-failure", false);
            return;
          }
        }

        // The probe can outlast the token, or an outage can start while it is in flight.
        const current = getReadyRequestCredentials(epoch);
        if (!current || current.token !== credentials.token || !isAvailable()) return;
        if (getBackendAuthCheck(current) !== "not-required") return;
        if (requiredProbeSequence !== null && !hasSuccessfulBackendProbe(current, requiredProbeSequence)) return;
        openConnection(current, reason);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof AuthSessionError) return; // The auth manager owns retry scheduling.
        logger.warn("Could not check access for the WebSocket connection", { reason }, "websocket");
        scheduleRetry("access-check-failure", false);
      } finally {
        preparation = null;
        const nextReason = queuedWake;
        queuedWake = null;
        if (nextReason !== null) wake(nextReason);
      }
    };

    const wake = (reason: string, checkLiveness = false) => {
      if (lifetime.signal.aborted) return;
      const attempt = activeAttempt;
      if (attempt !== null) {
        if (!hasAccess(attempt)) {
          clearAttempt(attempt);
        } else {
          const now = Date.now();
          if (attempt.openedAt === undefined && now >= attempt.connectDeadline) {
            failAttempt(attempt, "connect-timeout");
          } else if (attempt.pingDeadline !== undefined && now >= attempt.pingDeadline) {
            failAttempt(attempt, "pong-timeout");
          } else if (
            checkLiveness &&
            document.visibilityState === "visible" &&
            attempt.socket.readyState === WebSocket.OPEN &&
            attempt.pingDeadline === undefined &&
            now - (attempt.lastPingAt ?? -Infinity) >= SERVER_WEBSOCKET_PING_MIN_INTERVAL_MS
          ) {
            attempt.lastPingAt = now;
            attempt.pingDeadline = now + SERVER_WEBSOCKET_PONG_TIMEOUT_MS;
            attempt.pingTimer = window.setTimeout(() => failAttempt(attempt, "pong-timeout"), SERVER_WEBSOCKET_PONG_TIMEOUT_MS);
            try {
              attempt.socket.send(JSON.stringify({ action: "ping" }));
            } catch {
              failAttempt(attempt, "ping-failure");
            }
          } else if (attempt.socket.readyState === WebSocket.CLOSED || attempt.socket.readyState === WebSocket.CLOSING) {
            failAttempt(attempt, "socket-closed");
          }
          return;
        }
      }

      if (retryTimer !== null || !backendAvailable) return;
      if (preparation !== null) {
        queuedWake = reason;
        return;
      }
      void prepareConnection(reason);
    };

    const handleFocus = () => wake("window-focus", true);
    const handleVisibility = () => wake("visibility-change", document.visibilityState === "visible");
    const unsubscribeRecovery = subscribeBackendRecoveryReconnect(({ reason }) => wake(reason, true));
    const unsubscribeAvailability = subscribeBackendAvailability(() => {
      const available = getBackendAvailabilitySnapshot().status === "available";
      if (available === backendAvailable) return;
      backendAvailable = available;
      if (!available) {
        requiredProbeSequence = getBackendProbeSequence();
        preparation?.abort();
      } else {
        wake("backend-available");
      }
    });
    const unsubscribeCredentials = authSession.subscribeToCredentials(() => wake("credentials-changed"));
    const unsubscribeIdentity = authSession.subscribeToIdentity(() => {
      preparation?.abort();
      wake("session-changed");
    });
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    wake("initial");

    return () => {
      lifetime.abort();
      preparation?.abort();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (activeAttempt) clearAttempt(activeAttempt);
      unsubscribeAvailability();
      unsubscribeRecovery();
      unsubscribeCredentials();
      unsubscribeIdentity();
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  /**
   * Companion WebSocket for real-time local drive change notifications.
   *
   * Only connects when the companion is paired. Uses HMAC query-param auth
   * since the browser WebSocket API does not support custom headers.
   * Reconnects independently from the server WebSocket.
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: handleDirectoryChanged refs are stable; companion/local pane state drives connect/disconnect.
  useEffect(() => {
    if (companion.status !== "paired" || !hasVisibleLocalDrive) return;

    let disposed = false;
    let activeWs: WebSocket | null = null;
    let connectTimeoutId: number | null = null;

    const clearConnectTimeout = () => {
      if (connectTimeoutId !== null) {
        window.clearTimeout(connectTimeoutId);
        connectTimeoutId = null;
      }
    };

    const scheduleReconnect = () => {
      if (disposed || companionReconnectRef.current !== null) {
        return;
      }

      companionReconnectRef.current = window.setTimeout(() => {
        companionReconnectRef.current = null;
        void connectCompanionWs();
      }, COMPANION_WEBSOCKET_RECONNECT_DELAY_MS);
    };

    const connectCompanionWs = async () => {
      if (disposed) return;

      const wsUrl = await browserContentServices.connections.getCompanionWebSocketUrl();
      if (!wsUrl || disposed) return;

      logger.info("Connecting to companion WebSocket", { wsUrl: getSafeWebSocketLogUrl(wsUrl) }, "websocket");
      const ws = new WebSocket(wsUrl);
      activeWs = ws;

      const connectStartedAt = Date.now();
      clearConnectTimeout();
      connectTimeoutId = window.setTimeout(() => {
        if (disposed || activeWs !== ws || ws.readyState !== WebSocket.CONNECTING) {
          return;
        }

        logger.warn(
          "Companion WebSocket connection attempt timed out; closing stale socket before auth expires",
          {
            elapsedMs: Date.now() - connectStartedAt,
            timeoutMs: COMPANION_WEBSOCKET_CONNECT_TIMEOUT_MS,
          },
          "websocket"
        );
        ws.close();
      }, COMPANION_WEBSOCKET_CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        clearConnectTimeout();
        if (disposed) {
          ws.close();
          return;
        }
        logger.info("Companion WebSocket connected", {}, "websocket");
        companionWsRef.current = ws;
        setCompanionDirectoryWs(ws);
      };

      ws.onmessage = (event) => {
        if (disposed || activeWs !== ws) return;
        const message = parseRealtimeMessage(event.data);
        if (!message) {
          logger.warn("Ignoring malformed companion WebSocket message", undefined, "websocket");
          return;
        }
        handleSubscriptionReply(ws, message);
        if (
          message.type === "directory_changed" &&
          acknowledgedSubscriptionsRef.current.get(getDirectorySubscriptionKey(message.change)) === ws
        ) {
          handleRealtimeDirectoryChange(message.change);
        }
      };

      ws.onerror = (error) => {
        logger.error("Companion WebSocket error", { error: String(error) }, "websocket");
      };

      ws.onclose = () => {
        clearSocketSubscriptions(ws);
        if (activeWs !== ws) return;
        clearConnectTimeout();
        if (disposed) {
          if (activeWs === ws) {
            activeWs = null;
          }
          companionWsRef.current = null;
          companionAppliedSubscriptionsRef.current = new Map();
          setCompanionDirectoryWs((current) => (current === ws ? null : current));
          return;
        }

        logger.warn("Companion WebSocket disconnected", { willReconnect: !disposed }, "websocket");
        if (activeWs === ws) {
          activeWs = null;
        }
        companionWsRef.current = null;
        companionAppliedSubscriptionsRef.current = new Map();
        setCompanionDirectoryWs((current) => (current === ws ? null : current));

        scheduleReconnect();
      };
    };

    void connectCompanionWs();

    return () => {
      disposed = true;
      clearConnectTimeout();
      if (companionReconnectRef.current) {
        clearTimeout(companionReconnectRef.current);
        companionReconnectRef.current = null;
      }
      if (activeWs) {
        clearSocketSubscriptions(activeWs);
        activeWs.close();
        activeWs = null;
      }
      companionWsRef.current = null;
      companionAppliedSubscriptionsRef.current = new Map();
      setCompanionDirectoryWs(null);
    };
  }, [companion.status, hasVisibleLocalDrive]);

  useEffect(() => {
    if (!serverDirectoryWs) {
      serverAppliedSubscriptionsRef.current = new Map();
      return;
    }

    return () => {
      if (serverDirectoryWs.readyState === WebSocket.OPEN) {
        for (const sub of serverAppliedSubscriptionsRef.current.values()) {
          serverDirectoryWs.send(JSON.stringify({ action: "unsubscribe", connection_id: sub.connectionId, path: sub.path }));
        }
      }

      serverAppliedSubscriptionsRef.current = new Map();
    };
  }, [serverDirectoryWs]);

  // Subscribe/unsubscribe server-backed pane directories when the server
  // websocket changes or visible SMB targets change.
  useEffect(() => {
    if (serverDirectoryWs?.readyState !== WebSocket.OPEN) {
      return;
    }

    const desiredSubscriptions = collectDirectorySubscriptions({
      left: leftPane.monitoredLocation ?? { connectionId: "", path: "" },
      right: rightPane.monitoredLocation ?? { connectionId: "", path: "" },
      viewed: viewedFolder,
      isDualMode,
      includeLocalDrives: false,
    });
    const nextSubscriptions = createDirectorySubscriptionMap(desiredSubscriptions);
    const { removedSubscriptions, addedSubscriptions } = diffDirectorySubscriptions(
      serverAppliedSubscriptionsRef.current,
      nextSubscriptions
    );

    for (const sub of removedSubscriptions) {
      const key = getDirectorySubscriptionKey(sub);
      window.clearTimeout(subscriptionRequestsRef.current.get(key)?.timeoutId);
      subscriptionRequestsRef.current.delete(key);
      acknowledgedSubscriptionsRef.current.delete(key);
      serverDirectoryWs.send(JSON.stringify({ action: "unsubscribe", connection_id: sub.connectionId, path: sub.path }));
    }

    for (const sub of addedSubscriptions) {
      requestDirectorySubscription(serverDirectoryWs, sub);
    }

    serverAppliedSubscriptionsRef.current = nextSubscriptions;
  }, [leftPane.monitoredLocation, rightPane.monitoredLocation, viewedFolder, isDualMode, serverDirectoryWs]);

  useEffect(() => {
    if (!companionDirectoryWs) {
      companionAppliedSubscriptionsRef.current = new Map();
      return;
    }

    return () => {
      if (companionDirectoryWs.readyState === WebSocket.OPEN) {
        for (const sub of companionAppliedSubscriptionsRef.current.values()) {
          companionDirectoryWs.send(JSON.stringify({ action: "unsubscribe", connection_id: sub.connectionId, path: sub.path }));
        }
      }

      companionAppliedSubscriptionsRef.current = new Map();
    };
  }, [companionDirectoryWs]);

  // Subscribe/unsubscribe local-drive pane directories when the companion
  // websocket changes or visible local targets change.
  useEffect(() => {
    if (companionDirectoryWs?.readyState !== WebSocket.OPEN) {
      return;
    }

    const desiredSubscriptions = collectDirectorySubscriptions({
      left: leftPane.monitoredLocation ?? { connectionId: "", path: "" },
      right: rightPane.monitoredLocation ?? { connectionId: "", path: "" },
      viewed: viewedFolder,
      isDualMode,
      includeLocalDrives: true,
    });
    const nextSubscriptions = createDirectorySubscriptionMap(desiredSubscriptions);
    const { removedSubscriptions, addedSubscriptions } = diffDirectorySubscriptions(
      companionAppliedSubscriptionsRef.current,
      nextSubscriptions
    );

    for (const sub of removedSubscriptions) {
      const key = getDirectorySubscriptionKey(sub);
      window.clearTimeout(subscriptionRequestsRef.current.get(key)?.timeoutId);
      subscriptionRequestsRef.current.delete(key);
      acknowledgedSubscriptionsRef.current.delete(key);
      companionDirectoryWs.send(JSON.stringify({ action: "unsubscribe", connection_id: sub.connectionId, path: sub.path }));
    }

    for (const sub of addedSubscriptions) {
      requestDirectorySubscription(companionDirectoryWs, sub);
    }

    companionAppliedSubscriptionsRef.current = nextSubscriptions;
  }, [leftPane.monitoredLocation, rightPane.monitoredLocation, viewedFolder, isDualMode, companionDirectoryWs]);

  // ──────────────────────────────────────────────────────────────────────────
  // Dual-Pane Handlers
  // ──────────────────────────────────────────────────────────────────────────

  const getRetainedRightPaneTarget = useCallback(() => {
    const target = rightPane.connectionIdRef.current ? getPaneFolderTarget("right") : null;
    const connectionId = resolveBrowseRouteTarget(target, allConnections)?.connectionId;
    return allConnections.some((connection) => connection.id === connectionId) ? target : null;
  }, [allConnections, getPaneFolderTarget, rightPane.connectionIdRef]);

  /** Toggle between single and dual-pane mode while preserving retained right-pane tabs. */
  const handleToggleDualPane = useCallback(() => {
    const leftTarget = getCurrentLeftTarget();
    if (!leftTarget) {
      return;
    }

    if (!resolvedRoute.right) {
      const retainedRightTarget = getRetainedRightPaneTarget();
      if (!retainedRightTarget) {
        seedRightPaneFromLeftIfSameDirectory();
      }
      pendingPaneFocusRef.current = "right";
      navigateToBrowseState({ left: leftTarget, right: retainedRightTarget ?? leftTarget, activePaneId: "right" });
    } else {
      pendingPaneFocusRef.current = "left";
      navigateToBrowseState({ left: leftTarget, right: null, activePaneId: "left" });
    }
  }, [getCurrentLeftTarget, getRetainedRightPaneTarget, navigateToBrowseState, resolvedRoute.right, seedRightPaneFromLeftIfSameDirectory]);

  /** Switch focus to the other pane (Tab in dual mode). */
  const handleSwitchPane = useCallback(() => {
    if (!isDualMode) return;
    const currentId = effectiveActivePaneIdRef.current;
    const nextId: PaneId = currentId === "left" ? "right" : "left";
    replaceActivePaneInRoute(nextId);
    const nextPane = nextId === "left" ? leftPane : rightPane;
    setTimeout(() => nextPane.listContainerEl?.focus(), 0);
  }, [isDualMode, leftPane, replaceActivePaneInRoute, rightPane]);

  /** Focus the left pane. */
  const handleFocusLeftPane = useCallback(() => {
    if (paneMode === "dual") {
      replaceActivePaneInRoute("left");
    }
    setTimeout(() => leftPane.listContainerEl?.focus(), 0);
  }, [leftPane, paneMode, replaceActivePaneInRoute]);

  /** Focus the right pane. Opens dual mode if currently in single. */
  const handleFocusRightPane = useCallback(() => {
    const leftTarget = getCurrentLeftTarget();
    if (!leftTarget) {
      return;
    }

    if (paneMode === "single") {
      const retainedRightTarget = getRetainedRightPaneTarget();
      if (!retainedRightTarget) {
        seedRightPaneFromLeftIfSameDirectory();
      }
      navigateToBrowseState({ left: leftTarget, right: retainedRightTarget ?? leftTarget, activePaneId: "right" });
    } else {
      replaceActivePaneInRoute("right");
    }
    setTimeout(() => rightPane.listContainerEl?.focus(), 0);
  }, [
    getCurrentLeftTarget,
    getRetainedRightPaneTarget,
    navigateToBrowseState,
    paneMode,
    replaceActivePaneInRoute,
    rightPane,
    seedRightPaneFromLeftIfSameDirectory,
  ]);

  // ──────────────────────────────────────────────────────────────────────────
  // Pane Tab Workspace Handlers
  // ──────────────────────────────────────────────────────────────────────────

  const restoreActiveListFocus = useCallback(() => {
    const targetPane = effectiveActivePaneIdRef.current === "right" ? rightPaneRef.current : leftPaneRef.current;
    targetPane.listContainerEl?.focus({ preventScroll: true });
  }, []);

  const handleSelectPaneTab = useCallback(
    (paneId: PaneId, tabId: string) => {
      if (browserOverlayOpen) return;
      const targetPane = paneId === "right" ? rightPane : leftPane;
      const shouldMakeActive = isDualModeRef.current && effectiveActivePaneIdRef.current !== paneId;
      if (shouldMakeActive) {
        setActivePaneId(paneId);
      }
      targetPane.selectTab(tabId, { focusList: true, notifyRoute: false });

      const leftTarget = getCurrentLeftTarget();
      const rightTarget = paneMode === "dual" ? getCurrentRightTarget() : null;
      if (leftTarget) {
        navigateToBrowseState(
          {
            left: leftTarget,
            right: rightTarget,
            activePaneId: rightTarget ? (isDualModeRef.current ? paneId : activePaneId) : "left",
          },
          { replace: true }
        );
      }
    },
    [activePaneId, browserOverlayOpen, getCurrentLeftTarget, getCurrentRightTarget, leftPane, navigateToBrowseState, paneMode, rightPane]
  );

  const handleCreatePaneTab = useCallback(
    (paneId: PaneId) => {
      if (browserOverlayOpen) return;
      const targetPane = paneId === "right" ? rightPane : leftPane;
      if (!targetPane.connectionIdRef.current) return;
      if (isDualModeRef.current && effectiveActivePaneIdRef.current !== paneId) {
        setActivePaneId(paneId);
      }
      const createdId = targetPane.createTab({ focusList: true, notifyRoute: false });
      if (!createdId) return;

      const leftTarget = getCurrentLeftTarget();
      const rightTarget = paneMode === "dual" ? getCurrentRightTarget() : null;
      if (leftTarget) {
        navigateToBrowseState(
          {
            left: leftTarget,
            right: rightTarget,
            activePaneId: rightTarget ? (isDualModeRef.current ? paneId : activePaneId) : "left",
          },
          { replace: true }
        );
      }
    },
    [activePaneId, browserOverlayOpen, getCurrentLeftTarget, getCurrentRightTarget, leftPane, navigateToBrowseState, paneMode, rightPane]
  );

  /** Closes tabs, records them for Undo, and updates the route if the selected tab closed. */
  const closePaneTabs = useCallback(
    (paneId: PaneId, tabIds: readonly string[], options: { focusList: boolean; bulk: boolean }) => {
      const targetPane = getPaneForId(paneId);
      const result = targetPane.closeTabs(tabIds, { focusList: options.focusList, notifyRoute: false });
      if (!result.closed) {
        return;
      }

      const { entries, totalClosedCount, closedSearchCount, selectionChanged } = result;
      if (options.bulk || entries.length > 0) {
        setClosedTabRecord((previous) => ({
          paneId,
          entries,
          totalClosedCount,
          closedSearchCount,
          selectRestored: !options.bulk,
          occurrence: (previous?.occurrence ?? 0) + 1,
        }));
      }

      if (!selectionChanged) {
        // Closing background tabs must not make an inactive pane active or steal focus from the active pane.
        restoreActiveListFocus();
        return;
      }

      if (isDualModeRef.current && effectiveActivePaneIdRef.current !== paneId) {
        setActivePaneId(paneId);
      }

      const nextSelectedId = targetPane.selectedTabIdRef.current;
      const leftTarget =
        getCurrentLeftTarget() ?? (paneId === "left" ? (unresolvedTabTargetsRef.current.get(nextSelectedId) ?? null) : null);
      const rightTarget =
        paneMode === "dual"
          ? (getCurrentRightTarget() ?? (paneId === "right" ? (unresolvedTabTargetsRef.current.get(nextSelectedId) ?? null) : null))
          : null;
      if (leftTarget) {
        navigateToBrowseState(
          {
            left: leftTarget,
            right: rightTarget,
            activePaneId: rightTarget ? (isDualModeRef.current ? paneId : activePaneId) : "left",
          },
          { replace: true }
        );
      }
    },
    [activePaneId, getCurrentLeftTarget, getCurrentRightTarget, getPaneForId, navigateToBrowseState, paneMode, restoreActiveListFocus]
  );

  const handleClosePaneTab = useCallback(
    (paneId: PaneId, tabId: string, options?: { fromKeyboard?: boolean }) => {
      if (browserOverlayOpen) return;
      const targetPane = getPaneForId(paneId);
      if (targetPane.tabs.length <= 1 || getLastFolderTabId(targetPane.tabs) === tabId) {
        if (options?.fromKeyboard) {
          setUnavailableShortcutNotice((current) => ({
            id: (current?.id ?? 0) + 1,
            message: t("fileBrowser.unavailableShortcuts.lastTabProtected"),
          }));
        }
        return;
      }
      closePaneTabs(paneId, [tabId], { focusList: tabId === targetPane.selectedTabIdRef.current, bulk: false });
    },
    [browserOverlayOpen, closePaneTabs, getPaneForId, t]
  );

  const handleBulkClosePaneTabs = useCallback(
    (paneId: PaneId, scope: BulkTabCloseScope) => {
      if (browserOverlayOpen) return;
      closePaneTabs(paneId, getPaneForId(paneId).getBulkCloseTabIds(scope), { focusList: true, bulk: true });
    },
    [browserOverlayOpen, closePaneTabs, getPaneForId]
  );
  const handleCloseDuplicatePaneTabs = useCallback(
    (paneId: PaneId) => handleBulkClosePaneTabs(paneId, "duplicates"),
    [handleBulkClosePaneTabs]
  );
  const handleCloseOtherPaneTabs = useCallback((paneId: PaneId) => handleBulkClosePaneTabs(paneId, "others"), [handleBulkClosePaneTabs]);

  const handleSelectAdjacentPaneTab = useCallback(
    (paneId: PaneId, direction: "previous" | "next") => {
      if (browserOverlayOpen) return;
      const targetPane = getPaneForId(paneId);
      const { current: selectedTabId } = targetPane.selectedTabIdRef;
      const tabIds = targetPane.getTabSummaries().map((tab) => tab.id);
      handleSelectPaneTab(paneId, getAdjacentTabId(tabIds, selectedTabId, direction));
    },
    [browserOverlayOpen, getPaneForId, handleSelectPaneTab]
  );

  const [openAllTabsTokens, setOpenAllTabsTokens] = useState<Record<PaneId, number>>({ left: 0, right: 0 });
  const handleOpenAllTabs = useCallback(
    (paneId: PaneId) => {
      if (browserOverlayOpen) return;
      setOpenAllTabsTokens((current) => ({ ...current, [paneId]: current[paneId] + 1 }));
    },
    [browserOverlayOpen]
  );

  const handleUndoCloseTab = useCallback(() => {
    if (!closedTabRecord || !canUndoCloseTab || browserOverlayOpen) {
      return;
    }

    const record = closedTabRecord;
    setClosedTabRecord(null);

    const targetPane = getPaneForId(record.paneId);
    if (!record.selectRestored) {
      // The restored tabs stay in the background, so the active pane, the layout, and the selected tabs do not change.
      targetPane.restoreClosedTabs(record.entries, {
        selectRestored: false,
        focusList: record.paneId === effectiveActivePaneId && (record.paneId === "left" || paneMode === "dual"),
        notifyRoute: false,
      });
      const leftTarget = getCurrentLeftTarget();
      const rightTarget = getCurrentRightTarget();
      if (leftTarget) {
        navigateToBrowseState(
          { left: leftTarget, right: rightTarget, activePaneId: rightTarget ? activePaneId : "left" },
          { replace: true }
        );
      }
      return;
    }

    const revealHiddenRightPane = record.paneId === "right" && paneMode === "single" && !useCompactLayout;
    const [restoredTabId = ""] = targetPane.restoreClosedTabs(record.entries, {
      selectRestored: true,
      focusList: true,
      notifyRoute: false,
    });

    const leftTarget =
      getCurrentLeftTarget() ?? (record.paneId === "left" ? (unresolvedTabTargetsRef.current.get(restoredTabId) ?? null) : null);
    const rightTarget =
      revealHiddenRightPane || paneMode === "dual"
        ? (getPaneFolderTarget("right") ??
          (record.paneId === "right" ? (unresolvedTabTargetsRef.current.get(restoredTabId) ?? null) : null))
        : null;

    if (revealHiddenRightPane) {
      setPaneMode("dual");
      setActivePaneId("right");
      pendingPaneFocusRef.current = "right";
    } else if (paneMode === "dual") {
      setActivePaneId(record.paneId);
      pendingPaneFocusRef.current = record.paneId;
    }

    if (leftTarget) {
      navigateToBrowseState(
        {
          left: leftTarget,
          right: rightTarget,
          activePaneId: rightTarget ? record.paneId : "left",
        },
        { replace: true }
      );
    }
  }, [
    activePaneId,
    browserOverlayOpen,
    canUndoCloseTab,
    closedTabRecord,
    effectiveActivePaneId,
    getCurrentLeftTarget,
    getCurrentRightTarget,
    getPaneFolderTarget,
    getPaneForId,
    navigateToBrowseState,
    paneMode,
    useCompactLayout,
  ]);

  const refreshCapturedContentLocation = useCallback(
    (location: ContentLocation | null) => {
      if (!location) {
        return;
      }
      const physicalDir =
        location.kind === "physical"
          ? { connectionId: location.connectionId, path: location.path }
          : { connectionId: location.connectionId, path: getBrowseParentPath(location.source.path) };

      const panes = [leftPane, rightPane];
      for (const candidatePane of panes) {
        candidatePane.handleDirectoryChanged(physicalDir, { invalidateOnly: true });
      }
      for (const candidatePane of panes) {
        const activeMatches =
          !candidatePane.isSearchTab &&
          candidatePane.connectionIdRef.current === physicalDir.connectionId &&
          candidatePane.currentPathRef.current === physicalDir.path &&
          (location.kind === "physical"
            ? candidatePane.archiveLocationRef.current === null
            : candidatePane.archiveLocationRef.current?.archivePath === location.source.path);
        if (activeMatches) {
          void candidatePane.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: true });
        }
      }
    },
    [leftPane, rightPane]
  );
  refreshCapturedContentLocationRef.current = refreshCapturedContentLocation;

  // ──────────────────────────────────────────────────────────────────────────
  // Copy / Move Handlers
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Open the copy/move dialog with the effective selection from the active pane.
   * The destination is pre-filled from the other pane's current directory.
   */
  const handleOpenCopyMoveDialog = useCallback(
    (mode: CopyMoveMode, invocation?: FileOperationInvocationContext) => {
      if (!isDualModeRef.current || uploadSessionActive) return;

      const sourcePaneId = invocation?.paneId ?? effectiveActivePaneIdRef.current;
      const sourcePane = getPaneForId(sourcePaneId);
      const capturedDestination = invocation?.destination ?? getCapturedDestination(sourcePaneId);
      const selection = invocation?.items ?? sourcePane.getEffectiveSelection();
      // A moved folder includes its contents, so a selected descendant would already be gone.
      const items = mode === "move" ? removeNestedItems(selection) : selection;
      const destination = capturedDestination.location;
      if (
        !destination ||
        items.length === 0 ||
        !items.every(
          (item) => getTransferAvailability({ kind: mode, source: item.handle, destination }, contentOperationEnvironment).available
        )
      ) {
        return;
      }

      setCopyMoveMode(mode);
      setCopyMoveItems([...items]);
      setCopyMoveSourcePaneId(sourcePaneId);
      setCopyMoveSourceTabId(sourcePane.selectedTabIdRef.current);
      setCopyMoveDestination(destination);
      setCopyMoveDestinationLabel(
        getLocationDisplayName(destination, (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId)
      );
      const itemsInDestination = items.filter((item) => areSameContentLocations(item.handle.location, destination));
      setCopyMoveSameDirectory(itemsInDestination.length === 0 ? null : itemsInDestination.length === items.length ? "all" : "some");
      setCopyMoveError(null);
      setCopyMoveWarning(null);
      setCopyMoveProgress(undefined);
      setCopyMoveTransferProgress(null);
      setCopyMoveProcessing(false);
      setCopyMoveDialogOpen(true);
    },
    [allConnections, contentOperationEnvironment, getCapturedDestination, getPaneForId, uploadSessionActive]
  );

  /** Open the move dialog (F6). */
  const handleMoveToOtherPane = useCallback(
    (invocation?: FileOperationInvocationContext) => handleOpenCopyMoveDialog("move", invocation),
    [handleOpenCopyMoveDialog]
  );

  /**
   * Execute the copy/move operation for all selected files sequentially.
   * Shows progress per file. Both panes refresh via WebSocket after completion.
   */
  const handleCopyMoveConfirm = useCallback(
    async (destFileName: string | undefined) => {
      if (copyMoveItems.length === 0 || !copyMoveDestination) return;

      setCopyMoveProcessing(true);
      setCopyMoveError(null);
      setCopyMoveWarning(null);
      setCopyMoveTransferProgress(null);
      setCopyMoveProgress({ current: 0, total: copyMoveItems.length });
      setTreeConflictAllowsApplyToAll(false);
      const abortController = new AbortController();
      const sessionEpoch = authSession.getIdentity().epoch;
      const isCurrentSession = () => authSession.getIdentity().epoch === sessionEpoch;
      copyMoveAbortControllerRef.current = abortController;
      const errors: string[] = [];
      const warnings: string[] = [];
      let effectiveStrategy: CopyMoveConflictPolicy = "ask";
      let conflictCount = 0;
      let operationCancelled = false;
      let moveChangedDestination = false;
      let moveRetainedFile = false;
      let outcomeUnknown = false;
      let outcomeUnknownMessage: string = t("fileBrowser.copyMove.errorOutcomeUnknownPublication");

      for (let index = 0; index < copyMoveItems.length; index += 1) {
        if (!isCurrentSession()) {
          operationCancelled = true;
          break;
        }
        const item = copyMoveItems[index]!;
        const directory = isDirectory(item);
        const request = {
          kind: copyMoveMode,
          source: item.handle,
          destination: copyMoveDestination,
          targetName: destFileName,
          signal: abortController.signal,
          sessionEpoch,
          onProgress: (bytesTransferred: number, totalBytes: number | null) =>
            setCopyMoveTransferProgress({ bytesTransferred, totalBytes, itemName: item.entry.name }),
          onAttemptStart: (transferAttemptId: string) => {
            activeTransferAttemptRef.current = transferAttemptId;
            setCopyMoveTransferProgress(null);
          },
          onAttemptSettled: (transferAttemptId: string) => {
            if (activeTransferAttemptRef.current === transferAttemptId) {
              activeTransferAttemptRef.current = null;
              setCopyMoveTransferProgress(null);
            }
          },
        } as const;
        let targetName = destFileName;
        const requestConflictDecision = async (
          conflict: ConflictInfo,
          _allowedActions: readonly ConflictDecision["resolution"][],
          treeProgress: { completed: number; discovered: number }
        ) => {
          if (!isCurrentSession()) return null;
          conflictCount += 1;
          setConflictInfo(conflict);
          setConflictProgress({
            current: treeProgress.completed,
            total: Math.max(treeProgress.completed, treeProgress.discovered, 1),
            conflictsSoFar: conflictCount,
          });
          setTreeConflictAllowsApplyToAll(true);
          try {
            const decision = await new Promise<ConflictDecision | null>((resolve) => {
              conflictResolveRef.current = resolve;
              setConflictDialogOpen(true);
            });
            return isCurrentSession() ? decision : null;
          } finally {
            setConflictDialogOpen(false);
            setTreeConflictAllowsApplyToAll(false);
          }
        };
        const execute = (targetResolutionPolicy: TargetResolutionPolicy = effectiveStrategy) =>
          directory
            ? executeTransferTree(
                {
                  ...request,
                  targetName,
                  targetResolutionPolicy,
                  onConflict: requestConflictDecision,
                  onTreeProgress: (completed, discovered) =>
                    setCopyMoveProgress({ current: completed, total: Math.max(completed, discovered) }),
                  onPolicyChange: (policy) => {
                    effectiveStrategy = policy;
                  },
                },
                contentOperationEnvironment
              )
            : executeTransfer({ ...request, targetName, targetResolutionPolicy }, contentOperationEnvironment);
        const formatTransferFailure = (result: Extract<ContentTransferResult, { status: "failed" }>): string =>
          formatCopyMoveTransferFailure(result, (key) => t(key));
        const applyTransferResult = (result: ContentTransferResult) => {
          if (copyMoveMode === "move" && result.effects.destination === "mutated") {
            if (result.status === "cancelled") moveChangedDestination = true;
            if (result.status === "completed_with_source_retained") {
              if (directory) moveChangedDestination = true;
              else moveRetainedFile = true;
            }
          }
          if (result.status === "completed" && copyMoveMode === "move" && result.effects.source !== "unknown") {
            removeSearchResults(item.handle.location.connectionId, item.handle.path);
          }
          if (result.status === "completed" || result.status === "skipped") return;
          if (result.status === "completed_with_source_retained") {
            const warningText = result.error.detail
              ? `${t("fileBrowser.copyMove.warningSourceRetained")} ${result.error.detail}`
              : t("fileBrowser.copyMove.warningSourceRetained");
            warnings.push(`${item.entry.name}: ${warningText}`);
            return;
          }
          if (result.status === "outcome_unknown") {
            outcomeUnknown = true;
            outcomeUnknownMessage =
              result.uncertainPhase === "source_delete" || (result.effects.destination === "mutated" && result.effects.source === "unknown")
                ? t("fileBrowser.copyMove.errorOutcomeUnknownSourceDelete")
                : t("fileBrowser.copyMove.errorOutcomeUnknownPublication");
            throw new Error(outcomeUnknownMessage);
          }
          if (result.status === "failed") {
            throw new Error(formatTransferFailure(result));
          }
          throw new Error("Content transfer was cancelled");
        };
        setCopyMoveProgress({ current: index + 1, total: copyMoveItems.length });

        try {
          applyTransferResult(await execute());
        } catch (error) {
          if (outcomeUnknown) {
            errors.push(outcomeUnknownMessage);
            break;
          }
          if (abortController.signal.aborted || !isCurrentSession()) {
            operationCancelled = true;
            break;
          }
          if (isApiError(error) && error.response?.status === 409) {
            const detail = error.response?.data?.detail;
            let conflict = typeof detail === "object" && detail !== null ? (detail as ConflictInfo) : null;
            if (conflict) {
              let resolutionHandled = false;
              while (conflict) {
                conflictCount += 1;
                setConflictInfo(conflict);
                setConflictProgress({ current: index + 1, total: copyMoveItems.length, conflictsSoFar: conflictCount });
                const decision = await new Promise<ConflictDecision | null>((resolve) => {
                  conflictResolveRef.current = resolve;
                  setConflictDialogOpen(true);
                });
                setConflictDialogOpen(false);
                if (!decision || !isCurrentSession()) {
                  operationCancelled = true;
                  break;
                }
                if (decision.applyToAll && decision.resolution !== "rename") {
                  effectiveStrategy = targetResolutionPolicyForConflictResolution(decision.resolution);
                }
                if (decision.resolution === "skip") {
                  resolutionHandled = true;
                  break;
                }
                if (decision.resolution === "rename") {
                  if (!decision.targetName) {
                    errors.push(`A target name is required to ${copyMoveMode} ${item.entry.name}`);
                    logger.error(`${copyMoveMode} rename decision was missing a target name`, { file: item.entry.name }, "browser");
                    resolutionHandled = true;
                    break;
                  }
                  targetName = decision.targetName;
                }
                try {
                  applyTransferResult(await execute(targetResolutionPolicyForConflictResolution(decision.resolution)));
                } catch (retryError) {
                  if (!isCurrentSession() && !outcomeUnknown) {
                    operationCancelled = true;
                    break;
                  }
                  const retryDetail = isApiError(retryError) ? retryError.response?.data?.detail : null;
                  const retryConflict = typeof retryDetail === "object" && retryDetail !== null ? (retryDetail as ConflictInfo) : null;
                  if (isApiError(retryError) && retryError.response?.status === 409 && retryConflict) {
                    conflict = retryConflict;
                    continue;
                  }
                  const message =
                    (isApiError(retryError) ? retryError.message : undefined) ?? `Failed to ${copyMoveMode} ${item.entry.name}`;
                  errors.push(message);
                  logger.error(`${copyMoveMode} resolution retry failed`, { file: item.entry.name, error: retryError }, "browser");
                }
                resolutionHandled = true;
                break;
              }
              if (operationCancelled || outcomeUnknown) {
                break;
              }
              if (resolutionHandled) {
                continue;
              }
            }
          }

          const message = (isApiError(error) ? error.message : undefined) ?? `Failed to ${copyMoveMode} ${item.entry.name}`;
          errors.push(message);
          logger.error(`${copyMoveMode} failed`, { file: item.entry.name, error }, "browser");
        }
        if (outcomeUnknown) {
          break;
        }
      }

      setCopyMoveProcessing(false);
      activeTransferAttemptRef.current = null;
      setCopyMoveTransferProgress(null);
      if (copyMoveAbortControllerRef.current === abortController) {
        copyMoveAbortControllerRef.current = null;
      }
      const sourcePane = copyMoveSourcePaneId === "left" ? leftPane : rightPane;
      const sessionChanged = !isCurrentSession();
      if (!sessionChanged) {
        refreshCapturedContentLocation(copyMoveDestination);
        const sourceLocations = new Map(
          copyMoveItems.map(({ handle }) => [`${handle.location.connectionId}:${handle.location.path}`, handle.location])
        );
        for (const location of sourceLocations.values()) refreshCapturedContentLocation(location);
      } else if (!outcomeUnknown) {
        operationCancelled = true;
      }
      if (operationCancelled) {
        if (sessionChanged && moveChangedDestination) {
          setTransferNotice(t("fileBrowser.copyMove.warningPartialMoveSessionChanged"));
        } else if (sessionChanged && moveRetainedFile) {
          setTransferNotice(t("fileBrowser.copyMove.warningSourceRetained"));
        }
        setConflictInfo(null);
        setCopyMoveError(null);
        setCopyMoveWarning(null);
        setCopyMoveProgress(undefined);
        setCopyMoveDialogOpen(false);
        return;
      }

      if (errors.length > 0) {
        setCopyMoveError(errors.join("; "));
      }
      if (warnings.length > 0) {
        setCopyMoveWarning(warnings.join("; "));
      }
      if (errors.length === 0 && warnings.length === 0) {
        setCopyMoveDialogOpen(false);
        if (copyMoveMode === "move") {
          sourcePane.removeSelectedPaths(
            copyMoveItems.map((item) => getFileRowIdentity(item.entry)),
            copyMoveSourceTabId || undefined
          );
        }
      }
    },
    [
      contentOperationEnvironment,
      copyMoveDestination,
      copyMoveItems,
      copyMoveMode,
      copyMoveSourcePaneId,
      copyMoveSourceTabId,
      leftPane,
      refreshCapturedContentLocation,
      removeSearchResults,
      rightPane,
      t,
    ]
  );

  /** Called when the user resolves an overwrite conflict dialog. */
  const handleConflictResolve = useCallback(
    (decision: ConflictDecision) => {
      if (uploadConflict) {
        resolveUploadConflict(decision);
        return;
      }
      resolveCopyMoveConflict(decision);
    },
    [resolveCopyMoveConflict, resolveUploadConflict, uploadConflict]
  );

  const handleConflictCancel = useCallback(() => {
    if (uploadConflict) {
      resolveUploadConflict(null);
      return;
    }
    resolveCopyMoveConflict(null);
  }, [resolveCopyMoveConflict, resolveUploadConflict, uploadConflict]);

  /** Cancel the copy/move dialog. */
  const handleCopyMoveCancel = useCallback(() => {
    if (copyMoveProcessing) {
      copyMoveAbortControllerRef.current?.abort();
    } else {
      setCopyMoveDialogOpen(false);
    }
  }, [copyMoveProcessing]);

  const handleOpenSettings = useCallback(() => {
    workspaceRef.current?.openSettings("main");
  }, []);

  const handleSettingsClose = () => {
    workspaceRef.current?.closeSettings();
    // Return focus to active pane's file list after closing settings
    setTimeout(() => {
      activePane.listContainerEl?.focus();
    }, 0);
  };

  const handleOpenDocumentation = useCallback(() => {
    openExternalUrl("https://sambee.net/docs/");
  }, []);

  const openConnectionsSettings = useCallback(() => {
    workspaceRef.current?.openSettings("connections");
  }, []);

  const openLocalDrivesSettings = useCallback(() => {
    workspaceRef.current?.openSettings("local-drives");
  }, []);

  const focusQuickBarInput = useCallback(
    (sourcePaneId: PaneId) => {
      setTimeout(() => {
        const sourcePane = sourcePaneId === "right" && isDualMode ? rightPane : leftPane;
        sourcePane.searchInputRef.current?.focus();
        sourcePane.searchInputRef.current?.select();
      }, 0);
    },
    [isDualMode, leftPane, rightPane]
  );

  const openQuickBarMode = useCallback(
    (mode: "navigate" | "commands" | "file-search") => {
      const sourcePaneId = effectiveActivePaneIdRef.current;
      setQuickBarPaneId(sourcePaneId);
      setQuickBarMode(mode);
      setQuickBarActivationToken((current) => current + 1);
      focusQuickBarInput(sourcePaneId);
    },
    [focusQuickBarInput]
  );

  const switchQuickBarMode = useCallback(
    (mode: "navigate" | "commands" | "file-search", { startsSession }: { startsSession: boolean }) => {
      const sourcePaneId = startsSession ? effectiveActivePaneIdRef.current : quickBarPaneId === "right" && isDualMode ? "right" : "left";
      setQuickBarPaneId(sourcePaneId);
      setQuickBarMode(mode);
      setQuickBarActivationToken((current) => current + 1);
      focusQuickBarInput(sourcePaneId);
    },
    [focusQuickBarInput, isDualMode, quickBarPaneId]
  );

  const handleCreateArchiveRequest = useCallback(
    (invocation?: FileOperationInvocationContext) => {
      const context = invocation ?? getOperationPolicyContext();
      const sources = context.items.map((item) => item.handle);
      const capturedDestination = invocation?.destination ?? getCapturedDestination(context.paneId);
      const destinationPaneId = capturedDestination.paneId;
      const destination = capturedDestination.location;
      if (
        !destination ||
        getPaneForId(context.paneId).isSearchSelected() ||
        !getCreateContainerAvailability({ sources, destination }, contentOperationEnvironment).available
      ) {
        return;
      }
      setArchiveCreateError(null);
      setArchiveCreateContext({
        sources,
        destination,
        destinationLabel: getLocationDisplayName(
          destination,
          (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId
        ),
        destinationPaneId,
      });
    },
    [allConnections, contentOperationEnvironment, getCapturedDestination, getOperationPolicyContext, getPaneForId]
  );

  const handleCreateArchiveConfirm = useCallback(
    async (archiveName: string) => {
      if (!archiveCreateContext) {
        return;
      }
      const execution = startCreateContainer(
        { sources: archiveCreateContext.sources, destination: archiveCreateContext.destination, name: archiveName },
        contentOperationEnvironment
      );
      archiveCreationExecutionRef.current = execution;
      setIsCreatingArchive(true);
      setArchiveCreateError(null);
      try {
        await execution.result;
        setArchiveCreateContext(null);
        refreshCapturedContentLocation(archiveCreateContext.destination);
      } catch (error: unknown) {
        const hasPartialArchiveOutput = isPartialContainerOutputError(error);
        if (execution.isCancellationRequested()) {
          setArchiveCreateContext(null);
          return;
        }
        const detail = hasPartialArchiveOutput
          ? t("fileBrowser.archive.createPartialOutputError")
          : getApiErrorMessage(error, t("fileBrowser.archive.errorGeneric"));
        setArchiveCreateError(detail);
        if (hasPartialArchiveOutput) {
          refreshCapturedContentLocation(archiveCreateContext.destination);
        }
        logger.error(
          "Archive creation failed",
          {
            message: getApiErrorMessage(error, t("fileBrowser.archive.errorGeneric")),
            code: getStorageErrorCode(error),
            status: isApiError(error) ? error.response?.status : undefined,
            archiveName,
            destination: archiveCreateContext.destinationLabel,
          },
          "file-browser"
        );
      } finally {
        archiveCreationExecutionRef.current = null;
        setIsCancellingArchiveCreation(false);
        setIsCreatingArchive(false);
      }
    },
    [archiveCreateContext, contentOperationEnvironment, refreshCapturedContentLocation, t]
  );

  const cancelArchiveCreation = useCallback(async () => {
    const execution = archiveCreationExecutionRef.current;
    if (!execution) {
      return;
    }
    setIsCancellingArchiveCreation(true);
    try {
      await execution.cancel();
    } catch {
      setIsCancellingArchiveCreation(false);
      setArchiveCreateError(t("fileBrowser.archive.errorGeneric"));
    }
  }, [t]);

  const handleArchiveExtractionRequest = useCallback(
    (
      sourcePaneId: PaneId,
      extractionScope: ArchiveExtractionScope,
      location: VirtualLocation,
      capturedDestination: CapturedDestination,
      memberBasePath = ""
    ) => {
      if (extractionScope.kind === "members" && extractionScope.memberPaths.length === 0) {
        return;
      }
      const { paneId: destinationPaneId, location: destination } = capturedDestination;
      const usesSiblingDirectory = !isDualModeRef.current;
      if (!getArchiveExtractionShortcutAvailability(location, destination).available || destination?.kind !== "physical") {
        return;
      }
      const archiveName = fileName(location.source.path);
      const getConnectionName = (connectionId: string) => getConnectionById(allConnections, connectionId)?.name ?? connectionId;
      setArchiveExtractionError(null);
      setArchiveExtractionContext({
        location,
        memberBasePath,
        extractionScope:
          extractionScope.kind === "members"
            ? { kind: "members", memberPaths: [...extractionScope.memberPaths] }
            : FULL_ARCHIVE_EXTRACTION_SCOPE,
        destinationParent: destination,
        destinationPaneId,
        usesSiblingDirectory,
        destination: null,
        destinationLabel: getLocationDisplayName(destination, getConnectionName),
        archiveName,
        archiveLocation: getPaneForId(sourcePaneId).isSearchSelected()
          ? getLocationDisplayName(location.source, getConnectionName)
          : undefined,
        initialDestinationName: archiveName.replace(/\.zip$/i, "") || archiveName,
      });
    },
    [allConnections, getArchiveExtractionShortcutAvailability, getPaneForId]
  );

  const handleArchiveExtractionForContext = useCallback(
    (invocation: FileOperationInvocationContext = getOperationPolicyContext()) => {
      const source = getArchiveExtractionSourceForContext(invocation);
      if (!source) return;
      const destination = isDualModeRef.current
        ? (invocation.destination ?? getCapturedDestination(invocation.paneId))
        : { paneId: invocation.paneId, location: physicalLocation(source.source.connectionId, getBrowseParentPath(source.source.path)) };
      activateOperationPane(invocation.paneId);
      handleArchiveExtractionRequest(invocation.paneId, FULL_ARCHIVE_EXTRACTION_SCOPE, source, destination);
    },
    [
      activateOperationPane,
      getArchiveExtractionSourceForContext,
      getCapturedDestination,
      getOperationPolicyContext,
      handleArchiveExtractionRequest,
    ]
  );

  const completeArchiveExtraction = useCallback(
    (outcome: ArchiveExtractionOutcome, context: NonNullable<typeof archiveExtractionContext>) => {
      if (outcome.status === "awaiting-decision") {
        setArchiveExtractionConflicts(outcome.conflicts);
        setArchiveExtractionAllowedActions(outcome.allowedActions);
        setArchiveExtractionMemberError(null);
        return;
      }
      if (outcome.status === "awaiting-member-error") {
        setArchiveExtractionConflicts(null);
        setArchiveExtractionAllowedActions([]);
        setArchiveExtractionMemberError(outcome.error);
        return;
      }

      if (outcome.status === "completed") {
        const messages: string[] = [
          outcome.filesSkipped > 0
            ? t("fileBrowser.archive.extractPartialSuccess", { count: outcome.filesSkipped })
            : t("fileBrowser.archive.extractSuccess"),
        ];
        if (outcome.summary.encryptedMembersSkipped) {
          messages.push(t("fileBrowser.archive.extractEncryptedSkipped", { count: outcome.summary.encryptedMembersSkipped }));
        }
        if (outcome.summary.unsupportedCompressionMembersSkipped) {
          messages.push(
            t("fileBrowser.archive.extractUnsupportedCompressionSkipped", { count: outcome.summary.unsupportedCompressionMembersSkipped })
          );
        }
        setArchiveExtractionNotice(messages.join(" "));
      } else if (outcome.status === "cancelled") {
        setArchiveExtractionNotice(t("fileBrowser.archive.extractCancelled"));
      } else {
        setArchiveExtractionNotice(t("fileBrowser.archive.extractInterrupted"));
      }

      archiveExtractionExecutionRef.current = null;
      setArchiveExtractionConflicts(null);
      setArchiveExtractionAllowedActions([]);
      setArchiveExtractionMemberError(null);
      setIsExtractingArchive(false);
      setIsCancellingArchiveExtraction(false);
      setArchiveExtractionProgress(null);
      const changedDir = {
        connectionId: context.destinationParent.connectionId,
        path: context.destinationParent.path,
      };
      leftPane.handleDirectoryChanged(changedDir);
      rightPane.handleDirectoryChanged(changedDir);
      if (context.destination && context.destination.path !== context.destinationParent.path) {
        const siblingDir = { connectionId: context.destination.connectionId, path: context.destination.path };
        leftPane.handleDirectoryChanged(siblingDir);
        rightPane.handleDirectoryChanged(siblingDir);
      }
      setArchiveExtractionContext(null);
    },
    [leftPane, rightPane, t]
  );

  const handleArchiveExtractionConfirm = useCallback(
    async (destinationName: string) => {
      if (!archiveExtractionContext) {
        return;
      }
      setIsExtractingArchive(true);
      setArchiveExtractionError(null);
      setArchiveExtractionConflicts(null);
      setArchiveExtractionAllowedActions([]);
      setArchiveExtractionMemberError(null);
      setArchiveExtractionProgress(null);
      const destination = archiveExtractionContext.usesSiblingDirectory
        ? physicalLocation(
            archiveExtractionContext.destinationParent.connectionId,
            joinPath(archiveExtractionContext.destinationParent.path, destinationName)
          )
        : archiveExtractionContext.destinationParent;
      const executionContext = { ...archiveExtractionContext, destination };
      setArchiveExtractionContext(executionContext);
      const execution = startArchiveExtraction(browserContentServices.providers, {
        source: executionContext.location,
        destination,
        selectedMemberPaths: executionContext.extractionScope.kind === "members" ? executionContext.extractionScope.memberPaths : undefined,
        memberBasePath: executionContext.memberBasePath,
      });
      archiveExtractionExecutionRef.current = execution;
      const unsubscribeProgress = execution.onProgress(setArchiveExtractionProgress);
      try {
        completeArchiveExtraction(await execution.result, executionContext);
      } catch (error: unknown) {
        const detail =
          isApiError(error) && error.response?.status === 409
            ? t("fileBrowser.archive.validationDestinationExists")
            : t("fileBrowser.archive.extractError");
        setArchiveExtractionError(detail);
        logger.error("Archive extraction failed", { error, destinationPath: destination.path }, "file-browser");
        archiveExtractionExecutionRef.current = null;
        setIsExtractingArchive(false);
        setIsCancellingArchiveExtraction(false);
        setArchiveExtractionProgress(null);
      } finally {
        unsubscribeProgress();
      }
    },
    [archiveExtractionContext, browserContentServices.providers, completeArchiveExtraction, t]
  );

  const cancelArchiveExtraction = useCallback(async () => {
    const execution = archiveExtractionExecutionRef.current;
    if (!execution || !archiveExtractionContext) return;
    setIsCancellingArchiveExtraction(true);
    try {
      await execution.cancel();
      if (archiveExtractionConflicts || archiveExtractionMemberError) {
        completeArchiveExtraction({ status: "cancelled" }, archiveExtractionContext);
      }
    } catch (error) {
      setIsCancellingArchiveExtraction(false);
      setArchiveExtractionError(t("fileBrowser.archive.extractError"));
      logger.error("Archive extraction cancellation failed", { error }, "file-browser");
    }
  }, [archiveExtractionConflicts, archiveExtractionContext, archiveExtractionMemberError, completeArchiveExtraction, t]);

  const handleArchiveExtractionDecision = useCallback(
    async (action: Parameters<ArchiveExtractionExecution["decide"]>[0], memberPath?: string, targetPath?: string) => {
      const execution = archiveExtractionExecutionRef.current;
      if (!execution || !archiveExtractionContext) return;
      setIsSubmittingArchiveExtractionDecision(true);
      setArchiveExtractionError(null);
      try {
        completeArchiveExtraction(await execution.decide(action, memberPath, targetPath), archiveExtractionContext);
      } catch (error) {
        setArchiveExtractionError(t("fileBrowser.archive.extractError"));
        logger.error("Archive extraction collision decision failed", { error, action, memberPath }, "file-browser");
      } finally {
        setIsSubmittingArchiveExtractionDecision(false);
      }
    },
    [archiveExtractionContext, completeArchiveExtraction, t]
  );

  const handleArchiveExtractionMemberErrorDecision = useCallback(
    async (action: "retry" | "ignore") => {
      const execution = archiveExtractionExecutionRef.current;
      if (!execution || !archiveExtractionContext || !archiveExtractionMemberError) return;
      setIsSubmittingArchiveExtractionDecision(true);
      setArchiveExtractionError(null);
      try {
        completeArchiveExtraction(await execution.decide(action, archiveExtractionMemberError.memberPath), archiveExtractionContext);
      } catch (error) {
        setArchiveExtractionError(t("fileBrowser.archive.extractError"));
        logger.error("Archive extraction member error decision failed", { error }, "file-browser");
      } finally {
        setIsSubmittingArchiveExtractionDecision(false);
      }
    },
    [archiveExtractionContext, archiveExtractionMemberError, completeArchiveExtraction, t]
  );

  /** Copy ZIP members with the extraction flow, and physical items with the transfer flow. */
  const handleCopyToOtherPane = useCallback(
    (invocation?: FileOperationInvocationContext) => {
      const context = invocation ?? getOperationPolicyContext();
      const location = getCommonArchiveLocation(context.items);
      if (!location) {
        handleOpenCopyMoveDialog("copy", context);
        return;
      }
      if (!isDualModeRef.current || context.items.some((item) => !item.entry.is_readable)) return;
      handleArchiveExtractionRequest(
        context.paneId,
        { kind: "members", memberPaths: removeNestedItems(context.items).map((item) => item.handle.path) },
        location,
        invocation?.destination ?? getCapturedDestination(context.paneId),
        location.path
      );
    },
    [getCapturedDestination, getOperationPolicyContext, handleArchiveExtractionRequest, handleOpenCopyMoveDialog]
  );

  const handleDownloadRequest = useCallback(
    async (context: FileOperationPolicyContext) => {
      const selection = context.items.length ? context.items : context.focusedItem ? [context.focusedItem] : [];
      await startDownload(selection);
    },
    [startDownload]
  );

  const handleFileShareRequest = useCallback(
    async (context: FileOperationPolicyContext, selectionAction: boolean) => {
      const items = selectionAction ? context.items : context.focusedItem ? [context.focusedItem] : [];
      if (!getFileListShortcutAvailability("share", { ...context, items }).available || !items.length) return;
      nativeSharing.clearFailure();

      const controller = new AbortController();
      const request = {
        controller,
        paneId: context.paneId,
        tabId: getPaneForId(context.paneId).selectedTabIdRef.current,
        location: getPaneForId(context.paneId).currentLocation,
        selectedPaths: selectionAction ? items.map((item) => getFileRowIdentity(item.entry)) : null,
      };
      fileShareRequestRef.current = request;
      setFileShareState({ status: "preparing", count: items.length });
      try {
        const files: File[] = [];
        for (const item of items) {
          const blob = await readContent(item.handle, { kind: "raw" }, { signal: controller.signal }, browserContentServices.providers);
          if (controller.signal.aborted || fileShareRequestRef.current !== request) return;
          files.push(createShareFile(blob, item.entry.name, item.entry.mime_type));
        }
        setFileShareState({ status: "ready", files });
      } catch (error) {
        if (controller.signal.aborted || fileShareRequestRef.current !== request) return;
        logger.error(
          "Failed to prepare file-list share",
          undefined,
          "file-browser",
          error instanceof Error ? error : new Error(String(error))
        );
        cancelFileShare();
        nativeSharing.preparationFailed();
      }
    },
    [browserContentServices.providers, cancelFileShare, getFileListShortcutAvailability, getPaneForId, nativeSharing]
  );
  const finishFileShare = useCallback(async () => {
    const request = fileShareRequestRef.current;
    if (fileShareState?.status !== "ready" || !request) return;
    const files = fileShareState.files;
    setFileShareState({ status: "sharing", files });
    try {
      await nativeSharing.invoke({ files });
    } finally {
      if (fileShareRequestRef.current === request) cancelFileShare();
    }
  }, [cancelFileShare, fileShareState, nativeSharing]);

  const handleUploadRequest = useCallback(
    (paneId: PaneId, folder = false) => {
      const pane = getPaneForId(paneId);
      const destination = pane.currentLocation;
      const availability = getFileListShortcutAvailability("upload", getOperationPolicyContext(paneId));
      if (destination.kind !== "physical" || uploadSessionActive || !availability.available) return;
      if (pendingUploadPickerRef.current && document.hasFocus() === false) return;
      const picker = document.createElement("input");
      picker.type = "file";
      if (folder) picker.setAttribute("webkitdirectory", "");
      else picker.multiple = true;
      pendingUploadPickerRef.current = picker;
      picker.oncancel = () => {
        if (pendingUploadPickerRef.current === picker) pendingUploadPickerRef.current = null;
      };
      picker.onchange = () => {
        if (pendingUploadPickerRef.current !== picker) return;
        pendingUploadPickerRef.current = null;
        const files = Array.from(picker.files ?? []);
        if (!files.length) return;
        startBrowserUpload(paneId, destination, async () => manifestFromFiles(files, folder));
      };
      picker.click();
    },
    [getFileListShortcutAvailability, getOperationPolicyContext, getPaneForId, startBrowserUpload, uploadSessionActive]
  );

  const openUploadMenu = useCallback(
    (paneId: PaneId) => {
      if (uploadSessionActive) return;
      // The narrow layout has no toolbar. The menu then opens in the center of the window.
      const anchor = uploadTriggerRef.current?.isConnected ? uploadTriggerRef.current : null;
      const pane = getPaneForId(paneId);
      const destination = pane.currentLocation;
      if (
        destination.kind !== "physical" ||
        !pane.contentCapabilities.mutate ||
        !isConnectionWritable(getConnectionById(allConnections, destination.connectionId))
      )
        return;
      uploadMenuFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      uploadMenuOpenId.current += 1;
      setUploadMenu({ anchor, paneId, destination });
    },
    [allConnections, getPaneForId, uploadSessionActive]
  );

  const closeUploadMenu = useCallback(() => {
    setUploadMenu(null);
    const focusTarget = uploadMenuFocusRef.current?.isConnected ? uploadMenuFocusRef.current : uploadTriggerRef.current;
    focusTarget?.focus();
    uploadMenuFocusRef.current = null;
  }, []);

  const handleUploadAnchorChange = useCallback((anchor: HTMLElement | null) => {
    uploadTriggerRef.current = anchor;
  }, []);

  const selectUploadChoice = useCallback(
    (folder: boolean) => {
      if (!uploadMenu) return;
      const { paneId, destination } = uploadMenu;
      closeUploadMenu();
      const pane = getPaneForId(paneId);
      const current = pane.currentLocation;
      if (current.kind !== "physical" || current.connectionId !== destination.connectionId || current.path !== destination.path) {
        setTransferNotice(t("fileBrowser.transfers.uploadDestinationChanged"));
        return;
      }
      handleUploadRequest(paneId, folder);
    },
    [closeUploadMenu, getPaneForId, handleUploadRequest, t, uploadMenu]
  );

  const handlePaneFileDrop = useCallback(
    (paneId: PaneId, event: React.DragEvent<HTMLElement>) => {
      const pane = getPaneForId(paneId);
      const destination = pane.currentLocation;
      const availability = getFileListShortcutAvailability("upload", getOperationPolicyContext(paneId));
      if (destination.kind !== "physical" || uploadSessionActive || !availability.available) {
        setTransferNotice(t("fileBrowser.transfers.dropUnavailable"));
        return;
      }
      try {
        const entries = captureDropEntries(event.dataTransfer.items);
        startBrowserUpload(paneId, destination, (signal) => manifestFromDrop(entries, signal));
      } catch (error) {
        setTransferNotice(error instanceof Error ? error.message : t("fileBrowser.transfers.dropUnsupported"));
      }
    },
    [getFileListShortcutAvailability, getOperationPolicyContext, getPaneForId, startBrowserUpload, t, uploadSessionActive]
  );

  const buildFileOperationActions = useCallback(
    (surface: FileOperationSurface, policyContext?: FileOperationPolicyContext): FileOperationAction[] => {
      const rawContext = policyContext ?? getOperationPolicyContext();
      const context =
        surface === "compact-item-menu" && rawContext.focusedItem ? { ...rawContext, items: [rawContext.focusedItem] } : rawContext;
      const createInvocation = (): FileOperationInvocationContext => {
        const actionContext = policyContext ?? getOperationPolicyContext();
        return { ...actionContext, destination: getCapturedDestination(actionContext.paneId) };
      };
      const runFocusedItemAction = (invocation: FileOperationInvocationContext, handler: (file: FileEntry, index: number) => void) => {
        const sourcePane = getPaneForId(invocation.paneId);
        const item = invocation.focusedItem;
        if (!item) return;
        const index = sourcePane.files.findIndex((file) => getFileRowIdentity(file) === getFileRowIdentity(item.entry));
        if (index < 0) return;
        activateOperationPane(invocation.paneId);
        handler(item.entry, index);
      };
      const availability = {
        "new-directory": getFileListShortcutAvailability("new-directory", context),
        "new-file": getFileListShortcutAvailability("new-file", context),
        rename: getFileListShortcutAvailability("rename", context),
        delete: getFileListShortcutAvailability("delete", context),
        copy: getFileListShortcutAvailability("copy", context),
        move: getFileListShortcutAvailability("move", context),
        "create-archive": getFileListShortcutAvailability("create-archive", context),
        "extract-archive": getFileListShortcutAvailability("extract-archive", context),
        download: getFileListShortcutAvailability("download", context),
        share: getFileListShortcutAvailability("share", context),
        upload: getFileListShortcutAvailability("upload", context),
        refresh: getFileListShortcutAvailability("refresh", context),
      };

      const actionIds = Object.keys(availability) as FileOperationActionId[];
      const unavailableReasons = Object.fromEntries(
        actionIds.flatMap((action) => {
          const actionAvailability = availability[action];
          return actionAvailability.available ? [] : [[action, getUnavailableShortcutMessage(action, actionAvailability.reason)]];
        })
      ) as Partial<Record<FileOperationActionId, string>>;

      return createFileOperationActions({
        hasTwoPanes: isDualMode,
        surface,
        availability,
        labels: {
          "new-directory": t("fileBrowser.toolbar.newFolder"),
          "new-file": t("fileBrowser.toolbar.newFile"),
          rename: t("common.actions.rename"),
          delete: t("common.actions.delete"),
          copy: t("common.actions.copy"),
          move: t("common.actions.move"),
          "create-archive": t("fileBrowser.toolbar.createArchive"),
          "extract-archive": t("fileBrowser.toolbar.extractArchive"),
          download: t("common.actions.download"),
          share: t("common.actions.share"),
          upload: t("fileBrowser.toolbar.upload"),
          refresh: t("fileBrowser.toolbar.refresh"),
        },
        shortcuts: {
          "new-directory": BROWSER_SHORTCUTS.NEW_DIRECTORY.label,
          "new-file": BROWSER_SHORTCUTS.NEW_FILE.label,
          rename: BROWSER_SHORTCUTS.RENAME_ITEM.label,
          delete: BROWSER_SHORTCUTS.DELETE_ITEM.label,
          copy: COPY_MOVE_SHORTCUTS.COPY_TO_OTHER_PANE.label,
          move: COPY_MOVE_SHORTCUTS.MOVE_TO_OTHER_PANE.label,
          "create-archive": BROWSER_SHORTCUTS.CREATE_ARCHIVE.label,
          "extract-archive": BROWSER_SHORTCUTS.EXTRACT_ARCHIVE.label,
          download: BROWSER_SHORTCUTS.DOWNLOAD.label,
          share: "",
          upload: BROWSER_SHORTCUTS.UPLOAD.label,
          refresh: BROWSER_SHORTCUTS.REFRESH.label,
        },
        unavailableReasons,
        handlers: {
          "new-directory": () => {
            const invocation = createInvocation();
            const sourcePane = getPaneForId(invocation.paneId);
            activateOperationPane(invocation.paneId);
            sourcePane.handleNewDirectoryRequest();
          },
          "new-file": () => {
            const invocation = createInvocation();
            const sourcePane = getPaneForId(invocation.paneId);
            activateOperationPane(invocation.paneId);
            sourcePane.handleNewFileRequest();
          },
          rename: () => {
            const invocation = createInvocation();
            runFocusedItemAction(invocation, getPaneForId(invocation.paneId).handleRenameForFile);
          },
          delete: () => {
            const invocation = createInvocation();
            const sourcePane = getPaneForId(invocation.paneId);
            activateOperationPane(invocation.paneId);
            if (surface === "compact-item-menu") {
              runFocusedItemAction(invocation, sourcePane.handleDeleteForFile);
              return;
            }
            sourcePane.handleDeleteItems(invocation.items);
          },
          copy: () => handleCopyToOtherPane(createInvocation()),
          move: () => handleMoveToOtherPane(createInvocation()),
          "create-archive": () => handleCreateArchiveRequest(createInvocation()),
          "extract-archive": () => handleArchiveExtractionForContext(createInvocation()),
          download: () => {
            const invocation = createInvocation();
            void handleDownloadRequest(
              surface === "compact-item-menu"
                ? { ...invocation, items: invocation.focusedItem ? [invocation.focusedItem] : [] }
                : invocation
            );
          },
          share: () => {
            const invocation = createInvocation();
            void handleFileShareRequest(invocation, surface === "compact-selection-menu");
          },
          upload: () => openUploadMenu(createInvocation().paneId),
          refresh: () => getPaneForId(createInvocation().paneId).handleRefresh(),
        },
      });
    },
    [
      activateOperationPane,
      getCapturedDestination,
      getFileListShortcutAvailability,
      getOperationPolicyContext,
      getPaneForId,
      getUnavailableShortcutMessage,
      handleArchiveExtractionForContext,
      handleCopyToOtherPane,
      handleCreateArchiveRequest,
      handleMoveToOtherPane,
      handleDownloadRequest,
      handleFileShareRequest,
      openUploadMenu,
      isDualMode,
      t,
    ]
  );
  const buildCompactCreateActions = useCallback(
    (context: FileOperationPolicyContext): readonly FileOperationAction[] =>
      buildFileOperationActions("compact-create-menu", context).flatMap((action) => {
        if (action.id !== "upload") return [action];
        const files = { ...action, label: t("fileBrowser.toolbar.uploadFiles"), onClick: () => handleUploadRequest(context.paneId) };
        if (!("webkitdirectory" in document.createElement("input"))) return [files];
        return [
          files,
          { ...action, label: t("fileBrowser.toolbar.uploadFolder"), onClick: () => handleUploadRequest(context.paneId, true) },
        ];
      }),
    [buildFileOperationActions, handleUploadRequest, t]
  );
  const buildCompactItemActions = useCallback(
    (context: FileOperationPolicyContext): readonly CompactItemAction[] => {
      const item = context.focusedItem;
      if (!item) return [];

      const sourcePane = getPaneForId(context.paneId);
      const index = sourcePane.files.findIndex((file) => getFileRowIdentity(file) === getFileRowIdentity(item.entry));
      if (index < 0) return [];

      const availability = getItemActionAvailability({
        item,
        nativeAppCapability: sourcePane.contentCapabilities.openInNativeApp,
        isCompanionPaired: companion.status === "paired",
        environment: contentOperationEnvironment,
      });
      const isSelected = sourcePane.selectedFiles.has(getFileRowIdentity(item.entry));
      const actions: CompactItemAction[] = [
        {
          id: isSelected ? "deselect" : "select",
          label: t(isSelected ? "fileBrowser.compactActions.deselect" : "fileBrowser.compactActions.select"),
          onClick: () => (isSelected ? sourcePane.toggleItemSelection(item.entry, index) : sourcePane.selectItem(item.entry, index)),
        },
      ];

      if (availability.canOpenInBrowserViewer) {
        actions.push({
          id: "open-associated-viewer",
          label: t("fileBrowser.row.openInBrowserViewer"),
          onClick: () => sourcePane.handleOpenFileForFile(item.entry, index, "associated-viewer"),
        });
      }
      if (availability.canChooseBrowserViewer) {
        actions.push({
          id: "open-viewer-picker",
          label: t("fileBrowser.row.chooseBrowserViewer"),
          onClick: () => sourcePane.handleOpenFileForFile(item.entry, index, "force-viewer-picker"),
        });
      }
      if (availability.canOpenInNativeApp) {
        actions.push({
          id: "open-associated-native-app",
          label: t("fileBrowser.row.openInNativeApp"),
          onClick: () => void sourcePane.handleOpenInAppForFile(item.entry, index),
        });
      }
      if (availability.canChooseNativeApp) {
        actions.push({
          id: "open-native-picker",
          label: t("fileBrowser.row.chooseNativeApp"),
          onClick: () => void sourcePane.handleOpenInAppForFile(item.entry, index, { forcePicker: true }),
        });
      }

      if (sourcePane.isSearchSelected()) {
        actions.push({
          id: "open-containing-folder",
          label: t("fileBrowser.row.openContainingFolder"),
          onClick: () => sourcePane.openContainingFolder(item.entry),
        });
      }

      return [
        ...actions,
        ...buildFileOperationActions("compact-item-menu", context).filter(
          (action) =>
            (action.id !== "extract-archive" || getArchiveExtractionSourceForContext(context) !== null) &&
            (action.id !== "share" || (item.entry.type === FileType.FILE && supportsNativeShare()))
        ),
      ];
    },
    [buildFileOperationActions, companion.status, contentOperationEnvironment, getArchiveExtractionSourceForContext, getPaneForId, t]
  );
  const buildCompactSelectionActions = useCallback(
    (context: FileOperationPolicyContext) =>
      buildFileOperationActions("compact-selection-menu", context).filter(
        (action) => action.id !== "share" || (useCompactLayout && supportsNativeShare())
      ),
    [buildFileOperationActions, useCompactLayout]
  );
  const fileOperationActions = buildFileOperationActions("desktop-toolbar");
  const quickBarActionPaneId: PaneId = quickBarPaneId === "right" && isDualMode ? "right" : "left";
  const canRunQuickBarAction = (action: FileListShortcutAction) =>
    getFileListShortcutAvailability(action, getOperationPolicyContext(quickBarActionPaneId)).available;
  const quickBarCanRename = canRunQuickBarAction("rename");
  const quickBarCanDelete = canRunQuickBarAction("delete");
  const quickBarCanCreateItems = canRunQuickBarAction("new-file");
  const quickBarCanCreateArchive = canRunQuickBarAction("create-archive");
  const quickBarCanExtractArchive = canRunQuickBarAction("extract-archive");
  const quickBarCanCopyToOtherPane = canRunQuickBarAction("copy");
  const quickBarCanMoveToOtherPane = canRunQuickBarAction("move");

  const canChangeFocusedNote =
    quickBarFocusedItem?.handle.kind === "physical" &&
    quickBarFocusedItem.entry.type === FileType.FILE &&
    isMarkdownFile(quickBarFocusedItem.entry.name) &&
    browserContentServices.providers.getCapabilities(quickBarFocusedItem.handle.location).mutate;

  const browserCommandContext = useMemo(
    () => ({
      isDualMode,
      useCompactLayout,
      settingsOpen,
      mobileSettingsOpen,
      helpOpen: showHelp,
      quickBarMode,
      hasFiles: quickBarPane.filesRef.current.length > 0,
      hasFocusedFile: quickBarPane.focusedIndex >= 0 && quickBarPane.filesRef.current[quickBarPane.focusedIndex] !== undefined,
      connectionSelected: quickBarPane.connectionId !== "",
      connectionWritable: quickBarCanCreateItems,
      canRenameItem: quickBarCanRename,
      canDeleteItems: quickBarCanDelete,
      canCreateItems: quickBarCanCreateItems,
      canOpenContainingFolder: Boolean(quickBarPane.isSearchTab && quickBarFocusedFile),
      canRefresh: !quickBarPane.isSearchTab,
      canNavigateUp: !quickBarPane.isSearchTab,
      canCreateArchive: quickBarCanCreateArchive,
      canExtractArchive: quickBarCanExtractArchive && archiveExtractionContext === null,
      canOpenFocusedFileInApp: quickBarCanOpenInApp,
      canCopyToOtherPane: quickBarCanCopyToOtherPane,
      canMoveToOtherPane: quickBarCanMoveToOtherPane,
      canOpenLocationInNewTab: canOpenQuickBarLocationInNewTab,
      canMatchPaneLocations,
      canOpenSystemHealth: systemHealth.visible && !browserOverlayOpen,
      canOpenCompanionStatus: companionStatusAvailable && !browserOverlayOpen,
      canCreateTab: !browserOverlayOpen && quickBarPane.connectionId !== "",
      canCloseTab:
        !browserOverlayOpen && quickBarPane.tabs.length > 1 && getLastFolderTabId(quickBarPane.tabs) !== quickBarPane.selectedTabId,
      canUndoCloseTab: !browserOverlayOpen && canUndoCloseTab,
      canCloseDuplicateTabs: !browserOverlayOpen && getDuplicateTabIdsToClose(quickBarPane.tabs, quickBarPane.selectedTabId).length > 0,
      canCloseOtherTabs: !browserOverlayOpen && getOtherClosableTabCount(quickBarPane.tabs, quickBarPane.selectedTabId) > 0,
      canSwitchTab: !browserOverlayOpen && quickBarPane.tabs.length > 1,
      canOpenAllTabs: !browserOverlayOpen && quickBarPane.connectionId !== "" && quickBarPane.tabs.length > 0,
      openLocationInNewTab: handleOpenLocationInNewTab,
      matchLeftPaneLocation: () => handleMatchPaneLocation("left"),
      matchRightPaneLocation: () => handleMatchPaneLocation("right"),
      createTab: () => handleCreatePaneTab(quickBarPaneId === "right" && isDualMode ? "right" : "left"),
      closeTab: () =>
        handleClosePaneTab(quickBarPaneId === "right" && isDualMode ? "right" : "left", quickBarPane.selectedTabIdRef.current),
      undoCloseTab: handleUndoCloseTab,
      closeDuplicateTabs: () => handleCloseDuplicatePaneTabs(quickBarActionPaneId),
      closeOtherTabs: () => handleCloseOtherPaneTabs(quickBarActionPaneId),
      previousTab: () => handleSelectAdjacentPaneTab(quickBarPaneId === "right" && isDualMode ? "right" : "left", "previous"),
      nextTab: () => handleSelectAdjacentPaneTab(quickBarPaneId === "right" && isDualMode ? "right" : "left", "next"),
      openAllTabs: () => handleOpenAllTabs(quickBarActionPaneId),
      openQuickNav: () => openQuickBarMode("navigate"),
      openFileSearch: () => openQuickBarMode("file-search"),
      openCommandMode: () => openQuickBarMode("commands"),
      openSettings: handleOpenSettings,
      openConnectionsSettings,
      openSystemHealth: () => openSystemHealth(quickBarPane.listContainerEl),
      openCompanionStatus: () => openCompanionStatus(quickBarPane.listContainerEl),
      openHelp: () => setShowHelp(true),
      refresh: quickBarPane.handleRefresh,
      navigateUp: quickBarPane.handleNavigateUpDirectory,
      openFocusedItem: () => quickBarPane.handleOpenFile({ requireListFocus: false }),
      canChangeNoteProperties: canChangeFocusedNote,
      runNoteCommand: quickBarPane.runNoteCommand,
      openContainingFolder: () => {
        if (quickBarFocusedFile) quickBarPane.openContainingFolder(quickBarFocusedFile);
      },
      renameFocusedItem: () => quickBarPane.handleRenameRequest({ requireListFocus: false }),
      deleteFocusedItem: () => quickBarPane.handleDeleteRequest({ requireListFocus: false }),
      newDirectory: quickBarPane.handleNewDirectoryRequest,
      newFile: quickBarPane.handleNewFileRequest,
      createArchive: () => handleCreateArchiveRequest(getOperationPolicyContext(quickBarActionPaneId)),
      extractArchive: () => handleArchiveExtractionForContext(getOperationPolicyContext(quickBarActionPaneId)),
      openInApp: () => {
        void quickBarPane.handleOpenInApp();
      },
      openInViewerPicker: () => quickBarPane.handleOpenFile({ requireListFocus: false, mode: "force-viewer-picker" }),
      openInNativePicker: () => {
        void quickBarPane.handleOpenInApp({ forcePicker: true });
      },
      toggleDualPane: handleToggleDualPane,
      focusLeftPane: handleFocusLeftPane,
      focusRightPane: handleFocusRightPane,
      switchPane: handleSwitchPane,
      copyToOtherPane: () => handleCopyToOtherPane(getOperationPolicyContext(quickBarActionPaneId)),
      moveToOtherPane: () => handleMoveToOtherPane(getOperationPolicyContext(quickBarActionPaneId)),
    }),
    [
      canOpenQuickBarLocationInNewTab,
      canChangeFocusedNote,
      canMatchPaneLocations,
      browserOverlayOpen,
      canUndoCloseTab,
      handleOpenLocationInNewTab,
      handleMatchPaneLocation,
      handleCreatePaneTab,
      handleClosePaneTab,
      handleCloseDuplicatePaneTabs,
      handleCloseOtherPaneTabs,
      handleUndoCloseTab,
      handleSelectAdjacentPaneTab,
      handleOpenAllTabs,
      quickBarPaneId,
      handleCopyToOtherPane,
      handleCreateArchiveRequest,
      handleArchiveExtractionForContext,
      getOperationPolicyContext,
      quickBarActionPaneId,
      quickBarCanCreateArchive,
      quickBarCanCreateItems,
      quickBarCanDelete,
      quickBarCanExtractArchive,
      quickBarCanRename,
      quickBarFocusedFile,
      handleFocusLeftPane,
      handleFocusRightPane,
      handleMoveToOtherPane,
      handleOpenSettings,
      handleSwitchPane,
      handleToggleDualPane,
      isDualMode,
      mobileSettingsOpen,
      openConnectionsSettings,
      openSystemHealth,
      openCompanionStatus,
      openQuickBarMode,
      quickBarCanCopyToOtherPane,
      systemHealth.visible,
      archiveExtractionContext,
      quickBarCanMoveToOtherPane,
      quickBarCanOpenInApp,
      quickBarMode,
      quickBarPane,
      settingsOpen,
      showHelp,
      companionStatusAvailable,
      useCompactLayout,
    ]
  );

  const browserCommandsProvider = useBrowserCommandsProvider({
    commands: getEnabledBrowserCommands(browserCommandContext),
    onSelect: (command) => command.run(browserCommandContext),
  });

  const navigationScopePath = quickBarPane.archiveLocation
    ? quickBarPane.archiveLocation.archivePath.split("/").slice(0, -1).join("/")
    : quickBarPane.currentPath;
  const fileNavigationProvider = useFileSearchProvider({
    connectionId: quickBarPane.connectionId,
    currentPath: quickBarPane.currentPath,
    connectionName: getConnectionById(allConnections, quickBarPane.connectionId)?.name ?? quickBarPane.connectionId,
    resultLimit: 50,
    getConnectionName: (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId,
    onOpenRecentFile: (file, mode) => {
      void quickBarPane.handleOpenFileAtPath(file.connection_id, file.path, mode, file.id);
    },
    currentFolder:
      quickBarPane.isSearchTab || quickBarPane.archiveLocation || quickBarPane.directoryUnavailable
        ? undefined
        : {
            files: quickBarPane.sortedFiles,
            onOpenFile: (file, mode) => quickBarPane.handleOpenFileForFile(file, quickBarPane.sortedFiles.indexOf(file), mode),
          },
    history: browserContentServices.history,
    historyOptions: {
      connectionId: quickBarPane.connectionId,
      ...(navigationScope === "connection" ? {} : { scope: { path: navigationScopePath, mode: navigationScope } }),
    },
  });
  const navigationProvider = useNavigationSearchProvider(quickBarPane.directorySearchProvider, fileNavigationProvider, navigationItemType);

  const suppressQuickBarDropdown =
    showHelp ||
    settingsOpen ||
    mobileSettingsOpen ||
    copyMoveDialogOpen ||
    archiveExtractionContext !== null ||
    conflictDialogOpen ||
    archiveCreateContext !== null ||
    leftPane.viewInfo !== null ||
    rightPane.viewInfo !== null ||
    leftPane.browserViewerPickerState !== null ||
    rightPane.browserViewerPickerState !== null ||
    quickBarPane.deleteDialogOpen ||
    quickBarPane.renameDialogOpen ||
    quickBarPane.createDialogOpen;

  const quickBarProvider = useMemo(() => {
    if (quickBarMode === "commands") {
      return browserCommandsProvider;
    }

    if (quickBarMode === "file-search") {
      return {
        ...fileNavigationProvider,
        id: "live-search",
        modeLabel: t("fileBrowser.search.live.mode"),
        placeholder: t("fileBrowser.search.live.placeholder"),
        getStatusInfo: () => null,
      };
    }

    return navigationProvider;
  }, [browserCommandsProvider, fileNavigationProvider, quickBarMode, navigationProvider, t]);

  const quickBarModeOptions = useMemo(
    () => [
      {
        id: "navigate",
        label: t("fileBrowser.search.modes.navigate"),
        onSelect: (selection: { startsSession: boolean }) => switchQuickBarMode("navigate", selection),
      },
      {
        id: "file-search",
        label: t("fileBrowser.search.live.mode"),
        onSelect: (selection: { startsSession: boolean }) => switchQuickBarMode("file-search", selection),
      },
      {
        id: "commands",
        label: t("fileBrowser.search.modes.commands"),
        onSelect: (selection: { startsSession: boolean }) => switchQuickBarMode("commands", selection),
      },
    ],
    [switchQuickBarMode, t]
  );

  const quickBarQueryValue = undefined;
  const connectionSelectorButtonRef = React.useRef<HTMLButtonElement | null>(null);
  const handleQuickBarArrowDownToFileList = useCallback(() => {
    if (quickBarPane.filesRef.current.length === 0) {
      return;
    }

    quickBarPane.listContainerEl?.focus();
  }, [quickBarPane]);
  const handleOpenConnectionSelector = useCallback(() => {
    const connectionSelectorButton = connectionSelectorButtonRef.current;
    if (!connectionSelectorButton) {
      return;
    }

    connectionSelectorButton.focus();
    if (connectionSelectorButton.getAttribute("aria-expanded") !== "true") {
      connectionSelectorButton.click();
    }
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // Keyboard Shortcuts
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Keyboard shortcuts configuration
   *
   * Defines all browser shortcuts with handlers and enabled conditions.
   * Routes navigation/action shortcuts to the active pane.
   * Includes dual-pane shortcuts (Ctrl+B, Tab).
   */
  const browserShortcuts = useMemo<KeyboardShortcut[]>(() => {
    // Common condition building blocks to avoid repetition
    const noSettings = !settingsOpen && !mobileSettingsOpen;
    const browsing = isBrowserBrowsing;
    const hasFiles = activePane.sortedFiles.length > 0;
    const hasFocusedFile = activePaneFocusedFile !== undefined;
    const noDialogOpen = !activePane.deleteDialogOpen && !activePane.renameDialogOpen && !activePane.createDialogOpen;
    const noDialogOrCopyMove = noDialogOpen && !copyMoveDialogOpen;
    const deleteAvailability = getFileListShortcutAvailability("delete");
    const renameAvailability = getFileListShortcutAvailability("rename");
    const copyAvailability = getFileListShortcutAvailability("copy");
    const moveAvailability = getFileListShortcutAvailability("move");
    const newDirectoryAvailability = getFileListShortcutAvailability("new-directory");
    const newFileAvailability = getFileListShortcutAvailability("new-file");
    const createArchiveAvailability = getFileListShortcutAvailability("create-archive");
    const extractArchiveAvailability = getFileListShortcutAvailability("extract-archive");
    const uploadAvailability = getFileListShortcutAvailability("upload");
    const downloadAvailability = getFileListShortcutAvailability("download");
    const refreshAvailability = getFileListShortcutAvailability("refresh");
    const canChangeViewMode = browsing && !browserOverlayOpen && activePane.connectionId !== "";

    return [
      // Navigation - Arrow keys (focus checked inside handlers)
      {
        ...BROWSER_SHORTCUTS.ARROW_DOWN,
        handler: activePane.handleNavigateDown,
        enabled: browsing && hasFiles,
      },
      {
        ...BROWSER_SHORTCUTS.ARROW_UP,
        handler: activePane.handleArrowUp,
        enabled: browsing && hasFiles,
      },
      // Navigation - Home/End (focus checked inside handlers)
      {
        ...COMMON_SHORTCUTS.FIRST_PAGE,
        description: "First file",
        handler: activePane.handleHome,
        enabled: browsing && hasFiles,
      },
      {
        ...COMMON_SHORTCUTS.LAST_PAGE,
        description: "Last file",
        handler: activePane.handleEnd,
        enabled: browsing && hasFiles,
      },
      // Navigation - Page Up/Down (focus checked inside handlers)
      {
        ...COMMON_SHORTCUTS.PAGE_DOWN,
        handler: activePane.handlePageDown,
        enabled: browsing && hasFiles,
      },
      {
        ...COMMON_SHORTCUTS.PAGE_UP,
        handler: activePane.handlePageUp,
        enabled: browsing && hasFiles,
      },
      // Open file/folder (focus checked inside handler)
      {
        ...COMMON_SHORTCUTS.OPEN,
        description: t("fileBrowser.shortcuts.openSelectedItem"),
        handler: () => activePane.handleOpenFile({ mode: "associated-viewer" }),
        enabled: browsing && hasFocusedFile,
      },
      {
        ...BROWSER_SHORTCUTS.OPEN_IN_VIEWER_PICKER,
        handler: () => activePane.handleOpenFile({ mode: "force-viewer-picker" }),
        enabled: browsing && hasFocusedFile,
      },
      // Open in companion app (Ctrl+Enter)
      {
        ...BROWSER_SHORTCUTS.OPEN_IN_APP,
        handler: () => activePane.handleOpenInApp(),
        enabled: browsing && activePaneCanOpenInApp,
      },
      // Choose native app (Ctrl+Alt+Enter)
      {
        ...BROWSER_SHORTCUTS.OPEN_IN_NATIVE_PICKER,
        handler: () => activePane.handleOpenInApp({ forcePicker: true }),
        enabled: browsing && activePaneCanOpenInApp,
      },
      // Navigate up directory
      {
        ...BROWSER_SHORTCUTS.NAVIGATE_UP,
        handler: activePane.handleNavigateUpDirectory,
        enabled: browsing && !activePane.isSearchTab && (activePaneIsArchive || activePane.currentPathRef.current !== ""),
      },
      // Clear selection and search (close action in browser context)
      {
        ...COMMON_SHORTCUTS.CLOSE,
        handler: handleBrowserEscape,
        enabled: !browserOverlayOpen,
      },
      // Refresh (Ctrl+R) — available in both single and dual pane modes
      {
        ...BROWSER_SHORTCUTS.REFRESH,
        handler: activePane.handleRefresh,
        enabled: refreshAvailability.available,
      },
      {
        ...BROWSER_SHORTCUTS.SHOW_LIST_VIEW,
        handler: () => activePane.setViewMode("list"),
        enabled: canChangeViewMode,
      },
      {
        ...BROWSER_SHORTCUTS.SHOW_DETAILS_VIEW,
        handler: () => activePane.setViewMode("details"),
        enabled: canChangeViewMode,
      },
      {
        ...BROWSER_SHORTCUTS.UPLOAD,
        handler: () => openUploadMenu(effectiveActivePaneId),
        enabled: browsing && noDialogOrCopyMove && uploadAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("upload", event),
      },
      {
        ...BROWSER_SHORTCUTS.DOWNLOAD,
        handler: () => void handleDownloadRequest(getOperationPolicyContext()),
        enabled: browsing && noDialogOrCopyMove && downloadAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("download", event),
      },
      // Navigate mode (Ctrl+K) — also focuses the search bar
      {
        ...BROWSER_SHORTCUTS.QUICK_NAVIGATE,
        handler: () => openQuickBarMode("navigate"),
        enabled: browsing,
      },
      // File Search (/)
      {
        ...BROWSER_SHORTCUTS.FILE_SEARCH,
        handler: () => openQuickBarMode("file-search"),
        enabled: browsing && noDialogOrCopyMove,
      },
      // Command palette (Ctrl+P)
      {
        ...BROWSER_SHORTCUTS.COMMAND_PALETTE,
        handler: () => openQuickBarMode("commands"),
        enabled: noSettings,
      },
      // Focus connection selector (Ctrl+Down)
      {
        ...BROWSER_SHORTCUTS.FOCUS_CONNECTION_SELECTOR,
        handler: handleOpenConnectionSelector,
        enabled: !useCompactLayout && noSettings && allConnections.length > 0,
      },
      // Open settings (Ctrl+,)
      {
        ...BROWSER_SHORTCUTS.OPEN_SETTINGS,
        handler: handleOpenSettings,
        enabled: browsing,
      },
      // Show help
      {
        ...BROWSER_SHORTCUTS.SHOW_HELP,
        handler: () => setShowHelp(true),
        enabled: browsing,
      },
      {
        ...BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE,
        handler: () => setShowHelp(true),
        enabled: browsing,
      },
      // Delete file/directory (focus checked inside handler)
      {
        ...BROWSER_SHORTCUTS.DELETE_ITEM,
        handler: () => activePane.handleDeleteRequest(),
        enabled: browsing && noDialogOpen && deleteAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("delete", event),
      },
      // Rename file/directory (focus checked inside handler)
      {
        ...BROWSER_SHORTCUTS.RENAME_ITEM,
        handler: () => activePane.handleRenameRequest(),
        enabled: browsing && noDialogOpen && renameAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("rename", event),
      },
      // Copy to other pane (F5 in dual mode — takes priority over Refresh)
      {
        ...COPY_MOVE_SHORTCUTS.COPY_TO_OTHER_PANE,
        handler: () => handleCopyToOtherPane(),
        enabled: browsing && noDialogOrCopyMove && copyAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("copy", event),
      },
      // Move to other pane (F6 in dual mode)
      {
        ...COPY_MOVE_SHORTCUTS.MOVE_TO_OTHER_PANE,
        handler: () => handleMoveToOtherPane(),
        enabled: browsing && noDialogOrCopyMove && moveAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("move", event),
      },
      // Create new directory (F7)
      {
        ...BROWSER_SHORTCUTS.NEW_DIRECTORY,
        handler: () => activePane.handleNewDirectoryRequest(),
        enabled: browsing && noDialogOpen && newDirectoryAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("new-directory", event),
      },
      // Create new file (Shift+F7)
      {
        ...BROWSER_SHORTCUTS.NEW_FILE,
        handler: () => activePane.handleNewFileRequest(),
        enabled: browsing && noDialogOpen && newFileAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("new-file", event),
      },
      // Create a ZIP archive from the selected physical entries (Alt+F5)
      {
        ...BROWSER_SHORTCUTS.CREATE_ARCHIVE,
        handler: () => handleCreateArchiveRequest(),
        enabled: browsing && noDialogOpen && createArchiveAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("create-archive", event),
      },
      {
        ...BROWSER_SHORTCUTS.EXTRACT_ARCHIVE,
        handler: () => handleArchiveExtractionForContext(),
        enabled: browsing && noDialogOpen && archiveExtractionContext === null && extractArchiveAvailability.available,
        onUnavailable: (event) => handleUnavailableShortcut("extract-archive", event),
      },
      // ── Selection Shortcuts (Norton Commander multi-select) ──────────────
      // Toggle selection on the focused file (Insert / Space)
      {
        ...SELECTION_SHORTCUTS.TOGGLE_SELECTION,
        handler: () => activePane.handleToggleSelection(),
        enabled: browsing && noDialogOrCopyMove && hasFiles,
      },
      // Select focused file & move down (Alt+Down)
      {
        ...SELECTION_SHORTCUTS.SELECT_DOWN,
        handler: () => activePane.handleSelectDown(),
        enabled: browsing && noDialogOrCopyMove && hasFiles,
        priority: 10,
      },
      // Select focused file & move up (Alt+Up)
      {
        ...SELECTION_SHORTCUTS.SELECT_UP,
        handler: () => activePane.handleSelectUp(),
        enabled: browsing && noDialogOrCopyMove && hasFiles,
        priority: 10,
      },
      {
        ...SELECTION_SHORTCUTS.SELECT_TO_FIRST,
        handler: () => activePane.handleSelectToBoundary("first"),
        enabled: browsing && noDialogOrCopyMove && hasFiles,
        priority: 10,
      },
      {
        ...SELECTION_SHORTCUTS.SELECT_TO_LAST,
        handler: () => activePane.handleSelectToBoundary("last"),
        enabled: browsing && noDialogOrCopyMove && hasFiles,
        priority: 10,
      },
      // Select all files (Ctrl+A)
      {
        ...SELECTION_SHORTCUTS.SELECT_ALL,
        handler: () => activePane.handleSelectAll(),
        enabled: browsing && noDialogOrCopyMove && hasFiles,
      },

      // ── Dual-Pane Shortcuts ──────────────────────────────────────────────
      {
        ...BROWSER_SHORTCUTS.OPEN_LOCATION_IN_NEW_TAB,
        handler: (event) => {
          if (!event?.repeat) handleOpenLocationInNewTab();
        },
        enabled: canOpenLocationInNewTab,
        onUnavailable: (event) => handleUnavailableLocationShortcut(event, false),
      },
      {
        ...PANE_SHORTCUTS.MATCH_LEFT_LOCATION,
        handler: () => handleMatchPaneLocation("left"),
        enabled: canMatchPaneLocations,
        onUnavailable: (event) => handleUnavailableLocationShortcut(event, true),
      },
      {
        ...PANE_SHORTCUTS.MATCH_RIGHT_LOCATION,
        handler: () => handleMatchPaneLocation("right"),
        enabled: canMatchPaneLocations,
        onUnavailable: (event) => handleUnavailableLocationShortcut(event, true),
      },
      {
        ...PANE_SHORTCUTS.TOGGLE_DUAL_PANE,
        handler: handleToggleDualPane,
        enabled: noSettings && !useCompactLayout,
      },
      {
        ...PANE_SHORTCUTS.SWITCH_PANE,
        handler: handleSwitchPane,
        enabled: noSettings && isDualMode && noDialogOrCopyMove,
      },
    ];
  }, [
    canOpenLocationInNewTab,
    canMatchPaneLocations,
    handleOpenLocationInNewTab,
    handleMatchPaneLocation,
    handleUnavailableLocationShortcut,
    activePane,
    activePaneFocusedFile,
    activePaneCanOpenInApp,
    activePaneIsArchive,
    browserOverlayOpen,
    effectiveActivePaneId,
    getFileListShortcutAvailability,
    getOperationPolicyContext,
    handleUnavailableShortcut,
    handleDownloadRequest,
    openUploadMenu,
    handleOpenSettings,
    handleOpenConnectionSelector,
    settingsOpen,
    mobileSettingsOpen,
    useCompactLayout,
    isDualMode,
    isBrowserBrowsing,
    copyMoveDialogOpen,
    allConnections.length,
    openQuickBarMode,
    handleToggleDualPane,
    handleSwitchPane,
    handleCopyToOtherPane,
    handleMoveToOtherPane,
    handleCreateArchiveRequest,
    handleArchiveExtractionForContext,
    handleBrowserEscape,
    archiveExtractionContext,
    t,
  ]);

  const helpShortcuts = useMemo<KeyboardShortcut[]>(
    () => [
      ...browserShortcuts,
      { ...PANE_SHORTCUTS.PREVIOUS_TAB, handler: () => undefined },
      { ...PANE_SHORTCUTS.NEXT_TAB, handler: () => undefined },
      { ...PANE_SHORTCUTS.NEW_TAB, handler: () => undefined },
      { ...PANE_SHORTCUTS.CLOSE_TAB, handler: () => undefined },
      { ...PANE_SHORTCUTS.ALL_TABS, handler: () => undefined },
    ],
    [browserShortcuts]
  );

  useKeyboardShortcuts({
    active: !showHelp && !viewerOverlayOpen && !archiveWorkflowDialogOpen,
    shortcuts: browserShortcuts,
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Accessibility
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Keyboard vs Mouse/Touch focus tracking
   *
   * Shows focus indicators only during keyboard navigation per WCAG guidelines.
   * Hides focus ring for mouse/touch to reduce visual clutter.
   */
  useLayoutEffect(() => {
    let rafId = 0;

    const handleKeyDown = () => {
      // Cancel any pending pointer-triggered update so a quick
      // key-after-click doesn't get overridden.
      cancelAnimationFrame(rafId);
      setIsUsingKeyboard(true);
    };

    const handlePointerDown = () => {
      // Defer the state update until after the current event cycle.
      // Without this, React assigns SyncLane to the update (pointerdown
      // is a discrete event) and flushes it via microtask between the
      // pointerdown and click events.  The synchronous re-render cascades
      // through non-memoised viewer components, causing DOM mutations
      // (e.g. react-markdown's `node` prop) on the click target that
      // make the browser lose the click.
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => setIsUsingKeyboard(false));
    };

    // Use capture phase to ensure these run before any other handlers
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("pointerdown", handlePointerDown, true);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("pointerdown", handlePointerDown, true);
      cancelAnimationFrame(rafId);
    };
  }, []);

  // ──────────────────────────────────────────────────────────────────────────
  // Render Helpers
  // ──────────────────────────────────────────────────────────────────────────

  const handleLogout = async () => {
    await signOutCurrentBrowser();
    navigate("/login");
  };

  const applyCatalogResolution = useCallback(
    (availableConnections: Connection[], isHandledConnection: (connectionId: string) => boolean) => {
      const hasConnection = (connectionId: string) => availableConnections.some((connection) => connection.id === connectionId);
      const liveRoute = parseBrowseLocation(getLocation());
      const resolvedLiveRoute = resolveBrowseRouteState(liveRoute, availableConnections);
      const resolvedLeftConnId =
        resolvedLiveRoute.left && hasConnection(resolvedLiveRoute.left.connectionId) ? resolvedLiveRoute.left.connectionId : null;
      const resolvedRightConnId =
        resolvedLiveRoute.right && hasConnection(resolvedLiveRoute.right.connectionId) ? resolvedLiveRoute.right.connectionId : null;
      const hasRightRoute = liveRoute.right !== null;
      const leftConnId = leftPane.connectionIdRef.current;
      const retainedRightConnId = rightPane.connectionIdRef.current;
      const getPaneRoutePath = (pane: typeof leftPane) =>
        buildBrowseRouteTarget(
          pane.connectionIdRef.current,
          pane.currentPathRef.current,
          availableConnections,
          toVirtualRouteLocation(pane.archiveLocationRef.current)
        )?.path ?? null;

      // A selected search is not at the route location. Route synchronization decides if it stays.
      if (!leftPane.isSearchSelected() && leftConnId && resolvedLeftConnId === leftConnId && isHandledConnection(leftConnId)) {
        const targetLeftPath = resolvedLiveRoute.left?.path ?? "";
        if (targetLeftPath === getPaneRoutePath(leftPane)) {
          void leftPane.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: false });
        } else {
          leftPane.applyLocation(resolvedLeftConnId, targetLeftPath);
        }
      }
      if (!rightPane.isSearchSelected() && retainedRightConnId && isHandledConnection(retainedRightConnId)) {
        if (hasRightRoute) {
          if (resolvedRightConnId === retainedRightConnId) {
            const targetRightPath = resolvedLiveRoute.right?.path ?? "";
            if (targetRightPath === getPaneRoutePath(rightPane)) {
              void rightPane.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: false });
            } else {
              rightPane.applyLocation(resolvedRightConnId, targetRightPath);
            }
          }
        } else if (hasConnection(retainedRightConnId)) {
          void rightPane.reloadCurrentLocation({ forceRefresh: true, preserveVisibleContent: false });
        } else {
          rightPane.applyLocation("", "");
        }
      }

      if (resolvedLeftConnId) {
        if (hasRightRoute && !resolvedRightConnId) {
          navigateToBrowseState(
            {
              left: liveRoute.left,
              right: null,
              activePaneId: "left",
            },
            { replace: true }
          );
        }
        return;
      }

      if (availableConnections.length > 0) {
        const sortedByName = [...availableConnections].sort((a, b) => compareLocalizedStrings(a.name, b.name));
        const firstConnection = sortedByName[0];
        if (firstConnection) {
          const target = buildBrowseRouteTarget(firstConnection.id, "", availableConnections);
          const survivingRightTarget = resolvedRightConnId ? liveRoute.right : null;
          navigateToBrowseState(
            {
              left: target,
              right:
                survivingRightTarget ??
                (!liveRoute.left && !useCompactLayout && readFileBrowserPaneModePreference() === "dual" ? target : null),
              activePaneId: "left",
            },
            {
              replace: true,
              tabMetadata: getPaneTabMetadata(survivingRightTarget !== null),
            }
          );
        }
      } else {
        leftPane.applyLocation("", "");
        rightPane.applyLocation("", "");
        localStorage.removeItem("selectedConnectionId");
        navigate("/browse", { replace: true });
      }
    },
    [getLocation, getPaneTabMetadata, leftPane, navigate, navigateToBrowseState, rightPane, useCompactLayout]
  );

  const refreshSmbCatalog = useCallback(async () => {
    const failedIdsToRetry = [...catalogRefreshStateRef.current.smb.failedIds];
    updateCatalogRefreshState((current) => ({
      ...current,
      smb: {
        ...current.smb,
        pendingIds: new Set([...current.smb.pendingIds, ...failedIdsToRetry]),
        failedIds: new Set(),
        error: null,
        noticeDismissed: false,
      },
    }));
    for (const failedId of failedIdsToRetry) {
      const scope: ConnectionScope = { kind: "smb", connectionId: failedId };
      leftPane.evictConnectionListings(scope);
      rightPane.evictConnectionListings(scope);
    }

    const seq = smbCatalogSeqRef.current + 1;
    smbCatalogSeqRef.current = seq;
    try {
      const data = await browserContentServices.connections.getConnections();
      if (!workspaceMountedRef.current || smbCatalogSeqRef.current !== seq) {
        return;
      }
      const handledIds = new Set(catalogRefreshStateRef.current.smb.pendingIds);
      updateCatalogRefreshState((current) => ({
        ...current,
        smb: { ...current.smb, pendingIds: new Set(), failedIds: new Set(), error: null, noticeDismissed: false },
      }));
      confirmedConnectionsRef.current = data;
      setConnections(data);
      void deleteObsoleteNoteData(data.map((connection) => connection.id));

      const availableConnections = mergeConnections(data, confirmedDrivesRef.current);
      applyCatalogResolution(availableConnections, (connectionId) => handledIds.has(connectionId));
    } catch (err) {
      if (!workspaceMountedRef.current || smbCatalogSeqRef.current !== seq) {
        return;
      }
      logger.error("Error refreshing connections", { error: err }, "browser");
      const handledIds = new Set(catalogRefreshStateRef.current.smb.pendingIds);
      const message = getApiErrorMessage(err, t("settings.connectionManagement.notifications.loadFailed"));
      updateCatalogRefreshState((current) => ({
        ...current,
        smb: {
          pendingIds: new Set(),
          failedIds: handledIds,
          error: message,
          occurrence: current.smb.occurrence + 1,
          noticeDismissed: false,
        },
      }));
      const retry = () => {
        void refreshSmbCatalogRef.current();
      };
      for (const connectionId of handledIds) {
        const scope: ConnectionScope = { kind: "smb", connectionId };
        leftPane.applyCatalogFailure(scope, message, retry);
        rightPane.applyCatalogFailure(scope, message, retry);
      }
    }
  }, [applyCatalogResolution, browserContentServices.connections.getConnections, leftPane, rightPane, t, updateCatalogRefreshState]);
  refreshSmbCatalogRef.current = refreshSmbCatalog;

  const refreshLocalDrivesCatalog = useCallback(
    async ({ clearDrives }: { clearDrives: boolean }) => {
      const scope: ConnectionScope = { kind: "local-drives" };
      const wasFailed = catalogRefreshStateRef.current.localDrives.status === "failed";
      if (clearDrives) {
        confirmedDrivesRef.current = [];
      }
      updateCatalogRefreshState((current) => ({
        ...current,
        localDrives: { ...current.localDrives, status: "pending", error: null, noticeDismissed: false },
      }));
      if (wasFailed) {
        leftPane.evictConnectionListings(scope);
        rightPane.evictConnectionListings(scope);
      }

      const seq = companionCatalogSeqRef.current + 1;
      companionCatalogSeqRef.current = seq;
      const outcome = await companion.refreshFresh({ clearDrives });
      if (!workspaceMountedRef.current || companionCatalogSeqRef.current !== seq) {
        return;
      }
      if (outcome.ok || clearDrives) {
        const nextDrives = clearDrives ? [] : outcome.ok ? outcome.drives : [];
        confirmedDrivesRef.current = nextDrives;
        updateCatalogRefreshState((current) => ({
          ...current,
          localDrives: { ...current.localDrives, status: "ready", error: null, noticeDismissed: false },
        }));

        if (!outcome.ok) {
          logger.warn("Companion status probe failed after confirmed unpairing", { status: outcome.status }, "companion");
        }

        const availableConnections = mergeConnections(confirmedConnectionsRef.current, nextDrives);
        applyCatalogResolution(availableConnections, (connectionId) => isLocalDrive(connectionId));
        return;
      }

      logger.warn("Failed to refresh companion drives after settings change", { status: outcome.status }, "companion");
      const message = t("settings.connectionManagement.notifications.loadFailed");
      updateCatalogRefreshState((current) => ({
        ...current,
        localDrives: {
          status: "failed",
          error: message,
          occurrence: current.localDrives.occurrence + 1,
          noticeDismissed: false,
        },
      }));

      const retry = () => {
        void refreshLocalDrivesCatalogRef.current({ clearDrives: false });
      };
      leftPane.applyCatalogFailure(scope, message, retry);
      rightPane.applyCatalogFailure(scope, message, retry);
    },
    [applyCatalogResolution, companion, leftPane, rightPane, t, updateCatalogRefreshState]
  );
  refreshLocalDrivesCatalogRef.current = refreshLocalDrivesCatalog;

  /**
   * handleConnectionsChanged
   *
   * Called when an SMB connection or local-drive pairing changes in settings.
   * Evicts affected caches, tabs, selections, searches, and recovery snapshot
   * immediately before starting the scoped catalog refresh.
   */
  const handleConnectionsChanged = useCallback(
    async (change: ConnectionSettingsChange) => {
      const scope: ConnectionScope =
        change.kind === "local-drives" ? { kind: "local-drives" } : { kind: "smb", connectionId: change.connectionId };

      if (change.kind === "smb") {
        updateCatalogRefreshState((current) => {
          const pendingIds = new Set(current.smb.pendingIds);
          pendingIds.add(change.connectionId);
          const failedIds = new Set(current.smb.failedIds);
          failedIds.delete(change.connectionId);
          return {
            ...current,
            smb: { ...current.smb, pendingIds, failedIds, ...(failedIds.size === 0 ? { error: null, noticeDismissed: false } : {}) },
          };
        });
      } else {
        if (change.action === "unpaired") {
          confirmedDrivesRef.current = [];
        }
        updateCatalogRefreshState((current) => ({
          ...current,
          localDrives: { ...current.localDrives, status: "pending", error: null, noticeDismissed: false },
        }));
      }
      clearBrowserRecoverySnapshot();

      setClosedTabRecord((previous) => {
        const isAffected = ({ session }: ClosedPaneTabEntry) => matchesConnectionScope(session.connectionId, scope);
        if (!previous?.entries.some(isAffected)) {
          return previous;
        }
        return {
          ...previous,
          entries: previous.entries.map((entry) =>
            isAffected(entry) ? { ...entry, session: evictTabSessionForSettingsChange(entry.session) } : entry
          ),
        };
      });

      leftPane.evictConnectionListings(scope);
      rightPane.evictConnectionListings(scope);

      if (change.kind === "smb") {
        await refreshSmbCatalog();
      } else {
        await refreshLocalDrivesCatalog({ clearDrives: change.action === "unpaired" });
      }
    },
    [leftPane, refreshLocalDrivesCatalog, refreshSmbCatalog, rightPane, updateCatalogRefreshState]
  );

  // ── Computed values for the active pane (used in toolbar / mobile) ────────
  const activeCurrentPath = activePane.currentPath;
  const activeArchiveLocation = activePane.archiveLocation;
  const canNavigateUp = activeArchiveLocation !== null || activeCurrentPath !== "";

  // Force single-pane on mobile
  const effectivePaneMode: PaneMode = useCompactLayout ? "single" : paneMode;
  const getPaneDropUnavailableReason = (paneId: PaneId): string | null => {
    const availability = getFileListShortcutAvailability("upload", getOperationPolicyContext(paneId));
    if (uploadSessionActive) return t("fileBrowser.transfers.dropBusy");
    if (!availability.available) {
      if (availability.reason === "interaction-blocked") return t("fileBrowser.transfers.dropBusy");
      if (availability.reason === "companion-unavailable") return t("fileBrowser.unavailableShortcuts.companionUnavailable");
      return t("fileBrowser.transfers.dropUnavailable");
    }
    if (typeof DataTransferItem === "undefined" || !("webkitGetAsEntry" in DataTransferItem.prototype)) {
      return t("fileBrowser.transfers.dropUnsupported");
    }
    return null;
  };

  // ──────────────────────────────────────────────────────────────────────────
  // Component Render
  // ──────────────────────────────────────────────────────────────────────────

  return (
    <OperationNotificationProvider>
      <Box
        sx={getMobileViewportShellSx(useCompactLayout)}
        onKeyDown={handleBrowserKeyDown}
        onDragOverCapture={(event) => {
          if (
            Array.from(event.dataTransfer.types).includes("Files") &&
            !(event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true]"))
          )
            event.preventDefault();
        }}
        onDropCapture={(event) => {
          if (
            Array.from(event.dataTransfer.types).includes("Files") &&
            !(event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true]"))
          )
            event.preventDefault();
        }}
      >
        {/* Hamburger Menu - Mobile Only */}
        <HamburgerMenu
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          connections={allConnections}
          selectedConnectionId={activePane.connectionId}
          onConnectionChange={activePane.handleConnectionChange}
          onNavigateToRoot={() => {
            if (activePane.isSearchSelected()) {
              // Open the root in a folder tab, also when the folder behind the search is already at the root.
              activePane.navigateToPath("");
            } else if (effectiveActivePaneId === "right" && paneMode === "dual") {
              rightPathNavigateRef.current("");
            } else {
              leftPathNavigateRef.current("");
            }
            activePane.setViewInfo(null);
          }}
          onOpenDocumentation={handleOpenDocumentation}
          onOpenSettings={handleOpenSettings}
          systemHealth={{
            visible: systemHealth.visible,
            checking: systemHealth.checking,
            severity: systemHealth.severity,
            headline: systemHealth.headline,
            smbCoverageNotes: systemHealth.smbCoverageNotes,
            onOpen: () => openSystemHealth(mobileMenuTriggerRef.current),
          }}
          onLogout={handleLogout}
        />
        <AppBar position="static" elevation={useCompactLayout ? undefined : 0} sx={mobileSafeAreaAppBarSx}>
          <Toolbar sx={mobileSafeAreaToolbarSx}>
            {(() => {
              const toolbarQuickBarProps: ToolbarQuickBarProps = {
                searchProvider: quickBarProvider,
                searchActivationToken: quickBarActivationToken,
                searchRefreshToken: quickBarRefreshToken,
                searchInputRef: quickBarPane.searchInputRef,
                showSearch: activePane.connectionId !== "",
                onSearchPointerSessionStart: () => setQuickBarPaneId(effectiveActivePaneIdRef.current),
                onBlurToFileList: () => quickBarPane.listContainerEl?.focus(),
                searchQueryValue: quickBarQueryValue,
                disableSearchDropdown: false,
                suppressSearchDropdown: suppressQuickBarDropdown,
                onSearchArrowDownToFileList: handleQuickBarArrowDownToFileList,
                disableTabFocus: isDualMode,
                modeOptions: quickBarModeOptions,
                showKeyboardHints: showQuickBarKeyboardHints,
                navigationControls: {
                  scope: navigationScope,
                  itemType: navigationItemType,
                  onScopeChange: setNavigationScope,
                  onItemTypeChange: setNavigationItemType,
                },
                liveSearchControls:
                  quickBarMode === "file-search"
                    ? {
                        options: liveSearchOptions,
                        onOptionsChange: setLiveSearchOptions,
                        onSubmit: (query, options) => {
                          quickBarPane.startFilesystemSearch?.(query, options);
                        },
                      }
                    : undefined,
              };
              const hasStatusControl = backendAvailability.status !== "available" || Boolean(companionLifecycleStatus);
              const statusControl = hasStatusControl ? (
                <FileBrowserStatus
                  backendAvailabilityStatus={backendAvailability.status}
                  companionLifecycleStatus={companionLifecycleStatus}
                  onRetry={activePane.handleRefresh}
                  onOpenLocalDrivesSettings={openLocalDrivesSettings}
                />
              ) : null;
              return useCompactLayout ? (
                <MobileToolbar
                  {...toolbarQuickBarProps}
                  onOpenMenu={() => {
                    if (document.activeElement instanceof HTMLElement) {
                      mobileMenuTriggerRef.current = document.activeElement;
                    }
                    setDrawerOpen(true);
                  }}
                  onNavigateUp={activePane.handleNavigateUp}
                  canNavigateUp={canNavigateUp}
                  statusAction={statusControl}
                />
              ) : (
                <>
                  <DesktopToolbar
                    {...toolbarQuickBarProps}
                    onOpenHelp={() => setShowHelp(true)}
                    onOpenDocumentation={handleOpenDocumentation}
                    onOpenSettings={handleOpenSettings}
                    companionStatus={
                      companionStatusAvailable
                        ? {
                            ...companionNativeEdit.toolbar,
                            onOpen: () => openCompanionStatus(quickBarPane.listContainerEl),
                          }
                        : undefined
                    }
                    systemHealth={{
                      visible: systemHealth.visible,
                      checkingVisibility: systemHealth.checkingVisibility,
                      checking: systemHealth.checking,
                      severity: systemHealth.severity,
                      headline: systemHealth.headline,
                      smbCoverageNotes: systemHealth.smbCoverageNotes,
                      onOpen: () => openSystemHealth(quickBarPane.listContainerEl),
                    }}
                  />
                  {statusControl}
                </>
              );
            })()}
          </Toolbar>
        </AppBar>
        {/* Secondary action strip — view mode & sort controls for the active pane (desktop only) */}
        {!useCompactLayout && (
          <SecondaryActionStrip
            connections={allConnections}
            selectedConnectionId={activePane.connectionId}
            onConnectionChange={activePane.handleConnectionChange}
            viewMode={activePane.viewMode}
            onViewModeChange={activePane.setViewMode}
            isDualPane={isDualMode}
            onToggleDualPane={handleToggleDualPane}
            sortBy={activePane.sortBy}
            onSortChange={(sortBy) => {
              activePane.handleClearSelection();
              activePane.setSortBy(sortBy);
            }}
            sortDirection={activePane.sortDirection}
            onDirectionChange={() => {
              activePane.handleClearSelection();
              activePane.setSortDirection((direction) => (direction === "asc" ? "desc" : "asc"));
            }}
            hasFiles={activePane.files.length > 0}
            onBlurToFileList={() => activePane.listContainerEl?.focus()}
            disableTabFocus={isDualMode}
            companionStatus={companion.status}
            onOpenConnectionsSettings={openConnectionsSettings}
            connectionButtonRef={connectionSelectorButtonRef}
          />
        )}

        <Container
          maxWidth={false}
          disableGutters
          sx={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            pt: leftPane.connectionId ? 0 : 2,
            pb: { xs: SAFE_AREA_INSET.BOTTOM, sm: 0 },
            overflow: "hidden",
            overscrollBehaviorY: "contain",
          }}
        >
          <FileBrowserAlerts
            error={bootstrapConnectionError ?? (leftPane.connectionId ? null : leftPane.error)}
            companionPairingError={leftPane.companionPairingError}
            onOpenLocalDrivesSettings={openLocalDrivesSettings}
            companionLifecycleStatus={companionLifecycleStatus}
            loadingConnections={loadingConnections}
            connectionsCount={connections.length}
            hasSelectedLocation={Boolean(leftPane.connectionId)}
            backendAvailabilityStatus={backendAvailability.status}
            hasUsableContent={Boolean(leftPane.connectionId) && !leftPane.directoryUnavailable}
            onReload={() => {
              if (viewerLeaveGuard?.shouldBlock())
                viewerLeaveGuard.requestLeave({ proceed: () => window.location.reload(), reset: () => {} });
              else window.location.reload();
            }}
            onRetry={bootstrapConnectionError ? () => void loadConnections("bootstrap") : leftPane.handleRefresh}
            onOpenConnectionsSettings={openConnectionsSettings}
          />

          {/* Pane content area — single or dual-pane layout */}
          {leftPane.connectionId && (
            <>
              <Box
                sx={{
                  display: "flex",
                  flex: 1,
                  minHeight: 0,
                  overflow: "hidden",
                }}
              >
                {/* Left Pane — always visible */}
                <FileBrowserPane
                  pane={leftPane}
                  onOpenLocalDrivesSettings={openLocalDrivesSettings}
                  onReload={() => {
                    if (viewerLeaveGuard?.shouldBlock())
                      viewerLeaveGuard.requestLeave({ proceed: () => window.location.reload(), reset: () => {} });
                    else window.location.reload();
                  }}
                  paneId="left"
                  dropTargetLabel={
                    leftPane.currentLocation.kind === "physical"
                      ? formatConnectionPath(
                          getConnectionById(allConnections, leftPane.currentLocation.connectionId)?.name ?? "",
                          leftPane.currentLocation.path
                        )
                      : undefined
                  }
                  dropUnavailableReason={getPaneDropUnavailableReason("left")}
                  onFileDrop={(event) => handlePaneFileDrop("left", event)}
                  isActive={effectiveActivePaneId === "left"}
                  paneMode={effectivePaneMode}
                  connections={allConnections}
                  useCompactLayout={useCompactLayout}
                  useTouchSelectionControls={useTouchSelectionControls}
                  useTouchTabControls={useTouchTabControls}
                  compactActionsDisabled={browserOverlayOpen}
                  isUsingKeyboard={isUsingKeyboard}
                  onPaneFocus={() => {
                    if (paneMode === "dual" && pendingPaneFocusRef.current === null) {
                      replaceActivePaneInRoute("left");
                    }
                  }}
                  onSelectTab={(tabId) => handleSelectPaneTab("left", tabId)}
                  onCloseTab={(tabId) => handleClosePaneTab("left", tabId)}
                  onCloseDuplicateTabs={() => handleCloseDuplicatePaneTabs("left")}
                  onCloseOtherTabs={() => handleCloseOtherPaneTabs("left")}
                  onCreateTab={() => handleCreatePaneTab("left")}
                  onCloseSelectedTabFromKeyboard={() =>
                    handleClosePaneTab("left", leftPane.selectedTabIdRef.current, { fromKeyboard: true })
                  }
                  onSelectAdjacentTab={(direction) => handleSelectAdjacentPaneTab("left", direction)}
                  onOpenAllTabs={() => handleOpenAllTabs("left")}
                  openAllTabsToken={openAllTabsTokens.left}
                  onRestoreActiveListFocus={restoreActiveListFocus}
                  disableTabFocus={isDualMode}
                  getCompactCreateActions={buildCompactCreateActions}
                  getCompactItemActions={buildCompactItemActions}
                  getCompactSelectionActions={buildCompactSelectionActions}
                />

                {/* Divider + Right Pane — dual mode only */}
                {isDualMode && rightPane.connectionId && (
                  <>
                    <Divider orientation="vertical" flexItem />
                    <FileBrowserPane
                      pane={rightPane}
                      onOpenLocalDrivesSettings={openLocalDrivesSettings}
                      onReload={() => {
                        if (viewerLeaveGuard?.shouldBlock())
                          viewerLeaveGuard.requestLeave({ proceed: () => window.location.reload(), reset: () => {} });
                        else window.location.reload();
                      }}
                      paneId="right"
                      dropTargetLabel={
                        rightPane.currentLocation.kind === "physical"
                          ? formatConnectionPath(
                              getConnectionById(allConnections, rightPane.currentLocation.connectionId)?.name ?? "",
                              rightPane.currentLocation.path
                            )
                          : undefined
                      }
                      dropUnavailableReason={getPaneDropUnavailableReason("right")}
                      onFileDrop={(event) => handlePaneFileDrop("right", event)}
                      isActive={effectiveActivePaneId === "right"}
                      paneMode={effectivePaneMode}
                      connections={allConnections}
                      useCompactLayout={useCompactLayout}
                      useTouchSelectionControls={useTouchSelectionControls}
                      useTouchTabControls={useTouchTabControls}
                      compactActionsDisabled={browserOverlayOpen}
                      isUsingKeyboard={isUsingKeyboard}
                      onPaneFocus={() => {
                        if (pendingPaneFocusRef.current === null) {
                          replaceActivePaneInRoute("right");
                        }
                      }}
                      onSelectTab={(tabId) => handleSelectPaneTab("right", tabId)}
                      onCloseTab={(tabId) => handleClosePaneTab("right", tabId)}
                      onCloseDuplicateTabs={() => handleCloseDuplicatePaneTabs("right")}
                      onCloseOtherTabs={() => handleCloseOtherPaneTabs("right")}
                      onCreateTab={() => handleCreatePaneTab("right")}
                      onCloseSelectedTabFromKeyboard={() =>
                        handleClosePaneTab("right", rightPane.selectedTabIdRef.current, { fromKeyboard: true })
                      }
                      onSelectAdjacentTab={(direction) => handleSelectAdjacentPaneTab("right", direction)}
                      onOpenAllTabs={() => handleOpenAllTabs("right")}
                      openAllTabsToken={openAllTabsTokens.right}
                      onRestoreActiveListFocus={restoreActiveListFocus}
                      disableTabFocus={isDualMode}
                      getCompactCreateActions={buildCompactCreateActions}
                      getCompactItemActions={buildCompactItemActions}
                      getCompactSelectionActions={buildCompactSelectionActions}
                    />
                  </>
                )}
              </Box>
              {!useCompactLayout && (
                <FileOperationsToolbar
                  actions={fileOperationActions}
                  moreLabel={t("fileBrowser.toolbar.more")}
                  onUploadTriggerChange={handleUploadAnchorChange}
                />
              )}
              {useCompactLayout && leftPane.searchSession && (
                <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1, px: 2, minWidth: 0 }}>
                  <LiveSearchStatus session={leftPane.searchSession} onOpenLocalDrivesSettings={openLocalDrivesSettings} />
                  <Typography variant="caption" sx={{ whiteSpace: "nowrap" }}>
                    {STATUS_BAR_STRINGS.itemCount(leftPane.sortedFiles.length)}
                  </Typography>
                </Box>
              )}
              {!useCompactLayout && (
                <Box sx={{ display: "flex", minHeight: 0, flexShrink: 0 }}>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <StatusBar
                      files={leftPane.sortedFiles}
                      focusedIndex={leftPane.focusedIndex}
                      selectedCount={leftPane.selectedFiles.size}
                      canResolveShortcutTargets={leftPane.contentCapabilities.mutate && isLocalDrive(leftPane.connectionId)}
                      searchSession={leftPane.searchSession}
                      onOpenLocalDrivesSettings={openLocalDrivesSettings}
                    />
                  </Box>
                  {isDualMode && rightPane.connectionId && (
                    <>
                      <Divider orientation="vertical" flexItem />
                      <Box sx={{ flex: 1, minWidth: 0 }}>
                        <StatusBar
                          files={rightPane.sortedFiles}
                          focusedIndex={rightPane.focusedIndex}
                          selectedCount={rightPane.selectedFiles.size}
                          canResolveShortcutTargets={rightPane.contentCapabilities.mutate && isLocalDrive(rightPane.connectionId)}
                          searchSession={rightPane.searchSession}
                          onOpenLocalDrivesSettings={openLocalDrivesSettings}
                        />
                      </Box>
                    </>
                  )}
                </Box>
              )}
            </>
          )}
        </Container>
        {/* Settings Dialog (Desktop only) */}
        {!useCompactLayout && (
          <SettingsDialog
            open={settingsOpen}
            onClose={handleSettingsClose}
            initialCategory={settingsInitialCategory}
            category={settingsInitialCategory}
            onNavigate={(settings) => workspaceRef.current?.openSettings(settings)}
            onConnectionsChanged={handleConnectionsChanged}
            nativeSmbEditAvailability={nativeSmbEditAvailability}
          />
        )}
        {/* Settings Drawer (Mobile only) */}
        {useCompactLayout && (
          <MobileSettingsDrawer
            open={mobileSettingsOpen}
            onClose={handleSettingsClose}
            onConnectionsChanged={handleConnectionsChanged}
            nativeSmbEditAvailability={nativeSmbEditAvailability}
            initialView={mobileSettingsInitialView}
            view={mobileSettingsInitialView}
            onNavigate={(settings) => workspaceRef.current?.openSettings(settings)}
            onBack={() => workspaceRef.current?.backSettings()}
          />
        )}
        {/* Viewer overlay — full-screen, from whichever pane opened it */}
        {viewerLeaveGuard ? <WorkspaceNavigationGuard guard={viewerLeaveGuard} /> : null}
        <WorkspaceViewer
          ref={workspaceRef}
          connections={allConnections}
          services={browserContentServices}
          contentOperations={contentOperationEnvironment}
          left={leftPane}
          right={rightPane}
          ready={
            !loadingConnections &&
            recoveryPhase === "ready" &&
            (!resolvedRoute.left || leftPane.isSearchTab || leftPane.connectionId === resolvedRoute.left.connectionId) &&
            (!resolvedRoute.right || rightPane.isSearchTab || rightPane.connectionId === resolvedRoute.right.connectionId)
          }
          viewerOrigins={viewerOrigins}
          getPaneTabMetadata={getPaneTabMetadata}
          onRestoreEntryTabs={requestPaneRestoration}
          onItemRemoved={removeSearchResults}
          onGuardChange={setViewerLeaveGuard}
        />
        {/* Keyboard Shortcuts Help */}
        <KeyboardShortcutsHelp
          open={showHelp}
          onClose={() => setShowHelp(false)}
          shortcuts={helpShortcuts}
          title={t("keyboardShortcutsHelp.titles.fileBrowser")}
        />
        <CompanionStatusDialog
          open={companionStatusDialogOpen}
          onClose={() => setCompanionStatusDialogOpen(false)}
          status={companionNativeEdit}
          restoreFocusEl={companionStatusRestoreFocusEl}
          onOpenLocalDrivesSettings={openLocalDrivesSettings}
        />
        <SystemHealthDialog
          open={systemHealthDialogOpen && systemHealth.visible}
          onClose={() => setSystemHealthDialogOpen(false)}
          health={systemHealth}
          restoreFocusEl={systemHealthRestoreFocusEl}
        />
        <NameInputDialog
          open={archiveCreateContext !== null}
          title={t("fileBrowser.archive.createTitle")}
          description={
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("fileBrowser.archive.createDescription", { count: archiveCreateContext?.sources.length ?? 0 })}
            </Typography>
          }
          operationContext={
            <DialogOperationContext
              entries={[
                ...(archiveCreateContext?.sources.length === 1
                  ? [
                      {
                        label: t("fileBrowser.operationContext.sourceItem"),
                        value: fileName(archiveCreateContext.sources[0]!.path),
                        kind: "fileName" as const,
                      },
                    ]
                  : []),
                {
                  label: t("fileBrowser.operationContext.destinationDirectory"),
                  value: archiveCreateContext?.destinationLabel ?? "",
                  kind: "path",
                },
              ]}
            />
          }
          inputLabel={t("fileBrowser.archive.nameLabel")}
          initialValue="archive.zip"
          submitLabel={t("fileBrowser.archive.buttonCreate")}
          submittingLabel={t("fileBrowser.archive.buttonCreating")}
          isSubmitting={isCreatingArchive}
          isCancelling={isCancellingArchiveCreation}
          onCancelSubmitting={isCreatingArchive ? () => void cancelArchiveCreation() : undefined}
          cancelSubmittingLabel={t("fileBrowser.archive.buttonCancelCreation")}
          onClose={() => {
            if (!isCreatingArchive) {
              setArchiveCreateContext(null);
              setArchiveCreateError(null);
            }
          }}
          onConfirm={handleCreateArchiveConfirm}
          apiError={archiveCreateError}
          extraValidate={(name) => (name.toLowerCase().endsWith(".zip") ? null : t("fileBrowser.archive.validationExtension"))}
          autoSelectRange={[0, "archive".length]}
          submittingContent={<ArchiveOperationProgress operation="create" />}
          disableRestoreFocus={!useCompactLayout}
          onTransitionExited={handleFileOperationDialogExited}
        />
        <ArchiveExtractDialog
          archiveName={archiveExtractionContext?.archiveName ?? ""}
          archiveLocation={archiveExtractionContext?.archiveLocation}
          extractionScope={archiveExtractionContext?.extractionScope ?? FULL_ARCHIVE_EXTRACTION_SCOPE}
          initialDestinationName={archiveExtractionContext?.initialDestinationName ?? ""}
          destinationLabel={archiveExtractionContext?.destinationLabel}
          sourcePathPrefix={
            archiveExtractionContext
              ? getLocationDisplayName(
                  archiveExtractionContext.location,
                  (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId
                )
              : undefined
          }
          targetConnectionName={
            archiveExtractionContext
              ? (getConnectionById(
                  allConnections,
                  (archiveExtractionContext.destination ?? archiveExtractionContext.destinationParent).connectionId
                )?.name ?? (archiveExtractionContext.destination ?? archiveExtractionContext.destinationParent).connectionId)
              : undefined
          }
          requiresDestinationName={archiveExtractionContext?.usesSiblingDirectory ?? true}
          open={archiveExtractionContext !== null}
          isExtracting={isExtractingArchive}
          isCancelling={isCancellingArchiveExtraction}
          error={archiveExtractionError}
          memberError={archiveExtractionMemberError}
          progressSummary={archiveExtractionProgress}
          conflicts={archiveExtractionConflicts}
          allowedConflictActions={archiveExtractionAllowedActions}
          isSubmittingConflictDecision={isSubmittingArchiveExtractionDecision || isCancellingArchiveExtraction}
          onClose={() => {
            if (!isExtractingArchive) {
              setArchiveExtractionContext(null);
              setArchiveExtractionError(null);
            }
          }}
          onConfirm={(destinationName) => void handleArchiveExtractionConfirm(destinationName)}
          onCancelExtraction={() => void cancelArchiveExtraction()}
          onMemberErrorDecision={(action) => void handleArchiveExtractionMemberErrorDecision(action)}
          onConflictDecision={(action, memberPath, targetPath) => void handleArchiveExtractionDecision(action, memberPath, targetPath)}
          disableRestoreFocus={!useCompactLayout}
          onTransitionExited={handleFileOperationDialogExited}
        />
        {/* Native-edit request feedback */}
        <OperationNotifications
          notices={
            nativeEditNotice
              ? [
                  {
                    id: "companion-native-edit",
                    occurrence: nativeEditNotice.occurrence,
                    message:
                      nativeEditNotice.feedback.kind === "success"
                        ? t("fileBrowser.chrome.alerts.companionLaunchHint")
                        : nativeEditNotice.feedback.kind === "unavailable"
                          ? nativeEditNotice.feedback.message
                          : t("fileBrowser.chrome.alerts.nativeEditFailed", {
                              reason: nativeEditNotice.feedback.reason.trim().replace(/[.]+$/, ""),
                            }),
                    severity: nativeEditNotice.feedback.kind === "success" ? "info" : "error",
                    duration: TRANSFER_NOTICE_AUTOHIDE_MS,
                    expiresAt: nativeEditNotice.expiresAt,
                    action:
                      nativeEditNotice.feedback.kind === "success" ? undefined : (
                        <Button
                          color="inherit"
                          size="small"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={(event) => openCompanionStatus(event.currentTarget)}
                        >
                          {t("fileBrowser.chrome.alerts.openCompanionStatus")}
                        </Button>
                      ),
                    onExpire: dismissNativeEditNotice,
                  },
                ]
              : []
          }
          onDismiss={dismissNativeEditNotice}
        />
        <OperationNotifications
          notices={
            archiveExtractionNotice
              ? [
                  {
                    id: "archive-extraction",
                    message: archiveExtractionNotice,
                    severity: "info",
                    duration: TRANSFER_NOTICE_AUTOHIDE_MS,
                    onExpire: () => setArchiveExtractionNotice(null),
                  },
                ]
              : []
          }
          onDismiss={() => setArchiveExtractionNotice(null)}
        />
        <OperationNotifications
          notices={
            unavailableShortcutNotice
              ? [
                  {
                    id: "unavailable-shortcut",
                    occurrence: unavailableShortcutNotice.id,
                    message: unavailableShortcutNotice.message,
                    severity: "info",
                    duration: TRANSFER_NOTICE_AUTOHIDE_MS,
                    onExpire: () => setUnavailableShortcutNotice(null),
                  },
                ]
              : []
          }
          onDismiss={() => setUnavailableShortcutNotice(null)}
        />
        <OperationNotifications
          notices={
            closedTabRecord
              ? [
                  {
                    id: "tab-closed",
                    occurrence: closedTabRecord.occurrence,
                    message: t(
                      closedTabRecord.closedSearchCount > 0 ? "fileBrowser.tabs.closedNoticeWithSearches" : "fileBrowser.tabs.closedNotice",
                      { count: closedTabRecord.totalClosedCount }
                    ),
                    severity: "info",
                    duration: NOTICE_DURATION_MS.information,
                    action: canUndoCloseTab ? (
                      <Button
                        color="inherit"
                        size="small"
                        tabIndex={-1}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={handleUndoCloseTab}
                      >
                        {t("fileBrowser.tabs.undo")}
                      </Button>
                    ) : undefined,
                    onExpire: () => setClosedTabRecord(null),
                    onDismiss: () => setClosedTabRecord(null),
                  },
                ]
              : []
          }
          onDismiss={() => setClosedTabRecord(null)}
        />
        <OperationNotifications
          notices={
            tabStorageUnavailableNotice
              ? [
                  {
                    id: "tab-storage-unavailable",
                    message: t("fileBrowser.tabs.restorationUnavailableNotice"),
                    severity: "info",
                    duration: TRANSFER_NOTICE_AUTOHIDE_MS,
                    onExpire: () => setTabStorageUnavailableNotice(false),
                  },
                ]
              : []
          }
          onDismiss={() => setTabStorageUnavailableNotice(false)}
        />
        <OperationNotifications
          notices={
            workspaceCopyNotice
              ? [
                  {
                    id: workspaceCopyNotice,
                    message: t(`fileBrowser.tabs.${workspaceCopyNotice}`),
                    severity: "warning",
                    duration: TRANSFER_NOTICE_AUTOHIDE_MS,
                    onExpire: () => setWorkspaceCopyNotice(null),
                  },
                ]
              : []
          }
          onDismiss={() => setWorkspaceCopyNotice(null)}
        />
        <OperationNotifications
          notices={(["smb", "local-drives"] as const).flatMap((scopeKey) => {
            const entry = scopeKey === "smb" ? catalogRefreshState.smb : catalogRefreshState.localDrives;
            const isFailed =
              scopeKey === "smb" ? catalogRefreshState.smb.failedIds.size > 0 : catalogRefreshState.localDrives.status === "failed";
            if (!isFailed || !entry.error || entry.noticeDismissed) return [];
            const visiblePanes = isDualMode ? [leftPane, rightPane] : [leftPane];
            const displayedInline = visiblePanes.some((pane) => {
              if (pane.isSearchTab || pane.loading || !pane.error || (!pane.directoryUnavailable && !pane.listingFailed)) {
                return false;
              }
              if (!pane.connectionId) return false;
              return scopeKey === "local-drives"
                ? isLocalDrive(pane.connectionId)
                : catalogRefreshState.smb.failedIds.has(pane.connectionId);
            });
            if (displayedInline) return [];
            return [
              {
                id: `catalog-refresh-failed:${scopeKey}`,
                message: entry.error,
                severity: "error" as const,
                occurrence: entry.occurrence,
                persistent: true,
                onRetry:
                  scopeKey === "smb"
                    ? () => void refreshSmbCatalogRef.current()
                    : () => void refreshLocalDrivesCatalogRef.current({ clearDrives: false }),
                onDismiss: () =>
                  updateCatalogRefreshState((current) =>
                    scopeKey === "smb"
                      ? { ...current, smb: { ...current.smb, noticeDismissed: true } }
                      : { ...current, localDrives: { ...current.localDrives, noticeDismissed: true } }
                  ),
              },
            ];
          })}
        />
        {/* Copy / Move Dialog (dual-pane F5/F6) */}
        <CopyMoveDialog
          open={copyMoveDialogOpen}
          mode={copyMoveMode}
          files={copyMoveItems.map((item) => item.entry)}
          itemLocations={
            copyMoveItems.some(isSearchResultItem)
              ? copyMoveItems.map((item) =>
                  getLocationDisplayName(
                    item.handle.location,
                    (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId
                  )
                )
              : undefined
          }
          destinationLabel={copyMoveDestinationLabel}
          isSameDirectory={copyMoveSameDirectory === "all"}
          hasItemsInDestination={copyMoveSameDirectory === "some"}
          onConfirm={handleCopyMoveConfirm}
          onCancel={handleCopyMoveCancel}
          isProcessing={copyMoveProcessing}
          progress={copyMoveProgress}
          transferProgress={copyMoveTransferProgress}
          error={copyMoveError}
          warning={copyMoveWarning}
          isTerminal={!copyMoveProcessing && Boolean(copyMoveError || copyMoveWarning)}
          disableRestoreFocus={!useCompactLayout}
          onTransitionExited={handleFileOperationDialogExited}
        />
        {/* Overwrite Conflict Dialog (shown per-file during copy/move) */}
        <OverwriteResolutionDialog
          open={conflictDialogOpen || uploadConflict !== null}
          conflict={uploadConflict?.info ?? conflictInfo}
          operation={uploadConflict ? "upload" : copyMoveMode}
          uploadKind={uploadConflict?.kind}
          allowedActions={uploadConflict ? uploadConflict.actions : getCopyMoveConflictActions(conflictInfo)}
          canApplyToAll={treeConflictAllowsApplyToAll ? () => true : undefined}
          progress={conflictProgress}
          sourcePath={
            uploadConflict
              ? uploadConflict.path
              : conflictInfo && copyMoveItems[0]
                ? getLocationDisplayName(
                    {
                      kind: "physical",
                      connectionId: copyMoveItems[0].handle.location.connectionId,
                      path: conflictInfo.incoming_file.path,
                    },
                    (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId
                  )
                : undefined
          }
          targetDirectoryPath={
            (uploadConflict?.info ?? conflictInfo) && (uploadConflict || copyMoveDestination)
              ? getLocationDisplayName(
                  {
                    kind: "physical",
                    connectionId: uploadConflict ? uploadConflict.connectionId : copyMoveDestination!.connectionId,
                    path: getBrowseParentPath((uploadConflict?.info ?? conflictInfo)!.existing_file.path),
                  },
                  (connectionId) => getConnectionById(allConnections, connectionId)?.name ?? connectionId
                )
              : undefined
          }
          onResolve={handleConflictResolve}
          onCancel={handleConflictCancel}
        />
        <Menu
          key={uploadMenuOpenId.current}
          anchorEl={uploadMenu?.anchor}
          {...(uploadMenu &&
            !uploadMenu.anchor && {
              anchorReference: "anchorPosition" as const,
              anchorPosition: { top: window.innerHeight / 2, left: window.innerWidth / 2 },
              transformOrigin: { vertical: "center" as const, horizontal: "center" as const },
            })}
          open={Boolean(uploadMenu)}
          onClose={closeUploadMenu}
          autoFocus
        >
          <MenuItem onClick={() => selectUploadChoice(false)}>{t("fileBrowser.toolbar.uploadChoiceFiles")}</MenuItem>
          <MenuItem onClick={() => selectUploadChoice(true)}>{t("fileBrowser.toolbar.uploadChoiceFolder")}</MenuItem>
        </Menu>
        <OperationNotifications
          notices={
            fileShareState
              ? [
                  {
                    id: "file-share",
                    severity: "info",
                    persistent: fileShareState.status !== "sharing",
                    message: fileShareState
                      ? t(
                          fileShareState.status === "preparing"
                            ? "fileBrowser.share.preparing"
                            : fileShareState.status === "ready"
                              ? "fileBrowser.share.ready"
                              : "fileBrowser.share.sharing",
                          { count: fileShareState.status === "preparing" ? fileShareState.count : fileShareState.files.length }
                        )
                      : "",
                    action:
                      fileShareState?.status === "ready" ? (
                        <>
                          <Button color="inherit" onClick={cancelFileShare}>
                            {t("common.actions.cancel")}
                          </Button>
                          <Button color="inherit" onClick={() => void finishFileShare()}>
                            {t("common.actions.share")}
                          </Button>
                        </>
                      ) : fileShareState?.status === "preparing" ? (
                        <Button color="inherit" onClick={cancelFileShare}>
                          {t("common.actions.cancel")}
                        </Button>
                      ) : undefined,
                  },
                ]
              : []
          }
        />
        {nativeSharing.failureDialog}
        <OperationNotifications
          // The notice can cover the buttons of the conflict dialog. The upload waits for the answer.
          suppressed={uploadConflict !== null}
          notices={
            uploadProgress || uploadPreparing || showDownloadNotice || transferNotice
              ? [
                  {
                    severity: "info",
                    id: uploadProgress
                      ? "upload-progress"
                      : uploadPreparing
                        ? "upload-preparing"
                        : isDownloading
                          ? "download-progress"
                          : `transfer-${transferNotice}`,
                    persistent: Boolean(uploadProgress || uploadPreparing || showDownloadNotice),
                    duration: TRANSFER_NOTICE_AUTOHIDE_MS,
                    onExpire: () => {
                      if (!uploadProgress && !uploadPreparing && !showDownloadNotice) setTransferNotice("");
                    },
                    message: uploadProgress
                      ? t(
                          uploadProgress.phase === "publishing"
                            ? "fileBrowser.transfers.uploadPublishing"
                            : uploadProgress.bytes === null
                              ? "fileBrowser.transfers.uploadSending"
                              : "fileBrowser.transfers.uploadProgress",
                          {
                            ...uploadProgress,
                            bytes: formatFileSize(uploadProgress.bytes ?? 0),
                            size: formatFileSize(uploadProgress.size),
                          }
                        )
                      : uploadPreparing
                        ? t("fileBrowser.transfers.preparingUpload")
                        : showDownloadNotice
                          ? t(downloadKind === "archive" ? "fileBrowser.transfers.preparingArchive" : "fileBrowser.transfers.downloading")
                          : transferNotice,
                    action:
                      uploadProgress || uploadPreparing || showDownloadNotice ? (
                        <Button
                          color="inherit"
                          onClick={() => {
                            cancelUpload();
                            cancelDownload();
                          }}
                        >
                          {t("common.actions.cancel")}
                        </Button>
                      ) : undefined,
                  },
                ]
              : []
          }
          onDismiss={() => {
            if (!uploadProgress && !uploadPreparing && !showDownloadNotice) setTransferNotice("");
          }}
        />
      </Box>
    </OperationNotificationProvider>
  );
});

const Browser: React.FC = () => {
  const userScope = useWorkspaceTabUserScope();
  const location = useLocation();
  const navigate = useNavigate();
  const params = useParams<{ targetType: string; targetId: string; "*": string }>();
  const routerRef = React.useRef({ location, navigate });
  routerRef.current = { location, navigate };
  const getLocation = useCallback(() => routerRef.current.location, []);
  const navigateWorkspace = useCallback<NavigateFunction>(
    (to: To | number, options?: NavigateOptions) =>
      typeof to === "number" ? routerRef.current.navigate(to) : routerRef.current.navigate(to, options),
    []
  );
  const directorySearch = useMemo(() => {
    const search = new URLSearchParams(location.search);
    for (const key of VIEWER_QUERY_KEYS) search.delete(key);
    const query = search.toString();
    return query ? `?${query}` : "";
  }, [location.search]);
  const directoryLocation = useMemo(
    () => ({ pathname: location.pathname, search: directorySearch, hash: location.hash }),
    [location.pathname, directorySearch, location.hash]
  );
  const directoryParams = useMemo(
    () => ({ targetType: params.targetType, targetId: params.targetId, "*": params["*"] }),
    [params.targetType, params.targetId, params["*"]]
  );

  return (
    <BrowserWorkspace
      key={JSON.stringify(userScope)}
      params={directoryParams}
      location={directoryLocation}
      getLocation={getLocation}
      navigate={navigateWorkspace}
    />
  );
};

export default Browser;
