import AddIcon from "@mui/icons-material/Add";
import ChevronLeftIcon from "@mui/icons-material/ChevronLeft";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import CloseIcon from "@mui/icons-material/Close";
import KeyboardArrowDownIcon from "@mui/icons-material/KeyboardArrowDown";
import { alpha, Box, darken, lighten, Popover, Tooltip, useTheme } from "@mui/material";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PANE_SHORTCUTS } from "../../config/keyboardShortcuts";
import {
  formatShortcut,
  KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE,
  useKeyboardShortcutScope,
  withShortcut,
} from "../../hooks/useKeyboardShortcuts";
import { getConnectionById } from "../../pages/FileBrowser/access";
import { getLastFolderTabId, getPaneTabFullLocation, getPaneTabLabel, type PaneTabSummary } from "../../pages/FileBrowser/tabSessions";
import type { PaneId, PaneMode } from "../../pages/FileBrowser/types";
import { getControlAccentColor, secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { PANE_TAB_BAR } from "../../theme/constants";
import type { Connection } from "../../types";
import { truncateTextByGrapheme } from "../../utils/pathDisplay";
import { usePaneTabPanGestures } from "./usePaneTabPanGestures";

const FINE_POINTER_HOVER_MEDIA = "@media (hover: hover) and (pointer: fine)";
const CLOSE_MENU_TAB_KEY = "Delete";
/**
 * Marks controls that must not activate their pane when clicked. The pane checks this attribute because stopping
 * the click would also hide it from document-level listeners, such as the click-away listener of the quick bar.
 */
export const PANE_PASSIVE_CONTROL_ATTRIBUTE = "data-pane-passive-control";

export interface PaneTabBarProps {
  paneId: PaneId;
  paneMode: PaneMode;
  isActivePane: boolean;
  tabs: readonly PaneTabSummary[];
  selectedTabId: string;
  /** A change reveals the selected tab, also if the user panned the tab bar. */
  tabRevealToken?: number;
  /** A change opens the All Tabs menu. */
  openAllTabsToken?: number;
  connections: readonly Connection[];
  useTouchControls: boolean;
  disabled?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCreateTab: () => void;
  onRestoreFocus?: () => void;
}

export interface TabBarLayoutInput {
  tabCount: number;
  selectedIndex: number;
  previousWindowStart: number;
  barWidth: number;
  /** All Tabs slot width while all tabs fit. */
  leadingControlsWidthPx: number;
  /** All Tabs slot width while tabs overflow. It must be constant for an input mode and never depend on a hidden count. */
  overflowLeadingControlsWidthPx: number;
  trailingControlsWidthPx: number;
  stepButtonWidthPx: number;
  minTabWidthPx: number;
  /** False while the user pans the tabs, so that the selected tab can leave the visible window. */
  keepSelectedVisible: boolean;
}

export interface TabBarLayout {
  visibleCount: number;
  hiddenCount: number;
  hiddenBefore: number;
  hiddenAfter: number;
  isOverflowing: boolean;
  showStepButtons: boolean;
  windowStart: number;
  availableStripWidthPx: number;
  fixedChromeWidthPx: number;
  effectiveMinTabWidthPx: number;
  effectiveMaxTabWidthPx: number;
}

/**
 * Resolves the visible tab slice and width budget without horizontal scrolling.
 *
 * - Leading (`⌄` All Tabs) and trailing (`+` New Tab) controls occupy fixed outer slots.
 * - When all tabs fit at or above `minTabWidthPx`, every tab renders in the strip (`hiddenCount === 0`)
 *   and wide labels shrink proportionally before truncating.
 * - When tabs exceed capacity, only whole unclipped tabs render inside `[windowStart, windowStart + visibleCount)`.
 *   The selected tab stays inside that window unless `keepSelectedVisible` is false.
 * - Overflow is decided once, from the width without overflow controls. The overflow controls only reduce capacity,
 *   so the result cannot oscillate between the two states.
 * - Both step buttons keep their slots during overflow. They are omitted only if no whole tab fits beside them.
 */
export function resolveTabBarLayout({
  tabCount,
  selectedIndex,
  previousWindowStart,
  barWidth,
  leadingControlsWidthPx,
  overflowLeadingControlsWidthPx,
  trailingControlsWidthPx,
  stepButtonWidthPx,
  minTabWidthPx,
  keepSelectedVisible,
}: TabBarLayoutInput): TabBarLayout {
  const fixedChromeWidthPx = leadingControlsWidthPx + trailingControlsWidthPx;
  const nonOverflowLayout = {
    visibleCount: tabCount,
    hiddenCount: 0,
    hiddenBefore: 0,
    hiddenAfter: 0,
    isOverflowing: false,
    showStepButtons: false,
    windowStart: 0,
    fixedChromeWidthPx,
  };

  if (tabCount <= 1) {
    const availableStripWidthPx = barWidth > 0 ? Math.max(0, barWidth - fixedChromeWidthPx) : 0;
    const effectiveMinTabWidthPx = availableStripWidthPx > 0 ? Math.min(minTabWidthPx, availableStripWidthPx) : minTabWidthPx;
    const effectiveMaxTabWidthPx =
      availableStripWidthPx > 0 ? Math.max(effectiveMinTabWidthPx, availableStripWidthPx) : PANE_TAB_BAR.OVERFLOW_MAX_TAB_WIDTH_PX;

    return {
      ...nonOverflowLayout,
      availableStripWidthPx,
      effectiveMinTabWidthPx,
      effectiveMaxTabWidthPx,
    };
  }

  if (barWidth <= 0) {
    return {
      ...nonOverflowLayout,
      availableStripWidthPx: 0,
      effectiveMinTabWidthPx: minTabWidthPx,
      effectiveMaxTabWidthPx: PANE_TAB_BAR.OVERFLOW_MAX_TAB_WIDTH_PX,
    };
  }

  const availableStripWidthPx = Math.max(0, barWidth - fixedChromeWidthPx);
  const capacity = Math.max(1, Math.floor(availableStripWidthPx / minTabWidthPx));

  if (tabCount <= capacity) {
    const effectiveMinTabWidthPx = availableStripWidthPx > 0 ? Math.min(minTabWidthPx, availableStripWidthPx) : minTabWidthPx;
    const effectiveMaxTabWidthPx = Math.max(
      effectiveMinTabWidthPx,
      Math.min(
        availableStripWidthPx,
        Math.max(PANE_TAB_BAR.OVERFLOW_MAX_TAB_WIDTH_PX, Math.floor(availableStripWidthPx / Math.max(tabCount, 1)))
      )
    );

    return {
      ...nonOverflowLayout,
      availableStripWidthPx,
      effectiveMinTabWidthPx,
      effectiveMaxTabWidthPx,
    };
  }

  const overflowControlsWidthPx = overflowLeadingControlsWidthPx + trailingControlsWidthPx;
  const stepButtonsWidthPx = 2 * stepButtonWidthPx;
  const showStepButtons = barWidth - overflowControlsWidthPx - stepButtonsWidthPx >= minTabWidthPx;
  const overflowChromeWidthPx = overflowControlsWidthPx + (showStepButtons ? stepButtonsWidthPx : 0);
  const overflowStripWidthPx = Math.max(0, barWidth - overflowChromeWidthPx);
  const visibleCount = Math.min(tabCount - 1, Math.max(1, Math.floor(overflowStripWidthPx / minTabWidthPx)));
  const hiddenCount = tabCount - visibleCount;
  const clampedStart = Math.max(0, Math.min(previousWindowStart, hiddenCount));
  const safeSelectedIndex = Math.max(0, Math.min(selectedIndex, tabCount - 1));

  let windowStart = clampedStart;
  if (keepSelectedVisible) {
    if (safeSelectedIndex < clampedStart) {
      windowStart = safeSelectedIndex;
    } else if (safeSelectedIndex >= clampedStart + visibleCount) {
      windowStart = safeSelectedIndex - visibleCount + 1;
    }
  }

  const effectiveMinTabWidthPx = overflowStripWidthPx > 0 ? Math.min(minTabWidthPx, overflowStripWidthPx) : minTabWidthPx;
  const effectiveMaxTabWidthPx = Math.max(effectiveMinTabWidthPx, overflowStripWidthPx);

  return {
    visibleCount,
    hiddenCount,
    hiddenBefore: windowStart,
    hiddenAfter: hiddenCount - windowStart,
    isOverflowing: true,
    showStepButtons,
    windowStart,
    availableStripWidthPx: overflowStripWidthPx,
    fixedChromeWidthPx: overflowChromeWidthPx,
    effectiveMinTabWidthPx,
    effectiveMaxTabWidthPx,
  };
}

interface TabStepButtonProps {
  testId: string;
  label: string;
  /** Points to the physical left side. The caller resolves the text direction. */
  pointsLeft: boolean;
  /** True when no more tabs are hidden on this side. */
  atEnd: boolean;
  disabled: boolean;
  /** Highlights the button when the selected tab is hidden on its side. */
  leadsToSelectedTab: boolean;
  useTouchControls: boolean;
  widthPx: number;
  heightPx: number;
  hoverBg: string;
  onMouseDown: (event: React.MouseEvent<HTMLElement>) => void;
  onStep: () => void;
}

const TabStepButton: React.FC<TabStepButtonProps> = ({
  testId,
  label,
  pointsLeft,
  atEnd,
  disabled,
  leadsToSelectedTab,
  useTouchControls,
  widthPx,
  heightPx,
  hoverBg,
  onMouseDown,
  onStep,
}) => {
  const theme = useTheme();
  const isDisabled = disabled || atEnd;
  const StepIcon = pointsLeft ? ChevronLeftIcon : ChevronRightIcon;
  const restingColor = leadsToSelectedTab ? getControlAccentColor(theme) : "text.secondary";
  const activeSx = { bgcolor: hoverBg, color: leadsToSelectedTab ? restingColor : "text.primary" };

  return (
    <Tooltip title={disabled ? "" : label} describeChild disableFocusListener disableTouchListener enterDelay={400}>
      {/* The wrapper handles the pointer for a disabled button: it shows the tooltip and keeps focus in the file list. */}
      <Box
        {...{ [PANE_PASSIVE_CONTROL_ATTRIBUTE]: "" }}
        onMouseDown={onMouseDown}
        sx={{
          display: "flex",
          alignItems: "center",
          flex: `0 0 ${widthPx}px`,
          width: `${widthPx}px`,
          height: "100%",
          zIndex: 1,
        }}
      >
        <Box
          component="button"
          type="button"
          data-testid={testId}
          data-leads-to-selected={leadsToSelectedTab ? "true" : "false"}
          tabIndex={-1}
          aria-label={label}
          disabled={isDisabled}
          onClick={onStep}
          sx={{
            appearance: "none",
            border: 0,
            borderRadius: 1,
            margin: 0,
            padding: 0,
            width: `${widthPx}px`,
            minWidth: `${widthPx}px`,
            height: `${heightPx}px`,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            bgcolor: "transparent",
            color: restingColor,
            cursor: isDisabled ? "default" : "pointer",
            opacity: isDisabled ? PANE_TAB_BAR.STEP_DISABLED_OPACITY : 1,
            pointerEvents: isDisabled ? "none" : "auto",
            ...(!useTouchControls && !isDisabled ? { [FINE_POINTER_HOVER_MEDIA]: { "&:hover": activeSx } } : {}),
            ...(!isDisabled ? { "&:active": activeSx } : {}),
            "&:focus": {
              outline: "none",
            },
          }}
        >
          <StepIcon aria-hidden="true" sx={{ fontSize: `${PANE_TAB_BAR.STEP_ICON_FONT_SIZE_PX}px` }} />
        </Box>
      </Box>
    </Tooltip>
  );
};

/**
 * Per-pane folder tab bar.
 *
 * Design invariants:
 * - Chrome-style control placement: an arrow-down (`⌄`) All Tabs menu button sits to the left of the tabs,
 *   and a plus (`+`) New Tab button sits to the right of the tabs.
 * - Zero horizontal scrolling: tabs shrink proportionally down to a readable floor, and any additional
 *   tabs beyond bar capacity are accessed via the leading All Tabs vertical popover while keeping only
 *   whole, unclipped tabs in the bar.
 * - Overflow stays visible at rest: the All Tabs button shows the hidden count, and step buttons with edge fades show
 *   the direction. Both step buttons keep their slots, so panning never moves the tabs or controls.
 * - The bar reveals the active tab by default. The step buttons, the mouse wheel, and touch swipes pan the visible tabs
 *   without a tab change. The next selection or reveal request, or the end of overflow, restores the default.
 * - Middle-clicking (`auxclick` button 1) closes any closable tab directly in both the bar and the menu.
 * - Close button overlays the trailing title end without participating in tab width.
 * - Bar controls stay out of sequential keyboard navigation (`tabIndex={-1}`) and never retain DOM focus.
 */
export const PaneTabBar: React.FC<PaneTabBarProps> = React.memo(
  ({
    paneId,
    paneMode,
    isActivePane,
    tabs,
    selectedTabId,
    tabRevealToken = 0,
    openAllTabsToken = 0,
    connections,
    useTouchControls,
    disabled = false,
    onSelectTab,
    onCloseTab,
    onCreateTab,
    onRestoreFocus,
  }) => {
    const theme = useTheme();
    const { t } = useTranslation();
    const isRtl = theme.direction === "rtl";
    const menuPopoverId = useId();

    const barRef = useRef<HTMLDivElement | null>(null);
    const allTabsButtonRef = useRef<HTMLButtonElement | null>(null);
    const restoreFocusAfterMenuRef = useRef<boolean>(false);
    const handledOpenAllTabsTokenRef = useRef<number>(openAllTabsToken);
    const windowStartRef = useRef<number>(0);
    const maxWindowStartRef = useRef<number>(0);
    const menuListRef = useRef<HTMLDivElement | null>(null);
    const menuSelectRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
    const selectedTabIdRef = useRef<string>(selectedTabId);
    selectedTabIdRef.current = selectedTabId;
    const [hoveredTabId, setHoveredTabId] = useState<string | null>(null);
    const [barWidth, setBarWidth] = useState<number>(0);
    const [menuAnchorEl, setMenuAnchorEl] = useState<HTMLButtonElement | null>(null);
    const [focusedMenuIndex, setFocusedMenuIndex] = useState<number>(0);
    /** First visible tab while the user pans the tab bar. `null` means that the bar keeps the selected tab visible. */
    const [manualWindowStart, setManualWindowStart] = useState<number | null>(null);
    const revealKey = `${selectedTabId}:${tabRevealToken}`;
    const [handledRevealKey, setHandledRevealKey] = useState<string>(revealKey);

    const isClosable = tabs.length > 1;
    const lastFolderTabId = getLastFolderTabId(tabs);
    const showMenuButton = tabs.length > 0;
    const isMenuOpen = Boolean(menuAnchorEl) && showMenuButton && !disabled;
    const previousTabCountRef = useRef<number>(tabs.length);
    const menuShortcutScope = useKeyboardShortcutScope(isMenuOpen);

    const barHeightPx = useTouchControls ? PANE_TAB_BAR.HEIGHT_TOUCH_PX : PANE_TAB_BAR.HEIGHT_MOUSE_PX;
    const fallbackStartPaddingPx = useTouchControls
      ? PANE_TAB_BAR.BAR_INLINE_START_PADDING_TOUCH_PX
      : PANE_TAB_BAR.BAR_INLINE_START_PADDING_MOUSE_PX;
    const titleInlinePaddingPx = useTouchControls ? PANE_TAB_BAR.TITLE_INLINE_PADDING_TOUCH_PX : PANE_TAB_BAR.TITLE_INLINE_PADDING_MOUSE_PX;
    const closeTargetPx = useTouchControls ? PANE_TAB_BAR.CONTROL_TARGET_TOUCH_PX : PANE_TAB_BAR.CONTROL_TARGET_MOUSE_PX;
    const closePillSizePx = useTouchControls ? PANE_TAB_BAR.CLOSE_PILL_TOUCH_PX : PANE_TAB_BAR.CLOSE_PILL_MOUSE_PX;

    const menuButtonSizePx = useTouchControls ? PANE_TAB_BAR.MENU_BUTTON_SIZE_TOUCH_PX : PANE_TAB_BAR.MENU_BUTTON_SIZE_MOUSE_PX;
    const menuMarginStartPx = useTouchControls
      ? PANE_TAB_BAR.MENU_BUTTON_MARGIN_START_TOUCH_PX
      : PANE_TAB_BAR.MENU_BUTTON_MARGIN_START_MOUSE_PX;
    const menuMarginEndPx = useTouchControls ? PANE_TAB_BAR.MENU_BUTTON_MARGIN_END_TOUCH_PX : PANE_TAB_BAR.MENU_BUTTON_MARGIN_END_MOUSE_PX;
    const fittingMenuSlotWidthPx = showMenuButton ? menuMarginStartPx + menuButtonSizePx + menuMarginEndPx : fallbackStartPaddingPx;
    const overflowMenuButtonWidthPx = useTouchControls
      ? PANE_TAB_BAR.MENU_OVERFLOW_WIDTH_TOUCH_PX
      : PANE_TAB_BAR.MENU_OVERFLOW_WIDTH_MOUSE_PX;
    const overflowMenuSlotWidthPx = menuMarginStartPx + overflowMenuButtonWidthPx + menuMarginEndPx;
    const stepButtonWidthPx = useTouchControls ? PANE_TAB_BAR.STEP_BUTTON_WIDTH_TOUCH_PX : PANE_TAB_BAR.STEP_BUTTON_WIDTH_MOUSE_PX;

    const addButtonSizePx = useTouchControls ? PANE_TAB_BAR.ADD_BUTTON_SIZE_TOUCH_PX : PANE_TAB_BAR.ADD_BUTTON_SIZE_MOUSE_PX;
    const addMarginEndPx = useTouchControls ? PANE_TAB_BAR.ADD_BUTTON_MARGIN_END_TOUCH_PX : PANE_TAB_BAR.ADD_BUTTON_MARGIN_END_MOUSE_PX;
    const addSlotWidthPx = PANE_TAB_BAR.ADD_BUTTON_MARGIN_START_PX + addButtonSizePx + addMarginEndPx;

    const minTabWidthPx = isClosable
      ? useTouchControls
        ? PANE_TAB_BAR.MIN_CLOSABLE_TAB_WIDTH_TOUCH_PX
        : PANE_TAB_BAR.MIN_CLOSABLE_TAB_WIDTH_MOUSE_PX
      : useTouchControls
        ? PANE_TAB_BAR.MIN_SINGLE_TAB_WIDTH_TOUCH_PX
        : PANE_TAB_BAR.MIN_SINGLE_TAB_WIDTH_MOUSE_PX;

    const selectedIndex = useMemo(() => {
      const idx = tabs.findIndex((tab) => tab.id === selectedTabId);
      return Math.max(idx, 0);
    }, [selectedTabId, tabs]);

    const isRevealRequested = handledRevealKey !== revealKey;
    const activeManualWindowStart = isRevealRequested ? null : manualWindowStart;
    const layout = resolveTabBarLayout({
      tabCount: tabs.length,
      selectedIndex,
      previousWindowStart: activeManualWindowStart ?? windowStartRef.current,
      barWidth,
      leadingControlsWidthPx: fittingMenuSlotWidthPx,
      overflowLeadingControlsWidthPx: overflowMenuSlotWidthPx,
      trailingControlsWidthPx: addSlotWidthPx,
      stepButtonWidthPx,
      minTabWidthPx,
      keepSelectedVisible: activeManualWindowStart === null,
    });
    windowStartRef.current = layout.windowStart;
    // The last valid window start equals the hidden count. Both are 0 when all tabs fit.
    maxWindowStartRef.current = layout.hiddenCount;

    // Leave manual pan mode during render, so that the outdated tab window never paints.
    if (isRevealRequested) {
      setHandledRevealKey(revealKey);
    }
    if (manualWindowStart !== null && (isRevealRequested || !layout.isOverflowing)) {
      setManualWindowStart(null);
    }

    const menuSlotWidthPx = layout.isOverflowing ? overflowMenuSlotWidthPx : fittingMenuSlotWidthPx;
    const menuButtonWidthPx = layout.isOverflowing ? overflowMenuButtonWidthPx : menuButtonSizePx;

    const panTabs = useCallback((tabDelta: number) => {
      setManualWindowStart((current) => {
        const maxWindowStart = maxWindowStartRef.current;
        const start = Math.min(current ?? windowStartRef.current, maxWindowStart);
        const nextStart = Math.max(0, Math.min(start + tabDelta, maxWindowStart));
        return nextStart === start ? current : nextStart;
      });
    }, []);

    const stripPanHandlers = usePaneTabPanGestures({
      barRef,
      enabled: layout.isOverflowing && !disabled,
      isRtl,
      visibleCount: layout.visibleCount,
      onPan: panTabs,
    });

    const visibleTabs = useMemo(
      () => (layout.hiddenCount === 0 ? tabs : tabs.slice(layout.windowStart, layout.windowStart + layout.visibleCount)),
      [layout.hiddenCount, layout.visibleCount, layout.windowStart, tabs]
    );

    const resolvedTabMeta = useMemo(
      () =>
        tabs.map((tab) => {
          const connectionName = getConnectionById(connections, tab.connectionId)?.name ?? tab.connectionId;
          const rawLabel = getPaneTabLabel(tab, connectionName);
          const displayLabel = truncateTextByGrapheme(rawLabel, PANE_TAB_BAR.MAX_LABEL_GRAPHEMES);
          const fullLocation = getPaneTabFullLocation(tab, connectionName);
          const selectAriaLabel =
            tab.searchTitle ??
            t("fileBrowser.tabs.selectTabAriaLabel", {
              name: rawLabel,
              location: fullLocation,
            });
          const closeAriaLabel = t("fileBrowser.tabs.closeTabAriaLabel", {
            name: rawLabel,
            location: fullLocation,
          });
          return {
            tab,
            rawLabel,
            displayLabel,
            fullLocation,
            selectAriaLabel,
            closeAriaLabel,
          };
        }),
      [connections, t, tabs]
    );

    const colors = useMemo(() => {
      const baseBg = theme.palette.background.default;
      const isDark = theme.palette.mode === "dark";
      const trackBg = isDark ? darken(baseBg, 0.12) : darken(baseBg, 0.03);
      const unselectedHoverBg = isDark ? lighten(baseBg, 0.04) : darken(baseBg, 0.014);
      const selectedBg = baseBg;
      const showActiveTopAccent = paneMode === "dual" && isActivePane;
      const closePillHoverBg = alpha(theme.palette.text.primary, isDark ? 0.14 : 0.08);
      const addHoverBg = alpha(theme.palette.text.primary, isDark ? 0.1 : 0.06);
      const overflowPillBg = alpha(theme.palette.text.primary, isDark ? 0.09 : 0.06);
      const overflowPillHoverBg = alpha(theme.palette.text.primary, isDark ? 0.18 : 0.12);

      return {
        trackBg,
        unselectedBg: trackBg,
        unselectedHoverBg,
        selectedBg,
        showActiveTopAccent,
        closePillHoverBg,
        addHoverBg,
        overflowPillBg,
        overflowPillHoverBg,
      };
    }, [isActivePane, paneMode, theme.palette.background.default, theme.palette.mode, theme.palette.text.primary]);

    const measureBar = useCallback(() => {
      const nextWidth = barRef.current?.clientWidth ?? 0;
      setBarWidth((previous) => (previous === nextWidth ? previous : nextWidth));
    }, []);

    // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure synchronously when pane layout mode or input mode changes
    useLayoutEffect(() => {
      measureBar();
    }, [paneMode, useTouchControls, measureBar]);

    useEffect(() => {
      const bar = barRef.current;
      if (!bar) {
        return;
      }

      measureBar();
      const observer = new ResizeObserver(() => {
        measureBar();
      });
      observer.observe(bar);
      if (bar.parentElement) {
        observer.observe(bar.parentElement);
      }
      window.addEventListener("resize", measureBar);
      return () => {
        window.removeEventListener("resize", measureBar);
        observer.disconnect();
      };
    }, [measureBar]);

    const closeMenu = useCallback((restoreFocus: boolean) => {
      restoreFocusAfterMenuRef.current = restoreFocus;
      setMenuAnchorEl(null);
    }, []);

    // Restore focus only after the menu closes. While it is open, its focus trap takes focus back.
    useEffect(() => {
      if (!menuAnchorEl && restoreFocusAfterMenuRef.current) {
        restoreFocusAfterMenuRef.current = false;
        onRestoreFocus?.();
      }
    }, [menuAnchorEl, onRestoreFocus]);

    // Dismiss the popover cleanly if controls become disabled or the user closes down from multiple tabs to a single remaining tab.
    useEffect(() => {
      const previousTabCount = previousTabCountRef.current;
      previousTabCountRef.current = tabs.length;
      const closedDownToSingleTab = previousTabCount > 1 && tabs.length <= 1;
      if (menuAnchorEl && (!showMenuButton || disabled || closedDownToSingleTab)) {
        closeMenu(true);
      }
    }, [closeMenu, disabled, menuAnchorEl, showMenuButton, tabs.length]);

    useEffect(() => {
      if (handledOpenAllTabsTokenRef.current === openAllTabsToken) {
        return;
      }
      handledOpenAllTabsTokenRef.current = openAllTabsToken;
      if (!disabled && allTabsButtonRef.current) {
        setFocusedMenuIndex(selectedIndex);
        setMenuAnchorEl(allTabsButtonRef.current);
      }
    }, [disabled, openAllTabsToken, selectedIndex]);

    const revealMenuButton = useCallback((button: HTMLButtonElement) => {
      const listEl = menuListRef.current;
      const rowEl = button.parentElement;
      if (listEl && rowEl && listEl.clientHeight > 0) {
        const previousEl = rowEl.previousElementSibling;
        const sectionLabelEl = previousEl instanceof HTMLElement && previousEl.getAttribute("role") === "presentation" ? previousEl : null;
        const rowTop = (sectionLabelEl ?? rowEl).offsetTop;
        const rowBottom = rowEl.offsetTop + rowEl.offsetHeight;
        if (rowBottom > listEl.scrollTop + listEl.clientHeight) {
          listEl.scrollTop = rowBottom - listEl.clientHeight;
        } else if (rowTop < listEl.scrollTop) {
          listEl.scrollTop = rowTop;
        }
      } else {
        button.scrollIntoView?.({ block: "nearest" });
      }
    }, []);

    const safeFocusedMenuIndex = tabs.length > 0 ? Math.max(0, Math.min(focusedMenuIndex, tabs.length - 1)) : 0;

    const handleMenuListRef = useCallback(
      (node: HTMLDivElement | null) => {
        menuListRef.current = node;
        if (!node) {
          return;
        }
        const targetBtn = menuSelectRefs.current.get(selectedTabIdRef.current) ?? menuSelectRefs.current.values().next().value;
        if (targetBtn) {
          revealMenuButton(targetBtn);
          targetBtn.focus({ preventScroll: true });
        }
      },
      [revealMenuButton]
    );

    // Retain focus inside the popover if the currently focused row is removed by closing a tab.
    useLayoutEffect(() => {
      const listEl = menuListRef.current;
      if (!isMenuOpen || !listEl) {
        return;
      }

      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && listEl.contains(activeEl) && activeEl.tagName === "BUTTON") {
        return;
      }
      const fallbackTabId = tabs[safeFocusedMenuIndex]?.id ?? selectedTabId;
      const targetBtn = menuSelectRefs.current.get(fallbackTabId) ?? menuSelectRefs.current.values().next().value;
      if (targetBtn) {
        revealMenuButton(targetBtn);
        targetBtn.focus({ preventScroll: true });
      }
    }, [isMenuOpen, revealMenuButton, safeFocusedMenuIndex, selectedTabId, tabs]);

    const preventMouseFocus = useCallback((event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault();
    }, []);

    const handleBarFocusCapture = useCallback(
      (event: React.FocusEvent<HTMLDivElement>) => {
        if (event.currentTarget.contains(event.target)) {
          onRestoreFocus?.();
        }
      },
      [onRestoreFocus]
    );

    const handleMiddleClickClose = useCallback(
      (event: React.MouseEvent<HTMLElement>, tabId: string) => {
        if (event.button === 1 && isClosable && tabId !== lastFolderTabId && !disabled) {
          event.preventDefault();
          event.stopPropagation();
          onCloseTab(tabId);
        }
      },
      [disabled, isClosable, lastFolderTabId, onCloseTab]
    );

    const handleMenuKeyDown = useCallback(
      (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
          return;
        }
        // A held Alt+Down opens the menu and then repeats inside it.
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
          return;
        }

        const orderedButtons = tabs
          .map((tab) => menuSelectRefs.current.get(tab.id))
          .filter((btn): btn is HTMLButtonElement => Boolean(btn));
        if (orderedButtons.length === 0) {
          return;
        }

        const activeIdx = orderedButtons.indexOf(document.activeElement as HTMLButtonElement);
        const currentIdx = activeIdx >= 0 ? activeIdx : safeFocusedMenuIndex;

        if (event.key === "ArrowDown") {
          event.preventDefault();
          const nextIdx = (currentIdx + 1) % orderedButtons.length;
          setFocusedMenuIndex(nextIdx);
          const nextBtn = orderedButtons[nextIdx];
          if (nextBtn) {
            revealMenuButton(nextBtn);
            nextBtn.focus({ preventScroll: true });
          }
          return;
        }

        if (event.key === "ArrowUp") {
          event.preventDefault();
          const prevIdx = (currentIdx - 1 + orderedButtons.length) % orderedButtons.length;
          setFocusedMenuIndex(prevIdx);
          const prevBtn = orderedButtons[prevIdx];
          if (prevBtn) {
            revealMenuButton(prevBtn);
            prevBtn.focus({ preventScroll: true });
          }
          return;
        }

        if (event.key === "Home") {
          event.preventDefault();
          setFocusedMenuIndex(0);
          const firstBtn = orderedButtons[0];
          if (firstBtn) {
            revealMenuButton(firstBtn);
            firstBtn.focus({ preventScroll: true });
          }
          return;
        }

        if (event.key === "End") {
          event.preventDefault();
          const lastIdx = orderedButtons.length - 1;
          setFocusedMenuIndex(lastIdx);
          const lastBtn = orderedButtons[lastIdx];
          if (lastBtn) {
            revealMenuButton(lastBtn);
            lastBtn.focus({ preventScroll: true });
          }
          return;
        }

        if (event.key === CLOSE_MENU_TAB_KEY && isClosable && !disabled && currentIdx >= 0) {
          const targetTab = tabs[currentIdx];
          if (targetTab && targetTab.id !== lastFolderTabId) {
            event.preventDefault();
            onCloseTab(targetTab.id);
          }
        }
      },
      [closeMenu, disabled, isClosable, lastFolderTabId, onCloseTab, revealMenuButton, safeFocusedMenuIndex, tabs]
    );

    const groupAriaLabel =
      paneMode === "dual"
        ? t(paneId === "left" ? "fileBrowser.tabs.leftPaneGroupAriaLabel" : "fileBrowser.tabs.rightPaneGroupAriaLabel")
        : t("fileBrowser.tabs.groupAriaLabel");

    const newTabTooltip = withShortcut({
      ...PANE_SHORTCUTS.NEW_TAB,
      description: t("fileBrowser.tabs.newTab"),
    });
    const closeTabLabel = t("fileBrowser.tabs.closeTab");
    const closeTabTooltip = withShortcut({ ...PANE_SHORTCUTS.CLOSE_TAB, description: closeTabLabel });
    const closeBackgroundTabTooltip = t("fileBrowser.tabs.closeBackgroundTabTooltip", {
      shortcut: formatShortcut(PANE_SHORTCUTS.CLOSE_TAB),
    });
    const closeMenuTabTooltip = t("fileBrowser.tabs.closeMenuTabTooltip", { shortcut: formatShortcut({ keys: CLOSE_MENU_TAB_KEY }) });

    const allTabsLabel =
      layout.hiddenCount > 0
        ? t("fileBrowser.tabs.allTabsOverflowAriaLabel", { total: tabs.length, hidden: layout.hiddenCount })
        : t("fileBrowser.tabs.allTabsAriaLabel", { total: tabs.length });
    const allTabsTooltip = withShortcut({ ...PANE_SHORTCUTS.ALL_TABS, description: allTabsLabel });
    const allTabsActiveBg = layout.isOverflowing ? colors.overflowPillHoverBg : colors.addHoverBg;
    const hiddenCountLabel =
      layout.hiddenCount > PANE_TAB_BAR.MENU_OVERFLOW_COUNT_CAP ? `${PANE_TAB_BAR.MENU_OVERFLOW_COUNT_CAP}+` : `+${layout.hiddenCount}`;
    const stepEarlierLabel =
      layout.hiddenBefore > 0
        ? t("fileBrowser.tabs.stepEarlierAriaLabel", { count: layout.hiddenBefore })
        : t("fileBrowser.tabs.stepEarlierAtStartAriaLabel");
    const stepLaterLabel =
      layout.hiddenAfter > 0
        ? t("fileBrowser.tabs.stepLaterAriaLabel", { count: layout.hiddenAfter })
        : t("fileBrowser.tabs.stepLaterAtEndAriaLabel");
    const menuHeaderLabel = layout.isOverflowing
      ? t("fileBrowser.tabs.menuHeaderOverflow", { total: tabs.length, hidden: layout.hiddenCount })
      : t("fileBrowser.tabs.menuHeaderCount", { count: tabs.length });

    const getMenuSectionLabel = (index: number): string | null => {
      if (!layout.isOverflowing) {
        return null;
      }
      if (index === layout.windowStart) {
        return t("fileBrowser.tabs.menuSectionVisible");
      }
      if (index === 0) {
        return t("fileBrowser.tabs.menuSectionHiddenBefore");
      }
      return index === layout.windowStart + layout.visibleCount ? t("fileBrowser.tabs.menuSectionHiddenAfter") : null;
    };

    const barContentHeightPx = barHeightPx - PANE_TAB_BAR.BAR_TOP_INSET_PX;
    const controlHeightPx = useTouchControls ? barContentHeightPx : addButtonSizePx;
    const menuRowMinHeightPx = useTouchControls ? PANE_TAB_BAR.MENU_ITEM_MIN_HEIGHT_TOUCH_PX : PANE_TAB_BAR.MENU_ITEM_MIN_HEIGHT_MOUSE_PX;

    const stepButtonProps = {
      disabled,
      useTouchControls,
      widthPx: stepButtonWidthPx,
      heightPx: barContentHeightPx,
      hoverBg: colors.addHoverBg,
      onMouseDown: preventMouseFocus,
    };

    const renderEdgeFade = (side: "start" | "end") => (
      <Box
        aria-hidden="true"
        data-testid={`pane-tab-fade-${side}-${paneId}`}
        sx={{
          position: "absolute",
          top: 0,
          // Keep the 1 px divider below the tabs visible.
          bottom: "1px",
          [side === "start" ? "insetInlineStart" : "insetInlineEnd"]: 0,
          width: `${PANE_TAB_BAR.STRIP_OVERFLOW_FADE_WIDTH_PX}px`,
          background: `linear-gradient(${isRtl ? "to left" : "to right"}, ${
            side === "start" ? `${colors.trackBg}, transparent` : `transparent, ${colors.trackBg}`
          })`,
          pointerEvents: "none",
          zIndex: 3,
        }}
      />
    );

    return (
      <>
        <Box
          ref={barRef}
          role="group"
          aria-label={groupAriaLabel}
          data-testid={`pane-tab-bar-${paneId}`}
          data-touch-controls={useTouchControls ? "true" : "false"}
          onFocusCapture={handleBarFocusCapture}
          sx={{
            display: "flex",
            alignItems: "stretch",
            width: "100%",
            minWidth: 0,
            height: `${barHeightPx}px`,
            minHeight: `${barHeightPx}px`,
            maxHeight: `${barHeightPx}px`,
            paddingTop: `${PANE_TAB_BAR.BAR_TOP_INSET_PX}px`,
            paddingInlineStart: showMenuButton ? 0 : `${fallbackStartPaddingPx}px`,
            boxSizing: "border-box",
            bgcolor: colors.trackBg,
            position: "relative",
            userSelect: "none",
            "&::after": {
              content: '""',
              position: "absolute",
              insetInline: 0,
              bottom: 0,
              height: "1px",
              bgcolor: "divider",
              pointerEvents: "none",
              zIndex: 0,
            },
          }}
        >
          {/* Leading All Tabs menu button (`⌄`, or `+N ⌄` when tabs are hidden) */}
          {showMenuButton && (
            <Box
              sx={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flex: `0 0 ${menuSlotWidthPx}px`,
                width: `${menuSlotWidthPx}px`,
                height: "100%",
                paddingInlineStart: `${menuMarginStartPx}px`,
                paddingInlineEnd: `${menuMarginEndPx}px`,
                boxSizing: "border-box",
                zIndex: 1,
              }}
            >
              <Tooltip title={disabled || isMenuOpen ? "" : allTabsTooltip} disableFocusListener disableTouchListener enterDelay={400}>
                <Box
                  component="button"
                  type="button"
                  ref={allTabsButtonRef}
                  data-testid={`pane-tab-all-tabs-${paneId}`}
                  data-hidden-count={layout.hiddenCount}
                  tabIndex={-1}
                  aria-label={allTabsLabel}
                  aria-haspopup="dialog"
                  aria-expanded={isMenuOpen ? "true" : "false"}
                  aria-controls={isMenuOpen ? menuPopoverId : undefined}
                  disabled={disabled}
                  onMouseDown={preventMouseFocus}
                  onClick={(event) => {
                    const target = event.currentTarget;
                    setFocusedMenuIndex(selectedIndex);
                    setMenuAnchorEl((current) => (current ? null : target));
                  }}
                  sx={{
                    appearance: "none",
                    border: 0,
                    borderRadius: 1.5,
                    margin: 0,
                    padding: 0,
                    width: `${menuButtonWidthPx}px`,
                    minWidth: `${menuButtonWidthPx}px`,
                    height: `${controlHeightPx}px`,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: `${PANE_TAB_BAR.MENU_OVERFLOW_GAP_PX}px`,
                    bgcolor: isMenuOpen ? allTabsActiveBg : layout.isOverflowing ? colors.overflowPillBg : "transparent",
                    color: isMenuOpen ? "text.primary" : "text.secondary",
                    fontFamily: theme.typography.fontFamily,
                    cursor: disabled ? "default" : "pointer",
                    ...(!useTouchControls && !disabled
                      ? {
                          [FINE_POINTER_HOVER_MEDIA]: {
                            "&:hover": {
                              bgcolor: allTabsActiveBg,
                              color: "text.primary",
                            },
                          },
                        }
                      : {}),
                    ...(!disabled
                      ? {
                          "&:active": {
                            bgcolor: allTabsActiveBg,
                            color: "text.primary",
                          },
                        }
                      : {}),
                    "&:focus": {
                      outline: "none",
                    },
                  }}
                >
                  {layout.isOverflowing && (
                    <Box
                      component="span"
                      // In right-to-left text, the plus sign would move behind the number.
                      dir="ltr"
                      data-testid={`pane-tab-hidden-count-${paneId}`}
                      sx={{
                        fontSize: PANE_TAB_BAR.MENU_OVERFLOW_COUNT_FONT_SIZE_REM,
                        fontWeight: 600,
                        fontVariantNumeric: "tabular-nums",
                        lineHeight: 1,
                      }}
                    >
                      {hiddenCountLabel}
                    </Box>
                  )}
                  <KeyboardArrowDownIcon
                    aria-hidden="true"
                    sx={{
                      fontSize: `${PANE_TAB_BAR.MENU_ICON_FONT_SIZE_PX}px`,
                      transform: isMenuOpen ? "rotate(180deg)" : "none",
                      transition: "transform 120ms ease",
                    }}
                  />
                </Box>
              </Tooltip>
            </Box>
          )}

          {layout.showStepButtons && (
            <TabStepButton
              {...stepButtonProps}
              testId={`pane-tab-step-start-${paneId}`}
              label={stepEarlierLabel}
              pointsLeft={!isRtl}
              atEnd={layout.hiddenBefore === 0}
              leadsToSelectedTab={selectedIndex < layout.windowStart}
              onStep={() => panTabs(-1)}
            />
          )}

          {/* Clamped, non-scrolling tab strip — shrinks tabs proportionally and renders only whole tabs */}
          <Box
            data-testid={`pane-tab-strip-wrapper-${paneId}`}
            sx={{
              position: "relative",
              display: "flex",
              flex: layout.isOverflowing ? "1 1 auto" : "0 1 auto",
              minWidth: 0,
              maxWidth:
                layout.availableStripWidthPx > 0 ? `${layout.availableStripWidthPx}px` : `calc(100% - ${layout.fixedChromeWidthPx}px)`,
              height: "100%",
              zIndex: 1,
            }}
          >
            <Box
              data-testid={`pane-tab-strip-${paneId}`}
              tabIndex={-1}
              {...stripPanHandlers}
              sx={{
                display: "flex",
                alignItems: "stretch",
                flex: layout.isOverflowing ? "1 1 auto" : "0 1 auto",
                minWidth: 0,
                height: "100%",
                gap: `${PANE_TAB_BAR.TAB_GAP_PX}px`,
                overflow: "hidden",
                touchAction: layout.isOverflowing ? "pan-y pinch-zoom" : undefined,
                "&:focus": {
                  outline: "none",
                },
              }}
            >
              {visibleTabs.map((tab, visibleIndex) => {
                const tabIndex = layout.windowStart + visibleIndex;
                const meta = resolvedTabMeta[tabIndex];
                if (!meta) {
                  return null;
                }

                const { displayLabel, fullLocation, selectAriaLabel, closeAriaLabel } = meta;
                const isSelected = tab.id === selectedTabId;
                const isHovered = !useTouchControls && hoveredTabId === tab.id;
                const nextTab = visibleTabs[visibleIndex + 1];
                const isNextSelected = nextTab?.id === selectedTabId;
                const isNextHovered = !useTouchControls && nextTab !== undefined && hoveredTabId === nextTab.id;
                const showTrailingSeparator =
                  !isSelected && !isNextSelected && !isHovered && !isNextHovered && visibleIndex < visibleTabs.length - 1;
                const tabCurrentBg = isSelected ? colors.selectedBg : isHovered ? colors.unselectedHoverBg : colors.unselectedBg;
                const canClose = isClosable && tab.id !== lastFolderTabId;
                const showCloseOverlay = canClose && !disabled && (useTouchControls || isHovered);

                return (
                  <Box
                    key={tab.id}
                    data-testid={`pane-tab-item-${paneId}-${tabIndex}`}
                    data-tab-id={tab.id}
                    data-selected={isSelected ? "true" : "false"}
                    onMouseDown={preventMouseFocus}
                    onAuxClick={(event) => handleMiddleClickClose(event, tab.id)}
                    onPointerEnter={(event) => {
                      if (event.pointerType === "mouse" && !useTouchControls) {
                        setHoveredTabId(tab.id);
                      }
                    }}
                    onPointerLeave={(event) => {
                      if (event.pointerType === "mouse") {
                        setHoveredTabId((current) => (current === tab.id ? null : current));
                      }
                    }}
                    sx={{
                      position: "relative",
                      display: "inline-flex",
                      alignItems: "stretch",
                      flex: layout.hiddenCount > 0 ? "1 1 0" : "0 1 auto",
                      minWidth: `${layout.effectiveMinTabWidthPx}px`,
                      maxWidth: `${layout.effectiveMaxTabWidthPx}px`,
                      height: "100%",
                      boxSizing: "border-box",
                      overflow: "hidden",
                      borderTopLeftRadius: `${PANE_TAB_BAR.TAB_TOP_RADIUS_PX}px`,
                      borderTopRightRadius: `${PANE_TAB_BAR.TAB_TOP_RADIUS_PX}px`,
                      bgcolor: tabCurrentBg,
                      zIndex: isSelected ? 2 : 1,
                      "&::before": {
                        content: '""',
                        position: "absolute",
                        inset: 0,
                        boxSizing: "border-box",
                        borderTopLeftRadius: `${PANE_TAB_BAR.TAB_TOP_RADIUS_PX}px`,
                        borderTopRightRadius: `${PANE_TAB_BAR.TAB_TOP_RADIUS_PX}px`,
                        borderInline: isSelected ? `1px solid ${theme.palette.divider}` : "none",
                        borderTop: isSelected
                          ? colors.showActiveTopAccent
                            ? `2px solid ${theme.palette.primary.main}`
                            : `1px solid ${theme.palette.divider}`
                          : "none",
                        borderBottom: isSelected ? `1px solid ${colors.selectedBg}` : `1px solid ${theme.palette.divider}`,
                        pointerEvents: "none",
                        zIndex: 2,
                      },
                      ...(showTrailingSeparator
                        ? {
                            "&::after": {
                              content: '""',
                              position: "absolute",
                              insetInlineEnd: 0,
                              top: "50%",
                              transform: "translateY(-50%)",
                              width: "1px",
                              height: `${PANE_TAB_BAR.UNSELECTED_DIVIDER_HEIGHT_PX}px`,
                              bgcolor: "divider",
                              pointerEvents: "none",
                              zIndex: 2,
                            },
                          }
                        : {}),
                    }}
                  >
                    <Tooltip title={disabled ? "" : fullLocation} disableFocusListener disableTouchListener enterDelay={400}>
                      <Box
                        component="button"
                        type="button"
                        tabIndex={-1}
                        aria-pressed={isSelected}
                        aria-label={selectAriaLabel}
                        disabled={disabled}
                        onMouseDown={preventMouseFocus}
                        onClick={() => {
                          onSelectTab(tab.id);
                        }}
                        sx={{
                          position: "relative",
                          zIndex: 0,
                          appearance: "none",
                          border: 0,
                          margin: 0,
                          paddingBlock: 0,
                          paddingInline: `${titleInlinePaddingPx}px`,
                          width: "100%",
                          minWidth: 0,
                          height: "100%",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "flex-start",
                          bgcolor: "transparent",
                          color: isSelected || isHovered ? "text.primary" : "text.secondary",
                          fontFamily: theme.typography.fontFamily,
                          fontSize: PANE_TAB_BAR.TAB_FONT_SIZE_REM,
                          fontWeight: isSelected ? 600 : 400,
                          lineHeight: 1.25,
                          cursor: disabled ? "default" : "pointer",
                          textAlign: "start",
                          "&:focus": {
                            outline: "none",
                          },
                        }}
                      >
                        <bdi
                          dir="auto"
                          style={{
                            display: "block",
                            minWidth: 0,
                            maxWidth: "100%",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {displayLabel}
                        </bdi>
                      </Box>
                    </Tooltip>

                    {canClose && (
                      <Box
                        data-testid={`pane-tab-close-overlay-${paneId}-${tabIndex}`}
                        data-visible={showCloseOverlay ? "true" : "false"}
                        sx={{
                          position: "absolute",
                          insetInlineEnd: 0,
                          top: 0,
                          bottom: 0,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "stretch",
                          pointerEvents: "none",
                          opacity: showCloseOverlay ? 1 : 0,
                        }}
                      >
                        <Box
                          aria-hidden="true"
                          sx={{
                            width: `${PANE_TAB_BAR.CLOSE_OVERLAY_FADE_WIDTH_PX}px`,
                            height: "100%",
                            background: `linear-gradient(${isRtl ? "to left" : "to right"}, transparent, ${tabCurrentBg})`,
                            pointerEvents: "none",
                          }}
                        />
                        <Tooltip
                          title={showCloseOverlay ? (isSelected ? closeTabTooltip : closeBackgroundTabTooltip) : ""}
                          describeChild
                          disableFocusListener
                          disableTouchListener
                          disableInteractive
                          enterDelay={400}
                        >
                          <Box
                            component="button"
                            type="button"
                            tabIndex={-1}
                            aria-label={closeAriaLabel}
                            disabled={disabled}
                            onMouseDown={preventMouseFocus}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (event.detail > 0 && !showCloseOverlay) {
                                return;
                              }
                              onCloseTab(tab.id);
                            }}
                            sx={{
                              appearance: "none",
                              border: 0,
                              margin: 0,
                              padding: 0,
                              width: `${closeTargetPx}px`,
                              minWidth: `${closeTargetPx}px`,
                              height: "100%",
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              bgcolor: tabCurrentBg,
                              color: isSelected ? "text.primary" : "text.secondary",
                              cursor: disabled ? "default" : "pointer",
                              pointerEvents: showCloseOverlay ? "auto" : "none",
                              ...(!useTouchControls && !disabled
                                ? {
                                    [FINE_POINTER_HOVER_MEDIA]: {
                                      "&:hover": {
                                        color: "text.primary",
                                      },
                                      "&:hover .pane-tab-close-pill": {
                                        bgcolor: colors.closePillHoverBg,
                                      },
                                    },
                                  }
                                : {}),
                              ...(!disabled
                                ? {
                                    "&:active": {
                                      color: "text.primary",
                                    },
                                    "&:active .pane-tab-close-pill": {
                                      bgcolor: colors.closePillHoverBg,
                                    },
                                  }
                                : {}),
                              "&:focus": {
                                outline: "none",
                              },
                            }}
                          >
                            <Box
                              component="span"
                              className="pane-tab-close-pill"
                              sx={{
                                width: `${closePillSizePx}px`,
                                height: `${closePillSizePx}px`,
                                borderRadius: "4px",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <CloseIcon aria-hidden="true" sx={{ fontSize: `${PANE_TAB_BAR.CLOSE_ICON_FONT_SIZE_PX}px` }} />
                            </Box>
                          </Box>
                        </Tooltip>
                      </Box>
                    )}
                  </Box>
                );
              })}
            </Box>
            {layout.hiddenBefore > 0 && renderEdgeFade("start")}
            {layout.hiddenAfter > 0 && renderEdgeFade("end")}
          </Box>

          {layout.showStepButtons && (
            <TabStepButton
              {...stepButtonProps}
              testId={`pane-tab-step-end-${paneId}`}
              label={stepLaterLabel}
              pointsLeft={isRtl}
              atEnd={layout.hiddenAfter === 0}
              leadsToSelectedTab={selectedIndex >= layout.windowStart + layout.visibleCount}
              onStep={() => panTabs(1)}
            />
          )}

          {/* Persistent Add button immediately after the visible tabs */}
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flex: `0 0 ${addSlotWidthPx}px`,
              width: `${addSlotWidthPx}px`,
              height: "100%",
              paddingInlineStart: `${PANE_TAB_BAR.ADD_BUTTON_MARGIN_START_PX}px`,
              paddingInlineEnd: `${addMarginEndPx}px`,
              boxSizing: "border-box",
              zIndex: 1,
            }}
          >
            <Tooltip title={disabled ? "" : newTabTooltip} disableFocusListener disableTouchListener enterDelay={400}>
              <Box
                component="button"
                type="button"
                data-testid={`pane-tab-add-${paneId}`}
                tabIndex={-1}
                aria-label={t("fileBrowser.tabs.newTab")}
                disabled={disabled}
                onMouseDown={preventMouseFocus}
                onClick={() => {
                  onCreateTab();
                }}
                sx={{
                  appearance: "none",
                  border: 0,
                  borderRadius: 1.5,
                  margin: 0,
                  padding: 0,
                  width: `${addButtonSizePx}px`,
                  minWidth: `${addButtonSizePx}px`,
                  height: `${controlHeightPx}px`,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  bgcolor: "transparent",
                  color: "text.secondary",
                  cursor: disabled ? "default" : "pointer",
                  ...(!useTouchControls && !disabled
                    ? {
                        [FINE_POINTER_HOVER_MEDIA]: {
                          "&:hover": {
                            bgcolor: colors.addHoverBg,
                            color: "text.primary",
                          },
                        },
                      }
                    : {}),
                  ...(!disabled
                    ? {
                        "&:active": {
                          bgcolor: colors.addHoverBg,
                          color: "text.primary",
                        },
                      }
                    : {}),
                  "&:focus": {
                    outline: "none",
                  },
                }}
              >
                <AddIcon aria-hidden="true" sx={{ fontSize: `${PANE_TAB_BAR.ADD_ICON_FONT_SIZE_PX}px` }} />
              </Box>
            </Tooltip>
          </Box>
        </Box>

        <Popover
          id={menuPopoverId}
          open={isMenuOpen}
          anchorEl={menuAnchorEl}
          onClose={() => closeMenu(true)}
          marginThreshold={menuMarginStartPx}
          disableAutoFocus
          disableRestoreFocus
          transitionDuration={0}
          anchorOrigin={{
            vertical: "bottom",
            horizontal: isRtl ? "right" : "left",
          }}
          transformOrigin={{
            vertical: "top",
            horizontal: isRtl ? "right" : "left",
          }}
          slotProps={{
            paper: {
              [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: menuShortcutScope,
              "data-testid": `pane-tab-menu-${paneId}`,
              sx: [
                secondaryToolbarMenuPaperSx,
                {
                  mt: 0.5,
                  width: `${PANE_TAB_BAR.MENU_POPOVER_WIDTH_PX}px`,
                  maxWidth: `calc(100vw - ${menuMarginStartPx * 2}px)`,
                  overflow: "hidden",
                  borderRadius: 1,
                },
              ],
            } as Record<string, unknown>,
          }}
        >
          <Box
            data-testid={`pane-tab-menu-header-${paneId}`}
            sx={{
              px: 2,
              py: 0.75,
              borderBottom: 1,
              borderColor: "divider",
              color: "text.secondary",
              typography: "caption",
            }}
          >
            {menuHeaderLabel}
          </Box>
          <Box
            ref={handleMenuListRef}
            role="list"
            aria-label={groupAriaLabel}
            onKeyDown={handleMenuKeyDown}
            sx={{
              position: "relative",
              py: 0.5,
              maxHeight: `min(${PANE_TAB_BAR.MENU_POPOVER_MAX_HEIGHT_PX}px, 70vh)`,
              overflowY: "auto",
              overflowX: "hidden",
            }}
          >
            {resolvedTabMeta.map(({ tab, displayLabel, fullLocation, selectAriaLabel, closeAriaLabel }, index) => {
              const isSelected = tab.id === selectedTabId;
              const isFocusedRow = index === safeFocusedMenuIndex;
              const sectionLabel = getMenuSectionLabel(index);
              return (
                <React.Fragment key={tab.id}>
                  {sectionLabel && (
                    <Box
                      role="presentation"
                      data-testid={`pane-tab-menu-section-${paneId}-${index}`}
                      sx={{
                        px: 2,
                        pt: 0.75,
                        pb: 0.25,
                        ...(index > 0 ? { mt: 0.5, borderTop: 1, borderColor: "divider" } : {}),
                        color: "text.secondary",
                        fontSize: PANE_TAB_BAR.MENU_SECTION_FONT_SIZE_REM,
                        fontWeight: 600,
                        lineHeight: 1.4,
                      }}
                    >
                      {sectionLabel}
                    </Box>
                  )}
                  <Box
                    role="listitem"
                    data-testid={`pane-tab-menu-item-${paneId}-${index}`}
                    data-selected={isSelected ? "true" : "false"}
                    data-focused={isFocusedRow ? "true" : "false"}
                    onMouseEnter={() => {
                      setFocusedMenuIndex(index);
                      menuSelectRefs.current.get(tab.id)?.focus({ preventScroll: true });
                    }}
                    onAuxClick={(event) => handleMiddleClickClose(event, tab.id)}
                    sx={{
                      position: "relative",
                      display: "flex",
                      alignItems: "stretch",
                      minHeight: `${menuRowMinHeightPx}px`,
                      bgcolor: isFocusedRow ? "action.selected" : "transparent",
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
                          bgcolor: "primary.main",
                          pointerEvents: "none",
                        }}
                      />
                    )}
                    <Box
                      component="button"
                      type="button"
                      ref={(node: HTMLButtonElement | null) => {
                        if (node) {
                          menuSelectRefs.current.set(tab.id, node);
                        } else {
                          menuSelectRefs.current.delete(tab.id);
                        }
                      }}
                      aria-label={selectAriaLabel}
                      aria-current={isSelected ? "true" : undefined}
                      onFocus={() => {
                        setFocusedMenuIndex(index);
                      }}
                      onClick={() => {
                        // Selecting the tab that is already active must also reveal it.
                        setManualWindowStart(null);
                        onSelectTab(tab.id);
                        closeMenu(true);
                      }}
                      sx={{
                        appearance: "none",
                        border: 0,
                        margin: 0,
                        paddingBlock: 0.75,
                        paddingInlineStart: 2,
                        paddingInlineEnd: isClosable && tab.id !== lastFolderTabId ? 0.5 : 2,
                        flex: "1 1 auto",
                        minWidth: 0,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-start",
                        justifyContent: "center",
                        gap: 0.125,
                        bgcolor: "transparent",
                        color: "text.primary",
                        fontFamily: theme.typography.fontFamily,
                        textAlign: "start",
                        cursor: "pointer",
                        outline: "none",
                        "&:focus": {
                          outline: "none",
                        },
                      }}
                    >
                      <bdi
                        dir="auto"
                        style={{
                          display: "block",
                          width: "100%",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          fontSize: PANE_TAB_BAR.TAB_FONT_SIZE_REM,
                          fontWeight: isSelected ? 600 : 400,
                          lineHeight: 1.3,
                        }}
                      >
                        {displayLabel}
                      </bdi>
                      <Box
                        component="span"
                        title={fullLocation}
                        sx={{
                          display: "block",
                          width: "100%",
                          color: "text.secondary",
                          fontSize: PANE_TAB_BAR.MENU_LOCATION_FONT_SIZE_REM,
                          fontWeight: 400,
                          lineHeight: 1.25,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <bdi dir="auto">{fullLocation}</bdi>
                      </Box>
                    </Box>

                    {isClosable && tab.id !== lastFolderTabId && (
                      <Tooltip
                        title={closeMenuTabTooltip}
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
                          tabIndex={-1}
                          aria-label={closeAriaLabel}
                          onMouseDown={preventMouseFocus}
                          onClick={(event) => {
                            event.stopPropagation();
                            onCloseTab(tab.id);
                          }}
                          sx={{
                            appearance: "none",
                            border: 0,
                            margin: 0,
                            padding: 0,
                            flex: `0 0 ${useTouchControls ? PANE_TAB_BAR.CONTROL_TARGET_TOUCH_PX : 34}px`,
                            width: `${useTouchControls ? PANE_TAB_BAR.CONTROL_TARGET_TOUCH_PX : 34}px`,
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            bgcolor: "transparent",
                            color: "text.secondary",
                            cursor: "pointer",
                            ...(!useTouchControls
                              ? {
                                  [FINE_POINTER_HOVER_MEDIA]: {
                                    "&:hover": {
                                      color: "text.primary",
                                    },
                                    "&:hover .pane-tab-menu-close-pill": {
                                      bgcolor: colors.closePillHoverBg,
                                    },
                                  },
                                }
                              : {}),
                            "&:active": {
                              color: "text.primary",
                            },
                            "&:active .pane-tab-menu-close-pill": {
                              bgcolor: colors.closePillHoverBg,
                            },
                            "&:focus": {
                              outline: "none",
                            },
                          }}
                        >
                          <Box
                            component="span"
                            className="pane-tab-menu-close-pill"
                            sx={{
                              width: `${closePillSizePx}px`,
                              height: `${closePillSizePx}px`,
                              borderRadius: "4px",
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <CloseIcon aria-hidden="true" sx={{ fontSize: `${PANE_TAB_BAR.CLOSE_ICON_FONT_SIZE_PX}px` }} />
                          </Box>
                        </Box>
                      </Tooltip>
                    )}
                  </Box>
                </React.Fragment>
              );
            })}
          </Box>
        </Popover>
      </>
    );
  }
);

PaneTabBar.displayName = "PaneTabBar";
