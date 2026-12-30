import CloseIcon from "@mui/icons-material/Close";
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Stack, Typography } from "@mui/material";
import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { COMMON_SHORTCUTS } from "../../config/keyboardShortcuts";
import type { NoteCommandId } from "../../config/viewerCommands";
import { KeyboardShortcutScopeContext, useKeyboardShortcutScope, useKeyboardShortcuts } from "../../hooks/useKeyboardShortcuts";
import type { ViewerNavigation } from "../../hooks/useRoutedViewerEditing";
import { translate } from "../../i18n";
import {
  type ContentProviderRegistry,
  ContentProviderRegistryContext,
  type VirtualItemHandle,
} from "../../pages/FileBrowser/contentProviders";
import { logger } from "../../services/logger";
import { PhysicalFileRequestError } from "../../utils/apiErrors";
import type { ViewerComponentLoadResult, ViewerComponent as ViewerComponentType, ViewerId } from "../../utils/FileTypeRegistry";
import { getViewerComponentLoadResult, getViewerLoadErrorDiagnostics } from "../../utils/FileTypeRegistry";
import { settingsSubduedIconButtonSx, settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import type { MarkdownDocument } from "../Viewer/markdownDocument";

interface DynamicViewerProps {
  isPending?: boolean;
  connectionId: string;
  isReadOnly?: boolean;
  viewInfo: {
    path: string;
    fileSize?: number;
    fileModifiedAt?: string;
    mimeType: string;
    viewerId?: ViewerId;
    virtualSource?: VirtualItemHandle;
    noteCommand?: NoteCommandId;
    document?: MarkdownDocument;
    images?: string[];
    currentIndex?: number;
    sessionId: string;
  };
  onClose: () => void;
  onDeleteRequest?: () => void;
  canDelete?: boolean;
  deletePending?: boolean;
  onIndexChange?: (index: number) => void;
  hasMoreItems?: boolean;
  isLoadingMoreItems?: boolean;
  loadMoreError?: string | null;
  onLoadMoreItems?: () => void;
  contentProviders: ContentProviderRegistry;
  navigation?: ViewerNavigation;
}

type DynamicViewerLoadState =
  | { status: "loading" }
  | { status: "loaded"; component: ViewerComponentType; viewerKey: string }
  | { status: "unsupported" }
  | { status: "failed"; error: unknown };

/** These viewers keep the state of one document, so another document needs a new viewer. */
const isDocumentViewer = (viewerId: ViewerId | undefined): boolean => viewerId === "text" || viewerId === "markdown" || viewerId === "base";

function getViewerLoadFailureMessage(error: unknown): string {
  if (error instanceof PhysicalFileRequestError) return error.message;
  if (error instanceof Error && error.message.trim()) {
    return translate("viewer.fallback.failedMessageWithError", { message: error.message.trim() });
  }

  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) {
      return translate("viewer.fallback.failedMessageWithError", { message: message.trim() });
    }
  }

  return translate("viewer.fallback.failedMessageGeneric");
}

interface ViewerFallbackDialogProps {
  mode: "unsupported" | "failed";
  path: string;
  error?: unknown;
  onClose: () => void;
  onRetry?: () => void;
}

export function ViewerFallbackDialog({ mode, path, error, onClose, onRetry }: ViewerFallbackDialogProps) {
  const { t } = useTranslation();
  const filename = path.split("/").pop() || path;
  const message = mode === "failed" ? getViewerLoadFailureMessage(error) : t("viewer.fallback.unsupportedMessage");

  return (
    <Dialog open={true} onClose={onClose} fullScreen disableRestoreFocus aria-labelledby="viewer-fallback-title">
      <DialogTitle id="viewer-fallback-title" sx={{ pr: 7 }}>
        {mode === "failed" ? t("viewer.fallback.failedTitle") : t("viewer.fallback.unsupportedTitle")}
        <IconButton
          aria-label={t("viewer.fallback.closeAriaLabel")}
          onClick={onClose}
          size="small"
          sx={{ position: "absolute", top: 12, right: 12, ...settingsSubduedIconButtonSx }}
        >
          <CloseIcon />
        </IconButton>
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ maxWidth: 640, pt: 1 }}>
          <Typography variant="h6">{filename}</Typography>
          <Alert severity={mode === "failed" ? "warning" : "info"}>{message}</Alert>
          <Box>
            <Typography variant="body2" sx={{ color: "text.secondary" }}>
              {t("viewer.fallback.stillAvailable")}
            </Typography>
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions>
        {mode === "failed" && onRetry ? (
          <Button onClick={onRetry} variant="outlined" sx={settingsUtilityButtonSx}>
            {t("viewer.fallback.retry")}
          </Button>
        ) : null}
        <Button variant="contained" onClick={onClose}>
          {t("common.actions.close")}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function PendingViewerShortcuts({ onClose }: { onClose: () => void }) {
  useKeyboardShortcuts({ shortcuts: [{ ...COMMON_SHORTCUTS.CLOSE, handler: onClose, allowInInput: true }] });
  return null;
}

export const DynamicViewer = memo(function DynamicViewer(props: DynamicViewerProps) {
  const { viewInfo, onClose, isPending = false } = props;
  const viewerKey = viewInfo.viewerId ?? viewInfo.mimeType;
  const [loadState, setLoadState] = useState<DynamicViewerLoadState>({ status: "loading" });
  const [retryToken, setRetryToken] = useState(0);
  const latestViewInfoRef = useRef(viewInfo);
  const presentation = useRef(props);
  const isTransitioning = isPending || (loadState.status === "loaded" && loadState.viewerKey !== viewerKey);
  const pendingShortcutScope = useKeyboardShortcutScope(isTransitioning);
  const isReplacement = useRef(false);
  useEffect(() => {
    if (loadState.status === "loaded") isReplacement.current = true;
  }, [loadState.status]);

  latestViewInfoRef.current = viewInfo;

  useEffect(() => {
    let mounted = true;
    const loadAttempt = retryToken;
    const { path: requestedPath, sessionId: requestedSessionId, mimeType, viewerId } = latestViewInfoRef.current;

    logger.info(
      "DynamicViewer: Loading viewer component",
      {
        loadAttempt,
        mimeType,
        sessionId: requestedSessionId,
      },
      "viewer"
    );

    getViewerComponentLoadResult(mimeType, viewerId).then((result: ViewerComponentLoadResult) => {
      if (mounted) {
        logger.info("DynamicViewer: Viewer component loaded", {
          mimeType,
          viewerId,
          componentFound: result.status === "loaded",
          resultStatus: result.status,
          sessionId: requestedSessionId,
        });
        if (result.status === "loaded") {
          setLoadState({ status: "loaded", component: result.component, viewerKey });
        } else if (result.status === "failed") {
          logger.error(
            "DynamicViewer: Viewer component failed to load",
            {
              loadAttempt,
              mimeType,
              path: requestedPath,
              sessionId: requestedSessionId,
              viewerId,
              online: typeof navigator !== "undefined" ? navigator.onLine : undefined,
              pageUrl: typeof window !== "undefined" ? window.location.href : undefined,
              ...getViewerLoadErrorDiagnostics(result.error),
            },
            "viewer",
            result.error instanceof Error ? result.error : undefined
          );
          setLoadState({ status: "failed", error: result.error });
        } else {
          setLoadState({ status: "unsupported" });
        }
      }
    });

    return () => {
      mounted = false;
    };
  }, [retryToken, viewerKey]);

  useEffect(() => {
    if (loadState.status !== "loaded") {
      return;
    }

    logger.debug(
      "DynamicViewer: Rendering viewer component",
      {
        index: viewInfo.currentIndex,
        path: viewInfo.path,
        mimeType: viewInfo.mimeType,
        sessionId: viewInfo.sessionId,
      },
      "viewer"
    );
  }, [loadState, viewInfo.mimeType, viewInfo.path, viewInfo.currentIndex, viewInfo.sessionId]);

  if (loadState.status === "failed") {
    return (
      <ViewerFallbackDialog
        mode="failed"
        path={viewInfo.path}
        error={loadState.error}
        onClose={onClose}
        onRetry={() => setRetryToken((value) => value + 1)}
      />
    );
  }

  if (loadState.status === "unsupported") {
    return <ViewerFallbackDialog mode="unsupported" path={viewInfo.path} onClose={onClose} />;
  }

  if (loadState.status !== "loaded") {
    logger.debug(
      "DynamicViewer: Viewer component still loading",
      {
        mimeType: viewInfo.mimeType,
        sessionId: viewInfo.sessionId,
      },
      "viewer"
    );
    return null;
  }

  const ViewerComponent = loadState.component;
  if (!isTransitioning) presentation.current = props;
  const displayed = presentation.current;
  const { connectionId, isReadOnly, onIndexChange, hasMoreItems, isLoadingMoreItems, onLoadMoreItems, contentProviders, navigation } =
    displayed;
  const displayedInfo = displayed.viewInfo;
  return (
    <ContentProviderRegistryContext.Provider value={contentProviders}>
      {isTransitioning ? (
        <KeyboardShortcutScopeContext.Provider value={pendingShortcutScope}>
          <PendingViewerShortcuts onClose={onClose} />
        </KeyboardShortcutScopeContext.Provider>
      ) : null}
      <ViewerComponent
        key={isDocumentViewer(displayedInfo.viewerId) ? `${connectionId}:${displayedInfo.path}` : undefined}
        connectionId={connectionId}
        path={displayedInfo.path}
        fileSize={displayedInfo.fileSize}
        fileModifiedAt={displayedInfo.fileModifiedAt}
        initialNoteCommand={displayedInfo.noteCommand}
        initialDocument={displayedInfo.document}
        isReplacement={isReplacement.current}
        onClose={onClose}
        onDeleteRequest={isTransitioning ? undefined : displayed.onDeleteRequest}
        canDelete={displayed.canDelete}
        deletePending={props.deletePending}
        isReadOnly={isReadOnly}
        isTransitioning={isTransitioning}
        virtualSource={displayedInfo.virtualSource}
        hasMoreItems={hasMoreItems}
        isLoadingMoreItems={isLoadingMoreItems}
        loadMoreError={displayed.loadMoreError}
        onLoadMoreItems={isTransitioning ? undefined : onLoadMoreItems}
        images={displayedInfo.images}
        currentIndex={displayedInfo.currentIndex}
        onCurrentIndexChange={isTransitioning ? undefined : onIndexChange}
        sessionId={displayedInfo.sessionId}
        navigation={
          navigation
            ? {
                ...navigation,
                ...(isTransitioning ? { mode: "view", onModeChange: () => {} } : {}),
              }
            : navigation
        }
      />
    </ContentProviderRegistryContext.Provider>
  );
});
