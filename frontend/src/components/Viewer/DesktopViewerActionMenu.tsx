import { MoreVert } from "@mui/icons-material";
import { Divider, IconButton, ListItemIcon, ListItemText, Menu, MenuItem } from "@mui/material";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { MenuShortcut } from "../MenuShortcut";
import type { ViewerToolbarAction } from "./ViewerControls";
import { viewerFullscreenContainer } from "./viewerSurfaces";

export function DesktopViewerActionMenu({ actions }: { actions: ViewerToolbarAction[] }) {
  const { t, i18n } = useTranslation();
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const scope = useKeyboardShortcutScope(open);
  const horizontal = i18n.dir() === "rtl" ? "left" : "right";
  const label = t("viewer.controls.moreActions");

  return (
    <>
      <IconButton
        ref={trigger}
        color="inherit"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(true)}
      >
        <MoreVert />
      </IconButton>
      {open && (
        <Menu
          open
          anchorEl={trigger.current}
          container={viewerFullscreenContainer}
          dir={i18n.dir()}
          disableScrollLock
          anchorOrigin={{ vertical: "bottom", horizontal }}
          transformOrigin={{ vertical: "top", horizontal }}
          onClose={() => setOpen(false)}
          onKeyDown={(event) => event.stopPropagation()}
          slotProps={{
            list: { id: menuId, "aria-label": label, ...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope } },
            paper: { sx: secondaryToolbarMenuPaperSx },
          }}
        >
          {actions.flatMap((action, index) => [
            ...(action.placement === "delete" && index > 0 ? [<Divider key="delete-separator" role="separator" />] : []),
            <MenuItem
              key={action.id}
              disabled={action.disabled}
              aria-haspopup={action.opens === "dialog" ? "dialog" : undefined}
              title={action.title}
              onClick={() => {
                setOpen(false);
                action.onClick();
              }}
              sx={action.placement === "delete" ? { color: "error.main" } : undefined}
            >
              <ListItemIcon aria-hidden="true" sx={{ color: "inherit" }}>
                {action.icon}
              </ListItemIcon>
              <ListItemText primary={action.label} />
              <MenuShortcut shortcut={action.shortcut} />
            </MenuItem>,
          ])}
        </Menu>
      )}
    </>
  );
}
