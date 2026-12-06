import { Box, CircularProgress, Typography } from "@mui/material";
import { visuallyHidden } from "@mui/utils";
import type { CSSProperties, ReactNode, Ref } from "react";

const VIEWER_PROGRESS_SPINNER_SIZE = 40;
const SPINNER_RADIUS = VIEWER_PROGRESS_SPINNER_SIZE / 2;
const IMAGE_PROGRESS_SCRIM = "rgba(0, 0, 0, 0.6)";

interface ViewerProgressOverlayProps {
  message: string | null;
  detail?: string;
  action?: ReactNode;
  testId?: string;
  statusTestId?: string;
  active?: boolean;
  blockPointer?: boolean;
  dimBackground?: boolean;
  ref?: Ref<HTMLDivElement>;
  style?: CSSProperties;
}

export function ViewerProgressOverlay({
  message,
  detail,
  action,
  testId,
  statusTestId,
  active = true,
  blockPointer = false,
  dimBackground = false,
  ref,
  style,
}: ViewerProgressOverlayProps) {
  return (
    <Box
      ref={ref}
      style={style}
      data-testid={testId}
      aria-hidden={!active}
      inert={!active}
      sx={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        position: "absolute",
        inset: 0,
        zIndex: 3,
        backgroundColor: dimBackground ? IMAGE_PROGRESS_SCRIM : undefined,
        pointerEvents: active && blockPointer ? "auto" : "none",
        "@media print": { display: "none" },
      }}
    >
      <CircularProgress
        size={VIEWER_PROGRESS_SPINNER_SIZE}
        aria-hidden="true"
        sx={{
          "@media (prefers-reduced-motion: reduce)": { "&, & .MuiCircularProgress-circle": { animation: "none" } },
        }}
      />
      {message !== null && (
        <Box
          data-testid={statusTestId}
          sx={{
            position: "absolute",
            top: `calc(50% + ${SPINNER_RADIUS}px)`,
            insetInline: 0,
            maxHeight: `calc(50% - ${SPINNER_RADIUS}px)`,
            overflow: "auto",
            overflowWrap: "anywhere",
            textAlign: "center",
            px: 2,
            pt: 1,
            color: dimBackground ? "common.white" : undefined,
          }}
        >
          <Box role="status" aria-label={message}>
            <Typography sx={dimBackground ? visuallyHidden : undefined}>{message}</Typography>
            {detail && <Typography variant="body2">{detail}</Typography>}
          </Box>
          {action && <Box sx={{ "& > button": { pointerEvents: active ? "auto" : "none" } }}>{action}</Box>}
        </Box>
      )}
    </Box>
  );
}
