import { Refresh } from "@mui/icons-material";
import { Box, LinearProgress } from "@mui/material";
import { type ReactNode, useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { NOTICE_DURATION_MS, type OperationNotice as ViewerNotice } from "../OperationNotifications";
import { ViewerProgressOverlay } from "./ViewerProgressOverlay";

export {
  type OperationNotice as ViewerNotice,
  OperationNotifications as ViewerNotifications,
  useOperationError as useViewerOperationError,
} from "../OperationNotifications";

export type ViewerReadOnlyReason = "read-only" | "locked" | "permission-denied" | "unsupported" | "unavailable" | "lost" | "conflict";

export const VIEWER_LOCK_NOTICE_DURATION_MS = NOTICE_DURATION_MS.editor;
export const VIEWER_EDIT_HEARTBEAT_MS = 30_000;
export const VIEWER_EDIT_HEARTBEAT_FAILURE_THRESHOLD = 3;
const VIEWER_PROGRESS_DELAY_MS = 200;
const PROGRESS_LINE_HEIGHT_PX = 3;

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

export function ViewerProgress({
  message,
  suppressed = false,
  detail,
  action,
  testId,
  dimBackground,
  variant = "overlay",
}: {
  message: string | null;
  suppressed?: boolean;
  detail?: string;
  action?: ReactNode;
  testId?: string;
  dimBackground?: boolean;
  /** A line keeps the document readable. Screen readers get the message in both variants. */
  variant?: "overlay" | "line";
}) {
  const pending = message !== null;
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!pending) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), VIEWER_PROGRESS_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pending]);

  if (!visible || !pending || suppressed) return null;

  if (variant === "line") {
    return (
      <Box
        role="status"
        aria-label={message}
        sx={{ position: "absolute", inset: "0 0 auto", zIndex: 3, pointerEvents: "none", "@media print": { display: "none" } }}
      >
        <LinearProgress aria-hidden="true" sx={{ height: PROGRESS_LINE_HEIGHT_PX }} />
      </Box>
    );
  }

  return <ViewerProgressOverlay message={message} detail={detail} action={action} testId={testId} dimBackground={dimBackground} />;
}
