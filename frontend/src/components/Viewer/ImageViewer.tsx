import FitScreen from "@mui/icons-material/FitScreen";
import { Box, Button, CircularProgress, Dialog, Typography, useMediaQuery, useTheme } from "@mui/material";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Lightbox, { type Slide } from "yet-another-react-lightbox";
import Zoom from "yet-another-react-lightbox/plugins/zoom";
import "yet-another-react-lightbox/styles.css";
import "./ImageViewer.css";

import { BROWSER_SHORTCUTS, COMMON_SHORTCUTS, VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import { useCachedImageGallery } from "../../hooks/useCachedImageGallery";
import {
  isEventInKeyboardShortcutScope,
  KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE,
  KeyboardShortcutScopeContext,
  useKeyboardShortcuts,
} from "../../hooks/useKeyboardShortcuts";
import { useViewerDocumentTitle } from "../../hooks/useViewerDocumentTitle";
import { useViewerSharing } from "../../hooks/useViewerSharing";
import {
  readViewerContent,
  readVirtualContent,
  useContentProviderRegistry,
  verifyViewerSourceAfterFailure,
} from "../../pages/FileBrowser/contentProviders";
import { error as logError, info as logInfo } from "../../services/logger";
import { useCurrentUserSetting } from "../../services/userSettingsStore";
import { useSambeeTheme } from "../../theme";
import { getViewerColors } from "../../theme/viewerStyles";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import { blurActiveToolbarControl } from "../../utils/keyboardUtils";
import { createDisplayedShareFile, supportsNativeShare } from "../../utils/nativeShare";
import { KeyboardShortcutsHelp } from "../KeyboardShortcutsHelp";
import { useViewerDeleteAction } from "./useViewerDeleteAction";
import { ViewerControls, ViewerFilenameBadge } from "./ViewerControls";
import { downloadViewerBlob } from "./viewerContent";
import { viewerFullscreenContainer } from "./viewerSurfaces";

type ZoomRef = import("yet-another-react-lightbox").ZoomRef;
interface LightboxImageSlide extends Slide {
  imageIndex: number;
  originalPath: string;
}

type ImageLoadingFeedbackStage = "spinner" | "phase" | "slow";

const isTouchDevice = () => {
  if (typeof window === "undefined") {
    return false;
  }

  const nav = typeof navigator === "undefined" ? undefined : navigator;
  return (
    "ontouchstart" in window ||
    (nav?.maxTouchPoints ?? 0) > 0 ||
    ((nav as unknown as { msMaxTouchPoints?: number })?.msMaxTouchPoints ?? 0) > 0
  );
};

const activeViewerSessions = new Set<string>();
const viewerSessionCloseTimers = new Map<string, ReturnType<typeof setTimeout>>();

// Slide spacing for mobile-style transitions where both slides are visible
const SLIDE_GAP_PX = 32;

// Number of slides to preload in each direction (matches Lightbox carousel.preload)
const PRELOAD_COUNT = 5;

// Number of slides to cache in each direction (we cache aggressively)
const CACHE_COUNT = 20;
const IMAGE_LOADING_PHASE_DELAY_MS = 2000;
const IMAGE_LOADING_SLOW_DELAY_MS = 5000;
const IMAGE_SWIPE_DURATION_MS = 400;

interface PresentedImage {
  identity: string;
  index: number;
  path: string;
  filename: string;
  source: string;
  blob: Blob;
  release: () => void;
}

// Transparent 1x1 pixel PNG as placeholder to avoid broken image icon while loading
const TRANSPARENT_PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

const ImageViewer: React.FC<ViewerComponentProps> = ({
  connectionId,
  path,
  onClose,
  onDeleteRequest,
  canDelete = Boolean(onDeleteRequest),
  isReadOnly = false,
  isTransitioning = false,
  navigation,
  virtualSource,
  hasMoreItems = false,
  isLoadingMoreItems = false,
  loadMoreError = null,
  onLoadMoreItems,
  images = [path],
  currentIndex: initialIndex = 0,
  onCurrentIndexChange,
  sessionId,
}) => {
  const contentProviders = useContentProviderRegistry();
  const shortcutScope = useContext(KeyboardShortcutScopeContext);
  const { t } = useTranslation();
  const [rotate, setRotate] = useState(0);
  const [hideControls, setHideControls] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const zoomRef = useRef<ZoomRef | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<import("yet-another-react-lightbox").ControllerRef | null>(null);
  const transitionSetting = useCurrentUserSetting("image_viewer.transition");
  const galleryIdentity = `${connectionId}:${virtualSource ? `${virtualSource.location.providerId}:${virtualSource.location.source.path}` : images.join("\u0000")}`;
  const [lightbox, setLightbox] = useState({ identity: galleryIdentity, index: initialIndex });
  const lightboxIndex = lightbox.identity === galleryIdentity ? lightbox.index : initialIndex;
  const setLightboxIndex = useCallback(
    (index: number) => {
      setLightbox((previous) =>
        previous.identity === galleryIdentity && previous.index === index ? previous : { identity: galleryIdentity, index }
      );
    },
    [galleryIdentity]
  );
  const [presentedImage, setPresentedImage] = useState<PresentedImage | null>(null);
  const presentedImageRef = useRef<PresentedImage | null>(null);
  const discreteNavigationRef = useRef(false);
  const toolbarTouchRef = useRef(false);
  const [navigationDuration, setNavigationDuration] = useState(IMAGE_SWIPE_DURATION_MS);
  const [endIntent, setEndIntent] = useState(false);
  const endRequestRef = useRef<{ length: number; loadingSeen: boolean } | null>(null);
  const [endError, setEndError] = useState<string | null>(null);

  // Callback-ref + state ensures the Lightbox only renders once the portal
  // container is mounted.  Without this, portalRef.current is null on the
  // first render and yarl falls back to document.body, setting "inert" on
  // siblings — including the MUI Dialog root — which disables our toolbar
  // and keyboard handling until a re-render moves the portal.
  const [portalElement, setPortalElement] = useState<HTMLDivElement | null>(null);
  const portalRef = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setPortalElement(node);
  }, []);

  const { currentTheme } = useSambeeTheme();
  const muiTheme = useTheme();
  const isMobile = useMediaQuery(muiTheme.breakpoints.down("sm"));
  const canShowGalleryPosition = images.length > 1 || hasMoreItems;
  const [reserveGalleryPosition, setReserveGalleryPosition] = useState(canShowGalleryPosition);
  if (canShowGalleryPosition && !reserveGalleryPosition) setReserveGalleryPosition(true);
  const shareEnabled = isMobile && supportsNativeShare();
  const { viewerBg, toolbarBg, toolbarText } = getViewerColors(currentTheme, "image");
  const readOnlyIndicator =
    isReadOnly || virtualSource ? (
      <ViewerFilenameBadge label={t("settings.connectionDialog.accessMode.readOnlyLabel")} toolbarText={toolbarText} />
    ) : null;

  const loadImageBlob = useCallback(
    (imagePath: string, options: { signal: AbortSignal; viewportWidth?: number; viewportHeight?: number }) =>
      readViewerContent(
        connectionId,
        imagePath,
        {
          kind: "image",
          viewportWidth: options.viewportWidth,
          viewportHeight: options.viewportHeight,
        },
        { signal: options.signal, virtualSource },
        contentProviders
      ),
    [connectionId, contentProviders, virtualSource]
  );

  const {
    currentIndex,
    setCurrentIndex,
    currentPath,
    filename,
    getCachedImageSrc,
    getCachedImageBlob,
    pinCachedImage,
    imageSourceRevision,
    errorStates,
    currentImageLoadPhase,
    showLoadingSpinner,
    canRetryCurrentImage,
    markImageAsDecoded,
    markImageDecodeFailed,
    cancelCurrentImageLoad,
    retryCurrentImage,
  } = useCachedImageGallery({
    connectionId,
    images,
    gallerySourceKey: virtualSource
      ? `${virtualSource.location.providerId}:${virtualSource.location.connectionId}:${virtualSource.location.source.path}`
      : undefined,
    loadImageBlob,
    initialIndex,
    selectionKey: navigation?.selectionKey,
    onIndexChange: onCurrentIndexChange,
    isTouchDevice: isTouchDevice(),
    preloadRange: PRELOAD_COUNT,
    cacheRange: CACHE_COUNT,
  });
  const isCurrentImageUnavailable = currentImageLoadPhase === "error" || currentImageLoadPhase === "canceled";
  const unavailableImageIndex = isCurrentImageUnavailable ? currentIndex : null;
  const retainedImage =
    discreteNavigationRef.current &&
    !isCurrentImageUnavailable &&
    presentedImage?.identity === galleryIdentity &&
    (isMobile || presentedImage.index === lightboxIndex) &&
    lightboxIndex !== currentIndex
      ? presentedImage
      : null;
  const displayedIndex = retainedImage ? lightboxIndex : currentIndex;
  const displayedFilename = !retainedImage
    ? filename
    : isMobile
      ? (images[displayedIndex]?.split("/").pop() ?? filename)
      : retainedImage.filename;
  useViewerDocumentTitle(displayedFilename);
  const viewerSessionMetaRef = useRef({
    filename,
    gallerySize: images.length,
  });
  const [imageLoadingFeedbackStage, setImageLoadingFeedbackStage] = useState<ImageLoadingFeedbackStage>("spinner");
  const isCurrentImageLoading = currentImageLoadPhase === "fetching" || currentImageLoadPhase === "decoding";
  const isCurrentImageReady = currentImageLoadPhase === "ready" && Boolean(getCachedImageSrc(currentIndex));
  const imageControlsReady = isMobile
    ? isCurrentImageReady
    : retainedImage !== null || (isCurrentImageReady && lightboxIndex === currentIndex);
  const viewTransformIndex = isMobile ? currentIndex : displayedIndex;
  const deleteAction = useViewerDeleteAction(
    !isTransitioning &&
      !isReadOnly &&
      !virtualSource &&
      isCurrentImageReady &&
      lightboxIndex === currentIndex &&
      currentIndex === initialIndex &&
      currentPath === path
      ? onDeleteRequest
      : undefined
  );
  const targetSource = getCachedImageSrc(currentIndex);
  // biome-ignore lint/correctness/useExhaustiveDependencies: route index changes do not replace the gallery session.
  useLayoutEffect(() => {
    discreteNavigationRef.current = false;
    setLightboxIndex(initialIndex);
    presentedImageRef.current?.release();
    presentedImageRef.current = null;
    setPresentedImage(null);
    setEndIntent(false);
    endRequestRef.current = null;
  }, [galleryIdentity]);

  useLayoutEffect(() => {
    if (isCurrentImageUnavailable) {
      if (presentedImageRef.current) {
        presentedImageRef.current.release();
        presentedImageRef.current = null;
        setPresentedImage(null);
      }
      return;
    }
    // Keep the old source pinned until the carousel presents the decoded replacement.
    if (!isCurrentImageReady || !targetSource || (!isMobile && lightboxIndex !== currentIndex)) return;
    const blob = getCachedImageBlob(currentIndex);
    if (!blob) return;
    const previous = presentedImageRef.current;
    if (previous?.identity === galleryIdentity && previous.index === currentIndex && previous.blob === blob) return;
    const next = {
      identity: galleryIdentity,
      index: currentIndex,
      path: currentPath,
      filename,
      source: targetSource,
      blob,
      release: pinCachedImage(currentIndex),
    };
    presentedImageRef.current = next;
    setPresentedImage(next);
    previous?.release();
  }, [
    currentIndex,
    currentPath,
    filename,
    galleryIdentity,
    getCachedImageBlob,
    isCurrentImageReady,
    isCurrentImageUnavailable,
    isMobile,
    lightboxIndex,
    targetSource,
    pinCachedImage,
  ]);

  useEffect(
    () => () => {
      const previous = presentedImageRef.current;
      previous?.release();
      presentedImageRef.current = null;
    },
    []
  );

  useLayoutEffect(() => {
    if (currentIndex === lightboxIndex) return;
    if (isCurrentImageUnavailable) {
      setLightboxIndex(currentIndex);
      return;
    }
    if (discreteNavigationRef.current && !isCurrentImageReady) return;
    const distance = currentIndex - lightboxIndex;
    if (discreteNavigationRef.current && Math.abs(distance) === 1 && navigationDuration > 0 && controllerRef.current) {
      if (distance > 0) controllerRef.current.next();
      else controllerRef.current.prev();
    } else {
      setLightboxIndex(currentIndex);
    }
  }, [currentIndex, isCurrentImageReady, isCurrentImageUnavailable, lightboxIndex, navigationDuration, setLightboxIndex]);
  const currentImageError = errorStates.get(currentIndex) ?? null;
  const imageDecodeChecksRef = useRef({ connectionId, path: currentPath, contentProviders, requests: new Map<string, AbortController>() });
  useEffect(() => {
    const checks = { connectionId, path: currentPath, contentProviders, requests: new Map<string, AbortController>() };
    imageDecodeChecksRef.current = checks;
    return () => {
      for (const controller of checks.requests.values()) controller.abort();
      checks.requests.clear();
    };
  }, [connectionId, currentPath, contentProviders]);
  const displayedBlob = isCurrentImageReady ? getCachedImageBlob(currentIndex) : undefined;
  const displayedShareFile = useMemo(
    () => (displayedBlob ? createDisplayedShareFile(displayedBlob, filename) : null),
    [displayedBlob, filename]
  );
  const nativeSharing = useViewerSharing({
    entryPoint: "image",
    identity: `${connectionId}:${currentPath}`,
    enabled: shareEnabled,
    file: displayedShareFile,
    source: "displayed-resource",
  });

  useEffect(() => {
    viewerSessionMetaRef.current = {
      filename,
      gallerySize: images.length,
    };
  }, [filename, images.length]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new gallery resets the view even when its index is unchanged.
  useLayoutEffect(() => {
    if (viewTransformIndex < 0) {
      return;
    }

    setRotate(0);
    setHideControls(false);
    zoomRef.current?.changeZoom(1, true);
  }, [viewTransformIndex, galleryIdentity]);

  // The active image index deliberately restarts the staged feedback timer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: currentIndex is an intentional timer reset trigger.
  useEffect(() => {
    setImageLoadingFeedbackStage("spinner");
    const phaseTimer = window.setTimeout(() => setImageLoadingFeedbackStage("phase"), IMAGE_LOADING_PHASE_DELAY_MS);
    const slowTimer = window.setTimeout(() => setImageLoadingFeedbackStage("slow"), IMAGE_LOADING_SLOW_DELAY_MS);

    return () => {
      window.clearTimeout(phaseTimer);
      window.clearTimeout(slowTimer);
    };
  }, [currentIndex]);

  useEffect(() => {
    const meta = viewerSessionMetaRef.current;

    if (sessionId) {
      const pendingTimer = viewerSessionCloseTimers.get(sessionId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        viewerSessionCloseTimers.delete(sessionId);
      }

      if (!activeViewerSessions.has(sessionId)) {
        activeViewerSessions.add(sessionId);
        logInfo("Image viewer opened", meta);
      }
    } else {
      logInfo("Image viewer opened", meta);
    }

    return () => {
      if (sessionId) {
        const timer = setTimeout(() => {
          logInfo("Image viewer closed");
          viewerSessionCloseTimers.delete(sessionId);
          activeViewerSessions.delete(sessionId);
        }, 0);
        viewerSessionCloseTimers.set(sessionId, timer);
      } else {
        logInfo("Image viewer closed");
      }
    };
  }, [sessionId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: source revision tracks the mutable cache.
  const slides: LightboxImageSlide[] = useMemo(
    () =>
      images.map((imagePath, index) => ({
        type: "image",
        src:
          (index === unavailableImageIndex
            ? undefined
            : presentedImage?.identity === galleryIdentity && presentedImage.index === index
              ? presentedImage.source
              : getCachedImageSrc(index)) ?? TRANSPARENT_PIXEL,
        alt: imagePath.split("/").pop() ?? imagePath,
        imageIndex: index,
        originalPath: imagePath,
      })),
    [images, imageSourceRevision, presentedImage, galleryIdentity, getCachedImageSrc, unavailableImageIndex]
  );

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  /** Closes the viewer when the capture-phase shortcut can handle Escape. */
  const handleEscape = useCallback(
    (_event?: KeyboardEvent) => {
      onClose();
    },
    [onClose]
  );

  /**
   * Handles Escape not already consumed by a capture-phase shortcut or child.
   * 1. If a toolbar button/input has focus → blur it (hide focus ring)
   * 2. Otherwise → close the viewer
   */
  const handlePaperKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== "Escape" || !isEventInKeyboardShortcutScope(event.nativeEvent, shortcutScope)) return;
      event.preventDefault();
      if (blurActiveToolbarControl()) return;
      onClose();
    },
    [onClose, shortcutScope]
  );

  const handleViewChange = useCallback(
    ({ index }: { index: number }) => {
      setLightboxIndex(index);
      if (!discreteNavigationRef.current && index !== currentIndex) {
        setCurrentIndex(index);
      }
    },
    [currentIndex, setCurrentIndex, setLightboxIndex]
  );

  const handleZoomChange = useCallback(({ zoom }: { zoom: number }) => {
    const zoomedIn = zoom > 1.01;
    setZoomed(zoomedIn);
    setHideControls(zoomedIn && document.fullscreenElement === dialogRef.current);
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (document.fullscreenElement !== dialogRef.current) setHideControls(false);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  const downloadPath = !isMobile && retainedImage ? retainedImage.path : currentPath;
  const downloadFilename = !isMobile && retainedImage ? retainedImage.filename : filename;
  const handleDownload = useCallback(async () => {
    try {
      if (virtualSource) {
        downloadViewerBlob(await readVirtualContent(virtualSource, downloadPath, { download: true }, contentProviders), downloadFilename);
        return;
      }
      downloadViewerBlob(
        await readViewerContent(connectionId, downloadPath, { kind: "raw" }, { download: true }, contentProviders),
        downloadFilename
      );
    } catch (err) {
      logError("Failed to download file", { error: err, path: downloadPath, connectionId });
    }
  }, [connectionId, contentProviders, downloadPath, downloadFilename, virtualSource]);

  const handleRotateLeft = useCallback(() => {
    setRotate((value) => value - 90);
  }, []);

  const handleRotateRight = useCallback(() => {
    setRotate((value) => value + 90);
  }, []);

  const handleZoomIn = useCallback(() => {
    zoomRef.current?.zoomIn();
  }, []);

  const handleZoomOut = useCallback(() => {
    zoomRef.current?.zoomOut();
  }, []);

  const handleZoomReset = useCallback(() => {
    zoomRef.current?.changeZoom(1, true);
    setHideControls(false);
  }, []);

  const handleShowHelp = useCallback(() => {
    setShowHelp(true);
  }, []);

  const requestImage = useCallback(
    (index: number, discrete = true) => {
      setEndIntent(false);
      endRequestRef.current = null;
      setEndError(null);
      discreteNavigationRef.current = discrete;
      setNavigationDuration(discrete && transitionSetting.confirmedValue !== "carousel" ? 0 : IMAGE_SWIPE_DURATION_MS);
      setCurrentIndex(index);
    },
    [setCurrentIndex, transitionSetting.confirmedValue]
  );

  const handleNavigateNext = useCallback(() => {
    const discrete = !toolbarTouchRef.current;
    toolbarTouchRef.current = false;
    if (currentIndex < images.length - 1) {
      requestImage(currentIndex + 1, discrete);
      return;
    }

    if (hasMoreItems && !isLoadingMoreItems) {
      onLoadMoreItems?.();
    }
  }, [currentIndex, hasMoreItems, images.length, isLoadingMoreItems, onLoadMoreItems, requestImage]);

  const handleNavigatePrevious = useCallback(() => {
    if (currentIndex > 0) {
      requestImage(currentIndex - 1, !toolbarTouchRef.current);
    }
    toolbarTouchRef.current = false;
  }, [currentIndex, requestImage]);

  const handleLastImage = useCallback(() => {
    if (hasMoreItems && onLoadMoreItems) {
      setEndError(null);
      setEndIntent(true);
    } else {
      requestImage(images.length - 1);
    }
  }, [hasMoreItems, images.length, onLoadMoreItems, requestImage]);

  useEffect(() => {
    if (!endIntent) return;
    if (!hasMoreItems) {
      requestImage(images.length - 1);
      return;
    }
    if (isLoadingMoreItems) {
      if (endRequestRef.current) endRequestRef.current.loadingSeen = true;
      return;
    }
    const previous = endRequestRef.current;
    if (previous?.loadingSeen && loadMoreError) {
      setEndIntent(false);
      endRequestRef.current = null;
      setEndError(`${loadMoreError} Try End again or select another image.`);
      return;
    }
    if (previous && !previous.loadingSeen) return;
    endRequestRef.current = { length: images.length, loadingSeen: false };
    onLoadMoreItems?.();
  }, [endIntent, hasMoreItems, images.length, isLoadingMoreItems, loadMoreError, onLoadMoreItems, requestImage]);

  useEffect(() => {
    if (!endIntent && !loadMoreError && currentIndex === images.length - 1 && hasMoreItems && !isLoadingMoreItems) {
      onLoadMoreItems?.();
    }
  }, [currentIndex, endIntent, hasMoreItems, images.length, isLoadingMoreItems, loadMoreError, onLoadMoreItems]);

  const handleToggleFullscreen = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog?.requestFullscreen) return;
    const operation = document.fullscreenElement === dialog ? document.exitFullscreen() : dialog.requestFullscreen();
    void operation.catch((error: unknown) => logError("Could not change image viewer fullscreen mode", { error }));
  }, []);

  const renderSlideContainer = useCallback(
    ({ children }: { children?: React.ReactNode }) => (
      <Box
        sx={{
          width: "100%",
          height: "100%",
          transform: `rotate(${rotate}deg)`,
        }}
      >
        {children}
      </Box>
    ),
    [rotate]
  );

  const renderSlideHeader = useCallback(
    ({ slide }: { slide: Slide }) => {
      const typedSlide = slide as LightboxImageSlide;
      const imageIndex = typedSlide.imageIndex;
      const isCurrentSlide = imageIndex === lightboxIndex;

      return (
        <>
          {isCurrentSlide && isCurrentImageLoading && showLoadingSpinner && (
            <Box
              data-testid="image-loading-overlay"
              sx={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                zIndex: 3,
                color: toolbarText,
              }}
            >
              <CircularProgress sx={{ color: toolbarText }} />
              {imageLoadingFeedbackStage !== "spinner" && (
                <Box
                  role="status"
                  aria-live="polite"
                  data-testid="image-loading-status"
                  sx={{
                    position: "absolute",
                    top: "calc(50% + 28px)",
                    textAlign: "center",
                    px: 2,
                  }}
                >
                  <Typography>
                    {currentImageLoadPhase === "decoding" ? "Rendering image" : "Preparing image"}: {filename}
                  </Typography>
                  {imageLoadingFeedbackStage === "slow" && (
                    <>
                      <Typography variant="body2">{t("viewer.slowImage")}</Typography>
                      <Button color="inherit" size="small" onClick={cancelCurrentImageLoad}>
                        {t("common.actions.cancel")}
                      </Button>
                    </>
                  )}
                </Box>
              )}
            </Box>
          )}

          {isCurrentSlide && imageIndex === currentIndex && currentImageError && (
            <Box
              sx={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                zIndex: 3,
                pointerEvents: "none",
              }}
            >
              <Box
                sx={{
                  color: "error.main",
                  textAlign: "center",
                  px: 2,
                  pointerEvents: "auto",
                }}
              >
                <Typography>{currentImageError}</Typography>
                {canRetryCurrentImage && (
                  <Button color="inherit" size="small" onClick={retryCurrentImage}>
                    {t("common.actions.retry")}
                  </Button>
                )}
              </Box>
            </Box>
          )}
        </>
      );
    },
    [
      cancelCurrentImageLoad,
      canRetryCurrentImage,
      currentImageError,
      currentImageLoadPhase,
      currentIndex,
      lightboxIndex,
      filename,
      imageLoadingFeedbackStage,
      isCurrentImageLoading,
      retryCurrentImage,
      showLoadingSpinner,
      t,
      toolbarText,
    ]
  );

  const imageProps = useCallback(
    (slide: Slide) => {
      const typedSlide = slide as LightboxImageSlide;
      const source = getCachedImageSrc(typedSlide.imageIndex);

      return {
        style: {
          maxWidth: "100%",
          maxHeight: "100%",
        },
        onLoadCapture: () => {
          if (source && typedSlide.src === source) {
            markImageAsDecoded(typedSlide.imageIndex, source);
          }
        },
        onErrorCapture: () => {
          if (source && typedSlide.src === source) {
            markImageDecodeFailed(typedSlide.imageIndex, source);
            if (imageDecodeChecksRef.current.requests.has(source)) return;
            const controller = new AbortController();
            imageDecodeChecksRef.current.requests.set(source, controller);
            const imagePath = images[typedSlide.imageIndex];
            if (!imagePath) return;
            const isCurrent = () => !controller.signal.aborted && getCachedImageSrc(typedSlide.imageIndex) === source;
            void verifyViewerSourceAfterFailure(
              connectionId,
              imagePath,
              virtualSource,
              contentProviders,
              isCurrent,
              controller.signal
            ).then((message) => {
              if (message && isCurrent()) markImageDecodeFailed(typedSlide.imageIndex, source, message);
            });
          }
        },
      };
    },
    [connectionId, contentProviders, images, virtualSource, getCachedImageSrc, markImageAsDecoded, markImageDecodeFailed]
  );

  const imageShortcuts = useMemo(
    () => [
      ...(deleteAction ? [deleteAction.shortcut] : []),
      { ...COMMON_SHORTCUTS.FIRST_IMAGE, handler: () => requestImage(0) },
      { ...COMMON_SHORTCUTS.LAST_IMAGE, handler: handleLastImage },
      {
        ...COMMON_SHORTCUTS.DOWNLOAD,
        handler: handleDownload,
        enabled: imageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ZOOM_IN,
        handler: handleZoomIn,
        enabled: imageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ZOOM_OUT,
        handler: handleZoomOut,
        enabled: imageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ZOOM_RESET,
        handler: handleZoomReset,
        enabled: imageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ROTATE_RIGHT,
        handler: handleRotateRight,
        enabled: imageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.ROTATE_LEFT,
        handler: handleRotateLeft,
        enabled: imageControlsReady,
      },
      {
        ...VIEWER_SHORTCUTS.FULLSCREEN,
        handler: handleToggleFullscreen,
        enabled: imageControlsReady,
      },
      {
        ...COMMON_SHORTCUTS.CLOSE,
        handler: handleEscape,
      },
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
      requestImage,
      handleLastImage,
      handleEscape,
      handleRotateLeft,
      handleRotateRight,
      handleShowHelp,
      handleToggleFullscreen,
      handleZoomIn,
      handleZoomOut,
      handleZoomReset,
      imageControlsReady,
    ]
  );

  useKeyboardShortcuts({
    active: !showHelp,
    shortcuts: imageShortcuts,
  });

  const handleDialogClose = useCallback(
    (_event: unknown, reason: string) => {
      if (reason === "escapeKeyDown") {
        return;
      }

      handleClose();
    },
    [handleClose]
  );

  return (
    <>
      {/* Full-screen dialog overlay — consistent with PDFViewer and MarkdownViewer.
          Provides built-in focus trapping, aria-modal, and portal isolation. */}
      <Dialog
        ref={dialogRef}
        aria-busy={isTransitioning}
        open
        onClose={handleDialogClose}
        maxWidth={false}
        fullScreen
        disableEnforceFocus // yarl lightbox manages its own focus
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
            onKeyDownCapture: (event: React.KeyboardEvent) => {
              toolbarTouchRef.current = false;
              if (
                !isEventInKeyboardShortcutScope(event.nativeEvent, shortcutScope) ||
                showHelp ||
                isTransitioning ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
              )
                return;
              if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                if ((zoomRef.current?.zoom ?? 1) > 1) return;
                event.preventDefault();
                event.stopPropagation();
                requestImage(Math.max(0, Math.min(images.length - 1, currentIndex + (event.key === "ArrowRight" ? 1 : -1))));
              }
            },
            sx: {
              backgroundColor: viewerBg,
              boxShadow: "none",
              margin: 0,
              width: "100dvw",
              maxWidth: "100dvw",
              height: "100dvh",
              maxHeight: "100dvh",
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
            },
          },
        }}
      >
        {/* Our toolbar at top */}
        {(!hideControls || isMobile) && (
          <Box
            onPointerDownCapture={(event) => {
              toolbarTouchRef.current = event.pointerType === "touch";
            }}
            onPointerCancelCapture={() => {
              toolbarTouchRef.current = false;
            }}
            sx={{
              flexShrink: 0,
              zIndex: 10,
            }}
          >
            <ViewerControls
              filename={displayedFilename}
              filenameAdornment={readOnlyIndicator}
              phoneStatus={{ readOnly: Boolean(isReadOnly || virtualSource) }}
              phoneActions={[
                ...(zoomed
                  ? [
                      {
                        id: "reset-image-zoom",
                        kind: "icon" as const,
                        icon: <FitScreen fontSize="small" />,
                        label: t("viewer.shortcuts.resetZoom"),
                        onClick: handleZoomReset,
                        disabled: !isCurrentImageReady,
                      },
                    ]
                  : []),
              ]}
              contentRef={contentRef}
              toolbarBackground={toolbarBg}
              toolbarText={toolbarText}
              config={{
                navigation: images.length > 1,
                zoom: true,
                rotation: true,
                download: true,
                share: shareEnabled,
              }}
              onClose={handleClose}
              actions={deleteAction ? [deleteAction.action] : undefined}
              reserveDelete={canDelete && !isReadOnly && !virtualSource}
              navigation={{
                currentIndex,
                displayedIndex,
                totalItems: images.length,
                reservePosition: reserveGalleryPosition,
                onNext: handleNavigateNext,
                onPrevious: handleNavigatePrevious,
              }}
              zoom={{
                onZoomIn: handleZoomIn,
                onZoomOut: handleZoomOut,
              }}
              rotation={{
                onRotateLeft: handleRotateLeft,
                onRotateRight: handleRotateRight,
              }}
              onDownload={handleDownload}
              onShare={nativeSharing.shareFile}
              shareDisabled={nativeSharing.sharing || !nativeSharing.ready}
              controlsDisabled={!imageControlsReady}
              navigationDisabled={false}
              downloadDisabled={!imageControlsReady}
            />
          </Box>
        )}

        {nativeSharing.failureDialog}
        {endError && (
          <Typography role="alert" sx={{ color: toolbarText, px: 2 }}>
            {endError}
          </Typography>
        )}

        {/* Lightbox container - fills remaining space below toolbar */}
        <Box
          ref={portalRef}
          tabIndex={-1}
          className={currentImageError ? "image-viewer-load-error" : undefined}
          onPointerDownCapture={(event) => {
            if (event.target instanceof Element && event.target.closest(`button, [${KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE}]`)) return;
            setEndIntent(false);
            endRequestRef.current = null;
            if (discreteNavigationRef.current) {
              discreteNavigationRef.current = false;
              setEndIntent(false);
              endRequestRef.current = null;
              setCurrentIndex(lightboxIndex);
            }
          }}
          onWheelCapture={(event) => {
            if (event.target instanceof Element && event.target.closest(`[${KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE}]`)) return;
            if (event.deltaX && discreteNavigationRef.current) {
              discreteNavigationRef.current = false;
              setEndIntent(false);
              endRequestRef.current = null;
              setCurrentIndex(lightboxIndex);
            }
          }}
          onKeyDownCapture={(event) => {
            if (!isEventInKeyboardShortcutScope(event.nativeEvent, shortcutScope)) return;
            if (
              (isTransitioning && event.key !== "Escape") ||
              (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight"))
            ) {
              event.stopPropagation();
            }
          }}
          sx={{
            flex: 1,
            position: "relative",
            pointerEvents: isTransitioning ? "none" : undefined,
          }}
        >
          {portalElement && (
            <Lightbox
              open={true}
              close={handleClose}
              index={lightboxIndex}
              slides={slides}
              portal={{ root: portalElement }}
              noScroll={{ disabled: true }} // Dialog handles scroll lock
              render={{
                slideContainer: renderSlideContainer,
                slideHeader: renderSlideHeader,
                buttonPrev: () => null,
                buttonNext: () => null,
                buttonClose: () => null,
                iconPrev: () => null,
                iconNext: () => null,
                controls: () => null, // Controls rendered in our custom toolbar
              }}
              toolbar={{ buttons: [] }}
              controller={{ ref: controllerRef, focus: true, closeOnEscape: false }} // The viewer owns Escape dismissal.
              carousel={{
                finite: true,
                padding: 0,
                spacing: SLIDE_GAP_PX,
                imageFit: "contain",
                preload: PRELOAD_COUNT,
                imageProps,
              }}
              animation={{
                fade: 0,
                swipe: IMAGE_SWIPE_DURATION_MS,
                navigation: navigationDuration,
              }}
              styles={{
                root: {
                  backgroundColor: `${viewerBg} !important`,
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: 0,
                  right: 0,
                },
                navigationPrev: {
                  backgroundColor: `${viewerBg} !important`,
                },
                navigationNext: {
                  backgroundColor: `${viewerBg} !important`,
                },
                toolbar: {
                  display: "none", // Hide library's default toolbar
                },
                slide: {
                  // Allow images to scale up to fill viewport (removes library's default max-width/max-height limits)
                  maxWidth: "100% !important",
                  maxHeight: "100% !important",
                },
              }}
              on={{
                view: handleViewChange,
                zoom: handleZoomChange,
              }}
              plugins={[Zoom]}
              zoom={{
                ref: zoomRef,
                scrollToZoom: true, // Allow scroll wheel to zoom
                pinchZoomV4: true,
                maxZoomPixelRatio: 3, // Allow up to 3x upscaling for closer inspection
              }}
            />
          )}
          {retainedImage && targetSource && (
            <img
              key={targetSource}
              src={targetSource}
              alt=""
              aria-hidden="true"
              data-testid="pending-image-decode"
              style={{ position: "absolute", width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
              onLoad={(event) => {
                const image = event.currentTarget;
                const index = currentIndex;
                void (image.decode ? image.decode() : Promise.resolve()).then(
                  () => markImageAsDecoded(index, targetSource),
                  () => markImageDecodeFailed(index, targetSource)
                );
              }}
              onError={() => markImageDecodeFailed(currentIndex, targetSource)}
            />
          )}
        </Box>
      </Dialog>

      <KeyboardShortcutsHelp
        open={showHelp}
        container={viewerFullscreenContainer}
        onClose={() => setShowHelp(false)}
        shortcuts={imageShortcuts}
        title={t("keyboardShortcutsHelp.titles.imageViewer")}
      />
    </>
  );
};
export default memo(ImageViewer);
