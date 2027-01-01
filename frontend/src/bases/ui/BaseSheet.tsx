import { Box, Drawer, Typography } from "@mui/material";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";

interface BaseSheetProps {
  open: boolean;
  title: string;
  /** Next to the title. */
  action?: ReactNode;
  /** A text below the title. */
  note?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}

/** A panel at the bottom of a phone screen. The user can scroll its content, and the title stays visible. */
export function BaseSheet({ open, title, action, note, onClose, children }: BaseSheetProps) {
  const { i18n } = useTranslation();
  const scope = useKeyboardShortcutScope(open);
  return (
    <Drawer
      anchor="bottom"
      open={open}
      onClose={onClose}
      dir={i18n.dir()}
      // The viewer around the table is a dialog, which is normally above a drawer.
      sx={{ zIndex: ({ zIndex }) => zIndex.modal }}
      slotProps={{
        paper: {
          "aria-label": title,
          ...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope },
          sx: { maxHeight: "85dvh", borderStartStartRadius: 12, borderStartEndRadius: 12, pb: "env(safe-area-inset-bottom, 0px)" },
        },
      }}
    >
      <Box sx={{ p: 2, borderBottom: 1, borderColor: "divider" }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 2 }}>
          <Typography component="h2" sx={{ flex: 1, minWidth: 0, fontSize: 18, fontWeight: 600, overflowWrap: "anywhere" }}>
            {title}
          </Typography>
          {action}
        </Box>
        {note && (
          <Typography variant="body2" sx={{ mt: 1, color: "text.secondary", overflowWrap: "anywhere" }}>
            {note}
          </Typography>
        )}
      </Box>
      {children}
    </Drawer>
  );
}
