import { CheckBox, CheckBoxOutlineBlank, Clear, GridOn, KeyboardArrowDown, Search, ViewWeek, Visibility } from "@mui/icons-material";
import { Box, Button, Divider, IconButton, InputAdornment, InputBase, ListItemIcon, ListItemText, Menu, MenuItem } from "@mui/material";
import { type KeyboardEvent, type ReactNode, type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { VIEWER_SEARCH_INPUT_ATTRIBUTE } from "../../components/Viewer/ViewerControls";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { secondaryStripButtonSx, secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import type { BaseColumn } from "../protocol";
import { ColumnIcon } from "./propertyIcons";

const SEARCH_FIELD_WIDTH_PX = 280;
const BUTTON_ICON_SIZE_PX = 18;

interface BarMenuProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  /** The menu is gone. Without this, the button gets the focus. */
  onClosed?: () => void;
  /** Accessible name of the button and of the menu. */
  label: string;
  icon: ReactNode;
  /** The visible text. Without it, the button has only the icon. */
  text?: ReactNode;
  isTouch: boolean;
  children: ReactNode;
}

/** A button in the bar above the table that opens a menu. */
function BarMenu({ open, onOpen, onClose, onClosed, label, icon, text, isTouch, children }: BarMenuProps) {
  const button = useRef<HTMLButtonElement>(null);
  const scope = useKeyboardShortcutScope(open);
  return (
    <>
      <Button
        ref={button}
        onClick={onOpen}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={text ? undefined : label}
        startIcon={icon}
        endIcon={text ? <KeyboardArrowDown /> : undefined}
        sx={[
          secondaryStripButtonSx as object,
          {
            flexShrink: 1,
            px: 1.5,
            minHeight: isTouch ? 44 : 28,
            "& .MuiButton-startIcon": { ml: 0, mr: text ? 0.75 : 0, "& > svg": { fontSize: BUTTON_ICON_SIZE_PX } },
            "& .MuiButton-endIcon": { ml: 0.5, mr: -0.5 },
          },
        ]}
      >
        {text && (
          <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis" }}>
            {text}
          </Box>
        )}
      </Button>
      <Menu
        open={open}
        anchorEl={() => button.current}
        container={viewerFullscreenContainer}
        onClose={onClose}
        onKeyDown={(event) => event.stopPropagation()}
        slotProps={{
          paper: { sx: secondaryToolbarMenuPaperSx },
          list: { [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope, "aria-label": label } as object,
          transition: { onExited: onClosed },
        }}
      >
        {children}
      </Menu>
    </>
  );
}

interface BaseViewMenuProps {
  views: readonly { id: string; name: string }[];
  activeId: string;
  isPhone: boolean;
  isTouch: boolean;
  onChange: (viewId: string) => void;
  /** The menu is closed, and the user chose a view. */
  onClosed: () => void;
}

/** The name of the view. If the base has several views, it is a button that opens the list of them. */
export function BaseViewMenu({ views, activeId, isPhone, isTouch, onChange, onClosed }: BaseViewMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const changed = useRef(false);
  const name = views.find(({ id }) => id === activeId)?.name ?? "";
  const text = (
    <>
      {!isPhone && `${t("bases.viewLabel")} `}
      <Box component="span" sx={{ fontWeight: 600 }}>
        {name}
      </Box>
    </>
  );
  if (views.length < 2) {
    return (
      <Box sx={{ display: "flex", alignItems: "center", gap: 0.75, minWidth: 0, fontSize: "0.875rem" }}>
        <GridOn aria-hidden="true" sx={{ flexShrink: 0, fontSize: BUTTON_ICON_SIZE_PX }} />
        <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {text}
        </Box>
      </Box>
    );
  }
  return (
    <BarMenu
      open={open}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      onClosed={() => {
        if (changed.current) onClosed();
        changed.current = false;
      }}
      label={t("bases.openView", { name })}
      icon={<GridOn />}
      text={text}
      isTouch={isTouch}
    >
      {views.map((view) => (
        <MenuItem
          key={view.id}
          selected={view.id === activeId}
          onClick={() => {
            changed.current = true;
            setOpen(false);
            onChange(view.id);
          }}
        >
          {view.name}
        </MenuItem>
      ))}
    </BarMenu>
  );
}

interface BaseColumnMenuProps {
  /** All columns of the view. */
  columns: readonly BaseColumn[];
  hidden: ReadonlySet<string>;
  open: boolean;
  isPhone: boolean;
  isTouch: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (hidden: ReadonlySet<string>) => void;
  onClosed: () => void;
}

/** Shows and hides columns. The menu stays open, because users often change several columns. */
export function BaseColumnMenu({ columns, hidden, open, isPhone, isTouch, onOpenChange, onChange, onClosed }: BaseColumnMenuProps) {
  const { t } = useTranslation();
  const toggle = (columnId: string) => {
    const next = new Set(hidden);
    if (!next.delete(columnId)) next.add(columnId);
    onChange(next);
  };
  // The name opens the note, so it is always visible.
  const optional = columns.slice(1);
  if (optional.length === 0) return null;
  return (
    <BarMenu
      open={open}
      onOpen={() => onOpenChange(true)}
      onClose={() => onOpenChange(false)}
      onClosed={onClosed}
      label={t("bases.columns")}
      icon={<ViewWeek />}
      text={isPhone ? undefined : t("bases.columns")}
      isTouch={isTouch}
    >
      {optional.map((column) => {
        const isShown = !hidden.has(column.id);
        return (
          <MenuItem
            key={column.id}
            role="menuitemcheckbox"
            aria-checked={isShown}
            dense={!isTouch}
            onClick={() => toggle(column.id)}
            sx={{ color: isShown ? "text.primary" : "text.secondary" }}
          >
            <ListItemIcon>
              {isShown ? <CheckBox fontSize="small" color="primary" /> : <CheckBoxOutlineBlank fontSize="small" />}
            </ListItemIcon>
            <Box component="span" sx={{ display: "flex", alignItems: "center", gap: 1, fontSize: BUTTON_ICON_SIZE_PX }}>
              <ColumnIcon column={column} />
              <ListItemText primary={column.label} />
            </Box>
          </MenuItem>
        );
      })}
      <Divider />
      <MenuItem
        dense={!isTouch}
        disabled={hidden.size === 0}
        onClick={() => onChange(new Set())}
        // The default color of the menu looks disabled next to the names of the visible columns.
        sx={{ color: "text.primary" }}
      >
        <ListItemIcon>
          <Visibility fontSize="small" />
        </ListItemIcon>
        <ListItemText primary={t("bases.showAllColumns")} />
      </MenuItem>
    </BarMenu>
  );
}

interface BaseBarButtonProps {
  label: string;
  /** The tooltip, for example with the keyboard shortcut. */
  title?: string;
  /** Visible only on phones. */
  icon: ReactNode;
  disabled?: boolean;
  isPhone: boolean;
  isTouch: boolean;
  onClick: () => void;
}

/** On phones, it is only an icon. The text would push the other contents of the bar to a second line and move the table. */
export function BaseBarButton({ label, title, icon, disabled, isPhone, isTouch, onClick }: BaseBarButtonProps) {
  if (isPhone) {
    return (
      <IconButton color="inherit" disabled={disabled} onClick={onClick} aria-label={label} title={title ?? label} sx={{ flexShrink: 0 }}>
        {icon}
      </IconButton>
    );
  }
  return (
    <Button
      size="small"
      color="inherit"
      disabled={disabled}
      onClick={onClick}
      title={title}
      sx={{ flexShrink: 0, minHeight: isTouch ? 44 : 28 }}
    >
      {label}
    </Button>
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
