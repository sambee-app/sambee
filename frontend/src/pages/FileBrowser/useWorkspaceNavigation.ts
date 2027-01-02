import { startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type createBrowserRouter, type Location, NavigationType, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import type { BaseStepEffect } from "../../bases/keptBase";
import type { MobileSettingsView } from "../../components/Settings/settingsNavigation";
import type { LinkedFile, NextEntry } from "../../hooks/useRoutedViewerEditing";
import type { BrowserContentServices } from "../../services/browserContentServices";
import { publishMissingPhysicalFile } from "../../services/fileRecoveryEvents";
import type { Connection } from "../../types";
import { FileType } from "../../types";
import { normalizePhysicalFileFailure } from "../../utils/apiErrors";
import { getFileTypeByExtension, type ViewerId } from "../../utils/FileTypeRegistry";
import { randomUuid } from "../../utils/randomUuid";
import { type BrowserItem, physicalLocation, virtualItemHandle, virtualLocation } from "./contentProviders";
import {
  type BrowseRouteState,
  buildBrowseRouteTarget,
  parseBrowseLocation,
  resolveBrowseRouteTarget,
  serializeBrowseRoute,
  type ViewerRoute,
} from "./routing";
import type { PaneId, UseFileBrowserPaneReturn, ViewerDeletionTarget, ViewerOrigin, ViewerOrigins, ViewInfo } from "./types";
import { type PaneTabHistoryMetadata, readPaneTabHistoryState, withPaneTabHistoryState } from "./workspaceTabStorage";

interface FileLocation {
  connectionId: string;
  path: string;
}

const isSameFile = (first: FileLocation | null | undefined, second: FileLocation | null | undefined): boolean =>
  first?.connectionId === second?.connectionId && first?.path === second?.path;

/** Folders and searches can contain the same file. An open viewer continues only for an entry with an equal origin. */
function isSameViewerOrigin(first: ViewerOrigin | undefined, second: ViewerOrigin | undefined): boolean {
  return (
    first?.paneId === second?.paneId &&
    first?.tabId === second?.tabId &&
    first?.isSearch === second?.isSearch &&
    first?.searchSessionId === second?.searchSessionId &&
    isSameFile(first?.base, second?.base)
  );
}

/** The history entry keeps the heading of a link, so that Back and a reload show the same place. */
const LINKED_HEADING_STATE_KEY = "sambeeLinkedHeading";
const getLinkedHeading = (state: unknown): string | null => {
  const heading = typeof state === "object" && state !== null ? Reflect.get(state, LINKED_HEADING_STATE_KEY) : null;
  return typeof heading === "string" ? heading : null;
};

const UNKNOWN_MIME_TYPE = "application/octet-stream";

const createViewInfo = (connectionId: string, path: string, viewerId: ViewerId) => ({
  connectionId,
  path,
  viewerId,
  mimeType: getFileTypeByExtension(path)?.mimeTypes[0] ?? UNKNOWN_MIME_TYPE,
  sessionId: randomUuid(),
});

const getViewerIdentity = ({ file, viewerId, paneId }: ViewerRoute): string => JSON.stringify([file, viewerId, paneId]);

export function useWorkspaceNavigation({
  router,
  route,
  connections,
  services,
  left,
  right,
  ready,
  viewerOrigins,
  getPaneTabMetadata,
  onRestoreEntryTabs,
}: {
  router: ReturnType<typeof createBrowserRouter> | undefined;
  route: BrowseRouteState;
  connections: Connection[];
  services: BrowserContentServices;
  left: UseFileBrowserPaneReturn;
  right: UseFileBrowserPaneReturn;
  ready: boolean;
  /** What each viewer entry was opened over, by history entry key. */
  viewerOrigins: ViewerOrigins;
  getPaneTabMetadata: (hasRightPane: boolean) => PaneTabHistoryMetadata;
  /** Restores the tabs of the current history entry. Route synchronization makes the decision. */
  onRestoreEntryTabs: () => void;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const action = useNavigationType();
  const entries = useRef({ keys: [location.key], index: 0, current: location.key });
  /** Without `info`, the viewer waits for the metadata of the file. */
  const pendingViewer = useRef<{ identity: string; info?: ViewInfo; origin?: ViewerOrigin } | null>(null);
  const panes = useRef({ left, right });
  panes.current = { left, right };
  const [viewerError, setViewerError] = useState<unknown>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [resolvedViewerIdentity, setResolvedViewerIdentity] = useState("");
  const [viewerSelectionRevision, setViewerSelectionRevision] = useState(0);
  const [viewerRequestRevision, setViewerRequestRevision] = useState(0);
  const [retry, setRetry] = useState(0);
  const resolvedRetry = useRef(0);
  const viewer = route.viewer;
  const viewerIdentity = viewer ? getViewerIdentity(viewer) : "";
  /** What the next entry is opened over. */
  const originOfNext = ({ location: next, action: nextAction }: NextEntry): ViewerOrigin | undefined => {
    if (nextAction === NavigationType.Pop) return viewerOrigins.get(next.key);
    const nextViewer = parseBrowseLocation(next).viewer;
    if (!nextViewer) return undefined;
    const pending = pendingViewer.current;
    const opened = pending?.identity === getViewerIdentity(nextViewer) ? pending.origin : undefined;
    // Image changes, mode changes, settings, and replacements (for example after a deletion) continue the same viewer.
    const origin = opened ?? viewerOrigins.get(entries.current.current);
    return origin?.paneId === nextViewer.paneId ? origin : undefined;
  };
  const trackEntry = useEffectEvent((entry: Location, entryAction: NavigationType) => {
    const history = entries.current;
    const previousKey = history.current;
    if (previousKey === entry.key) return;
    const origin = originOfNext({ location: entry, action: entryAction });
    let droppedKeys: string[] = [];
    if (entryAction === NavigationType.Push) {
      droppedKeys = history.keys.splice(history.index + 1);
      history.keys.push(entry.key);
      history.index += 1;
    } else if (entryAction === NavigationType.Replace) {
      history.keys[history.index] = entry.key;
      droppedKeys = [previousKey];
    } else {
      const index = history.keys.indexOf(entry.key);
      if (index < 0) {
        // The entry is from before a reload. Its position is unknown, but the other entries still exist.
        history.keys = [entry.key];
        history.index = 0;
      } else history.index = index;
    }
    history.current = entry.key;

    if (origin) viewerOrigins.set(entry.key, origin);
    for (const key of droppedKeys) viewerOrigins.delete(key);
  });
  // React can skip an entry if the next navigation starts before it renders. The router reports each entry.
  useLayoutEffect(() => router?.subscribe((state) => trackEntry(state.location, state.historyAction)), [router]);
  // A synchronous navigation can commit before the subscription runs. An older commit must not become the current entry.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each history entry is tracked once, by its key.
  useLayoutEffect(() => {
    if (!router || router.state.location.key === location.key) trackEntry(location, action);
  }, [location.key]);
  const viewerOrigin = viewer ? viewerOrigins.get(location.key) : undefined;
  const entryTabsKey = JSON.stringify(readPaneTabHistoryState(location.state));
  const restoreEntryTabs = useEffectEvent(onRestoreEntryTabs);
  // Two entries can have the same folder URL but different folder tabs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: The recorded tabs are the trigger, not an input.
  useEffect(() => restoreEntryTabs(), [entryTabsKey]);
  const galleryPane = viewer ? panes.current[viewer.paneId] : undefined;
  const galleryInfo = galleryPane?.viewInfo;
  const galleryTarget = viewer ? resolveBrowseRouteTarget(viewer.file, connections) : null;
  const galleryVirtual = viewer?.file.virtualLocation;
  const galleryPath = galleryVirtual?.virtualPath ?? viewer?.file.path ?? "";
  const galleryIndex = galleryInfo?.images?.indexOf(galleryPath) ?? -1;
  const isSameGallery =
    ready &&
    galleryPane !== undefined &&
    isSameViewerOrigin(viewerOrigin, galleryInfo?.origin) &&
    retry === resolvedRetry.current &&
    viewer?.viewerId === "image" &&
    galleryInfo?.viewerId === "image" &&
    galleryIndex >= 0 &&
    (galleryInfo.connectionId ?? galleryPane?.connectionId) === galleryTarget?.connectionId &&
    (galleryVirtual
      ? galleryInfo.virtualSource?.location.providerId === galleryVirtual.providerId &&
        galleryInfo.virtualSource.location.source.path === galleryVirtual.sourcePath
      : !galleryInfo.virtualSource);
  const gallerySelection: ViewInfo | null =
    isSameGallery && galleryInfo
      ? {
          ...galleryInfo,
          path: galleryPath,
          currentIndex: galleryIndex,
          virtualSource: galleryInfo.virtualSource ? { ...galleryInfo.virtualSource, path: galleryPath } : undefined,
        }
      : null;
  const getViewer = useEffectEvent(() => viewer);
  const applyViewer = useEffectEvent((paneId: PaneId, info: ViewInfo | null) => {
    const pane = panes.current[paneId];
    if (info) {
      pane.presentViewer(info);
      if (info.currentIndex !== undefined) pane.handleViewIndexChange(info.currentIndex);
      const other = panes.current[paneId === "left" ? "right" : "left"];
      if (other.viewInfo) other.handleViewClose();
    } else if (pane.viewInfo) pane.handleViewClose();
  });
  const resolveViewerSelection = useEffectEvent((identity: string) => {
    resolvedRetry.current = retry;
    setResolvedViewerIdentity(identity);
    setViewerSelectionRevision((revision) => revision + 1);
  });

  const navigateRoute = useCallback(
    (next: BrowseRouteState, options?: { replace?: boolean; flushSync?: boolean; force?: boolean; heading?: string | null }) => {
      const url = serializeBrowseRoute(next);
      if (!options?.force && url === location.pathname + location.search) return;
      const sameDocument = next.viewer && route.viewer && getViewerIdentity(next.viewer) === getViewerIdentity(route.viewer);
      const heading = options?.heading ?? (sameDocument ? getLinkedHeading(location.state) : null);
      void navigate(
        { pathname: url.split("?")[0], search: url.includes("?") ? url.slice(url.indexOf("?")) : "", hash: location.hash },
        {
          replace: options?.replace,
          flushSync: options?.flushSync,
          state: {
            ...withPaneTabHistoryState(location.state, getPaneTabMetadata(next.right !== null)),
            [LINKED_HEADING_STATE_KEY]: heading,
          },
        }
      );
    },
    [getPaneTabMetadata, location, navigate, route.viewer]
  );

  useEffect(() => {
    const search = new URLSearchParams(location.search);
    const invalidViewer = !route.viewer && ["file", "viewer", "mode", "pane", "virtual"].some((key) => search.has(key));
    const invalidSettings = search.has("settings") && !route.settings;
    const legacyTextMode = route.viewer?.viewerId === "text" && search.has("mode");
    if (!invalidViewer && !invalidSettings && !legacyTextMode) return;
    if (legacyTextMode) search.delete("mode");
    if (invalidViewer) for (const key of ["file", "viewer", "mode", "pane", "virtual"]) search.delete(key);
    if (invalidSettings) search.delete("settings");
    void navigate(
      { pathname: location.pathname, search: search.toString(), hash: location.hash },
      { replace: true, state: location.state }
    );
  }, [location, navigate, route.viewer, route.settings]);

  const openViewer = (paneId: PaneId, info: ViewInfo) => {
    const virtual = info.virtualSource;
    const target = buildBrowseRouteTarget(
      info.connectionId ?? panes.current[paneId].connectionId,
      info.path,
      connections,
      virtual ? { providerId: virtual.location.providerId, sourcePath: virtual.location.source.path, virtualPath: virtual.path } : null
    );
    if (!target || !info.viewerId) return;
    const nextViewer = { file: target, paneId, viewerId: info.viewerId, mode: "view" as const };
    const tabId = info.originTabId ?? panes.current[paneId].selectedTabIdRef.current;
    pendingViewer.current = {
      identity: getViewerIdentity(nextViewer),
      info,
      origin: {
        paneId,
        tabId,
        isSearch: panes.current[paneId].hasOpenSearchTab(tabId),
        ...(info.searchSessionId ? { searchSessionId: info.searchSessionId } : {}),
      },
    };
    startTransition(() => {
      setViewerRequestRevision((revision) => revision + 1);
      navigateRoute({ ...route, viewer: nextViewer, settings: undefined });
    });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: Route entries and requests must reapply unchanged selections after coalesced Back navigation.
  useEffect(() => {
    const viewer = getViewer();
    setViewerError(null);
    if (!viewer) {
      pendingViewer.current = null;
      setViewerLoading(false);
      setResolvedViewerIdentity("");
      applyViewer("left", null);
      applyViewer("right", null);
      return;
    }
    if (!ready) return;
    const controller = new AbortController();
    const paneId = viewer.paneId;
    const cached = pendingViewer.current;
    pendingViewer.current = null;
    if (gallerySelection) {
      panes.current[paneId].handleViewIndexChange(gallerySelection.currentIndex ?? 0, { updatePresentation: false });
      setViewerLoading(false);
      resolveViewerSelection(viewerIdentity);
      return;
    }
    const origin = viewerOrigins.get(location.key);
    if (cached?.info && cached.identity === viewerIdentity) {
      applyViewer(paneId, { ...cached.info, origin });
      setViewerLoading(false);
      resolveViewerSelection(viewerIdentity);
      return;
    }
    // Select the tab behind the viewer before a slow or failed metadata request can show a different tab.
    if (origin) restoreEntryTabs();
    const existing = panes.current[paneId].viewInfo;
    const target = resolveBrowseRouteTarget(viewer.file, connections);
    const virtual = viewer.file.virtualLocation;
    const path = virtual?.virtualPath ?? viewer.file.path;
    const existingVirtual = existing?.virtualSource;
    const sameVirtual = virtual
      ? existingVirtual?.location.providerId === virtual.providerId &&
        existingVirtual.location.source.path === virtual.sourcePath &&
        existingVirtual.path === virtual.virtualPath
      : !existingVirtual;
    if (
      existing &&
      sameVirtual &&
      isSameViewerOrigin(origin, existing.origin) &&
      existing.connectionId === target?.connectionId &&
      existing.path === path &&
      existing.viewerId === viewer.viewerId &&
      retry === resolvedRetry.current
    ) {
      setViewerLoading(false);
      resolvedRetry.current = retry;
      setResolvedViewerIdentity(viewerIdentity);
      if (cached && cached.identity !== viewerIdentity) resolveViewerSelection(viewerIdentity);
      return;
    }
    if (viewer.viewerId === "base" && target) {
      // A base reads its file itself. Thus, the return from a note does not wait for the server.
      applyViewer(paneId, { ...createViewInfo(target.connectionId, path, viewer.viewerId), origin });
      setViewerLoading(false);
      resolveViewerSelection(viewerIdentity);
      return;
    }
    setViewerLoading(true);
    void (async () => {
      if (!target) throw new Error("The file's connection is unavailable. Close the viewer and check Connections settings.");
      const parent = path.split("/").slice(0, -1).join("/");
      let virtualSource: ViewInfo["virtualSource"];
      let metadata: { type?: FileType; size?: number; modified_at?: string; mime_type?: string };
      // Load the text at the same time. The previous document stays visible until the new one is complete.
      const loadedDocument =
        !virtual && viewer.viewerId === "markdown"
          ? import("../../components/Viewer/markdownDocument")
              .then(({ readMarkdownDocument }) =>
                readMarkdownDocument(target.connectionId, path, { signal: controller.signal }, services.providers)
              )
              // The viewer loads the text again, and shows the problem with a Retry button.
              .catch(() => undefined)
          : undefined;
      if (virtual) {
        const location = virtualLocation(
          virtual.providerId,
          target.connectionId,
          physicalLocation(target.connectionId, virtual.sourcePath),
          parent
        );
        const provider = services.providers.get(location);
        let cursor: string | undefined;
        let item: BrowserItem | undefined;
        do {
          const listing = await provider.list(location, { cursor, signal: controller.signal });
          item = listing.items.find((candidate) => candidate.handle.path === path);
          cursor = listing.nextCursor ?? undefined;
        } while (!item && cursor && !controller.signal.aborted);
        if (!item) throw new Error("The archive member is unavailable. Close the viewer and refresh the archive.");
        metadata = item.entry;
        virtualSource = virtualItemHandle(location, path);
      } else {
        const item = services.registry.resolveItem({ connectionId: target.connectionId, path });
        metadata = await services.registry.getBackend(item.target).getInfo(item, { signal: controller.signal });
      }
      if (metadata.type && metadata.type !== FileType.FILE)
        throw new Error("This location is not a file. Close the viewer to browse its directory.");
      const document = await loadedDocument;
      if (controller.signal.aborted) return;
      applyViewer(paneId, {
        connectionId: target.connectionId,
        document,
        path,
        viewerId: viewer.viewerId,
        mimeType: metadata.mime_type ?? getFileTypeByExtension(path)?.mimeTypes[0] ?? UNKNOWN_MIME_TYPE,
        fileSize: metadata.size,
        fileModifiedAt: metadata.modified_at,
        virtualSource,
        ...panes.current[paneId].resolveViewerSource(
          { connectionId: target.connectionId, path, viewerId: viewer.viewerId, virtualSource },
          origin
        ),
        origin,
        sessionId: randomUuid(),
      });
      resolveViewerSelection(viewerIdentity);
    })()
      .catch(async (error: unknown) => {
        if (controller.signal.aborted) return;
        if (virtual || !target) {
          setViewerError(error);
          return;
        }
        const failure = await normalizePhysicalFileFailure(error, path);
        if (controller.signal.aborted || failure.failure.kind === "cancelled") return;
        if (failure.failure.kind === "missing") publishMissingPhysicalFile({ connectionId: target.connectionId, path });
        setViewerError(failure);
      })
      .finally(() => {
        if (!controller.signal.aborted) setViewerLoading(false);
      });
    return () => controller.abort();
  }, [viewerIdentity, location.key, viewerRequestRevision, ready, retry, connections, services]);

  /** The base to which Close returns. */
  const returnTarget = ((): ViewerRoute | null => {
    const base = viewerOrigin?.base;
    const file = viewer && base && buildBrowseRouteTarget(base.connectionId, base.path, connections, null);
    return file ? { file, paneId: viewer.paneId, viewerId: "base", mode: "view" } : null;
  })();

  const closeViewer = (options?: { replace?: boolean }) => {
    if (returnTarget && viewerOrigin) {
      pendingViewer.current = { identity: getViewerIdentity(returnTarget), origin: { ...viewerOrigin, base: undefined } };
    }
    navigateRoute({ ...route, viewer: returnTarget ?? undefined }, { replace: options?.replace, flushSync: true });
  };

  /**
   * A file that a base opens gets the base as return target, also if it is the base itself as text. All other files keep
   * the origin of the current file.
   */
  const originOfLinkedFile = (): ViewerOrigin | undefined => {
    const base = viewer?.viewerId === "base" ? resolveBrowseRouteTarget(viewer.file, connections) : null;
    if (!viewer || !base) return undefined;
    const pane = panes.current[viewer.paneId];
    const tabId = pane.selectedTabIdRef.current;
    // After a reload, the base has no origin.
    const origin = viewerOrigin ?? { paneId: viewer.paneId, tabId, isSearch: pane.hasOpenSearchTab(tabId) };
    return { ...origin, base: { connectionId: base.connectionId, path: base.path } };
  };

  const focusListAfterClose = (paneId: PaneId) => {
    const closedKey = entries.current.current;
    // The list cannot take focus while the closing modals still own it.
    requestAnimationFrame(() => {
      const pane = panes.current[paneId];
      if (entries.current.current === closedKey && !pane.viewInfo) pane.requestListFocus();
    });
  };

  /** The base stays in memory if the user can return to it from the next entry, or if the next entry is the base. */
  const effectOnBase = (base: FileLocation, next: NextEntry): BaseStepEffect => {
    const nextViewer = parseBrowseLocation(next.location).viewer;
    if (!nextViewer) return "releases-base";
    const file = resolveBrowseRouteTarget(nextViewer.file, connections);
    const isTable = nextViewer.viewerId === "base";
    if (!isSameFile(isTable ? file : originOfNext(next)?.base, base)) return "releases-base";
    return !isTable && isSameFile(file, base) ? "ends-changes" : "none";
  };

  return {
    navigateRoute,
    effectOnBase,
    openViewer,
    closeViewer,
    closeFailedViewer: () => {
      closeViewer();
      if (viewer) focusListAfterClose(viewer.paneId);
    },
    applyViewerDeletion: (deletion: ViewerDeletionTarget, matchesSelection: boolean) => {
      const { paneId, connectionId, path } = deletion;
      const pane = panes.current[paneId];
      if (!matchesSelection) {
        if (viewer?.paneId !== paneId || gallerySelection?.sessionId !== deletion.sessionId) return;
        // Keep the new history entry and its image, but remove the deleted slide from the shared gallery.
        pane.pruneViewerImages(deletion, gallerySelection.path);
        if (gallerySelection.path === path) {
          // A different history entry for the deleted image must resolve it from storage.
          setViewerRequestRevision((revision) => revision + 1);
        }
        return;
      }
      let closed = false;
      flushSync(() => {
        const next = viewer?.viewerId === "image" ? pane.pruneViewerImages(deletion) : null;
        const target = next && buildBrowseRouteTarget(connectionId, next.path, connections, null);
        if (target) {
          navigateRoute({ ...route, viewer: { file: target, paneId, viewerId: "image", mode: "view" } }, { replace: true });
        } else {
          // The base takes the place of the deleted note immediately.
          if (!returnTarget) pane.handleViewClose(path);
          closeViewer({ replace: true });
          closed = true;
        }
      });
      if (closed) focusListAfterClose(paneId);
    },
    changeImage: (paneId: PaneId, index: number) => {
      const info = panes.current[paneId].viewInfo;
      const path = info?.images?.[index];
      if (info?.viewerId !== "image" || !path) return;
      const virtual = info.virtualSource;
      const target = buildBrowseRouteTarget(
        info.connectionId ?? panes.current[paneId].connectionId,
        path,
        connections,
        virtual ? { providerId: virtual.location.providerId, sourcePath: virtual.location.source.path, virtualPath: path } : null
      );
      if (!target) return;
      startTransition(() => {
        setViewerRequestRevision((revision) => revision + 1);
        // A rapid reversal can target the rendered URL before the previous move commits.
        navigateRoute(
          { ...route, viewer: { file: target, paneId, viewerId: "image", mode: "view" }, settings: undefined },
          { force: true }
        );
      });
    },
    openLinkedFile: ({ connectionId, path, viewerId, heading, loaded }: LinkedFile) => {
      const target = viewer && buildBrowseRouteTarget(connectionId, path, connections, null);
      if (!target) return;
      const next: ViewerRoute = { file: target, paneId: viewer.paneId, viewerId, mode: "view" };
      const info = loaded && {
        ...createViewInfo(connectionId, path, viewerId),
        fileSize: loaded.size,
        fileModifiedAt: loaded.modifiedAt,
        document: loaded.document,
        ...panes.current[viewer.paneId].resolveViewerSource({ connectionId, path, viewerId }, viewerOrigin),
      };
      const origin = originOfLinkedFile();
      if (info || origin) pendingViewer.current = { identity: getViewerIdentity(next), info, origin };
      navigateRoute({ ...route, viewer: next, settings: undefined }, { heading });
    },
    openLinkedFolder: (connectionId: string, path: string) => {
      const target = viewer && buildBrowseRouteTarget(connectionId, path, connections, null);
      if (target) navigateRoute({ ...route, [viewer.paneId]: target, viewer: undefined });
    },
    changeMode: (mode: "view" | "edit", replace = false) => {
      if (!viewer || viewer.mode === mode) return;
      const next = { ...route, viewer: { ...viewer, mode } };
      navigateRoute(next, { replace, flushSync: !replace });
    },
    openSettings: (settings: MobileSettingsView) => navigateRoute({ ...route, settings }, { flushSync: true }),
    closeSettings: () => navigateRoute({ ...route, settings: undefined }),
    backSettings: () => {
      if (entries.current.index > 0) void navigate(-1);
      else navigateRoute({ ...route, settings: route.settings === "main" ? undefined : "main" }, { replace: true });
    },
    viewerError,
    /** The heading of the link that opened this document. */
    viewerHeading: getLinkedHeading(location.state),
    viewerSelection: gallerySelection,
    viewerSelectionKey: gallerySelection ? `${location.key}:${viewerRequestRevision}` : String(viewerSelectionRevision),
    viewerLoading: Boolean(viewer && !gallerySelection && (viewerLoading || resolvedViewerIdentity !== viewerIdentity)),
    retryViewer: () => setRetry((value) => value + 1),
  };
}
