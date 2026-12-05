import { Close, LockOutlined, MoreVert } from "@mui/icons-material";
import { Box, Divider, IconButton, ListItemIcon, ListItemText, Menu, MenuItem, Typography } from "@mui/material";
import { type ReactNode, useCallback, useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { COMMON_SHORTCUTS } from "../../config/keyboardShortcuts";
import {
  KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE,
  KeyboardShortcutScopeContext,
  useKeyboardShortcutScope,
  useKeyboardShortcuts,
  withShortcut,
} from "../../hooks/useKeyboardShortcuts";
import { secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { COMPACT_LAYOUT_SIZE } from "../../theme/constants";
import { getViewerToolbarForegroundColors } from "../../theme/viewerStyles";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import type { SearchState, ViewerControlsProps, ViewerToolbarAction } from "./ViewerControls";
import { ViewerDeleteConfirmationContext, viewerFullscreenContainer } from "./viewerSurfaces";

const PHONE_TOOLBAR_NARROW = "@container viewer-toolbar (width < 22.5rem)";
export const PHONE_VIEWER_TOUCH_TARGET_PX = 44;
export const phoneViewerPositionSx = {
  px: 0.75,
  fontSize: "0.875rem",
  lineHeight: 1.5,
  fontVariantNumeric: "tabular-nums",
  whiteSpace: "nowrap",
} as const;
const TOUCH_TARGET = PHONE_VIEWER_TOUCH_TARGET_PX;
const touchButtonSx = { width: TOUCH_TARGET, height: TOUCH_TARGET };

interface PhoneViewerToolbarProps {
  filename: string;
  commands: ViewerToolbarAction[];
  reserveMore: boolean;
  reserveSave: boolean;
  showClose: boolean;
  onClose: () => void;
  toolbarText: string;
  status?: ViewerControlsProps["phoneStatus"];
  position?: ReactNode;
  contentRef?: ViewerControlsProps["contentRef"];
  findOpen: boolean;
  preserveFindFocus: boolean;
}

export function PhoneViewerToolbar({
  filename,
  commands,
  reserveMore,
  reserveSave,
  showClose,
  onClose,
  toolbarText,
  position,
  status,
  contentRef,
  findOpen,
  preserveFindFocus,
}: PhoneViewerToolbarProps) {
  const { t, i18n } = useTranslation();
  const direction = i18n.dir();
  const menuId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLButtonElement>(null);
  const [truncated, setTruncated] = useState(false);
  const [menuRequested, setMenuRequested] = useState(false);
  const [filenameOpen, setFilenameOpen] = useState(false);
  const [handoff, setHandoff] = useState<"menu" | ViewerToolbarAction["opens"]>();
  const deleteOpen = useContext(ViewerDeleteConfirmationContext);
  const handoffOpen = handoff === "find" ? findOpen : handoff === "dialog" && deleteOpen;
  const previousFindOpen = useRef(findOpen);
  const save = commands.find((command) => command.placement === "save");
  const normalCommands = commands.filter((command) => command.placement === undefined);
  const deleteCommand = commands.find((command) => command.placement === "delete");
  const menuCommands = deleteCommand ? [...normalCommands, deleteCommand] : normalCommands;
  const menuOpen = menuRequested && menuCommands.length > 0;
  const menuScope = useKeyboardShortcutScope(menuOpen);
  const foregrounds = getViewerToolbarForegroundColors(toolbarText);

  const restoreFocus = useCallback(
    (opener?: HTMLButtonElement | null) => {
      for (const element of [opener, moreRef.current, closeRef.current, contentRef?.current]) {
        if (!element || element.matches(":disabled")) continue;
        element.focus({ preventScroll: true });
        if (document.activeElement === element) break;
      }
    },
    [contentRef]
  );

  const measureTitle = useCallback(
    (text: HTMLSpanElement | null) => {
      if (!text) return;
      if (!filename) {
        setTruncated(false);
        return;
      }
      const measure = () => setTruncated(text.scrollWidth > text.clientWidth);
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(text);
      document.fonts?.addEventListener("loadingdone", measure);
      return () => {
        observer.disconnect();
        document.fonts?.removeEventListener("loadingdone", measure);
      };
    },
    [filename]
  );

  useLayoutEffect(() => {
    if (menuRequested && !menuOpen) {
      setMenuRequested(false);
      if (!handoff) restoreFocus();
    }
  }, [menuRequested, menuOpen, handoff, restoreFocus]);

  useLayoutEffect(() => {
    const findClosed = previousFindOpen.current && !findOpen;
    previousFindOpen.current = findOpen;
    if ((!handoff || handoffOpen) && !findClosed) return;
    // Let the modal release focus before choosing the next target.
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!findClosed || !preserveFindFocus || !contentRef?.current?.contains(active)) {
        restoreFocus();
      }
      setHandoff(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [contentRef, findOpen, handoff, handoffOpen, preserveFindFocus, restoreFocus]);

  const titleText = (
    <Box
      component="span"
      ref={measureTitle}
      dir="auto"
      sx={{ display: "block", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
    >
      {filename}
    </Box>
  );
  return (
    <Box dir={direction} sx={{ containerType: "inline-size", containerName: "viewer-toolbar", width: "100%" }}>
      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr) auto auto auto",
          gridTemplateAreas: '"close filename details save more"',
          gridAutoRows: `minmax(${TOUCH_TARGET}px, auto)`,
          alignItems: "center",
          px: 1,
          ...(position || status
            ? {
                [PHONE_TOOLBAR_NARROW]: {
                  gridTemplateColumns: "auto minmax(0, 1fr) auto auto",
                  gridTemplateAreas: '"close filename save more" "details details details details"',
                },
              }
            : {}),
        }}
      >
        {showClose && (
          <IconButton
            ref={closeRef}
            color="inherit"
            onClick={onClose}
            aria-label={t("common.actions.close")}
            title={withShortcut(COMMON_SHORTCUTS.CLOSE)}
            sx={{ ...touchButtonSx, gridArea: "close" }}
          >
            <Close fontSize="small" />
          </IconButton>
        )}
        <Typography
          component="div"
          variant="body2"
          sx={{ gridArea: "filename", display: "flex", alignItems: "center", minWidth: 0, marginInline: 0.5 }}
        >
          {truncated ? (
            <Box
              component="button"
              type="button"
              ref={titleRef}
              aria-label={t("viewer.controls.showFullFilename")}
              aria-haspopup="dialog"
              onClick={() => setFilenameOpen(true)}
              sx={{
                display: "block",
                minWidth: 0,
                minHeight: TOUCH_TARGET,
                border: 0,
                background: "none",
                color: "inherit",
                font: "inherit",
                textAlign: "start",
                p: 0,
                cursor: "pointer",
                "&:focus-visible": { outline: "none", bgcolor: foregrounds.border },
              }}
            >
              {titleText}
            </Box>
          ) : (
            titleText
          )}
          {status && "unsaved" in status && (
            <Box component="span" sx={{ flex: "0 0 auto", marginInlineStart: 0.5, width: 7, height: 7, display: "grid" }}>
              {status.unsaved && (
                <Box
                  component="span"
                  role="status"
                  aria-label={t("viewer.edit.unsavedIndicatorAria")}
                  sx={{ bgcolor: "currentColor", borderRadius: "50%" }}
                />
              )}
            </Box>
          )}
        </Typography>
        {(position || status) && (
          <Box sx={{ gridArea: "details", display: "flex", alignItems: "center", gap: 0.5 }}>
            {position}
            {status && (
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.25, minHeight: TOUCH_TARGET }}>
                <Box sx={{ width: "1.125rem", display: "grid", placeItems: "center" }}>
                  {status.readOnly && (
                    <LockOutlined titleAccess={t("settings.connectionDialog.accessMode.readOnlyLabel")} sx={{ fontSize: "1rem" }} />
                  )}
                </Box>
                {"acquisition" in status && (
                  <Box sx={{ width: "1.25rem", display: "grid", placeItems: "center" }}>{status.acquisition}</Box>
                )}
              </Box>
            )}
          </Box>
        )}
        {(reserveSave || save) && (
          <Box sx={{ gridArea: "save", ...touchButtonSx }}>
            {save && (
              <IconButton
                color="inherit"
                onClick={save.onClick}
                aria-label={save.ariaLabel ?? save.label}
                title={save.title}
                disabled={save.disabled}
                sx={touchButtonSx}
              >
                {save.kind === "icon" && save.icon}
              </IconButton>
            )}
          </Box>
        )}
        {(reserveMore || menuCommands.length > 0) && (
          <Box sx={{ gridArea: "more", ...touchButtonSx }}>
            {menuCommands.length > 0 && (
              <IconButton
                ref={moreRef}
                color="inherit"
                aria-label={t("viewer.controls.moreActions")}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-controls={menuOpen ? menuId : undefined}
                onClick={() => setMenuRequested(true)}
                sx={touchButtonSx}
              >
                <MoreVert fontSize="small" />
              </IconButton>
            )}
          </Box>
        )}
      </Box>
      {menuOpen && (
        <Menu
          open
          dir={direction}
          anchorEl={moreRef.current}
          container={viewerFullscreenContainer}
          disableScrollLock
          disableRestoreFocus
          onClose={() => {
            setMenuRequested(false);
            setHandoff("menu");
          }}
          anchorOrigin={{ vertical: "bottom", horizontal: direction === "rtl" ? "left" : "right" }}
          transformOrigin={{ vertical: "top", horizontal: direction === "rtl" ? "left" : "right" }}
          slotProps={{
            list: { id: menuId, ...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: menuScope } },
            paper: { sx: secondaryToolbarMenuPaperSx },
          }}
        >
          {menuCommands.flatMap((command) => [
            ...(command === deleteCommand && normalCommands.length > 0 ? [<Divider key="delete-separator" role="separator" />] : []),
            <MenuItem
              key={command.id}
              aria-label={command.ariaLabel}
              aria-busy={command.busy || undefined}
              disabled={command.disabled}
              onPointerDown={command.onIntent}
              onClick={() => {
                setMenuRequested(false);
                setHandoff(command.opens ?? "menu");
                command.onClick();
              }}
              title={command.title}
              sx={(theme) => ({
                minHeight: TOUCH_TARGET,
                whiteSpace: "normal",
                "& .MuiListItemText-primary": { fontSize: theme.typography.pxToRem(COMPACT_LAYOUT_SIZE.MENU_TEXT_PX) },
                "& .MuiListItemIcon-root .MuiSvgIcon-root": { fontSize: theme.typography.pxToRem(COMPACT_LAYOUT_SIZE.MENU_ICON_PX) },
                ...(command === deleteCommand && { color: "error.main" }),
              })}
            >
              <ListItemIcon aria-hidden="true" sx={{ color: "inherit", flexShrink: 0 }}>
                {command.icon}
              </ListItemIcon>
              <ListItemText primary={command.label} sx={{ overflowWrap: "anywhere" }} />
            </MenuItem>,
          ])}
        </Menu>
      )}
      <ResponsiveDialogShell
        open={filenameOpen}
        title={t("viewer.controls.filename")}
        onClose={() => setFilenameOpen(false)}
        onTransitionExited={() => restoreFocus(titleRef.current)}
        container={viewerFullscreenContainer}
        showCloseButton
        disableRestoreFocus
        paperSx={{ height: "auto", maxHeight: "100dvh", "& .MuiToolbar-root .MuiIconButton-root": touchButtonSx }}
        contentSx={{ minHeight: 0, overflowY: "auto" }}
      >
        <Typography dir="auto" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text" }}>
          {filename}
        </Typography>
      </ResponsiveDialogShell>
    </Box>
  );
}

type FindScopeProps = { active: boolean; onClose: () => void; onFocus: () => void; search: SearchState; children: ReactNode };

export function ViewerFindScope({ active, onClose, onFocus, search, children }: FindScopeProps) {
  const [focused, setFocused] = useState(false);
  const scope = useKeyboardShortcutScope(active && focused);
  return active ? (
    <KeyboardShortcutScopeContext.Provider value={scope}>
      <Box
        {...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope }}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
        sx={{ display: "contents" }}
      >
        {focused && <ViewerFindShortcuts onClose={onClose} onFocus={onFocus} search={search} />}
        {children}
      </Box>
    </KeyboardShortcutScopeContext.Provider>
  ) : (
    children
  );
}

function ViewerFindShortcuts({ onClose, onFocus, search }: Pick<FindScopeProps, "onClose" | "onFocus" | "search">) {
  useKeyboardShortcuts({
    shortcuts: [
      { ...COMMON_SHORTCUTS.CLOSE, allowInInput: true, handler: onClose },
      { ...COMMON_SHORTCUTS.SEARCH, handler: onFocus },
      ...(search.onSearchNext ? [{ ...COMMON_SHORTCUTS.NEXT_MATCH, handler: search.onSearchNext }] : []),
      ...(search.onSearchPrevious ? [{ ...COMMON_SHORTCUTS.PREVIOUS_MATCH, handler: search.onSearchPrevious }] : []),
    ],
  });
  return null;
}
