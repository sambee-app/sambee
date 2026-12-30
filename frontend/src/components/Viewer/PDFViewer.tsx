import { FitScreen, Visibility, VisibilityOff } from "@mui/icons-material";
import { Alert, Box, Button, Dialog, Fade, IconButton, InputAdornment, TextField, Tooltip, useMediaQuery, useTheme } from "@mui/material";
import { animated, useSpring } from "@react-spring/web";
import { useGesture } from "@use-gesture/react";
import type { PDFPageProxy } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Document, Page, type PageProps, pdfjs } from "react-pdf";
import { PreviewUnavailableError } from "../../services/previewPolicy";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import { BROWSER_SHORTCUTS, COMMON_SHORTCUTS, VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import { checkIsTransientError, getTransientErrorMessage, useApiRetry } from "../../hooks/useApiRetry";
import { useKeyboardShortcuts } from "../../hooks/useKeyboardShortcuts";
import { useViewerDocumentTitle } from "../../hooks/useViewerDocumentTitle";
import { useViewerSharing } from "../../hooks/useViewerSharing";
import {
  type ContentProviderRegistry,
  invalidateViewerPdfDerivative,
  readViewerContent,
  readVirtualContent,
  useContentProviderRegistry,
  verifyViewerSourceAfterFailure,
} from "../../pages/FileBrowser/contentProviders";
import { error as logError } from "../../services/logger";
import { useSambeeTheme } from "../../theme";
import { getSearchHighlightColors } from "../../theme/commonStyles";
import { getViewerColors } from "../../theme/viewerStyles";
import { isApiError } from "../../types";
import { getApiErrorMessage } from "../../utils/apiErrors";
import {
  activateDomTextSearchMatch,
  applyDomTextSearchHighlights,
  clearDomTextSearchHighlights,
  DOM_TEXT_SEARCH_CURRENT_MATCH_ATTRIBUTE,
  DOM_TEXT_SEARCH_HIGHLIGHT_SELECTOR,
  type DomTextSearchMatch,
} from "../../utils/domTextSearch";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import { blurActiveToolbarControl } from "../../utils/keyboardUtils";
import { createDisplayedShareFile, supportsNativeShare } from "../../utils/nativeShare";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { DialogOperationContext } from "../FileBrowser/DialogOperationContext";
import { KeyboardShortcutsHelp } from "../KeyboardShortcutsHelp";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import { getMobilePdfPixelRatio, type PdfZoomMode, usePdfPinchZoom } from "./usePdfPinchZoom";
import { useViewerDeleteAction } from "./useViewerDeleteAction";
import { ViewerCommandPalette } from "./ViewerCommandPalette";
import { type SearchState, ViewerControls, ViewerFilenameBadge } from "./ViewerControls";
import { ViewerProgressOverlay } from "./ViewerProgressOverlay";
import { downloadViewerBlob } from "./viewerContent";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const PDFJS_ASSET_BASE_URL = `${import.meta.env.BASE_URL}pdfjs/`;
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const PDF_DOCUMENT_OPTIONS = {
  cMapPacked: true,
  cMapUrl: `${PDFJS_ASSET_BASE_URL}cmaps/`,
  iccUrl: `${PDFJS_ASSET_BASE_URL}iccs/`,
  standardFontDataUrl: `${PDFJS_ASSET_BASE_URL}standard_fonts/`,
  wasmUrl: `${PDFJS_ASSET_BASE_URL}wasm/`,
};

type PdfSourceVariant = "original" | "normalized";
type PdfPasswordCallback = (password: string | null) => void;

interface PdfPageGeometry {
  width: number;
  height: number;
  rotation: number;
}

const SWIPE_COMMIT_DISTANCE_RATIO = 0.22;
const SWIPE_COMMIT_VELOCITY = 0.5;
const SWIPE_EDGE_RESISTANCE = 0.2;
const SWIPE_SPRING_CONFIG = {
  tension: 320,
  friction: 32,
};
const SCREEN_DERIVATIVE_ZOOM_PERCENT = 200;
const FULL_ROTATION_DEGREES = 360;
const PDF_LOADING_TEXT_DELAY_MS = 500;
const PDF_LOADING_PHASE_DELAY_MS = 2000;
const PDF_LOADING_SLOW_DELAY_MS = 5000;
const PDF_PARSING_TIMEOUT_MS = 30_000;
const PDF_REVEAL_DURATION_MS = 160;
const PDF_SEARCH_PROGRESS_DELAY_MS = 250;
const PDF_LOAD_CANCELED_MESSAGE = "PDF loading was canceled. You can still download the original file.";
const PDF_PASSWORD_CANCELED_MESSAGE = "PDF unlocking was canceled. Retry to enter the password, or download the original file.";

type PdfLoadPhase = "downloading" | "parsing" | "rendering" | "ready" | "error";
type PdfSearchPhase = "preparing" | "ready" | "no-text" | "error";
type PdfLoadingStage = "pending" | "loading" | "phase" | "slow";

interface ActivePdfLoad {
  connectionId: string;
  path: string;
  sourceVariant: PdfSourceVariant;
  loadAttempt: number;
  virtualSource: ViewerComponentProps["virtualSource"];
  contentProviders: ContentProviderRegistry;
  abortController: AbortController;
  cleanupTimeoutId: number | null;
}

function getPdfLoadPhaseMessage(phase: PdfLoadPhase): string {
  switch (phase) {
    case "parsing":
      return "Preparing PDF";
    case "rendering":
      return "Rendering page 1";
    default:
      return "Loading PDF";
  }
}

function normalizeRotation(rotation: number): number {
  return ((rotation % FULL_ROTATION_DEGREES) + FULL_ROTATION_DEGREES) % FULL_ROTATION_DEGREES;
}

function PdfPage({
  onActiveError,
  devicePixelRatio,
  renderMode,
  rotate,
  scale,
  width,
  ...props
}: Omit<PageProps, "onLoadError" | "onRenderError"> & { onActiveError?: (error: Error) => void }) {
  const renderConfig = useMemo(
    () => ({ devicePixelRatio, renderMode, rotate, scale, width }),
    [devicePixelRatio, renderMode, rotate, scale, width]
  );
  const [failure, setFailure] = useState<{ error: Error; renderConfig?: typeof renderConfig } | null>(null);

  // React-PDF does not report an earlier failure again when a neighboring page becomes active.
  useEffect(() => {
    if (failure && (!failure.renderConfig || failure.renderConfig === renderConfig)) {
      onActiveError?.(failure.error);
    }
  }, [failure, onActiveError, renderConfig]);

  return (
    <Page
      {...props}
      {...renderConfig}
      onLoadError={(error) => setFailure({ error })}
      onRenderError={(error) => setFailure({ error, renderConfig })}
    />
  );
}

function getScreenProfile(): { width: number; height: number; zoomPercent: number } {
  const pixelRatio = window.devicePixelRatio || 1;
  return {
    width: Math.min(16384, Math.max(320, Math.ceil(window.innerWidth * pixelRatio))),
    height: Math.min(16384, Math.max(320, Math.ceil(window.innerHeight * pixelRatio))),
    zoomPercent: SCREEN_DERIVATIVE_ZOOM_PERCENT,
  };
}

/**
 * Match location within extracted PDF text.
 */
interface MatchLocation {
  page: number;
  index: number;
  length: number;
}

interface PdfInternalLinkTarget {
  dest?: unknown;
  pageIndex?: number;
  pageNumber?: number;
}

/**
 * PDF Viewer Component
 * Displays PDF files with navigation, zoom, and search capabilities.
 * Uses react-pdf for client-side rendering to enable text search.
 * Fetches PDFs via API with authentication headers, then creates blob URLs.
 */
const PDFViewer: React.FC<ViewerComponentProps> = ({
  isTransitioning = false,
  isReplacement = false,
  connectionId,
  path,
  onClose,
  onDeleteRequest,
  canDelete = Boolean(onDeleteRequest),
  isReadOnly: connectionIsReadOnly = false,
  virtualSource,
}) => {
  const isReadOnly = connectionIsReadOnly || virtualSource !== undefined;
  const contentProviders = useContentProviderRegistry();
  const checkedDecodeLoadRef = useRef<ActivePdfLoad | null>(null);
  const { t } = useTranslation();
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [scale, setScale] = useState<PdfZoomMode>("fit-page");
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [shareFile, setShareFile] = useState<File | null>(null);
  const [pdfLoadPhase, setPdfLoadPhase] = useState<PdfLoadPhase>("downloading");
  const [pdfLoadingStage, setPdfLoadingStage] = useState<PdfLoadingStage>("pending");
  const [pdfLoadSession, setPdfLoadSession] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [pdfParsingTimedOut, setPdfParsingTimedOut] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [pdfSourceVariant, setPdfSourceVariant] = useState<PdfSourceVariant>("original");
  const [documentFailure, setDocumentFailure] = useState<string | null>(null);
  const [pdfPasswordCallback, setPdfPasswordCallback] = useState<PdfPasswordCallback | null>(null);
  const [pdfPassword, setPdfPassword] = useState("");
  const pdfPasswordFormId = useId();
  const pdfPasswordInputRef = useRef<HTMLInputElement>(null);
  const [showPdfPassword, setShowPdfPassword] = useState(false);
  const [searchText, setSearchText] = useState<string>("");
  const [currentMatch, setCurrentMatch] = useState<number>(0);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [containerHeight, setContainerHeight] = useState<number>(0);
  const [userRotation, setUserRotation] = useState<number>(0); // 0, 90, 180, 270
  const [pageGeometries, setPageGeometries] = useState<ReadonlyMap<number, PdfPageGeometry>>(new Map());
  const containerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const { pageRef, canvasRef, previewRef, update: updatePinch, cancel: cancelPinch, clearSnapshot } = usePdfPinchZoom(containerRef, scale);
  const suppressDragRef = useRef(false);
  const pendingSwipePageRef = useRef<number | null>(null);
  const swipeTransitionIdRef = useRef(0);
  const numPagesRef = useRef(0);
  const searchHighlightsRef = useRef<DomTextSearchMatch[]>([]);
  const currentMatchRef = useRef(0);
  const matchLocationsRef = useRef<MatchLocation[]>([]);
  const pageTextsRef = useRef<Map<number, string>>(new Map());
  const searchedPageTextsRef = useRef<Map<number, string> | null>(null);
  const searchTextRef = useRef("");
  const searchTimeoutRef = useRef<number | null>(null);
  const pdfLoadPhaseRef = useRef<PdfLoadPhase>(pdfLoadPhase);
  const pdfLoadSessionRef = useRef(pdfLoadSession);
  const activePdfAbortControllerRef = useRef<AbortController | null>(null);
  const activePdfUrlRef = useRef<string | null>(null);
  const pendingPdfUrlReleaseTimeoutRef = useRef<number | null>(null);
  const activePdfLoadRef = useRef<ActivePdfLoad | null>(null);
  const pdfLoadCanceledRef = useRef(false);

  // Search state
  const [pageTexts, setPageTexts] = useState<Map<number, string>>(new Map());
  const [matchLocations, setMatchLocations] = useState<MatchLocation[]>([]);
  const [searchPhase, setSearchPhase] = useState<PdfSearchPhase>("preparing");
  const [searchPanelOpen, setSearchPanelOpen] = useState(false);
  const [searchProgressDelayElapsed, setSearchProgressDelayElapsed] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [renderedTextLayerPage, setRenderedTextLayerPage] = useState<number | null>(null);
  const [isSwipeTransitioning, setIsSwipeTransitioning] = useState(false);
  const [{ carouselX }, carouselApi] = useSpring(() => ({ carouselX: 0 }));
  const fetchWithRetry = useApiRetry();

  const { currentTheme } = useSambeeTheme();
  const muiTheme = useTheme();
  const searchHighlightColors = useMemo(() => getSearchHighlightColors(muiTheme, currentTheme), [currentTheme, muiTheme]);
  const isMobile = useMediaQuery(muiTheme.breakpoints.down("sm"));
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const revealDuration = prefersReducedMotion ? 0 : PDF_REVEAL_DURATION_MS;
  const swipeNavigationEnabled = isMobile && scale === "fit-page" && userRotation % 180 === 0;
  const shareEnabled = isMobile && supportsNativeShare();
  const nativeSharing = useViewerSharing({
    entryPoint: "pdf",
    identity: `${connectionId}:${path}:${pdfSourceVariant}`,
    enabled: shareEnabled,
    file: pdfLoadPhase === "ready" ? shareFile : null,
    source: pdfSourceVariant === "normalized" ? "displayed-derivative" : "displayed-original",
  });
  const { viewerBg, toolbarBg, toolbarText } = getViewerColors(currentTheme, "pdf");
  const readOnlyIndicator = isReadOnly ? (
    <ViewerFilenameBadge label={t("settings.connectionDialog.accessMode.readOnlyLabel")} toolbarText={toolbarText} />
  ) : null;

  // Extract filename from path
  const filename = path.split("/").pop() || path;
  useViewerDocumentTitle(filename);

  const isPdfLoading = pdfLoadPhase !== "ready" && pdfLoadPhase !== "error";
  const pageControlsReady = pdfLoadPhase === "ready";
  const waitingForText = pageControlsReady && searchPanelOpen && searchPhase === "preparing" && searchText.trim() !== "";

  useEffect(() => {
    if (!waitingForText) {
      setSearchProgressDelayElapsed(false);
      return;
    }

    const timer = window.setTimeout(() => setSearchProgressDelayElapsed(true), PDF_SEARCH_PROGRESS_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [waitingForText]);

  useEffect(() => {
    if (pendingPdfUrlReleaseTimeoutRef.current !== null) {
      window.clearTimeout(pendingPdfUrlReleaseTimeoutRef.current);
      pendingPdfUrlReleaseTimeoutRef.current = null;
    }

    return () => {
      const activePdfUrl = activePdfUrlRef.current;
      if (!activePdfUrl || pendingPdfUrlReleaseTimeoutRef.current !== null) {
        return;
      }

      pendingPdfUrlReleaseTimeoutRef.current = window.setTimeout(() => {
        pendingPdfUrlReleaseTimeoutRef.current = null;
        if (activePdfUrlRef.current === activePdfUrl) {
          activePdfUrlRef.current = null;
          URL.revokeObjectURL(activePdfUrl);
        }
      }, 0);
    };
  }, []);

  useEffect(() => {
    pdfLoadPhaseRef.current = pdfLoadPhase;
  }, [pdfLoadPhase]);

  useEffect(() => {
    const loadingSession = pdfLoadSession;
    pdfLoadSessionRef.current = loadingSession;
    setPdfLoadingStage("pending");

    const updateLoadingStage = (stage: PdfLoadingStage) => {
      if (pdfLoadSessionRef.current === loadingSession && pdfLoadPhaseRef.current !== "ready" && pdfLoadPhaseRef.current !== "error") {
        setPdfLoadingStage(stage);
      }
    };

    const loadingTimer = window.setTimeout(() => updateLoadingStage("loading"), PDF_LOADING_TEXT_DELAY_MS);
    const phaseTimer = window.setTimeout(() => updateLoadingStage("phase"), PDF_LOADING_PHASE_DELAY_MS);
    const slowTimer = window.setTimeout(() => updateLoadingStage("slow"), PDF_LOADING_SLOW_DELAY_MS);

    return () => {
      window.clearTimeout(loadingTimer);
      window.clearTimeout(phaseTimer);
      window.clearTimeout(slowTimer);
    };
  }, [pdfLoadSession]);

  const cancelSwipeTransition = useCallback(() => {
    swipeTransitionIdRef.current += 1;
    pendingSwipePageRef.current = null;
    carouselApi.stop();
    carouselApi.set({ carouselX: 0 });
    setIsSwipeTransitioning(false);
  }, [carouselApi]);

  const disposePdfLoad = useCallback((load: ActivePdfLoad) => {
    if (load.cleanupTimeoutId !== null) {
      window.clearTimeout(load.cleanupTimeoutId);
      load.cleanupTimeoutId = null;
    }
    load.abortController.abort();
    if (activePdfAbortControllerRef.current === load.abortController) {
      activePdfAbortControllerRef.current = null;
    }
    if (activePdfLoadRef.current === load) {
      activePdfLoadRef.current = null;
    }
  }, []);

  const schedulePdfLoadDisposal = useCallback(
    (load: ActivePdfLoad) => {
      if (load.cleanupTimeoutId !== null) {
        return;
      }
      load.cleanupTimeoutId = window.setTimeout(() => disposePdfLoad(load), 0);
    },
    [disposePdfLoad]
  );

  // Rotation handlers
  const handleRotateLeft = useCallback((_event?: KeyboardEvent) => {
    setUserRotation((rotation) => normalizeRotation(rotation - 90));
  }, []);

  const handleRotateRight = useCallback((_event?: KeyboardEvent) => {
    setUserRotation((rotation) => normalizeRotation(rotation + 90));
  }, []);

  // Fetch PDF via API with auth header, then create blob URL
  useEffect(() => {
    const previousLoad = activePdfLoadRef.current;
    if (previousLoad && previousLoad.cleanupTimeoutId !== null) {
      window.clearTimeout(previousLoad.cleanupTimeoutId);
      previousLoad.cleanupTimeoutId = null;
    }

    const reusesActiveLoad =
      previousLoad !== null &&
      previousLoad.connectionId === connectionId &&
      previousLoad.path === path &&
      previousLoad.sourceVariant === pdfSourceVariant &&
      previousLoad.loadAttempt === loadAttempt &&
      previousLoad.virtualSource === virtualSource &&
      previousLoad.contentProviders === contentProviders;
    if (reusesActiveLoad && previousLoad) {
      return () => schedulePdfLoadDisposal(previousLoad);
    }

    if (previousLoad) {
      disposePdfLoad(previousLoad);
    }

    const abortController = new AbortController();
    const activeLoad: ActivePdfLoad = {
      connectionId,
      path,
      sourceVariant: pdfSourceVariant,
      loadAttempt,
      virtualSource,
      contentProviders,
      abortController,
      cleanupTimeoutId: null,
    };
    activePdfLoadRef.current = activeLoad;
    activePdfAbortControllerRef.current = abortController;

    const fetchPdf = async () => {
      try {
        cancelSwipeTransition();
        pdfLoadCanceledRef.current = false;
        setPdfLoadPhase("downloading");
        setPdfLoadingStage("pending");
        const nextPdfLoadSession = pdfLoadSessionRef.current + 1;
        pdfLoadSessionRef.current = nextPdfLoadSession;
        setPdfLoadSession(nextPdfLoadSession);
        setError(null);
        setPdfParsingTimedOut(false);
        setShareFile(null);
        setPdfPasswordCallback(null);
        setPdfPassword("");
        setShowPdfPassword(false);
        const previousPdfUrl = activePdfUrlRef.current;
        activePdfUrlRef.current = null;
        setPdfUrl(null);
        if (previousPdfUrl) {
          window.setTimeout(() => URL.revokeObjectURL(previousPdfUrl), 0);
        }
        numPagesRef.current = 0;
        setNumPages(0);
        setCurrentPage(1);
        setRenderedTextLayerPage(null);
        setPageGeometries(new Map());
        setSearchPhase("preparing");
        pageTextsRef.current = new Map();
        searchedPageTextsRef.current = null;
        setPageTexts(new Map());
        matchLocationsRef.current = [];
        currentMatchRef.current = 0;
        setMatchLocations([]);
        setCurrentMatch(0);

        const blob = await fetchWithRetry(
          () =>
            readViewerContent(
              connectionId,
              path,
              pdfSourceVariant === "normalized"
                ? { kind: "pdf", variant: "normalized", screenProfile: getScreenProfile() }
                : { kind: "pdf" },
              { signal: abortController.signal, virtualSource },
              contentProviders
            ),
          {
            signal: abortController.signal,
            maxRetries: 1,
            retryDelay: 1000,
          }
        );

        if (!blob || blob.size === 0) {
          throw new Error("Received empty PDF blob");
        }

        if (activePdfLoadRef.current !== activeLoad || abortController.signal.aborted) return;

        const blobUrl = URL.createObjectURL(blob);
        activePdfUrlRef.current = blobUrl;
        setPdfUrl(blobUrl);
        setShareFile(createDisplayedShareFile(blob, filename));
        setPdfLoadPhase("parsing");
      } catch (err) {
        if (activePdfLoadRef.current !== activeLoad || abortController.signal.aborted) return;

        // Show "server busy" only for actual transient/network errors
        const errorMessage = checkIsTransientError(err)
          ? getTransientErrorMessage()
          : getApiErrorMessage(err, "Failed to load PDF", { includeOriginalMessage: true });

        logError("Failed to fetch PDF", {
          path,
          error: err,
          detail: isApiError(err) ? err.response?.data?.detail : undefined,
          status: isApiError(err) ? err.response?.status : undefined,
        });
        setError(
          err instanceof PreviewUnavailableError
            ? err.message
            : pdfSourceVariant === "normalized"
              ? "PDF compatibility processing could not make this file viewable. You can still download the original file."
              : errorMessage
        );
        setPdfLoadPhase("error");
      }
    };

    fetchPdf();

    return () => {
      schedulePdfLoadDisposal(activeLoad);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    connectionId,
    path,
    fetchWithRetry,
    filename,
    cancelSwipeTransition,
    loadAttempt,
    pdfSourceVariant,
    virtualSource,
    contentProviders,
    disposePdfLoad,
    schedulePdfLoadDisposal,
  ]);

  const handleRetryLoad = useCallback(() => {
    setPdfSourceVariant("original");
    setDocumentFailure(null);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const handleCompatibilityRetry = useCallback(() => {
    setPdfSourceVariant("normalized");
    setDocumentFailure(null);
    setError(null);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const releasePdfUrl = useCallback(() => {
    if (activePdfUrlRef.current) {
      URL.revokeObjectURL(activePdfUrlRef.current);
      activePdfUrlRef.current = null;
    }
  }, []);

  const cancelPdfLoad = useCallback(
    (message: string) => {
      pdfLoadCanceledRef.current = true;
      const nextPdfLoadSession = pdfLoadSessionRef.current + 1;
      pdfLoadSessionRef.current = nextPdfLoadSession;
      setPdfLoadSession(nextPdfLoadSession);
      const activeLoad = activePdfLoadRef.current;
      if (activeLoad) {
        disposePdfLoad(activeLoad);
      } else {
        activePdfAbortControllerRef.current?.abort();
        activePdfAbortControllerRef.current = null;
      }

      releasePdfUrl();
      setPdfUrl(null);
      setShareFile(null);
      setPdfPasswordCallback(null);
      setPdfPassword("");
      setShowPdfPassword(false);
      setDocumentFailure(null);
      setPdfLoadPhase("error");
      setError(message);
    },
    [disposePdfLoad, releasePdfUrl]
  );

  const handleCancelPdfLoad = useCallback(() => cancelPdfLoad(PDF_LOAD_CANCELED_MESSAGE), [cancelPdfLoad]);

  useEffect(() => {
    const activeLoad = activePdfLoadRef.current;
    if (pdfLoadPhase !== "parsing" || pdfPasswordCallback || !activeLoad || !pdfUrl || activePdfUrlRef.current !== pdfUrl) {
      return;
    }

    const timeout = window.setTimeout(() => {
      if (activePdfLoadRef.current !== activeLoad || pdfLoadPhaseRef.current !== "parsing") return;
      logError("PDF parsing timed out", { path: activeLoad.path, sourceVariant: activeLoad.sourceVariant });
      cancelPdfLoad(t("viewer.pdfParsingTimedOut"));
      setPdfParsingTimedOut(true);
    }, PDF_PARSING_TIMEOUT_MS);

    return () => window.clearTimeout(timeout);
  }, [cancelPdfLoad, pdfLoadPhase, pdfPasswordCallback, pdfUrl, t]);

  const handleDocumentPassword = useCallback(
    (callback: PdfPasswordCallback) => {
      if (pdfLoadSessionRef.current !== pdfLoadSession || pdfLoadCanceledRef.current || !activePdfLoadRef.current) {
        return;
      }
      setPdfPassword("");
      setShowPdfPassword(false);
      setPdfPasswordCallback(() => callback);
    },
    [pdfLoadSession]
  );

  const handlePdfPasswordSubmit = useCallback(() => {
    if (!pdfPasswordCallback || !pdfPassword) {
      return;
    }
    pdfPasswordCallback(pdfPassword);
    setPdfPassword("");
    setShowPdfPassword(false);
    setPdfPasswordCallback(null);
  }, [pdfPassword, pdfPasswordCallback]);

  const handlePdfPasswordCancel = useCallback(() => {
    cancelPdfLoad(PDF_PASSWORD_CANCELED_MESSAGE);
  }, [cancelPdfLoad]);

  useEffect(() => {
    if (!pdfPasswordCallback) return;
    const frameId = requestAnimationFrame(() => pdfPasswordInputRef.current?.focus());
    return () => cancelAnimationFrame(frameId);
  }, [pdfPasswordCallback]);

  // Measure container dimensions with ResizeObserver
  // Trigger after PDF loads to ensure container is in DOM
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !pdfUrl) {
      return;
    }

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        setContainerWidth(width);
        setContainerHeight(height);
      }
    });

    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
    };
  }, [pdfUrl]);

  // Auto-focus content area after load for keyboard navigation
  // Skip if search panel is open to avoid stealing focus from search input
  useEffect(() => {
    if (isPdfLoading || error || searchPanelOpen || !containerRef.current) {
      return;
    }

    containerRef.current.focus();
  }, [isPdfLoading, error, searchPanelOpen]);

  function getPageLayout(pageNumber: number) {
    const geometry = pageGeometries.get(pageNumber);
    if (!geometry) return undefined;

    const rotation = normalizeRotation(geometry.rotation + userRotation);
    const sideways = rotation % 180 !== 0;
    const width = sideways ? geometry.height : geometry.width;
    const height = sideways ? geometry.width : geometry.height;
    const fitScale = Math.min(containerWidth / width, containerHeight / height);
    const renderWidth = scale === "fit-width" ? Math.max(100, containerWidth) : undefined;
    const renderScale = typeof scale === "number" ? scale : scale === "fit-page" ? fitScale : undefined;
    const effectiveScale = renderScale ?? (renderWidth ?? width) / width;
    return {
      rotation,
      fitScale,
      renderScale,
      renderWidth,
      effectiveScale,
      width: Math.max(1, Math.floor(width * effectiveScale)),
      height: Math.max(1, Math.floor(height * effectiveScale)),
    };
  }

  const activePageLayout = getPageLayout(currentPage);
  const pageScale = activePageLayout?.effectiveScale;
  const mobileViewport = isMobile && !swipeNavigationEnabled;
  const gesturesEnabled = isMobile && !isPdfLoading && !error && Boolean(activePageLayout);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A preview belongs to this page, source, and viewport geometry.
  useLayoutEffect(() => {
    cancelPinch();
  }, [cancelPinch, containerHeight, containerWidth, currentPage, gesturesEnabled, pdfUrl, userRotation]);

  // Handle document load success
  const handleDocumentLoadSuccess = useCallback(
    // biome-ignore lint/suspicious/noExplicitAny: PDF.js document type not fully typed
    (pdf: any) => {
      const load = activePdfLoadRef.current;
      if (!load || pdfLoadCanceledRef.current) {
        return;
      }
      const isCurrentLoad = () => activePdfLoadRef.current === load && !load.abortController.signal.aborted;

      numPagesRef.current = pdf.numPages;
      setNumPages(pdf.numPages);
      setCurrentPage(1);
      setPdfLoadPhase("rendering");

      // Extract text from all pages for search functionality
      const extractAllText = async () => {
        const texts = new Map<number, string>();
        let hasText = false;

        try {
          for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            if (!isCurrentLoad()) return;
            const textContent = await page.getTextContent();
            if (!isCurrentLoad()) return;

            // Match PDF.js text-layer semantics: adjacent items form one text
            // stream, while hasEOL becomes a line break in the rendered layer.
            let fullText = "";

            for (const textItem of textContent.items) {
              // biome-ignore lint/suspicious/noExplicitAny: PDF.js text item type not fully typed
              const item = textItem as any;
              fullText += item.str;
              if (item.hasEOL) {
                fullText += "\n";
              }
            }

            texts.set(i, fullText);

            // Check if this page has any non-whitespace text
            if (fullText.trim().length > 0) {
              hasText = true;
            }
          }

          pageTextsRef.current = texts;
          setPageTexts(texts);
          setSearchPhase(hasText ? "ready" : "no-text");

          if (!hasText) {
            logError("PDF contains no extractable text - search disabled", {
              message: "This PDF may be a scanned image without OCR text layer",
            });
          }
        } catch (err) {
          if (!isCurrentLoad()) return;
          logError("Failed to extract text from PDF", { error: err });
          setSearchPhase("error");
        }
      };

      extractAllText();
    },
    []
  );

  // Handle document load error
  const handleDocumentLoadError = useCallback(
    async (err: Error) => {
      logError("PDF load error", { error: err.message });
      if (pdfLoadCanceledRef.current) {
        return;
      }

      const activeLoad = activePdfLoadRef.current;
      if (activeLoad && checkedDecodeLoadRef.current === activeLoad) return;
      if (activeLoad && checkedDecodeLoadRef.current !== activeLoad) {
        checkedDecodeLoadRef.current = activeLoad;
        const sourceFailure = await verifyViewerSourceAfterFailure(
          connectionId,
          path,
          virtualSource,
          contentProviders,
          () => activePdfLoadRef.current === activeLoad && !pdfLoadCanceledRef.current,
          activeLoad.abortController.signal
        );
        if (activePdfLoadRef.current !== activeLoad || activeLoad.abortController.signal.aborted || pdfLoadCanceledRef.current) return;
        if (sourceFailure) {
          setDocumentFailure(sourceFailure);
          setError(sourceFailure);
          setPdfLoadPhase("error");
          return;
        }
      }

      const failureMessage = getApiErrorMessage(err, "Failed to load PDF", { includeOriginalMessage: true });

      if (/password|encrypted/i.test(err.message)) {
        setPdfLoadPhase("error");
        setDocumentFailure(failureMessage);
        setError("This PDF is password-protected. Download the original file to open it elsewhere.");
        return;
      }

      if (pdfSourceVariant === "original" && /InvalidPDFException|Invalid PDF structure/i.test(err.message)) {
        setPdfLoadPhase("downloading");
        setPdfSourceVariant("normalized");
        setDocumentFailure(null);
        setLoadAttempt((attempt) => attempt + 1);
        return;
      }

      if (pdfSourceVariant === "normalized") {
        void invalidateViewerPdfDerivative(connectionId, path, getScreenProfile(), virtualSource, contentProviders).catch(
          (invalidationError: unknown) => {
            logError("Failed to invalidate PDF compatibility derivative", { error: invalidationError, path });
          }
        );
      }
      setDocumentFailure(failureMessage);
      setError(
        pdfSourceVariant === "normalized"
          ? "PDF compatibility processing could not make this file viewable. You can still download the original file."
          : failureMessage
      );
      setPdfLoadPhase("error");
    },
    [connectionId, contentProviders, path, pdfSourceVariant, virtualSource]
  );

  const handlePageRenderError = useCallback(
    (err: Error) => {
      logError("PDF page render error", { error: err.message });
      if (pdfLoadCanceledRef.current) {
        return;
      }

      setPdfLoadPhase("error");
      const failureMessage = getApiErrorMessage(err, "Failed to render PDF page", { includeOriginalMessage: true });
      if (pdfSourceVariant === "normalized") {
        void invalidateViewerPdfDerivative(connectionId, path, getScreenProfile(), virtualSource, contentProviders).catch(
          (invalidationError: unknown) => {
            logError("Failed to invalidate PDF compatibility derivative", { error: invalidationError, path });
          }
        );
      }
      setDocumentFailure(failureMessage);
      setError(
        pdfSourceVariant === "normalized"
          ? "PDF compatibility processing could not make this file viewable. You can still download the original file."
          : failureMessage
      );
    },
    [connectionId, contentProviders, path, pdfSourceVariant, virtualSource]
  );

  const handlePageLoadSuccess = useCallback((pageNumber: number, page: Pick<PDFPageProxy, "rotate" | "getViewport">) => {
    const rotation = normalizeRotation(page.rotate ?? 0);
    const { width, height } = page.getViewport({ scale: 1, rotation: 0 });
    setPageGeometries((geometries) => {
      const previous = geometries.get(pageNumber);
      if (previous?.width === width && previous.height === height && previous.rotation === rotation) {
        return geometries;
      }
      return new Map(geometries).set(pageNumber, { width, height, rotation });
    });
  }, []);

  const handleActiveTextLayerRenderSuccess = useCallback(() => {
    setRenderedTextLayerPage(currentPage);
  }, [currentPage]);

  // Page navigation
  const handlePageChange = useCallback(
    (page: number, preserveSwipeTransition = false) => {
      if (!preserveSwipeTransition) {
        cancelSwipeTransition();
      }

      const totalPages = numPagesRef.current;

      if (page >= 1 && page <= totalPages) {
        if (page !== currentPage) {
          setRenderedTextLayerPage(null);
          setCurrentPage(page);
        }
      }
    },
    [cancelSwipeTransition, currentPage]
  );

  useEffect(() => {
    if (!swipeNavigationEnabled) {
      cancelSwipeTransition();
    }
  }, [cancelSwipeTransition, swipeNavigationEnabled]);

  useLayoutEffect(() => {
    if (pendingSwipePageRef.current !== currentPage) {
      return;
    }

    carouselApi.set({ carouselX: 0 });
    pendingSwipePageRef.current = null;
    setIsSwipeTransitioning(false);
  }, [carouselApi, currentPage]);

  const bindGestures = useGesture(
    {
      onPinch: ({ first, last, canceled, origin, offset: [factor], event }) => {
        if (!gesturesEnabled || !activePageLayout) return;
        if (first) {
          suppressDragRef.current = true;
          cancelSwipeTransition();
        }
        updatePinch({
          first,
          last,
          canceled: canceled || event.type === "touchcancel" || event.type === "pointercancel",
          origin,
          factor,
          fitScale: activePageLayout.fitScale,
          renderedScale: activePageLayout.effectiveScale,
          inCarousel: swipeNavigationEnabled,
          commit: setScale,
        });
      },
      onDrag: ({ active, canceled, delta: [deltaX, deltaY], movement: [movementX], velocity: [velocityX], event }) => {
        if (!gesturesEnabled || suppressDragRef.current || isSwipeTransitioning || containerWidth === 0) return;
        if (canceled || event.type === "pointercancel") {
          cancelSwipeTransition();
          return;
        }
        if (!swipeNavigationEnabled) {
          const container = containerRef.current;
          if (active && container) {
            container.scrollLeft -= deltaX;
            container.scrollTop -= deltaY;
          }
          return;
        }

        if (active) {
          const pageDelta = movementX < 0 ? 1 : -1;
          const targetPage = currentPage + pageDelta;
          const resistance = targetPage < 1 || targetPage > numPages ? SWIPE_EDGE_RESISTANCE : 1;

          carouselApi.start({
            carouselX: movementX * resistance,
            immediate: true,
          });
          return;
        }

        const pageDelta = movementX < 0 ? 1 : -1;
        const targetPage = currentPage + pageDelta;
        const hasTargetPage = targetPage >= 1 && targetPage <= numPages;
        const hasReachedDistanceThreshold = Math.abs(movementX) >= containerWidth * SWIPE_COMMIT_DISTANCE_RATIO;
        const hasReachedVelocityThreshold = Math.abs(velocityX) >= SWIPE_COMMIT_VELOCITY;

        if (hasTargetPage && (hasReachedDistanceThreshold || hasReachedVelocityThreshold)) {
          const transitionId = swipeTransitionIdRef.current + 1;
          swipeTransitionIdRef.current = transitionId;
          pendingSwipePageRef.current = targetPage;
          setIsSwipeTransitioning(true);
          carouselApi.start({
            carouselX: -pageDelta * containerWidth,
            config: {
              ...SWIPE_SPRING_CONFIG,
              velocity: -pageDelta * velocityX,
            },
            onRest: () => {
              if (swipeTransitionIdRef.current === transitionId) {
                handlePageChange(targetPage, true);
              }
            },
          });
          return;
        }

        carouselApi.start({
          carouselX: 0,
          config: SWIPE_SPRING_CONFIG,
        });
      },
    },
    {
      enabled: gesturesEnabled,
      drag: { axis: swipeNavigationEnabled ? "x" : undefined, filterTaps: true, pointer: { capture: false, keys: false } },
      pinch: { pointer: { touch: true }, pinchOnWheel: false, from: [1, 0] },
    }
  );

  const renderPdfPage = (pageNumber: number) => {
    const isActive = pageNumber === currentPage;
    const layout = getPageLayout(pageNumber);
    const renderLayers = isActive && Boolean(layout);

    return (
      <Box
        key={pageNumber}
        aria-hidden={!isActive || undefined}
        inert={!isActive}
        sx={
          swipeNavigationEnabled
            ? {
                position: "absolute",
                left: `${(pageNumber - currentPage) * 100}%`,
                width: "100%",
                height: "100%",
                display: "grid",
                placeItems: "center",
              }
            : { display: "contents" }
        }
      >
        <div
          ref={isActive ? pageRef : undefined}
          style={{
            position: "relative",
            display: "inline-block",
            width: isMobile ? layout?.width : undefined,
            height: isMobile ? layout?.height : undefined,
          }}
          data-page-number={isActive ? pageNumber : undefined}
        >
          <PdfPage
            key={pdfLoadSession}
            canvasRef={isActive ? canvasRef : undefined}
            pageNumber={pageNumber}
            scale={layout?.renderScale}
            width={layout?.renderWidth}
            rotate={layout?.rotation}
            devicePixelRatio={isMobile && layout ? getMobilePdfPixelRatio(layout.width, layout.height) : undefined}
            renderMode={layout ? "canvas" : "none"}
            renderTextLayer={renderLayers}
            renderAnnotationLayer={renderLayers}
            loading={null}
            onLoadSuccess={(page) => handlePageLoadSuccess(pageNumber, page)}
            onActiveError={isActive ? handlePageRenderError : undefined}
            onRenderSuccess={
              isActive
                ? () => {
                    clearSnapshot();
                    setPdfLoadPhase("ready");
                  }
                : undefined
            }
            onRenderTextLayerSuccess={renderLayers ? handleActiveTextLayerRenderSuccess : undefined}
          />
          {isMobile && isActive && (
            <canvas
              ref={previewRef}
              hidden
              aria-hidden
              width={0}
              height={0}
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
            />
          )}
        </div>
      </Box>
    );
  };

  const handleInternalLinkNavigation = useCallback(
    ({ dest, pageIndex, pageNumber }: PdfInternalLinkTarget) => {
      const totalPages = numPagesRef.current;
      const resolvedPageNumber =
        typeof pageNumber === "number" && Number.isInteger(pageNumber)
          ? pageNumber
          : typeof pageIndex === "number" && Number.isInteger(pageIndex)
            ? pageIndex + 1
            : null;

      if (resolvedPageNumber === null || resolvedPageNumber < 1 || resolvedPageNumber > totalPages) {
        logError("Failed to resolve internal PDF link target", {
          dest,
          pageIndex,
          pageNumber,
          numPages: totalPages,
        });
        return;
      }

      handlePageChange(resolvedPageNumber);
    },
    [handlePageChange]
  );

  // Zoom controls
  const handleScaleChange = useCallback(
    (newScale: PdfZoomMode) => {
      cancelPinch();
      setScale(newScale);
    },
    [cancelPinch]
  );

  // Download handler
  const handleDownload = useCallback(
    async (_event?: KeyboardEvent) => {
      try {
        if (virtualSource) {
          downloadViewerBlob(await readVirtualContent(virtualSource, path, { download: true }, contentProviders), filename);
          return;
        }
        downloadViewerBlob(await readViewerContent(connectionId, path, { kind: "raw" }, { download: true }, contentProviders), filename);
      } catch (err) {
        logError("Failed to download file", { error: err, path, connectionId });
      }
    },
    [connectionId, contentProviders, path, filename, virtualSource]
  );

  /**
   * Perform search across all extracted page texts using simple regex approach.
   * Finds matches and stores reference to containing text item for positioning.
   */
  const performSearch = useCallback(
    (query: string) => {
      // This search replaces any search that still waits for the typing delay.
      if (searchTimeoutRef.current !== null) {
        window.clearTimeout(searchTimeoutRef.current);
        searchTimeoutRef.current = null;
      }

      const extractedPageTexts = pageTextsRef.current;
      if (!query.trim() || extractedPageTexts.size === 0) {
        matchLocationsRef.current = [];
        currentMatchRef.current = 0;
        setMatchLocations([]);
        setCurrentMatch(0);
        return;
      }

      // Escape regex special characters
      const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escapedQuery, "gi");
      const matches: MatchLocation[] = [];

      // Search through all pages
      for (let pageNum = 1; pageNum <= numPagesRef.current; pageNum++) {
        const fullText = extractedPageTexts.get(pageNum);
        if (!fullText) continue;

        let match: RegExpExecArray | null;
        // biome-ignore lint/suspicious/noAssignInExpressions: Standard regex iteration pattern
        while ((match = regex.exec(fullText)) !== null) {
          matches.push({
            page: pageNum,
            index: match.index,
            length: match[0].length,
          });
        }
      }

      matchLocationsRef.current = matches;
      setMatchLocations(matches);

      // Navigate to first match if any found
      if (matches.length > 0) {
        currentMatchRef.current = 1;
        setCurrentMatch(1);
        if (matches[0]) {
          handlePageChange(matches[0].page);
        }
      } else {
        currentMatchRef.current = 0;
        setCurrentMatch(0);
      }
    },
    [handlePageChange]
  );

  // Run a queued search before the ready count is painted.
  useLayoutEffect(() => {
    if (pageTexts.size === 0 || searchedPageTextsRef.current === pageTexts) {
      return;
    }

    searchedPageTextsRef.current = pageTexts;
    const query = searchTextRef.current;
    if (query.trim()) {
      performSearch(query);
    }
  }, [pageTexts, performSearch]);

  // Debounced search handler
  const handleSearchChange = useCallback(
    (text: string) => {
      searchTextRef.current = text;
      setSearchText(text);

      // Clear existing timeout
      if (searchTimeoutRef.current) {
        clearTimeout(searchTimeoutRef.current);
      }

      // Debounce search by 300ms
      searchTimeoutRef.current = window.setTimeout(() => {
        performSearch(text);
      }, 300);
    },
    [performSearch]
  );

  // Search matches count is simply the total from extracted text
  const searchMatches = matchLocations.length;

  const handleSearchNext = useCallback(
    (_event?: KeyboardEvent) => {
      const latestMatchLocations = matchLocationsRef.current;
      if (latestMatchLocations.length === 0) return;

      const nextMatch = currentMatchRef.current >= latestMatchLocations.length ? 1 : currentMatchRef.current + 1;
      currentMatchRef.current = nextMatch;
      setCurrentMatch(nextMatch);
      const nextLocation = latestMatchLocations[nextMatch - 1];
      if (nextLocation) {
        handlePageChange(nextLocation.page);
      }
    },
    [handlePageChange]
  );

  const handleSearchPrevious = useCallback(
    (_event?: KeyboardEvent) => {
      const latestMatchLocations = matchLocationsRef.current;
      if (latestMatchLocations.length === 0) return;

      const prevMatch = currentMatchRef.current <= 1 ? latestMatchLocations.length : currentMatchRef.current - 1;
      currentMatchRef.current = prevMatch;
      setCurrentMatch(prevMatch);
      const prevLocation = latestMatchLocations[prevMatch - 1];
      if (prevLocation) {
        handlePageChange(prevLocation.page);
      }
    },
    [handlePageChange]
  );

  const getCurrentPageMatchIndex = useCallback(() => {
    if (currentMatch <= 0) {
      return 0;
    }

    const activeMatch = matchLocations[currentMatch - 1];
    if (!activeMatch || activeMatch.page !== currentPage) {
      return 0;
    }

    let pageMatchIndex = 0;
    for (let index = 0; index < currentMatch; index += 1) {
      if (matchLocations[index]?.page === currentPage) {
        pageMatchIndex += 1;
      }
    }

    return pageMatchIndex;
  }, [currentMatch, currentPage, matchLocations]);

  // Rebuild highlights after react-pdf reports the active text layer is ready.
  useEffect(() => {
    const textLayers = document.querySelectorAll(".react-pdf__Page__textContent");
    for (const layer of textLayers) {
      clearDomTextSearchHighlights(layer);
    }
    searchHighlightsRef.current = [];

    if (!searchText.trim() || matchLocations.length === 0 || renderedTextLayerPage !== currentPage) {
      return;
    }

    const pageContainer = document.querySelector(`[data-page-number="${currentPage}"]`);
    if (!pageContainer) {
      return;
    }

    const textLayer = pageContainer.querySelector(".react-pdf__Page__textContent");
    if (!(textLayer instanceof HTMLElement) || !textLayer.textContent?.trim()) {
      return;
    }

    const highlights = applyDomTextSearchHighlights(textLayer, searchText);
    searchHighlightsRef.current = highlights;
    activateDomTextSearchMatch(highlights, getCurrentPageMatchIndex());

    return () => {
      clearDomTextSearchHighlights(textLayer);
      searchHighlightsRef.current = [];
    };
  }, [currentPage, getCurrentPageMatchIndex, matchLocations, renderedTextLayerPage, searchText]);

  useEffect(() => {
    activateDomTextSearchMatch(searchHighlightsRef.current, getCurrentPageMatchIndex());
  }, [getCurrentPageMatchIndex]);

  // Keyboard shortcuts - centralized configuration
  const handleOpenSearch = useCallback((_event?: KeyboardEvent) => {
    setSearchPanelOpen(true);
    // Focus will be handled by ViewerControls via ref
  }, []);

  const handleZoomIn = useCallback(
    (_event?: KeyboardEvent) => {
      if (typeof scale === "number") {
        handleScaleChange(scale + 0.25);
      } else {
        const currentScale = pageScale || 1.0;
        handleScaleChange(currentScale + 0.25);
      }
    },
    [scale, pageScale, handleScaleChange]
  );

  const handleZoomOut = useCallback(
    (_event?: KeyboardEvent) => {
      if (typeof scale === "number") {
        handleScaleChange(Math.max(scale - 0.25, 0.1));
      } else {
        const currentScale = pageScale || 1.0;
        handleScaleChange(Math.max(currentScale - 0.25, 0.1));
      }
    },
    [scale, pageScale, handleScaleChange]
  );

  const handleZoomReset = useCallback(
    (_event?: KeyboardEvent) => {
      handleScaleChange("fit-page");
    },
    [handleScaleChange]
  );

  const handleToggleFullscreen = useCallback((_event?: KeyboardEvent) => {
    if (!dialogRef.current) return;

    if (!document.fullscreenElement) {
      dialogRef.current.requestFullscreen().catch((err) => {
        logError(`Error attempting to enable fullscreen: ${err.message}`);
      });
    } else {
      document.exitFullscreen();
    }
  }, []);

  /**
   * Context-aware Escape action shared by the shortcut and dialog handlers.
   * - If search panel is open: close search and clear results
   * - Otherwise: close the entire viewer
   */
  const handleEscape = useCallback(
    (_event?: KeyboardEvent) => {
      if (searchPanelOpen) {
        setSearchPanelOpen(false);
        // Clear search results and highlights when closing search panel
        handleSearchChange("");
        matchLocationsRef.current = [];
        currentMatchRef.current = 0;
        setMatchLocations([]);
        setCurrentMatch(0);
      } else {
        releasePdfUrl();
        onClose();
      }
    },
    [searchPanelOpen, onClose, releasePdfUrl, handleSearchChange]
  );

  /**
   * Handles Escape not already consumed by a capture-phase shortcut or child.
   * 1. If a toolbar button/input has focus → blur it (hide focus ring)
   * 2. If search panel is open → close search and clear results
   * 3. Otherwise → close the viewer
   */
  const handlePaperKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (blurActiveToolbarControl(containerRef)) return;
      handleEscape();
    },
    [handleEscape]
  );

  const handleShowHelp = useCallback(() => {
    setShowHelp(true);
  }, []);

  const deleteAction = useViewerDeleteAction(
    !isTransitioning && !isReadOnly && !isPdfLoading && !error && !pdfPasswordCallback ? onDeleteRequest : undefined
  );
  const pdfShortcuts = useMemo(
    () => [
      ...(deleteAction ? [deleteAction.shortcut] : []),
      // Download
      {
        ...COMMON_SHORTCUTS.DOWNLOAD,
        handler: handleDownload,
        enabled: !isPdfLoading,
      },
      // Search
      {
        ...COMMON_SHORTCUTS.SEARCH,
        handler: handleOpenSearch,
        enabled: pageControlsReady,
      },
      {
        ...COMMON_SHORTCUTS.NEXT_MATCH,
        handler: handleSearchNext,
        enabled: pageControlsReady,
      },
      {
        ...COMMON_SHORTCUTS.PREVIOUS_MATCH,
        handler: handleSearchPrevious,
        enabled: pageControlsReady,
      },
      // Navigation
      {
        ...COMMON_SHORTCUTS.NEXT_ARROW,
        description: "Next page",
        handler: () => handlePageChange(currentPage + 1),
        enabled: pageControlsReady && currentPage < numPages,
      },
      {
        ...COMMON_SHORTCUTS.PREVIOUS_ARROW,
        description: "Previous page",
        handler: () => handlePageChange(currentPage - 1),
        enabled: pageControlsReady && currentPage > 1,
      },
      {
        ...COMMON_SHORTCUTS.FIRST_PAGE,
        handler: () => handlePageChange(1),
        allowInInput: true,
        enabled: pageControlsReady && numPages > 1,
      },
      {
        ...COMMON_SHORTCUTS.LAST_PAGE,
        handler: () => handlePageChange(numPages),
        allowInInput: true,
        enabled: pageControlsReady && numPages > 1,
      },
      {
        ...COMMON_SHORTCUTS.PAGE_DOWN,
        handler: () => handlePageChange(currentPage + 1),
        allowInInput: true,
        enabled: pageControlsReady && currentPage < numPages,
      },
      {
        ...COMMON_SHORTCUTS.PAGE_UP,
        handler: () => handlePageChange(currentPage - 1),
        allowInInput: true,
        enabled: pageControlsReady && currentPage > 1,
      },
      // Zoom
      {
        ...VIEWER_SHORTCUTS.ZOOM_IN,
        handler: handleZoomIn,
        enabled: pageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ZOOM_OUT,
        handler: handleZoomOut,
        enabled: pageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ZOOM_RESET,
        handler: handleZoomReset,
        enabled: pageControlsReady,
      },
      // Rotation
      {
        ...VIEWER_SHORTCUTS.ROTATE_RIGHT,
        handler: handleRotateRight,
        enabled: pageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ROTATE_LEFT,
        handler: handleRotateLeft,
        enabled: pageControlsReady,
      },
      // Fullscreen
      {
        ...VIEWER_SHORTCUTS.FULLSCREEN,
        handler: handleToggleFullscreen,
      },
      // Close viewer or search panel on Escape
      {
        ...COMMON_SHORTCUTS.CLOSE,
        handler: handleEscape,
      },
      { ...VIEWER_SHORTCUTS.COMMAND_PALETTE, handler: () => setShowCommands(true) },
      // Show help
      {
        ...BROWSER_SHORTCUTS.SHOW_HELP,
        handler: handleShowHelp,
      },
      {
        ...BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE,
        handler: handleShowHelp,
      },
    ],
    [
      deleteAction,
      handleDownload,
      handleOpenSearch,
      isPdfLoading,
      pageControlsReady,
      handleSearchNext,
      handleSearchPrevious,
      handlePageChange,
      currentPage,
      numPages,
      handleZoomIn,
      handleZoomOut,
      handleZoomReset,
      handleRotateRight,
      handleRotateLeft,
      handleToggleFullscreen,
      handleEscape,
      handleShowHelp,
    ]
  );

  useKeyboardShortcuts({
    active: !showHelp,
    shortcuts: pdfShortcuts,
  });

  const handleDialogClose = useCallback(
    (_event: unknown, reason: string) => {
      if (reason === "escapeKeyDown") {
        return;
      }

      releasePdfUrl();
      onClose();
    },
    [onClose, releasePdfUrl]
  );

  const searchStatus: SearchState["status"] =
    searchPhase === "preparing"
      ? pageControlsReady
        ? { pending: true, ...(waitingForText && searchProgressDelayElapsed && { message: t("viewer.controls.preparingPdfSearch") }) }
        : undefined
      : searchPhase === "no-text"
        ? { message: t("viewer.controls.searchUnavailable") }
        : searchPhase === "error"
          ? { message: t("fileBrowser.search.results.failed") }
          : undefined;

  return (
    <Dialog
      aria-busy={isTransitioning}
      open
      transitionDuration={isReplacement ? 0 : undefined}
      onClose={handleDialogClose}
      maxWidth={false}
      fullScreen
      ref={dialogRef}
      disableRestoreFocus
      sx={{
        "& .MuiDialog-container": {
          alignItems: "stretch",
          justifyContent: "stretch",
        },
      }}
      slotProps={{
        paper: {
          onKeyDown: handlePaperKeyDown,
          sx: {
            backgroundColor: viewerBg,
            boxShadow: "none",
            margin: 0,
            width: "100dvw",
            maxWidth: "100dvw",
            height: "100dvh",
            maxHeight: "100dvh",
            overflow: "hidden",
          },
        },
      }}
    >
      <Box
        sx={{
          position: "relative",
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxSizing: "border-box",
        }}
      >
        {/* Controls toolbar */}
        <Box
          sx={{
            flexShrink: 0,
            zIndex: 1,
          }}
        >
          <ViewerControls
            reserveDelete={canDelete && !isReadOnly}
            actions={[
              ...(isMobile && scale !== "fit-page"
                ? [
                    {
                      id: "reset-pdf-zoom",
                      kind: "icon" as const,
                      icon: <FitScreen />,
                      label: t("viewer.shortcuts.resetZoom"),
                      onClick: handleZoomReset,
                      disabled: isPdfLoading || Boolean(error),
                    },
                  ]
                : []),
              ...(deleteAction ? [deleteAction.action] : []),
            ]}
            filename={filename}
            filenameAdornment={readOnlyIndicator}
            phoneStatus={{ readOnly: isReadOnly }}
            contentRef={containerRef}
            toolbarBackground={toolbarBg}
            toolbarText={toolbarText}
            config={{
              pageNavigation: true,
              zoom: true,
              rotation: true,
              search: true,
              download: true,
              share: shareEnabled,
            }}
            onClose={() => {
              releasePdfUrl();
              onClose();
            }}
            pageNavigation={{
              currentPage,
              totalPages: numPages,
              onPageChange: handlePageChange,
            }}
            zoom={{
              onZoomIn: handleZoomIn,
              onZoomOut: handleZoomOut,
            }}
            rotation={{
              onRotateLeft: handleRotateLeft,
              onRotateRight: handleRotateRight,
            }}
            search={{
              searchText,
              onSearchChange: handleSearchChange,
              searchMatches,
              currentMatch,
              onSearchNext: handleSearchNext,
              onSearchPrevious: handleSearchPrevious,
              searchPanelOpen,
              onSearchPanelToggle: setSearchPanelOpen,
              status: searchStatus,
            }}
            onDownload={handleDownload}
            onShare={nativeSharing.shareFile}
            shareDisabled={nativeSharing.sharing || !nativeSharing.ready}
            controlsDisabled={isPdfLoading || Boolean(error)}
            controlsPending={isPdfLoading}
            downloadDisabled={isPdfLoading}
          />
        </Box>

        {nativeSharing.failureDialog}

        {/* PDF content area */}
        <Box
          ref={containerRef}
          data-testid="pdf-viewer-content"
          tabIndex={0}
          {...bindGestures()}
          onPointerDownCapture={(event) => {
            suppressDragRef.current = event.pointerType === "touch" && !event.isPrimary;
          }}
          onTouchStartCapture={(event) => {
            suppressDragRef.current = event.touches.length > 1;
          }}
          sx={{
            flex: 1,
            position: "relative",
            display: "flex",
            alignItems: mobileViewport ? "flex-start" : "center",
            justifyContent: mobileViewport ? "flex-start" : "center",
            direction: isMobile ? "ltr" : undefined,
            overflow: swipeNavigationEnabled ? "hidden" : "auto",
            scrollbarWidth: isMobile ? "none" : undefined,
            touchAction: gesturesEnabled ? "none" : "auto",
            userSelect: swipeNavigationEnabled ? "none" : "auto",
            WebkitUserSelect: swipeNavigationEnabled ? "none" : "auto",
            minHeight: 0,
            backgroundColor: viewerBg,
            "&:focus": {
              outline: "none",
            },
          }}
        >
          {/* Loading state */}
          {!error && !pdfPasswordCallback && (
            <Fade
              in={isPdfLoading && pdfLoadingStage !== "pending"}
              appear={false}
              timeout={{ enter: 0, exit: revealDuration }}
              unmountOnExit
            >
              <ViewerProgressOverlay
                testId="pdf-loading-overlay"
                statusTestId="pdf-loading-status"
                active={isPdfLoading}
                blockPointer
                message={
                  pdfLoadingStage === "pending"
                    ? null
                    : pdfLoadingStage === "loading"
                      ? "Loading PDF"
                      : getPdfLoadPhaseMessage(pdfLoadPhase)
                }
                detail={pdfLoadingStage === "slow" ? t("viewer.slowPdf") : undefined}
                action={
                  pdfLoadingStage === "slow" && (
                    <Button color="inherit" size="small" onClick={handleCancelPdfLoad}>
                      {t("common.actions.cancel")}
                    </Button>
                  )
                }
              />
            </Fade>
          )}

          {/* Error state */}
          {error && (
            <Box sx={{ p: 2 }}>
              <Alert
                severity="error"
                action={
                  pdfParsingTimedOut ? (
                    <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
                      <Button color="inherit" size="small" onClick={handleRetryLoad}>
                        {t("common.actions.retry")}
                      </Button>
                      <Button color="inherit" size="small" onClick={() => void handleDownload()}>
                        {t("common.actions.download")}
                      </Button>
                    </Box>
                  ) : pdfSourceVariant === "original" ? (
                    documentFailure ? (
                      <Button color="inherit" size="small" onClick={handleCompatibilityRetry}>
                        {t("common.uiText.compatibilityMode")}
                      </Button>
                    ) : (
                      <Button color="inherit" size="small" onClick={handleRetryLoad}>
                        {t("common.actions.retry")}
                      </Button>
                    )
                  ) : undefined
                }
              >
                {error}
              </Alert>
            </Box>
          )}

          {/* PDF Document */}
          {!error && pdfUrl && containerWidth > 0 && containerHeight > 0 && (
            <Box
              data-testid="pdf-document-presentation"
              aria-hidden={isPdfLoading}
              inert={isPdfLoading}
              sx={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: mobileViewport && activePageLayout ? Math.max(containerWidth, activePageLayout.width) : "100%",
                height: mobileViewport && activePageLayout ? Math.max(containerHeight, activePageLayout.height) : "100%",
                flexShrink: mobileViewport ? 0 : undefined,
                opacity: isPdfLoading ? 0 : 1,
                visibility: isPdfLoading ? "hidden" : "visible",
                transition: isPdfLoading ? "none" : `opacity ${revealDuration}ms ease-in-out`,
                // Override any padding/margin from react-pdf
                "& .react-pdf__Document": {
                  padding: 0,
                  margin: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: "100%",
                  height: "100%",
                },
                "& .react-pdf__Page": {
                  padding: 0,
                  margin: 0,
                },
                // Only constrain canvas size in fit-page/fit-width modes
                ...(typeof scale !== "number" && {
                  "& .react-pdf__Page__canvas": {
                    maxWidth: "100%",
                    maxHeight: "100%",
                  },
                }),
                // Hide text layer text but keep it functional for search highlighting
                "& .react-pdf__Page__textContent": {
                  "& span": {
                    color: "transparent !important",
                    // Make sure text itself is invisible
                    WebkitTextFillColor: "transparent !important",
                  },
                },
                [`& .react-pdf__Page__textContent ${DOM_TEXT_SEARCH_HIGHLIGHT_SELECTOR}`]: {
                  backgroundColor: searchHighlightColors.otherMatches,
                  borderRadius: "2px",
                  color: "transparent !important",
                  WebkitTextFillColor: "transparent !important",
                  padding: 0,
                },
                [`& .react-pdf__Page__textContent ${DOM_TEXT_SEARCH_HIGHLIGHT_SELECTOR}[${DOM_TEXT_SEARCH_CURRENT_MATCH_ATTRIBUTE}="true"]`]:
                  {
                    backgroundColor: searchHighlightColors.currentMatch,
                  },
              }}
            >
              <Document
                file={pdfUrl}
                options={PDF_DOCUMENT_OPTIONS}
                suspense={false}
                onItemClick={handleInternalLinkNavigation}
                onLoadSuccess={handleDocumentLoadSuccess}
                onLoadError={handleDocumentLoadError}
                onPassword={handleDocumentPassword}
                loading={null}
                error={
                  <Box sx={{ p: 2 }}>
                    <Alert severity="error">{t("viewer.pdfLoadFailed")}</Alert>
                  </Box>
                }
              >
                {numPages > 0 && (
                  <animated.div
                    data-testid={swipeNavigationEnabled ? "pdf-swipe-track" : undefined}
                    style={
                      swipeNavigationEnabled
                        ? {
                            position: "relative",
                            width: "100%",
                            height: "100%",
                            transform: carouselX.to((offset) => `translate3d(${offset}px, 0, 0)`),
                            willChange: "transform",
                          }
                        : { display: "contents" }
                    }
                  >
                    {(swipeNavigationEnabled ? [currentPage - 1, currentPage, currentPage + 1] : [currentPage])
                      .filter((pageNumber) => pageNumber >= 1 && pageNumber <= numPages)
                      .map(renderPdfPage)}
                  </animated.div>
                )}
              </Document>
            </Box>
          )}

          {pdfPasswordCallback && (
            <ResponsiveDialogShell
              container={viewerFullscreenContainer}
              open
              onClose={handlePdfPasswordCancel}
              title={t("viewer.pdfPassword.title")}
              description={t("viewer.pdfPassword.description")}
              maxWidth="xs"
              onTransitionEntered={() => pdfPasswordInputRef.current?.focus()}
              actions={
                <>
                  <Button onClick={handlePdfPasswordCancel} variant="outlined" sx={settingsUtilityButtonSx}>
                    {t("common.actions.cancel")}
                  </Button>
                  <Button type="submit" form={pdfPasswordFormId} variant="contained" disabled={!pdfPassword}>
                    {t("viewer.pdfPassword.open")}
                  </Button>
                </>
              }
            >
              <Box
                component="form"
                id={pdfPasswordFormId}
                onSubmit={(event) => {
                  event.preventDefault();
                  handlePdfPasswordSubmit();
                }}
              >
                <DialogOperationContext entries={[{ label: t("fileBrowser.operationContext.file"), value: filename, kind: "fileName" }]} />
                <TextField
                  autoFocus
                  inputRef={pdfPasswordInputRef}
                  fullWidth
                  label={t("viewer.pdfPassword.label")}
                  type={showPdfPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={pdfPassword}
                  onChange={(event) => setPdfPassword(event.target.value)}
                  slotProps={{
                    input: {
                      endAdornment: (
                        <InputAdornment position="end">
                          <Tooltip title={t(showPdfPassword ? "viewer.pdfPassword.hide" : "viewer.pdfPassword.show")}>
                            <IconButton
                              aria-label={t(showPdfPassword ? "viewer.pdfPassword.hide" : "viewer.pdfPassword.show")}
                              edge="end"
                              onClick={() => setShowPdfPassword((visible) => !visible)}
                            >
                              {showPdfPassword ? <VisibilityOff /> : <Visibility />}
                            </IconButton>
                          </Tooltip>
                        </InputAdornment>
                      ),
                    },
                  }}
                  sx={{ mt: 3 }}
                />
              </Box>
            </ResponsiveDialogShell>
          )}
        </Box>
      </Box>
      <ViewerCommandPalette open={showCommands} onClose={() => setShowCommands(false)} shortcuts={pdfShortcuts} />
      <KeyboardShortcutsHelp
        open={showHelp}
        container={viewerFullscreenContainer}
        onClose={() => setShowHelp(false)}
        shortcuts={pdfShortcuts}
        title={t("keyboardShortcutsHelp.titles.pdfViewer")}
      />
    </Dialog>
  );
};

export default memo(PDFViewer);
