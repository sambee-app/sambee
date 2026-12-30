import { Clear, KeyboardArrowDown, Search } from "@mui/icons-material";
import { Box, Button, IconButton, InputAdornment, InputBase, Menu, MenuItem } from "@mui/material";
import { type KeyboardEvent, type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { VIEWER_SEARCH_INPUT_ATTRIBUTE } from "../../components/Viewer/ViewerControls";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { secondaryStripButtonSx, secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";

const SEARCH_FIELD_WIDTH_PX = 280;

interface BaseViewMenuProps {
  views: readonly { id: string; name: string }[];
  activeId: string;
  isTouch: boolean;
  onChange: (viewId: string) => void;
  /** The menu is closed, and the user chose a view. */
  onClosed: () => void;
}

/** The button with the name of the view. */
export function BaseViewMenu({ views, activeId, isTouch, onChange, onClosed }: BaseViewMenuProps) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const scope = useKeyboardShortcutScope(anchor !== null);
  const changed = useRef(false);
  const name = views.find(({ id }) => id === activeId)?.name ?? "";
  return (
    <>
      <Button
        onClick={(event) => setAnchor(event.currentTarget)}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-label={t("bases.openView", { name })}
        endIcon={<KeyboardArrowDown />}
        sx={[secondaryStripButtonSx as object, { flexShrink: 1, minHeight: isTouch ? 44 : 28, "& .MuiButton-endIcon": { ms: 0.5 } }]}
      >
        <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis" }}>
          {name}
        </Box>
      </Button>
      <Menu
        open={anchor !== null}
        anchorEl={anchor}
        container={viewerFullscreenContainer}
        onClose={() => setAnchor(null)}
        onKeyDown={(event) => event.stopPropagation()}
        slotProps={{
          paper: { sx: secondaryToolbarMenuPaperSx },
          list: { [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope } as object,
          transition: {
            onExited: () => {
              if (changed.current) onClosed();
              changed.current = false;
            },
          },
        }}
      >
        {views.map((view) => (
          <MenuItem
            key={view.id}
            selected={view.id === activeId}
            onClick={() => {
              changed.current = true;
              setAnchor(null);
              onChange(view.id);
            }}
          >
            {view.name}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

interface BaseSearchFieldProps {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  isPhone: boolean;
  isTouch: boolean;
  onChange: (text: string) => void;
  onClose: () => void;
  /** The user wants to continue in the results. */
  onLeave: () => void;
}

export function BaseSearchField({ inputRef, value, isPhone, isTouch, onChange, onClose, onLeave }: BaseSearchFieldProps) {
  const { t } = useTranslation();
  return (
    <InputBase
      inputRef={inputRef}
      autoFocus
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={t("common.search.placeholder")}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") onClose();
        else if (event.key === "Enter" || event.key === "ArrowDown") onLeave();
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      inputProps={{ "aria-label": t("bases.searchLabel"), [VIEWER_SEARCH_INPUT_ATTRIBUTE]: "true" }}
      startAdornment={
        <InputAdornment position="start">
          <Search fontSize="small" />
        </InputAdornment>
      }
      endAdornment={
        <IconButton size="small" onClick={onClose} aria-label={t("common.search.clear")}>
          <Clear fontSize="small" />
        </IconButton>
      }
      sx={{
        order: isPhone ? 1 : 0,
        flex: isPhone ? "1 0 100%" : `0 1 ${SEARCH_FIELD_WIDTH_PX}px`,
        minHeight: isTouch ? 44 : 28,
        px: 1,
        border: 1,
        borderColor: "divider",
        borderRadius: 1,
        bgcolor: "background.paper",
        color: "text.primary",
        fontSize: isTouch ? 16 : 14,
        "&.Mui-focused": { borderColor: "primary.main" },
      }}
    />
  );
}
