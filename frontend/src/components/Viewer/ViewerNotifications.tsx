import { Refresh } from "@mui/icons-material";
import { Box, CircularProgress } from "@mui/material";
import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { NOTICE_DURATION_MS, type OperationNotice as ViewerNotice } from "../OperationNotifications";

export {
  type OperationNotice as ViewerNotice,
  OperationNotifications as ViewerNotifications,
  useOperationError as useViewerOperationError,
} from "../OperationNotifications";

export type ViewerReadOnlyReason = "read-only" | "locked" | "permission-denied" | "unsupported" | "unavailable" | "lost" | "conflict";

export const VIEWER_LOCK_NOTICE_DURATION_MS = NOTICE_DURATION_MS.editor;
export const VIEWER_EDIT_HEARTBEAT_MS = 30_000;
export const VIEWER_EDIT_HEARTBEAT_FAILURE_THRESHOLD = 3;
const EDIT_PROGRESS_DELAY_MS = 200;
const EDIT_PROGRESS_SPINNER_SIZE = 16;

export function useViewerLockNotice(reason: ViewerReadOnlyReason | null, error: string | null, occurrence: number): ViewerNotice | null {
  const { t } = useTranslation();
  if (reason === null || reason === "conflict") return null;
  const reasonMessage = t(`viewer.text.readOnlyReasons.${reason}`);
  return {
    id: "edit-lock",
    message: error || reasonMessage,
    severity: error ? "error" : "info",
    occurrence,
    duration: VIEWER_LOCK_NOTICE_DURATION_MS,
    content: (
      <>
        {reason === "locked" ? (
          <Trans
            i18nKey="viewer.text.lockedNotification"
            components={{
              retryIcon: <Refresh fontSize="inherit" titleAccess={t("viewer.text.retryEditing")} sx={{ verticalAlign: "text-bottom" }} />,
            }}
          />
        ) : (
          reasonMessage
        )}
        {error && error !== reasonMessage ? <Box>{error}</Box> : null}
      </>
    ),
  };
}

export function ViewerEditProgress({ message }: { message: string | null }) {
  const pending = message !== null;
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!pending) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), EDIT_PROGRESS_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pending]);

  return (
    <Box
      sx={{
        position: "sticky",
        insetBlockStart: 0,
        zIndex: 1,
        height: 0,
        flexShrink: 0,
        pointerEvents: "none",
        "@media print": { display: "none" },
      }}
    >
      {visible && pending ? (
        <Box
          role="status"
          aria-label={message}
          sx={{
            position: "absolute",
            insetBlockStart: 8,
            insetInlineEnd: 8,
            maxWidth: "calc(100% - 16px)",
            display: "flex",
            alignItems: "center",
            gap: 1,
            px: 1.5,
            py: 0.75,
            borderRadius: 1,
            boxShadow: 2,
            bgcolor: "background.paper",
            color: "text.primary",
            typography: "body2",
            overflowWrap: "anywhere",
          }}
        >
          <CircularProgress
            size={EDIT_PROGRESS_SPINNER_SIZE}
            color="inherit"
            aria-hidden="true"
            sx={{ flexShrink: 0, "@media (prefers-reduced-motion: reduce)": { "&, & .MuiCircularProgress-circle": { animation: "none" } } }}
          />
          {message}
        </Box>
      ) : null}
    </Box>
  );
}
