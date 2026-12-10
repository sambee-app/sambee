import { Alert, type AlertColor, Snackbar, type SxProps, type Theme } from "@mui/material";
import type { ReactNode } from "react";

export const SETTINGS_NOTIFICATION_AUTOHIDE_MS = 6000;

export interface SettingsNotificationState {
  open: boolean;
  message: string;
  severity: AlertColor;
}

interface SettingsNotificationSnackbarProps {
  notification: SettingsNotificationState;
  onClose: () => void;
  autoHideDuration?: number;
}

interface SettingsInlineAlertProps {
  children: ReactNode;
  severity?: AlertColor;
  sx?: SxProps<Theme>;
  action?: ReactNode;
  role?: "alert" | "status";
  iconOnlyColor?: boolean;
}

const iconOnlyColorSx = {
  p: 0,
  columnGap: 1.25,
  "&&": { bgcolor: "transparent", color: "text.primary" },
  "& .MuiAlert-icon": { m: 0, py: 0, fontSize: 20 },
  "& .MuiAlert-message": { py: 0, overflowWrap: "anywhere" },
};

export function SettingsNotificationSnackbar({
  notification,
  onClose,
  autoHideDuration = SETTINGS_NOTIFICATION_AUTOHIDE_MS,
}: SettingsNotificationSnackbarProps) {
  return (
    <Snackbar
      open={notification.open}
      autoHideDuration={autoHideDuration}
      onClose={onClose}
      anchorOrigin={{ vertical: "bottom", horizontal: "center" }}
    >
      <Alert severity={notification.severity} onClose={onClose} sx={{ width: "100%" }}>
        {notification.message}
      </Alert>
    </Snackbar>
  );
}

export function SettingsInlineAlert({ children, severity = "error", sx, action, role, iconOnlyColor }: SettingsInlineAlertProps) {
  return (
    <Alert
      role={role}
      severity={severity}
      action={action}
      sx={[{ mb: 2 }, iconOnlyColor && iconOnlyColorSx, ...(Array.isArray(sx) ? sx : sx ? [sx] : [])]}
    >
      {children}
    </Alert>
  );
}
