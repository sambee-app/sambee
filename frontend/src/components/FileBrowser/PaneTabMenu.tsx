import ArchiveIcon from "@mui/icons-material/Archive";
import CheckIcon from "@mui/icons-material/Check";
import CloseIcon from "@mui/icons-material/Close";
import ComputerIcon from "@mui/icons-material/Computer";
import FilterNoneIcon from "@mui/icons-material/FilterNone";
import FolderIcon from "@mui/icons-material/Folder";
import LanIcon from "@mui/icons-material/Lan";
import SearchIcon from "@mui/icons-material/Search";
import TabUnselectedIcon from "@mui/icons-material/TabUnselected";
import { Box, Popover, Tooltip, useTheme } from "@mui/material";
import type React from "react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatShortcut, KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { getConnectionById } from "../../pages/FileBrowser/access";
import { formatSearchRequestRoot } from "../../pages/FileBrowser/filesystemSearchSessions";
import {
  getDuplicateTabIdsToClose,
  getLastFolderTabId,
  getOtherClosableTabCount,
  type PaneTabSummary,
} from "../../pages/FileBrowser/tabSessions";
import type { PaneId } from "../../pages/FileBrowser/types";
import { CONNECTION_TYPE_LOCAL, isLocalDrive } from "../../services/backendRouter";
import { getControlAccentColor, secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { FINE_POINTER_HOVER_MEDIA, PANE_TAB_BAR } from "../../theme/constants";
import { MOBILE_VIEWPORT_HEIGHT } from "../../theme/mobileShell";
import type { Connection } from "../../types";
import { isImeKeyEvent } from "../../utils/keyboardUtils";
import { abbreviatePath, type TextMeasurer } from "../../utils/pathDisplay";
import { createElementTextMeasurer } from "../../utils/textMeasure";

const CLOSE_MENU_TAB_KEY = "Delete";
const SUBTITLE_ATTRIBUTE = "data-tab-menu-subtitle";

const KEYBOARD_FOCUS_SX = {
  bgcolor: "action.selected",
  "@media (forced-colors: active)": {
    outline: "2px solid Highlight",
    outlineOffset: "-2px",
  },
} as const;

/** Labels of one tab, shared by the tab bar and the All Tabs menu. */
export interface PaneTabMeta {
  tab: PaneTabSummary;
  rawLabel: string;
  displayLabel: string;
  fullLocation: string;
  selectAriaLabel: string;
  closeAriaLabel: string;
}

/** The part of the menu that gets focus when it opens. `list` keeps the software keyboard of a touch device closed. */
export type PaneTabMenuFocusTarget = "input" | "list";

interface PaneTabMenuProps {
  id: string;
  ariaLabel: string;
  paneId: PaneId;
  anchorEl: HTMLElement;
  initialFocus: PaneTabMenuFocusTarget;
  listAriaLabel: string;
  tabMeta: readonly PaneTabMeta[];
  selectedTabId: string;
  connections: readonly Connection[];
  useTouchControls: boolean;
  viewportMarginPx: number;
  closePillHoverBg: string;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseDuplicateTabs?: () => void;
  onCloseOtherTabs?: () => void;
  onAuxClickTab: (event: React.MouseEvent<HTMLElement>, tabId: string) => void;
  onClose: () => void;
}

interface FilterableTab extends Pick<PaneTabMeta, "rawLabel" | "fullLocation"> {
  tab: Pick<PaneTabSummary, "searchRequest">;
  subtitle: string | null;
}

/** Returns the tabs that contain every word of the query in the title, location, or search term. Keeps the tab order. */
export function filterPaneTabs<T extends FilterableTab>(items: readonly T[], query: string): readonly T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return items;
  return items.filter(({ rawLabel, fullLocation, subtitle, tab }) => {
    const text = [rawLabel, subtitle ?? fullLocation, tab.searchRequest?.query ?? ""].join("\n").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

function getTabIcon(tab: PaneTabSummary, connection: Connection | undefined) {
  if (tab.searchTitle !== undefined) return SearchIcon;
  if (tab.archiveLocation) return ArchiveIcon;
  if (tab.currentPath) return FolderIcon;
  return isLocalDrive(tab.connectionId) || connection?.type === CONNECTION_TYPE_LOCAL ? ComputerIcon : LanIcon;
}

/** Checks for a key that types a visible character. AltGr reports Ctrl and Alt on Windows. Space activates buttons. */
function isTextKey(event: React.KeyboardEvent): boolean {
  const hasCommandModifier = event.ctrlKey || event.altKey || event.metaKey;
  return event.key.length === 1 && event.key !== " " && (!hasCommandModifier || event.getModifierState("AltGraph"));
}

/** A row and its position. The position finds the replacement row after the tab closes. */
interface RowSlot {
  tabId: string;
  index: number;
}

/**
 * All Tabs menu of one pane: a filter field, one flat list in tab-strip order, and bulk close actions.
 *
 * Mount this component only while the menu is open, so that each opening starts with an empty filter.
 *
 * Focus invariants:
 * - Hover never moves focus. Hover and keyboard focus have different fills, so the target of Enter and Delete is clear.
 * - Arrow keys move through the whole menu in visual order: filter field, rows, bulk actions. Only the field and the
 *   bulk actions are in the Tab order, so Tab skips the rows.
 * - Text that the user types outside the field continues in the field.
 * - A closed tab can move focus to the file list, and the focus trap then moves it to the paper. The menu returns focus
 *   to the last focused control, or to the row that took the place of a closed row.
 */
export function PaneTabMenu({
  id,
  ariaLabel,
  paneId,
  anchorEl,
  initialFocus,
  listAriaLabel,
  tabMeta,
  selectedTabId,
  connections,
  useTouchControls,
  viewportMarginPx,
  closePillHoverBg,
  onSelectTab,
  onCloseTab,
  onCloseDuplicateTabs,
  onCloseOtherTabs,
  onAuxClickTab,
  onClose,
}: PaneTabMenuProps) {
  const theme = useTheme();
  const { t } = useTranslation();
  const isRtl = theme.direction === "rtl";
  const accentColor = getControlAccentColor(theme);
  const shortcutScope = useKeyboardShortcutScope(true);

  const paperRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const bulkActionsRef = useRef<HTMLDivElement | null>(null);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const lastFocusRef = useRef<{ element: HTMLElement; row: RowSlot | null } | null>(null);
  /** The list ref callback needs the values from the opening of the menu only. */
  const openingRef = useRef({ initialFocus, selectedTabId });

  const [filterQuery, setFilterQuery] = useState("");
  const [hoveredRow, setHoveredRow] = useState<RowSlot | null>(null);
  const [focusedTabId, setFocusedTabId] = useState<string | null>(null);
  /** One width and one text measurer serve all rows, because all rows have the same columns. */
  const [subtitleColumn, setSubtitleColumn] = useState<{ widthPx: number; measureText: TextMeasurer } | null>(null);

  const rows = useMemo(() => {
    const getConnectionName = (connectionId: string) => getConnectionById(connections, connectionId)?.name ?? connectionId;
    return tabMeta.map((meta) => {
      const { tab, rawLabel, fullLocation } = meta;
      const Icon = getTabIcon(tab, getConnectionById(connections, tab.connectionId));
      if (tab.searchTitle === undefined) {
        return { ...meta, Icon, location: fullLocation, subtitle: fullLocation, formatSubtitle: (location: string) => location };
      }
      if (!tab.searchRequest) {
        return { ...meta, Icon, location: null, subtitle: null, formatSubtitle: null };
      }
      const query = tab.searchRequest.query.trim();
      const location = formatSearchRequestRoot(tab.searchRequest, getConnectionName);
      const formatSubtitle = (text: string) => (query ? t("fileBrowser.tabs.searchTabSubtitle", { query, location: text }) : text);
      const subtitle = formatSubtitle(location);
      return {
        ...meta,
        Icon,
        location,
        subtitle,
        formatSubtitle,
        selectAriaLabel: t("fileBrowser.tabs.selectTabAriaLabel", { name: rawLabel, location: subtitle }),
        closeAriaLabel: t("fileBrowser.tabs.closeTabAriaLabel", { name: rawLabel, location: subtitle }),
      };
    });
  }, [connections, t, tabMeta]);

  const visibleRows = useMemo(() => {
    return filterPaneTabs(rows, filterQuery).map((row) => {
      const { location, subtitle, formatSubtitle } = row;
      const displaySubtitle =
        subtitleColumn && location !== null && formatSubtitle
          ? formatSubtitle(abbreviatePath(location, subtitleColumn.widthPx, (text) => subtitleColumn.measureText(formatSubtitle(text))))
          : subtitle;
      return { ...row, displaySubtitle };
    });
  }, [filterQuery, rows, subtitleColumn]);
  const visibleRowsRef = useRef(visibleRows);
  visibleRowsRef.current = visibleRows;

  const tabs = useMemo(() => tabMeta.map(({ tab }) => tab), [tabMeta]);
  const lastFolderTabId = getLastFolderTabId(tabs);
  const canCloseTab = (tabId: string) => tabs.length > 1 && tabId !== lastFolderTabId;
  // The pointer does not move when a tab closes, so the row that takes its place becomes the hovered row.
  const hoveredTabId =
    hoveredRow &&
    (visibleRows.some(({ tab }) => tab.id === hoveredRow.tabId) ? hoveredRow.tabId : (visibleRows[hoveredRow.index]?.tab.id ?? null));

  const updateFilterQuery = (query: string) => {
    setFilterQuery(query);
    setHoveredRow(null);
  };
  const focusInput = useCallback(() => inputRef.current?.focus({ preventScroll: true }), []);
  const clearFilter = () => {
    updateFilterQuery("");
    focusInput();
  };

  /** Moves focus to a row and scrolls only as far as necessary. */
  const focusRow = useCallback((index: number) => {
    const tabId = visibleRowsRef.current[index]?.tab.id;
    const button = tabId === undefined ? undefined : rowButtonRefs.current.get(tabId);
    if (!button) return;
    const list = listRef.current;
    const row = button.parentElement;
    if (list && row && list.clientHeight > 0) {
      const rowBottom = row.offsetTop + row.offsetHeight;
      if (rowBottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = rowBottom - list.clientHeight;
      } else if (row.offsetTop < list.scrollTop) {
        list.scrollTop = row.offsetTop;
      }
    }
    button.focus({ preventScroll: true });
  }, []);

  const recoverFocus = useCallback(() => {
    const lastFocus = lastFocusRef.current;
    const lastRowIndex = visibleRowsRef.current.length - 1;
    if (lastFocus?.element.isConnected) {
      lastFocus.element.focus({ preventScroll: true });
    } else if (lastFocus?.row && lastRowIndex >= 0) {
      focusRow(Math.min(lastFocus.row.index, lastRowIndex));
    } else {
      focusInput();
    }
  }, [focusInput, focusRow]);

  const handlePaperFocusCapture = (event: React.FocusEvent<HTMLElement>) => {
    if (event.target === event.currentTarget || event.target === listRef.current) {
      recoverFocus();
      return;
    }
    const index = visibleRows.findIndex(({ tab }) => rowButtonRefs.current.get(tab.id) === event.target);
    const tabId = visibleRows[index]?.tab.id;
    lastFocusRef.current = { element: event.target, row: tabId === undefined ? null : { tabId, index } };
  };

  useLayoutEffect(() => {
    const lastRow = lastFocusRef.current?.row;
    if (lastRow) {
      const index = visibleRows.findIndex(({ tab }) => tab.id === lastRow.tabId);
      if (index >= 0) lastRow.index = index;
    }
    const paper = paperRef.current;
    const activeElement = document.activeElement;
    if (paper && listRef.current && (activeElement === paper || !paper.contains(activeElement))) {
      recoverFocus();
    }
  }, [recoverFocus, visibleRows]);

  /** Runs once when the list mounts: centers the active tab, sets the initial focus, and measures the subtitle column. */
  const handleListRef = useCallback(
    (list: HTMLDivElement | null) => {
      if (!list) return;
      listRef.current = list;
      const { initialFocus: focusTarget, selectedTabId: activeTabId } = openingRef.current;
      const activeButton = rowButtonRefs.current.get(activeTabId);
      const activeRow = activeButton?.parentElement;
      if (activeRow) {
        const centeredScrollTop = activeRow.offsetTop - (list.clientHeight - activeRow.offsetHeight) / 2;
        list.scrollTop = Math.max(0, Math.min(centeredScrollTop, list.scrollHeight - list.clientHeight));
      }
      if (focusTarget === "list" && activeButton) {
        activeButton.focus({ preventScroll: true });
      } else {
        focusInput();
      }

      const measureSubtitleColumn = () => {
        const element = list.querySelector<HTMLElement>(`[${SUBTITLE_ATTRIBUTE}]`);
        const widthPx = element?.clientWidth ?? 0;
        if (!element || widthPx <= 0) return;
        setSubtitleColumn((current) =>
          current?.widthPx === widthPx ? current : { widthPx, measureText: createElementTextMeasurer(element) }
        );
      };
      measureSubtitleColumn();
      const observer = new ResizeObserver(measureSubtitleColumn);
      observer.observe(list);
      return () => {
        observer.disconnect();
        listRef.current = null;
      };
    },
    [focusInput]
  );

  const selectTab = (tabId: string) => {
    onSelectTab(tabId);
    onClose();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (isImeKeyEvent(event)) {
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (filterQuery) {
        clearFilter();
      } else {
        onClose();
      }
      return;
    }
    const input = inputRef.current;
    if (event.target !== input && isTextKey(event)) {
      // The browser inserts the character into the element that has focus after this handler.
      focusInput();
      input?.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    // A held Alt+Down opens the menu and then repeats inside it.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }

    const lastIndex = visibleRows.length - 1;
    if (event.target === input) {
      const firstRow = visibleRows[0];
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusRow(0);
      } else if (event.key === "ArrowUp") {
        // Skips the bulk actions, so that ArrowUp and Enter cannot close tabs by accident.
        event.preventDefault();
        focusRow(lastIndex);
      } else if (event.key === "Enter" && filterQuery.trim() && firstRow) {
        event.preventDefault();
        selectTab(firstRow.tab.id);
      }
      return;
    }

    const rowIndex = visibleRows.findIndex(({ tab }) => rowButtonRefs.current.get(tab.id) === event.target);
    const actionButtons = [...(bulkActionsRef.current?.querySelectorAll("button") ?? [])];
    const actionIndex = actionButtons.indexOf(event.target as HTMLButtonElement);
    if (rowIndex < 0 && actionIndex < 0) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      // The bulk actions follow the rows. The filter field is before the first row and after the last action.
      const position = rowIndex >= 0 ? rowIndex : visibleRows.length + actionIndex;
      const nextPosition = position + (event.key === "ArrowDown" ? 1 : -1);
      if (visibleRows[nextPosition]) {
        focusRow(nextPosition);
      } else {
        (actionButtons[nextPosition - visibleRows.length] ?? input)?.focus({ preventScroll: true });
      }
      return;
    }

    const focusedRow = visibleRows[rowIndex];
    if (!focusedRow) {
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusRow(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusRow(lastIndex);
    } else if (event.key === CLOSE_MENU_TAB_KEY && canCloseTab(focusedRow.tab.id)) {
      event.preventDefault();
      onCloseTab(focusedRow.tab.id);
    }
  };

  const preventMouseFocus = (event: React.MouseEvent<HTMLElement>) => event.preventDefault();

  const duplicateTabCount = getDuplicateTabIdsToClose(tabs, selectedTabId).length;
  const otherTabCount = getOtherClosableTabCount(tabs, selectedTabId);
  const bulkActions = [
    {
      id: "close-duplicates",
      label: t("fileBrowser.tabs.closeDuplicateTabs", { count: duplicateTabCount }),
      Icon: FilterNoneIcon,
      count: duplicateTabCount,
      run: onCloseDuplicateTabs,
    },
    {
      id: "close-others",
      label: t("fileBrowser.tabs.closeOtherTabs", { count: otherTabCount }),
      Icon: TabUnselectedIcon,
      count: otherTabCount,
      run: onCloseOtherTabs,
    },
  ].filter(({ count, run }) => run && count > 0);
  // A filter could suggest that the actions close only the matching tabs.
  const showBulkActions = !filterQuery.trim() && bulkActions.length > 0;

  const closeTooltip = t("fileBrowser.tabs.closeMenuTabTooltip", { shortcut: formatShortcut({ keys: CLOSE_MENU_TAB_KEY }) });
  const rowMinHeightPx = useTouchControls ? PANE_TAB_BAR.MENU_ITEM_MIN_HEIGHT_TOUCH_PX : PANE_TAB_BAR.MENU_ITEM_MIN_HEIGHT_MOUSE_PX;
  const closeTargetPx = useTouchControls ? PANE_TAB_BAR.CONTROL_TARGET_TOUCH_PX : PANE_TAB_BAR.MENU_CLOSE_TARGET_MOUSE_PX;
  const closePillSizePx = useTouchControls ? PANE_TAB_BAR.CLOSE_PILL_TOUCH_PX : PANE_TAB_BAR.CLOSE_PILL_MOUSE_PX;
  const footerActionMinHeightPx = useTouchControls
    ? PANE_TAB_BAR.MENU_FOOTER_ACTION_MIN_HEIGHT_TOUCH_PX
    : PANE_TAB_BAR.MENU_FOOTER_ACTION_MIN_HEIGHT_MOUSE_PX;

  const buttonResetSx = {
    appearance: "none",
    border: 0,
    margin: 0,
    padding: 0,
    bgcolor: "transparent",
    fontFamily: theme.typography.fontFamily,
    cursor: "pointer",
    outline: "none",
  } as const;
  const iconColumnSx = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: `0 0 ${PANE_TAB_BAR.MENU_ROW_ICON_COLUMN_WIDTH_PX}px`,
  } as const;
  /** The text keeps its own direction, so the ellipsis is at its end. The alignment follows the layout direction. */
  const rowTextStyle = {
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    textAlign: isRtl ? "right" : "left",
  } as const;
  const rowIconFontSize = `${PANE_TAB_BAR.MENU_ROW_ICON_SIZE_PX}px`;
  const closeButtonSx = {
    ...buttonResetSx,
    flex: `0 0 ${closeTargetPx}px`,
    width: `${closeTargetPx}px`,
    alignSelf: "stretch",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    color: "text.secondary",
    "& .pane-tab-menu-close-pill": {
      width: `${closePillSizePx}px`,
      height: `${closePillSizePx}px`,
      borderRadius: "4px",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
    },
    ...(!useTouchControls
      ? {
          [FINE_POINTER_HOVER_MEDIA]: {
            "&:hover": { color: "text.primary" },
            "&:hover .pane-tab-menu-close-pill": { bgcolor: closePillHoverBg },
          },
        }
      : {}),
    "&:active": { color: "text.primary" },
    "&:active .pane-tab-menu-close-pill": { bgcolor: closePillHoverBg },
  } as const;
  const closeGlyph = (
    <span className="pane-tab-menu-close-pill">
      <CloseIcon aria-hidden="true" sx={{ fontSize: `${PANE_TAB_BAR.CLOSE_ICON_FONT_SIZE_PX}px` }} />
    </span>
  );

  return (
    <Popover
      open
      anchorEl={anchorEl}
      onClose={onClose}
      marginThreshold={viewportMarginPx}
      disableAutoFocus
      disableRestoreFocus
      transitionDuration={0}
      anchorOrigin={{
        vertical: "bottom",
        horizontal: isRtl ? "right" : "left",
      }}
      transformOrigin={{
        // A margin on the paper would push it out of short viewports, because MUI does not include margins.
        vertical: -PANE_TAB_BAR.MENU_POPOVER_OFFSET_PX,
        horizontal: isRtl ? "right" : "left",
      }}
      slotProps={{
        paper: {
          ref: paperRef,
          id,
          role: "dialog",
          "aria-modal": true,
          "aria-label": ariaLabel,
          [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: shortcutScope,
          "data-testid": `pane-tab-menu-${paneId}`,
          onFocusCapture: handlePaperFocusCapture,
          onKeyDown: handleKeyDown,
          sx: [
            secondaryToolbarMenuPaperSx,
            {
              display: "flex",
              flexDirection: "column",
              width: `${PANE_TAB_BAR.MENU_POPOVER_WIDTH_PX}px`,
              maxWidth: `calc(100vw - ${viewportMarginPx * 2}px)`,
              maxHeight: `min(${PANE_TAB_BAR.MENU_POPOVER_MAX_HEIGHT_PX}px, calc(${MOBILE_VIEWPORT_HEIGHT} - ${viewportMarginPx * 2}px))`,
              overflow: "hidden",
              borderRadius: 1,
            },
          ],
        } as Record<string, unknown>,
      }}
    >
      <Box
        data-testid={`pane-tab-menu-filter-${paneId}`}
        sx={{
          display: "flex",
          alignItems: "center",
          flexShrink: 0,
          gap: 1,
          minHeight: `${useTouchControls ? PANE_TAB_BAR.MENU_FILTER_INPUT_HEIGHT_TOUCH_PX : PANE_TAB_BAR.MENU_FILTER_INPUT_HEIGHT_MOUSE_PX}px`,
          paddingInlineStart: 2,
          borderBottom: 1,
          borderColor: "divider",
        }}
      >
        <Box sx={iconColumnSx}>
          <SearchIcon aria-hidden="true" sx={{ fontSize: rowIconFontSize, color: "text.secondary" }} />
        </Box>
        <Box
          component="input"
          ref={inputRef}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={filterQuery}
          placeholder={t("fileBrowser.tabs.menuFilterPlaceholder")}
          aria-label={t("fileBrowser.tabs.menuFilterAriaLabel")}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => updateFilterQuery(event.target.value)}
          sx={{
            flex: "1 1 auto",
            alignSelf: "stretch",
            minWidth: 0,
            border: 0,
            margin: 0,
            padding: 0,
            bgcolor: "transparent",
            color: "text.primary",
            fontFamily: theme.typography.fontFamily,
            fontSize: useTouchControls ? `${PANE_TAB_BAR.MENU_FILTER_FONT_SIZE_TOUCH_PX}px` : PANE_TAB_BAR.MENU_FILTER_FONT_SIZE_MOUSE_REM,
            outline: "none",
            "&::placeholder": { color: "text.secondary", opacity: 1 },
          }}
        />
        {filterQuery && (
          <Box
            component="button"
            type="button"
            tabIndex={-1}
            aria-label={t("fileBrowser.tabs.menuFilterClearAriaLabel")}
            onMouseDown={preventMouseFocus}
            onClick={clearFilter}
            sx={closeButtonSx}
          >
            {closeGlyph}
          </Box>
        )}
      </Box>

      <Box
        ref={handleListRef}
        // Browsers add a scroll container without focusable children to the Tab order.
        tabIndex={-1}
        role={visibleRows.length > 0 ? "list" : undefined}
        aria-label={visibleRows.length > 0 ? listAriaLabel : undefined}
        sx={{
          position: "relative",
          flex: "1 1 auto",
          minHeight: 0,
          py: 0.5,
          overflowY: "auto",
          overflowX: "hidden",
          outline: "none",
        }}
      >
        {visibleRows.length === 0 && (
          <Box
            role="status"
            data-testid={`pane-tab-menu-empty-${paneId}`}
            sx={{ px: 2, py: 1.5, color: "text.secondary", fontSize: PANE_TAB_BAR.TAB_FONT_SIZE_REM }}
          >
            {t("fileBrowser.tabs.menuNoMatches")}
          </Box>
        )}
        {visibleRows.map(({ tab, Icon, displayLabel, subtitle, displaySubtitle, selectAriaLabel, closeAriaLabel }, index) => {
          const isSelected = tab.id === selectedTabId;
          const isHovered = tab.id === hoveredTabId;
          const isFocused = tab.id === focusedTabId;
          const canClose = canCloseTab(tab.id);
          const showCloseButton = canClose && (useTouchControls || isHovered || isFocused);
          return (
            <Box
              key={tab.id}
              role="listitem"
              data-testid={`pane-tab-menu-item-${paneId}-${index}`}
              data-tab-id={tab.id}
              data-selected={isSelected ? "true" : "false"}
              data-hovered={isHovered ? "true" : "false"}
              data-focused={isFocused ? "true" : "false"}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") setHoveredRow({ tabId: tab.id, index });
              }}
              onPointerLeave={() => setHoveredRow(null)}
              onAuxClick={(event) => onAuxClickTab(event, tab.id)}
              sx={{
                position: "relative",
                display: "flex",
                alignItems: "stretch",
                minHeight: `${rowMinHeightPx}px`,
                bgcolor: isHovered ? "action.hover" : "transparent",
                "&:has(> button:focus-visible)": KEYBOARD_FOCUS_SX,
              }}
            >
              {isSelected && (
                <Box
                  aria-hidden="true"
                  data-testid={`pane-tab-menu-selected-accent-${paneId}`}
                  sx={{
                    position: "absolute",
                    insetInlineStart: 0,
                    top: 0,
                    bottom: 0,
                    width: `${PANE_TAB_BAR.MENU_SELECTED_ACCENT_WIDTH_PX}px`,
                    bgcolor: accentColor,
                    pointerEvents: "none",
                  }}
                />
              )}
              <Box
                component="button"
                type="button"
                tabIndex={-1}
                ref={(node: HTMLButtonElement | null) => {
                  if (node) {
                    rowButtonRefs.current.set(tab.id, node);
                  } else {
                    rowButtonRefs.current.delete(tab.id);
                  }
                }}
                aria-label={selectAriaLabel}
                aria-current={isSelected ? "true" : undefined}
                onFocus={() => setFocusedTabId(tab.id)}
                onBlur={() => setFocusedTabId((current) => (current === tab.id ? null : current))}
                onClick={() => selectTab(tab.id)}
                sx={{
                  ...buttonResetSx,
                  paddingBlock: 0.75,
                  paddingInlineStart: 2,
                  paddingInlineEnd: 0.5,
                  flex: "1 1 auto",
                  minWidth: 0,
                  display: "flex",
                  alignItems: "center",
                  gap: 1,
                  color: "text.primary",
                  textAlign: "start",
                }}
              >
                <Box component="span" aria-hidden="true" sx={iconColumnSx}>
                  <Icon sx={{ fontSize: rowIconFontSize, color: isSelected ? accentColor : "text.secondary" }} />
                </Box>
                <Box component="span" sx={{ flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: 0.125 }}>
                  <bdi
                    dir="auto"
                    style={{
                      ...rowTextStyle,
                      fontSize: PANE_TAB_BAR.TAB_FONT_SIZE_REM,
                      fontWeight: isSelected ? 600 : 400,
                      lineHeight: 1.3,
                    }}
                  >
                    {displayLabel}
                  </bdi>
                  {subtitle !== null && (
                    <Box
                      component="bdi"
                      dir="auto"
                      title={subtitle}
                      {...{ [SUBTITLE_ATTRIBUTE]: "" }}
                      sx={{
                        ...rowTextStyle,
                        color: "text.secondary",
                        fontSize: PANE_TAB_BAR.MENU_LOCATION_FONT_SIZE_REM,
                        fontWeight: 400,
                        lineHeight: 1.25,
                      }}
                    >
                      {displaySubtitle}
                    </Box>
                  )}
                </Box>
              </Box>

              {/* The slot has a fixed width on all rows, so that the text never moves. */}
              <Box
                sx={{
                  position: "relative",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flex: `0 0 ${closeTargetPx}px`,
                }}
              >
                {isSelected && !useTouchControls && !showCloseButton && (
                  <CheckIcon
                    aria-hidden="true"
                    data-testid={`pane-tab-menu-active-check-${paneId}`}
                    sx={{
                      position: "absolute",
                      fontSize: `${PANE_TAB_BAR.MENU_ACTIVE_INDICATOR_SIZE_PX}px`,
                      color: accentColor,
                      pointerEvents: "none",
                    }}
                  />
                )}
                {canClose && (
                  <Tooltip
                    title={showCloseButton ? closeTooltip : ""}
                    describeChild
                    disableFocusListener
                    disableTouchListener
                    disableInteractive
                    enterDelay={400}
                  >
                    <Box
                      component="button"
                      type="button"
                      data-testid={`pane-tab-menu-close-${paneId}-${index}`}
                      data-visible={showCloseButton ? "true" : "false"}
                      tabIndex={-1}
                      aria-label={closeAriaLabel}
                      onMouseDown={preventMouseFocus}
                      onClick={(event) => {
                        event.stopPropagation();
                        // A pointer must not activate a button that it cannot see. Assistive technology reports no click count.
                        if (event.detail > 0 && !showCloseButton) return;
                        onCloseTab(tab.id);
                      }}
                      sx={[closeButtonSx, { opacity: showCloseButton ? 1 : 0, pointerEvents: showCloseButton ? "auto" : "none" }]}
                    >
                      {closeGlyph}
                    </Box>
                  </Tooltip>
                )}
              </Box>
            </Box>
          );
        })}
      </Box>

      {showBulkActions && (
        <Box
          ref={bulkActionsRef}
          data-testid={`pane-tab-menu-footer-${paneId}`}
          sx={{ flexShrink: 0, py: 0.5, borderTop: 1, borderColor: "divider" }}
        >
          {bulkActions.map(({ id: actionId, label, Icon, run }) => (
            <Box
              key={actionId}
              component="button"
              type="button"
              data-testid={`pane-tab-menu-${actionId}-${paneId}`}
              onClick={() => {
                run?.();
                onClose();
              }}
              sx={{
                ...buttonResetSx,
                display: "flex",
                alignItems: "center",
                gap: 1,
                width: "100%",
                minHeight: `${footerActionMinHeightPx}px`,
                px: 2,
                color: "text.secondary",
                fontSize: PANE_TAB_BAR.TAB_FONT_SIZE_REM,
                textAlign: "start",
                [FINE_POINTER_HOVER_MEDIA]: {
                  "&:hover": { bgcolor: "action.hover", color: "text.primary" },
                },
                "&:active": { color: "text.primary" },
                "&:focus-visible": { ...KEYBOARD_FOCUS_SX, color: "text.primary" },
              }}
            >
              <Box component="span" aria-hidden="true" sx={iconColumnSx}>
                <Icon sx={{ fontSize: rowIconFontSize }} />
              </Box>
              {label}
            </Box>
          ))}
        </Box>
      )}
    </Popover>
  );
}
