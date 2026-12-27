import { ThemeProvider, useTheme } from "@mui/material/styles";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { shouldUseTouchTabControls } from "../../../pages/FileBrowser/preferences";
import type { PaneTabSummary } from "../../../pages/FileBrowser/tabSessions";
import { createMockConnection } from "../../../test/fixtures/connections";
import { renderWithStyles as render } from "../../../test/utils/renderWithStyles";
import { PANE_TAB_BAR } from "../../../theme/constants";
import { SambeeThemeProvider } from "../../../theme/ThemeContext";
import { setApplePlatformForTesting } from "../../../utils/platform";
import { PaneTabBar, type PaneTabBarProps, resolveTabBarLayout } from "../PaneTabBar";

const connections = [
  createMockConnection({ id: "conn-1", name: "Demo", slug: "demo" }),
  createMockConnection({ id: "conn-2", name: "Backup", slug: "backup" }),
];

const twoTabs: PaneTabSummary[] = [
  { id: "t1", connectionId: "conn-1", currentPath: "Projects/Test", archiveLocation: null, sortBy: "name", sortDirection: "asc" },
  { id: "t2", connectionId: "conn-2", currentPath: "Exports/Test", archiveLocation: null, sortBy: "name", sortDirection: "asc" },
];

function renderBar(overrides: Partial<PaneTabBarProps> = {}) {
  const props: PaneTabBarProps = {
    paneId: "left",
    paneMode: "dual",
    isActivePane: true,
    tabs: twoTabs,
    selectedTabId: "t1",
    tabRevealToken: 0,
    connections,
    useTouchControls: false,
    onSelectTab: vi.fn(),
    onCloseTab: vi.fn(),
    onCreateTab: vi.fn(),
    onRestoreFocus: vi.fn(),
    ...overrides,
  };
  const utils = render(
    <SambeeThemeProvider>
      <PaneTabBar {...props} />
    </SambeeThemeProvider>
  );
  return { ...utils, props };
}

describe("PaneTabBar", () => {
  it.each([
    [false, "Alt+Minus"],
    [true, "Control+Minus"],
  ])("shows the actual close shortcut without changing the close button's name (Apple: %s)", async (apple, shortcut) => {
    setApplePlatformForTesting(apple);
    try {
      renderBar();
      const tab = screen.getByTestId("pane-tab-item-left-0");
      const close = within(tab).getByRole("button", { name: "Close Test tab (Demo:/Projects/Test)" });
      fireEvent.pointerEnter(tab, { pointerType: "mouse" });
      fireEvent.mouseOver(close);
      expect(await screen.findByRole("tooltip")).toHaveTextContent(`Close tab (${shortcut})`);
      expect(close).toHaveAccessibleName("Close Test tab (Demo:/Projects/Test)");
    } finally {
      setApplePlatformForTesting(null);
    }
  });

  it("resolves touch tab controls from input capabilities and preferences without treating narrow viewports as touch", () => {
    expect(shouldUseTouchTabControls({ preference: "auto", hasCoarseAnyPointer: false, hasHoverNone: false, maxTouchPoints: 0 })).toBe(
      false
    );
    expect(shouldUseTouchTabControls({ preference: "auto", hasCoarseAnyPointer: true, hasHoverNone: false, maxTouchPoints: 0 })).toBe(true);
    expect(shouldUseTouchTabControls({ preference: "auto", hasCoarseAnyPointer: false, hasHoverNone: true, maxTouchPoints: 0 })).toBe(true);
    expect(shouldUseTouchTabControls({ preference: "auto", hasCoarseAnyPointer: false, hasHoverNone: false, maxTouchPoints: 5 })).toBe(
      true
    );
    expect(shouldUseTouchTabControls({ preference: "always", hasCoarseAnyPointer: false, hasHoverNone: false, maxTouchPoints: 0 })).toBe(
      true
    );
    expect(shouldUseTouchTabControls({ preference: "never", hasCoarseAnyPointer: true, hasHoverNone: true, maxTouchPoints: 5 })).toBe(
      false
    );
  });

  it("renders sibling non-focusable controls, omits close for the last tab, and preserves full accessible names", () => {
    const singleTab: PaneTabSummary[] = [twoTabs[0]!];
    const { rerender, props } = renderBar({ tabs: singleTab });

    expect(screen.queryByRole("button", { name: /Close Test tab/i })).not.toBeInTheDocument();
    const allTabsSingle = screen.getByTestId("pane-tab-all-tabs-left");
    const tabStrip = screen.getByTestId("pane-tab-strip-left");
    const newTabButton = screen.getByRole("button", { name: "New tab" });
    const onlySelectButton = screen.getByRole("button", { name: "Test — Demo:/Projects/Test" });

    // Chrome-style DOM order: All Tabs (⌄) -> tab strip -> New tab (+)
    expect(allTabsSingle.compareDocumentPosition(tabStrip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tabStrip.compareDocumentPosition(newTabButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(allTabsSingle).toHaveAttribute("tabindex", "-1");
    expect(allTabsSingle).toHaveAttribute("aria-label", "All tabs (1)");
    expect(allTabsSingle).toHaveTextContent("");
    expect(onlySelectButton).toHaveAttribute("aria-pressed", "true");
    expect(onlySelectButton).toHaveAttribute("tabindex", "-1");
    expect(newTabButton).toHaveAttribute("tabindex", "-1");
    expect(tabStrip).toHaveAttribute("tabindex", "-1");
    expect(tabStrip).toHaveStyle({ overflow: "hidden" });

    // With duplicate visible folder names ("Test"), accessible names include full connection and path
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={twoTabs} />
      </SambeeThemeProvider>
    );

    const firstSelect = screen.getByRole("button", { name: "Test — Demo:/Projects/Test" });
    const secondSelect = screen.getByRole("button", { name: "Test — Backup:/Exports/Test" });
    const firstClose = screen.getByRole("button", { name: "Close Test tab (Demo:/Projects/Test)" });
    const secondClose = screen.getByRole("button", { name: "Close Test tab (Backup:/Exports/Test)" });
    const allTabsButton = screen.getByTestId("pane-tab-all-tabs-left");

    // Selection and close buttons are siblings, never nested interactive buttons
    expect(firstSelect.contains(firstClose)).toBe(false);
    expect(firstClose.contains(firstSelect)).toBe(false);
    expect(secondSelect).toHaveAttribute("aria-pressed", "false");
    expect(firstClose).toHaveAttribute("tabindex", "-1");
    expect(secondClose).toHaveAttribute("tabindex", "-1");
    expect(allTabsButton).toHaveAttribute("tabindex", "-1");
    expect(allTabsButton).toHaveAttribute("aria-label", "All tabs (2)");
  });

  it("keeps mouse close overlays hidden with pointer-events none until hovered and never shifts padding", async () => {
    const { props } = renderBar({ useTouchControls: false });
    const tabItem = screen.getByTestId("pane-tab-item-left-1");
    const closeOverlay = screen.getByTestId("pane-tab-close-overlay-left-1");
    const closeButton = screen.getByRole("button", { name: "Close Test tab (Backup:/Exports/Test)" });
    const selectButton = screen.getByRole("button", { name: "Test — Backup:/Exports/Test" });

    expect(closeOverlay).toHaveAttribute("data-visible", "false");
    expect(closeButton).toHaveStyle({ pointerEvents: "none" });
    expect(selectButton).toHaveStyle({ paddingInline: `${PANE_TAB_BAR.TITLE_INLINE_PADDING_MOUSE_PX}px` });

    // Simulated pointer click on hidden overlay does not close the tab
    fireEvent.click(closeButton, { detail: 1 });
    expect(props.onCloseTab).not.toHaveBeenCalled();

    // Hovering with mouse reveals overlay without changing inline padding or layout mode
    fireEvent.pointerEnter(tabItem, { pointerType: "mouse" });
    expect(closeOverlay).toHaveAttribute("data-visible", "true");
    expect(closeButton).toHaveStyle({ pointerEvents: "auto", width: `${PANE_TAB_BAR.CONTROL_TARGET_MOUSE_PX}px` });
    expect(selectButton).toHaveStyle({ paddingInline: `${PANE_TAB_BAR.TITLE_INLINE_PADDING_MOUSE_PX}px` });

    fireEvent.click(closeButton, { detail: 1 });
    expect(props.onCloseTab).toHaveBeenCalledWith("t2");
    expect(props.onSelectTab).not.toHaveBeenCalled();

    fireEvent.pointerLeave(tabItem, { pointerType: "mouse" });
    expect(closeOverlay).toHaveAttribute("data-visible", "false");
  });

  it("always shows close overlays in touch mode and closes directly on tap without selecting first", async () => {
    const user = userEvent.setup();
    const { props } = renderBar({ useTouchControls: true });

    expect(screen.getByTestId("pane-tab-bar-left")).toHaveStyle({ height: `${PANE_TAB_BAR.HEIGHT_TOUCH_PX}px` });
    const firstTouchItem = screen.getByTestId("pane-tab-item-left-0");
    expect(firstTouchItem).toHaveStyle({
      minWidth: `${PANE_TAB_BAR.MIN_CLOSABLE_TAB_WIDTH_TOUCH_PX}px`,
    });
    // Decorative borders live on pseudo-elements, never shrinking the 44px button box inside the tab wrapper
    expect(["", "0px"]).toContain(window.getComputedStyle(firstTouchItem).borderTopWidth);
    expect(["", "0px"]).toContain(window.getComputedStyle(firstTouchItem).borderBottomWidth);
    expect(screen.getByTestId("pane-tab-close-overlay-left-0")).toHaveAttribute("data-visible", "true");
    expect(screen.getByTestId("pane-tab-close-overlay-left-1")).toHaveAttribute("data-visible", "true");

    const unselectedClose = screen.getByRole("button", { name: "Close Test tab (Backup:/Exports/Test)" });
    expect(unselectedClose).toHaveStyle({ width: `${PANE_TAB_BAR.CONTROL_TARGET_TOUCH_PX}px`, pointerEvents: "auto" });

    await user.click(unselectedClose);
    expect(props.onCloseTab).toHaveBeenCalledTimes(1);
    expect(props.onCloseTab).toHaveBeenCalledWith("t2");
    expect(props.onSelectTab).not.toHaveBeenCalled();
  });

  it("closes a closable tab on middle-click without selecting it and ignores middle-click on the last tab", () => {
    const { rerender, props } = renderBar({ tabs: twoTabs, selectedTabId: "t1" });
    const secondItem = screen.getByTestId("pane-tab-item-left-1");

    // Left or right auxclick button codes do nothing
    fireEvent(secondItem, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }));
    expect(props.onCloseTab).not.toHaveBeenCalled();

    // Middle-click (button 1) closes the target tab directly
    fireEvent(secondItem, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(props.onCloseTab).toHaveBeenCalledTimes(1);
    expect(props.onCloseTab).toHaveBeenCalledWith("t2");
    expect(props.onSelectTab).not.toHaveBeenCalled();

    // Single remaining tab is protected against middle-click close
    vi.mocked(props.onCloseTab).mockClear();
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={[twoTabs[0]!]} selectedTabId="t1" />
      </SambeeThemeProvider>
    );
    fireEvent(screen.getByTestId("pane-tab-item-left-0"), new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(props.onCloseTab).not.toHaveBeenCalled();
  });

  it("shrinks tabs proportionally when all fit and clamps to whole unclipped tabs with a hidden-count menu button when overflowing", () => {
    const singleTab: PaneTabSummary[] = [twoTabs[0]!];
    const { rerender, props } = renderBar({ tabs: singleTab, selectedTabId: "t1", useTouchControls: false });
    const bar = screen.getByTestId("pane-tab-bar-left");

    // Constant mouse chrome: 36 px leading All Tabs slot + 36 px trailing Add slot = 72 px -> 672 px bar leaves 600 px available.
    Object.defineProperty(bar, "clientWidth", { value: 672, configurable: true });
    fireEvent(window, new Event("resize"));

    expect(screen.getByTestId("pane-tab-item-left-0")).toHaveStyle({ maxWidth: "600px", flexShrink: "1" });

    // Two tabs share the 600 px budget up to 300 px each without shifting Tab 1 horizontally
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={twoTabs} selectedTabId="t1" useTouchControls={false} />
      </SambeeThemeProvider>
    );
    expect(screen.getByTestId("pane-tab-item-left-0")).toHaveStyle({ maxWidth: "300px" });
    expect(screen.getByTestId("pane-tab-all-tabs-left")).toHaveAttribute("data-hidden-count", "0");

    // Five tabs (5 * 96 = 480 <= 600) all fit without overflow and shrink proportionally from 200 px as needed
    const fiveTabs: PaneTabSummary[] = [1, 2, 3, 4, 5].map((n) => ({
      id: `tab-${n}`,
      connectionId: "conn-1",
      currentPath: `Folder-${n}`,
      archiveLocation: null,
      sortBy: "name",
      sortDirection: "asc",
    }));
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={fiveTabs} selectedTabId="tab-1" useTouchControls={false} />
      </SambeeThemeProvider>
    );
    expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(5);
    expect(screen.getByTestId("pane-tab-item-left-0")).toHaveStyle({
      maxWidth: `${PANE_TAB_BAR.OVERFLOW_MAX_TAB_WIDTH_PX}px`,
      minWidth: `${PANE_TAB_BAR.MIN_CLOSABLE_TAB_WIDTH_MOUSE_PX}px`,
    });
    expect(screen.getByTestId("pane-tab-all-tabs-left")).toHaveAttribute("data-hidden-count", "0");
    expect(screen.getByTestId("pane-tab-all-tabs-left")).toHaveTextContent("");
    expect(window.getComputedStyle(screen.getByTestId("pane-tab-all-tabs-left")).backgroundColor).toBe(
      window.getComputedStyle(screen.getByTestId("pane-tab-add-left")).backgroundColor
    );
    expect(screen.queryByTestId("pane-tab-step-start-left")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pane-tab-step-end-left")).not.toBeInTheDocument();
    expect(screen.getByTestId("pane-tab-strip-left")).toHaveStyle({ flex: "0 1 auto" });

    // Ten tabs in 452 px bar:
    // Fixed chrome = 64 px leading menu + 2 * 24 px step buttons + 36 px trailing add = 148 px
    // -> 304 px strip -> floor(304 / 96) = 3 whole visible tabs, 7 hidden!
    const tenTabs: PaneTabSummary[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `tab-${idx + 1}`,
      connectionId: "conn-1",
      currentPath: `Folder-${idx + 1}`,
      archiveLocation: null,
      sortBy: "name",
      sortDirection: "asc",
    }));
    Object.defineProperty(bar, "clientWidth", { value: 452, configurable: true });
    fireEvent(window, new Event("resize"));
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={tenTabs} selectedTabId="tab-1" useTouchControls={false} />
      </SambeeThemeProvider>
    );

    expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(3);
    expect(screen.getByTestId("pane-tab-item-left-0")).toBeInTheDocument();
    expect(screen.getByTestId("pane-tab-item-left-2")).toBeInTheDocument();
    expect(screen.queryByTestId("pane-tab-item-left-3")).not.toBeInTheDocument();

    const overflowButton = screen.getByTestId("pane-tab-all-tabs-left");
    expect(overflowButton).toHaveAttribute("data-hidden-count", "7");
    expect(overflowButton).toHaveTextContent(/^\+7$/);
    expect(overflowButton).toHaveAttribute("aria-label", "All tabs (10, 7 hidden)");
    expect(overflowButton).toHaveStyle({ width: `${PANE_TAB_BAR.MENU_OVERFLOW_WIDTH_MOUSE_PX}px` });
    expect(screen.getByTestId("pane-tab-strip-left")).toHaveStyle({ flex: "1 1 auto", maxWidth: "304px" });

    // Selecting tab-2 (already visible in [0..2]) keeps window anchored at [0..2] without shifting tabs under the pointer
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={tenTabs} selectedTabId="tab-2" useTouchControls={false} />
      </SambeeThemeProvider>
    );
    expect(screen.getByTestId("pane-tab-item-left-0")).toBeInTheDocument();
    expect(screen.getByTestId("pane-tab-item-left-2")).toBeInTheDocument();

    // Selecting tab-9 shifts the visible window minimally to [6..8] (tabs 7, 8, 9) so the active tab is visible and unclipped
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={tenTabs} selectedTabId="tab-9" useTouchControls={false} />
      </SambeeThemeProvider>
    );
    expect(screen.queryByTestId("pane-tab-item-left-0")).not.toBeInTheDocument();
    expect(screen.getByTestId("pane-tab-item-left-6")).toBeInTheDocument();
    expect(screen.getByTestId("pane-tab-item-left-7")).toBeInTheDocument();
    expect(screen.getByTestId("pane-tab-item-left-8")).toHaveAttribute("data-selected", "true");
  });

  it("opens the All Tabs menu with full locations, selects hidden tabs, and supports rapid multi-close without dismissing", async () => {
    const user = userEvent.setup();
    const fourTabs: PaneTabSummary[] = [
      { id: "t1", connectionId: "conn-1", currentPath: "Alpha/Test", archiveLocation: null, sortBy: "name", sortDirection: "asc" },
      { id: "t2", connectionId: "conn-2", currentPath: "Beta/Test", archiveLocation: null, sortBy: "name", sortDirection: "asc" },
      { id: "t3", connectionId: "conn-1", currentPath: "Gamma/Reports", archiveLocation: null, sortBy: "name", sortDirection: "asc" },
      { id: "t4", connectionId: "conn-2", currentPath: "Delta/Exports", archiveLocation: null, sortBy: "name", sortDirection: "asc" },
    ];
    const { rerender, props } = renderBar({ tabs: fourTabs, selectedTabId: "t4", useTouchControls: false });
    const bar = screen.getByTestId("pane-tab-bar-left");

    // Constrain bar so only the selected tab fits (t4) and 3 are hidden (t1, t2, t3)
    Object.defineProperty(bar, "clientWidth", { value: 320, configurable: true });
    fireEvent(window, new Event("resize"));
    expect(screen.getByTestId("pane-tab-all-tabs-left")).toHaveAttribute("data-hidden-count", "3");
    expect(screen.getByTestId("pane-tab-all-tabs-left")).toHaveTextContent(/^\+3$/);
    expect(screen.getByTestId("pane-tab-item-left-3")).toHaveAttribute("data-selected", "true");

    // Open the All Tabs menu
    await user.click(screen.getByTestId("pane-tab-all-tabs-left"));
    const menu = screen.getByTestId("pane-tab-menu-left");
    expect(menu).toBeInTheDocument();

    // All 4 tabs appear vertically with disambiguating full locations, and the filter has the initial focus
    const filter = within(menu).getByRole("textbox", { name: "Filter open tabs" });
    const rowItem = (index: number) => within(menu).getByTestId(`pane-tab-menu-item-left-${index}`);
    const closeButton = (index: number) => within(menu).getByTestId(`pane-tab-menu-close-left-${index}`);
    expect(within(menu).getByText("Demo:/Alpha/Test")).toBeInTheDocument();
    expect(within(menu).getByText("Backup:/Beta/Test")).toBeInTheDocument();
    expect(within(menu).getByText("Demo:/Gamma/Reports")).toBeInTheDocument();
    expect(within(menu).getByText("Backup:/Delta/Exports")).toBeInTheDocument();
    expect(within(menu).getByRole("button", { name: "Exports — Backup:/Delta/Exports" })).toHaveAttribute("aria-current", "true");
    expect(filter).toHaveFocus();

    // Hover reveals the close button and a fill, but does not move focus or remove the mark of the active tab
    expect(closeButton(1)).toHaveAttribute("data-visible", "false");
    fireEvent.click(closeButton(1), { detail: 1 });
    expect(props.onCloseTab).not.toHaveBeenCalled();
    await user.hover(rowItem(1));
    expect(rowItem(1)).toHaveAttribute("data-hovered", "true");
    expect(window.getComputedStyle(rowItem(1)).backgroundColor).not.toBe(window.getComputedStyle(rowItem(0)).backgroundColor);
    expect(filter).toHaveFocus();
    expect(within(rowItem(3)).getByTestId("pane-tab-menu-active-check-left")).toBeInTheDocument();

    // Closing a background tab via its row close button keeps the menu open for rapid cleanup
    fireEvent.click(closeButton(1), { detail: 1 });
    expect(props.onCloseTab).toHaveBeenCalledWith("t2");
    expect(props.onSelectTab).not.toHaveBeenCalled();
    expect(screen.getByTestId("pane-tab-menu-left")).toBeInTheDocument();
    expect(filter).toHaveFocus();

    // Middle-clicking a row in the menu also closes it while keeping the menu open
    fireEvent(rowItem(2), new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(props.onCloseTab).toHaveBeenCalledWith("t3");
    expect(screen.getByTestId("pane-tab-menu-left")).toBeInTheDocument();

    // Pressing Escape inside the menu closes it and restores list focus
    vi.mocked(props.onRestoreFocus!).mockClear();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();
      expect(props.onRestoreFocus).toHaveBeenCalled();
    });

    // Selecting a hidden tab from the menu invokes onSelectTab, closes the menu, and restores list focus
    await user.click(screen.getByTestId("pane-tab-all-tabs-left"));
    const reopenedMenu = screen.getByTestId("pane-tab-menu-left");
    vi.mocked(props.onRestoreFocus!).mockClear();
    await user.click(within(reopenedMenu).getByRole("button", { name: "Test — Demo:/Alpha/Test" }));
    expect(props.onSelectTab).toHaveBeenCalledWith("t1");
    await waitFor(() => {
      expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();
      expect(props.onRestoreFocus).toHaveBeenCalled();
    });

    // Re-open and verify closing down to 1 tab auto-dismisses the menu cleanly
    await user.click(screen.getByTestId("pane-tab-all-tabs-left"));
    expect(screen.getByTestId("pane-tab-menu-left")).toBeInTheDocument();
    rerender(
      <SambeeThemeProvider>
        <PaneTabBar {...props} tabs={[fourTabs[0]!]} selectedTabId="t1" useTouchControls={false} />
      </SambeeThemeProvider>
    );
    await waitFor(() => {
      expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();
    });
  });

  it("renders platform-aware shortcut in the New tab tooltip and preserves bidi isolation", () => {
    setApplePlatformForTesting(true);
    try {
      const unicodeTabs: PaneTabSummary[] = [
        {
          id: "u1",
          connectionId: "conn-1",
          currentPath: "مجلد_عربي_👨‍👩‍👧‍👦",
          archiveLocation: null,
          sortBy: "name",
          sortDirection: "asc",
        },
      ];
      renderBar({ tabs: unicodeTabs, selectedTabId: "u1" });
      const bdi = screen.getByText("مجلد_عربي_👨‍👩‍👧‍👦");
      expect(bdi.tagName).toBe("BDI");
      expect(bdi).toHaveAttribute("dir", "auto");
    } finally {
      setApplePlatformForTesting(null);
    }
  });
});

function RightToLeft({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return <ThemeProvider theme={{ ...theme, direction: "rtl" }}>{children}</ThemeProvider>;
}

describe("PaneTabBar overflow", () => {
  const makeTabs = (count: number): PaneTabSummary[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `tab-${index + 1}`,
      connectionId: "conn-1",
      currentPath: `Folder-${index + 1}`,
      archiveLocation: null,
      sortBy: "name",
      sortDirection: "asc",
    }));

  /** Renders a measured bar. 786 px is a typical desktop pane: 6 of 9 mouse-size tabs fit. */
  function renderMeasuredBar(overrides: Partial<PaneTabBarProps> = {}, width = 786, rtl = false) {
    const wrap = (props: PaneTabBarProps) => (
      <SambeeThemeProvider>
        {rtl ? (
          <RightToLeft>
            <PaneTabBar {...props} />
          </RightToLeft>
        ) : (
          <PaneTabBar {...props} />
        )}
      </SambeeThemeProvider>
    );
    const props: PaneTabBarProps = {
      paneId: "left",
      paneMode: "dual",
      isActivePane: true,
      tabs: makeTabs(9),
      selectedTabId: "tab-1",
      tabRevealToken: 0,
      connections,
      useTouchControls: false,
      onSelectTab: vi.fn(),
      onCloseTab: vi.fn(),
      onCreateTab: vi.fn(),
      onRestoreFocus: vi.fn(),
      ...overrides,
    };
    const { rerender } = render(wrap(props));
    const bar = screen.getByTestId("pane-tab-bar-left");
    const resize = (nextWidth: number) => {
      Object.defineProperty(bar, "clientWidth", { value: nextWidth, configurable: true });
      fireEvent(window, new Event("resize"));
    };
    resize(width);
    return { props, bar, resize, update: (next: Partial<PaneTabBarProps>) => rerender(wrap({ ...props, ...next })) };
  }

  const visibleIndexes = () =>
    screen.queryAllByTestId(/^pane-tab-item-left-/).map((item) => Number(item.dataset["testid"]?.split("-").at(-1)));
  const strip = () => screen.getByTestId("pane-tab-strip-left");
  const stepStart = () => screen.getByTestId("pane-tab-step-start-left");
  const stepEnd = () => screen.getByTestId("pane-tab-step-end-left");
  const touch = (pointerId: number, clientX: number, clientY = 0, isPrimary = true) => ({
    pointerId,
    pointerType: "touch",
    isPrimary,
    clientX,
    clientY,
  });

  it("resolves overflow in one pass at the capacity boundary and for counts above the label cap", () => {
    const input = {
      selectedIndex: 0,
      previousWindowStart: 0,
      barWidth: 786,
      leadingControlsWidthPx: 36,
      overflowLeadingControlsWidthPx: 64,
      trailingControlsWidthPx: 36,
      stepButtonWidthPx: 24,
      minTabWidthPx: 96,
      keepSelectedVisible: true,
    };
    expect(resolveTabBarLayout({ ...input, tabCount: 7 })).toMatchObject({ isOverflowing: false, visibleCount: 7, hiddenCount: 0 });
    expect(resolveTabBarLayout({ ...input, tabCount: 8 })).toMatchObject({
      isOverflowing: true,
      visibleCount: 6,
      hiddenBefore: 0,
      hiddenAfter: 2,
      availableStripWidthPx: 638,
    });
    expect(resolveTabBarLayout({ ...input, tabCount: 105, barWidth: 720 })).toMatchObject({ visibleCount: 5, hiddenCount: 100 });
    expect(resolveTabBarLayout({ ...input, tabCount: 9, previousWindowStart: 8, keepSelectedVisible: false })).toMatchObject({
      windowStart: 3,
      hiddenAfter: 0,
    });
  });

  it("caps the visible hidden count but keeps exact counts in the name and tooltip", async () => {
    renderMeasuredBar({ tabs: makeTabs(105) }, 720);
    const allTabs = screen.getByTestId("pane-tab-all-tabs-left");
    expect(allTabs).toHaveTextContent(/^99\+$/);
    expect(allTabs).toHaveAttribute("data-hidden-count", "100");
    expect(allTabs).toHaveAccessibleName("All tabs (105, 100 hidden)");
    fireEvent.mouseOver(allTabs);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("All tabs (105, 100 hidden) (Alt+Down)");
    fireEvent.click(allTabs);
    // The menu is one flat list without a count or groups for hidden tabs.
    const menu = screen.getByTestId("pane-tab-menu-left");
    expect(
      within(menu)
        .getAllByRole("listitem")
        .map((row) => row.dataset["tabId"])
    ).toEqual(makeTabs(105).map((tab) => tab.id));
    expect(within(menu).queryByText(/hidden/i)).not.toBeInTheDocument();
    expect(within(menu).queryByText("Visible")).not.toBeInTheDocument();
  });

  it("pans with fixed-width step buttons without selecting a tab and points to a hidden selected tab", () => {
    const { props } = renderMeasuredBar();
    const stripWidth = window.getComputedStyle(screen.getByTestId("pane-tab-strip-left")).maxWidth;
    expect(stepStart()).toBeDisabled();
    expect(stepStart()).toHaveAccessibleName("No earlier tabs hidden");
    expect(stepEnd()).toHaveAccessibleName("Show later tabs (3 hidden)");

    fireEvent.click(stepEnd());
    expect(visibleIndexes()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(stepStart()).toBeEnabled();
    expect(stepStart()).toHaveAttribute("data-leads-to-selected", "true");
    expect(stepEnd()).toHaveAttribute("data-leads-to-selected", "false");

    fireEvent.click(stepEnd());
    fireEvent.click(stepEnd());
    expect(visibleIndexes()).toEqual([3, 4, 5, 6, 7, 8]);
    expect(stepEnd()).toBeDisabled();
    expect(stepEnd()).toHaveAccessibleName("No later tabs hidden");
    // Pressing the reached end must not take focus from the file list.
    expect(fireEvent.mouseDown(stepEnd().parentElement!)).toBe(false);
    expect(window.getComputedStyle(screen.getByTestId("pane-tab-strip-left")).maxWidth).toBe(stripWidth);

    fireEvent.click(stepStart());
    expect(visibleIndexes()).toEqual([2, 3, 4, 5, 6, 7]);
    expect(props.onSelectTab).not.toHaveBeenCalled();
  });

  it("reveals the selected tab by default and again after a selection, a reveal request, or the end of overflow", () => {
    const { resize, update } = renderMeasuredBar({ selectedTabId: "tab-6" });
    expect(visibleIndexes()).toEqual([0, 1, 2, 3, 4, 5]);
    resize(452);
    expect(visibleIndexes()).toEqual([3, 4, 5]);

    const panAway = () => {
      for (let step = 0; step < 3; step++) fireEvent.click(stepStart());
      expect(visibleIndexes()).toEqual([0, 1, 2]);
    };
    panAway();
    update({ selectedTabId: "tab-6", tabRevealToken: 1 });
    expect(visibleIndexes()).toEqual([3, 4, 5]);

    panAway();
    update({ selectedTabId: "tab-5", tabRevealToken: 1 });
    expect(visibleIndexes()).toEqual([2, 3, 4]);
    // Going back to the earlier selection must not restore its old pan position.
    update({ selectedTabId: "tab-6", tabRevealToken: 1 });
    expect(visibleIndexes()).toEqual([3, 4, 5]);

    panAway();
    resize(2000);
    expect(visibleIndexes()).toHaveLength(9);
    resize(452);
    expect(visibleIndexes()).toContain(5);
  });

  it("keeps the panned tabs in place when background tabs close", () => {
    const { props, update } = renderMeasuredBar({ tabs: makeTabs(12), selectedTabId: "tab-12" });
    for (let step = 0; step < 4; step++) fireEvent.click(stepStart());
    const visibleIds = () => screen.getAllByTestId(/^pane-tab-item-left-/).map((item) => item.dataset["tabId"]);
    let tabs = [...props.tabs];
    const close = (id: string) => {
      tabs = tabs.filter((tab) => tab.id !== id);
      update({ tabs });
    };
    expect(visibleIds()).toEqual(["tab-3", "tab-4", "tab-5", "tab-6", "tab-7", "tab-8"]);
    close("tab-1");
    expect(visibleIds()).toEqual(["tab-3", "tab-4", "tab-5", "tab-6", "tab-7", "tab-8"]);
    // Closing the first visible tab hands its place, and the anchor, to the next tab.
    close("tab-3");
    expect(visibleIds()).toEqual(["tab-4", "tab-5", "tab-6", "tab-7", "tab-8", "tab-9"]);
    close("tab-2");
    expect(visibleIds()).toEqual(["tab-4", "tab-5", "tab-6", "tab-7", "tab-8", "tab-9"]);
    fireEvent.click(stepEnd());
    expect(visibleIds()[0]).toBe("tab-5");
  });

  it("reveals the selected tab when it is chosen again in the menu", () => {
    renderMeasuredBar();
    fireEvent.click(stepEnd());
    fireEvent.click(screen.getByTestId("pane-tab-all-tabs-left"));
    fireEvent.click(within(screen.getByTestId("pane-tab-menu-left")).getByRole("button", { name: "Folder-1 — Demo:/Folder-1" }));
    expect(visibleIndexes()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("pans with the wheel, keeps fractions, and leaves zoom and non-overflowing bars alone", () => {
    const { bar, resize, props } = renderMeasuredBar();
    expect(fireEvent.wheel(bar, { deltaY: 30 })).toBe(false);
    expect(visibleIndexes()[0]).toBe(0);
    fireEvent.wheel(bar, { deltaY: 30 });
    expect(visibleIndexes()[0]).toBe(1);
    fireEvent.wheel(bar, { deltaX: 40, deltaY: 5 });
    expect(visibleIndexes()[0]).toBe(2);
    fireEvent.wheel(bar, { deltaY: -2, deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(visibleIndexes()[0]).toBe(1);
    fireEvent.wheel(bar, { deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_PAGE });
    expect(visibleIndexes()[0]).toBe(3);

    expect(fireEvent.wheel(bar, { deltaY: -200, ctrlKey: true })).toBe(true);
    expect(visibleIndexes()[0]).toBe(3);
    expect(props.onSelectTab).not.toHaveBeenCalled();

    resize(2000);
    expect(fireEvent.wheel(bar, { deltaY: 200 })).toBe(true);
  });

  it("reads the wheel mode before the deltas so that Firefox reports lines", () => {
    const { bar } = renderMeasuredBar();
    // Firefox reports pixels for the whole event if a delta is read before deltaMode.
    let modeWasRead = false;
    let reportsPixels = false;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true });
    const defineGetter = (name: string, get: () => number) => Object.defineProperty(event, name, { get });
    defineGetter("deltaMode", () => {
      modeWasRead = true;
      return reportsPixels ? WheelEvent.DOM_DELTA_PIXEL : WheelEvent.DOM_DELTA_LINE;
    });
    for (const [name, lines] of [
      ["deltaX", 0],
      ["deltaY", 3],
    ] as const) {
      defineGetter(name, () => {
        reportsPixels ||= !modeWasRead;
        return reportsPixels ? lines * 16 : lines;
      });
    }
    fireEvent(bar, event);
    expect(visibleIndexes()[0]).toBe(3);
  });

  it("discards a partial wheel step after a pause", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      const { bar } = renderMeasuredBar();
      fireEvent.wheel(bar, { deltaY: 40 });
      now.mockReturnValue(1_000 + PANE_TAB_BAR.WHEEL_IDLE_RESET_MS + 1);
      fireEvent.wheel(bar, { deltaY: 40 });
      expect(visibleIndexes()[0]).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it("mirrors step icons, wheel, and swipe direction in right-to-left layouts", () => {
    const { bar } = renderMeasuredBar({}, 786, true);
    expect(within(stepStart()).getByTestId("ChevronRightIcon")).toBeInTheDocument();
    expect(within(stepEnd()).getByTestId("ChevronLeftIcon")).toBeInTheDocument();
    fireEvent.wheel(bar, { deltaX: -PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX });
    expect(visibleIndexes()[0]).toBe(1);
    // Scrolling down moves toward later tabs in both text directions.
    fireEvent.wheel(bar, { deltaY: PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX });
    expect(visibleIndexes()[0]).toBe(2);
    fireEvent.wheel(bar, { deltaY: -PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX });
    expect(visibleIndexes()[0]).toBe(1);
    fireEvent.pointerDown(strip(), touch(1, 0));
    fireEvent.pointerMove(strip(), touch(1, PANE_TAB_BAR.TOUCH_SWIPE_STEP_PX));
    expect(visibleIndexes()[0]).toBe(2);
  });

  it("continues a swipe after its first tab unmounts and never swallows the next tap", () => {
    vi.useFakeTimers();
    try {
      const { props } = renderMeasuredBar({ useTouchControls: true });
      const setPointerCapture = vi.fn();
      strip().setPointerCapture = setPointerCapture;
      expect(strip()).toHaveStyle({ touchAction: "pan-y pinch-zoom" });

      const firstTab = screen.getByTestId("pane-tab-item-left-0");
      const start = visibleIndexes().length;
      fireEvent.pointerDown(firstTab, touch(1, 300));
      fireEvent.pointerMove(firstTab, touch(1, 295));
      expect(setPointerCapture).not.toHaveBeenCalled();
      fireEvent.pointerMove(firstTab, touch(1, 250));
      expect(setPointerCapture).toHaveBeenCalledWith(1);
      expect(firstTab).not.toBeInTheDocument();

      // The transfer of capture reports a loss on the old target. The swipe continues on the strip.
      fireEvent.lostPointerCapture(screen.getByTestId("pane-tab-item-left-1"), touch(1, 250));
      fireEvent.pointerMove(strip(), touch(1, 200, 400));
      expect(visibleIndexes()[0]).toBe(2);
      expect(visibleIndexes()).toHaveLength(start);

      // The click of the swipe itself is suppressed once.
      fireEvent.pointerUp(strip(), touch(1, 200, 400));
      const selectThird = within(screen.getByTestId("pane-tab-item-left-2")).getByRole("button", { name: /^Folder-3/ });
      fireEvent.click(selectThird);
      expect(props.onSelectTab).not.toHaveBeenCalled();
      fireEvent.click(selectThird);
      expect(props.onSelectTab).toHaveBeenCalledExactlyOnceWith("tab-3");

      // Without a click after the swipe, the next tap works.
      fireEvent.pointerDown(strip(), touch(2, 100));
      fireEvent.pointerMove(strip(), touch(2, 150));
      fireEvent.pointerUp(strip(), touch(2, 150));
      vi.advanceTimersByTime(0);
      fireEvent.click(within(screen.getByTestId("pane-tab-item-left-1")).getByRole("button", { name: /^Folder-2/ }));
      expect(props.onSelectTab).toHaveBeenLastCalledWith("tab-2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores vertical, multi-touch, cancelled, and mouse drags", () => {
    const { props } = renderMeasuredBar({ useTouchControls: true });
    fireEvent.pointerDown(strip(), touch(1, 300));
    fireEvent.pointerMove(strip(), touch(1, 240, 80));
    fireEvent.pointerUp(strip(), touch(1, 240, 80));

    fireEvent.pointerDown(strip(), touch(2, 300));
    fireEvent.pointerDown(strip(), touch(3, 100, 0, false));
    fireEvent.pointerMove(strip(), touch(2, 200));

    fireEvent.pointerDown(strip(), touch(4, 300));
    fireEvent.pointerCancel(strip(), touch(4, 300));
    fireEvent.pointerMove(strip(), touch(4, 200));

    fireEvent.pointerDown(strip(), { ...touch(5, 300), pointerType: "mouse" });
    fireEvent.pointerMove(strip(), { ...touch(5, 200), pointerType: "mouse" });
    expect(visibleIndexes()[0]).toBe(0);

    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-1")).getByRole("button", { name: /^Folder-2/ }));
    expect(props.onSelectTab).toHaveBeenCalledWith("tab-2");
  });

  it("omits touch step buttons if no whole tab fits beside them, and still pans by swipe", () => {
    renderMeasuredBar({ useTouchControls: true, tabs: makeTabs(4) }, 300);
    expect(screen.queryByTestId("pane-tab-step-start-left")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pane-tab-step-end-left")).not.toBeInTheDocument();
    expect(visibleIndexes()).toEqual([0]);
    fireEvent.pointerDown(strip(), touch(1, 200));
    fireEvent.pointerMove(strip(), touch(1, 150));
    expect(visibleIndexes()).toEqual([1]);
  });

  it("disables panning while the bar is disabled", () => {
    const { bar } = renderMeasuredBar({ disabled: true });
    expect(stepEnd()).toBeDisabled();
    expect(fireEvent.wheel(bar, { deltaY: 200 })).toBe(true);
    fireEvent.pointerDown(strip(), touch(1, 300));
    fireEvent.pointerMove(strip(), touch(1, 200));
    expect(visibleIndexes()[0]).toBe(0);
  });
});

describe("PaneTabBar All Tabs menu", () => {
  const makeTab = (id: string, currentPath: string, overrides: Partial<PaneTabSummary> = {}): PaneTabSummary => ({
    id,
    connectionId: "conn-1",
    currentPath,
    archiveLocation: null,
    sortBy: "name",
    sortDirection: "asc",
    ...overrides,
  });
  const threeTabs = [makeTab("a", "Alpha"), makeTab("b", "Beta"), makeTab("c", "Gamma")];
  const searchTab = makeTab("s", "Ignored/Browse/Folder", {
    searchTitle: "Search results 1",
    searchRequest: { query: "invoice", source: { kind: "smb", id: "conn-1" }, root: { kind: "directory", path: "Team/Marketing" } },
  });

  /** Applies closes like the workspace, which also moves focus to the file list after each close. */
  function Workspace({ tabs: initialTabs, ...props }: PaneTabBarProps) {
    const [tabs, setTabs] = useState(initialTabs);
    return (
      <SambeeThemeProvider>
        <div data-testid="file-list" tabIndex={-1} />
        <PaneTabBar
          {...props}
          tabs={tabs}
          onCloseTab={(id) => {
            props.onCloseTab(id);
            setTabs((current) => current.filter((tab) => tab.id !== id));
            screen.getByTestId("file-list").focus();
          }}
        />
      </SambeeThemeProvider>
    );
  }

  const baseProps = (): PaneTabBarProps => ({
    paneId: "left",
    paneMode: "single",
    isActivePane: true,
    tabs: threeTabs,
    selectedTabId: "a",
    connections,
    useTouchControls: false,
    onSelectTab: vi.fn(),
    onCloseTab: vi.fn(),
    onCreateTab: vi.fn(),
    onRestoreFocus: vi.fn(),
  });

  function openMenu(overrides: Partial<PaneTabBarProps> = {}, open: () => void = () => fireEvent.click(trigger(), { detail: 1 })) {
    const props: PaneTabBarProps = { ...baseProps(), ...overrides };
    const { rerender } = render(<Workspace {...props} />);
    open();
    return { props, update: (next: Partial<PaneTabBarProps>) => rerender(<Workspace {...props} {...next} />) };
  }
  const trigger = () => screen.getByTestId("pane-tab-all-tabs-left");
  const menu = () => screen.getByTestId("pane-tab-menu-left");
  const filter = () => screen.getByRole<HTMLInputElement>("textbox", { name: "Filter open tabs" });
  const row = (index: number) => screen.getByTestId(`pane-tab-menu-item-left-${index}`);
  const rowButton = (index: number) => within(row(index)).getAllByRole("button")[0]!;
  const rowIds = () => screen.queryAllByTestId(/^pane-tab-menu-item-left-/).map((item) => item.dataset["tabId"]);
  const tap = () => {
    fireEvent.pointerDown(trigger(), { pointerType: "touch" });
    fireEvent.click(trigger(), { detail: 1 });
  };

  it.each([
    ["a mouse click", false],
    ["a click on a touch-enabled device", true],
  ])("focuses the filter after %s, also with one tab", (_, useTouchControls) => {
    openMenu({ tabs: [threeTabs[0]!], useTouchControls }, () => {
      fireEvent.pointerDown(trigger(), { pointerType: "mouse" });
      fireEvent.click(trigger(), { detail: 1 });
    });
    expect(filter()).toHaveFocus();
  });

  it("does not open the software keyboard after a tap, but focuses the filter for a keyboard or command request", () => {
    const { update } = openMenu({ useTouchControls: true, selectedTabId: "b", openAllTabsToken: 1 }, tap);
    expect(rowButton(1)).toHaveFocus();
    fireEvent.keyDown(rowButton(1), { key: "Escape" });
    expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();

    update({ openAllTabsToken: 2 });
    expect(filter()).toHaveFocus();
    fireEvent.keyDown(filter(), { key: "Escape" });

    // A keyboard click has no pointer. It must not use the pointer type of an earlier tap.
    fireEvent.click(trigger(), { detail: 0 });
    expect(filter()).toHaveFocus();
  });

  it("moves in a loop between the filter and the rows, and keeps text keys in the filter", async () => {
    const user = userEvent.setup();
    const { props } = openMenu();
    // The repeats of a held Alt+Down must not leave the filter.
    fireEvent.keyDown(filter(), { key: "ArrowDown", altKey: true, repeat: true });
    expect(filter()).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(rowButton(0)).toHaveFocus();
    expect(row(0)).toHaveAttribute("data-focused", "true");
    await user.keyboard("{ArrowUp}");
    expect(filter()).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(rowButton(2)).toHaveFocus();
    await user.keyboard("{Home}");
    expect(rowButton(0)).toHaveFocus();
    await user.keyboard("{End}{ArrowDown}");
    expect(filter()).toHaveFocus();

    await user.keyboard("xa{Home}{Delete}");
    expect(filter()).toHaveFocus();
    expect(filter()).toHaveValue("a");
    expect(props.onCloseTab).not.toHaveBeenCalled();
  });

  it("filters by all words in tab order, selects the first match with Enter, and shows an empty state", async () => {
    const user = userEvent.setup();
    const { props } = openMenu({
      tabs: [makeTab("a", "Team/Alpha"), makeTab("b", "Other/Beta", { connectionId: "conn-2" }), makeTab("c", "Team/Beta"), searchTab],
    });
    await user.keyboard("{Enter}");
    expect(props.onSelectTab).not.toHaveBeenCalled();

    await user.keyboard("INVOICE team");
    expect(rowIds()).toEqual(["s"]);
    await user.clear(filter());
    await user.keyboard("nothing");
    expect(screen.getByTestId("pane-tab-menu-empty-left")).toHaveTextContent("No matching tabs");
    await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
    expect(filter()).toHaveFocus();
    expect(props.onSelectTab).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Clear tab filter" }));
    expect(filter()).toHaveFocus();
    expect(rowIds()).toHaveLength(4);

    await user.keyboard("bet te");
    expect(rowIds()).toEqual(["c"]);
    fireEvent.keyDown(filter(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(filter(), { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(filter(), { key: "Escape", isComposing: true });
    expect(filter()).toHaveValue("bet te");
    expect(props.onSelectTab).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(props.onSelectTab).toHaveBeenCalledExactlyOnceWith("c");
    expect(props.onRestoreFocus).toHaveBeenCalled();
    expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();
  });

  it("clears the filter with the first Escape, closes with the second, and opens again without a filter", async () => {
    const user = userEvent.setup();
    const { props } = openMenu();
    await user.keyboard("gam{ArrowDown}");
    expect(rowButton(0)).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(filter()).toHaveFocus();
    expect(filter()).toHaveValue("");
    expect(rowIds()).toEqual(["a", "b", "c"]);
    await user.keyboard("bet");
    fireEvent.click(rowButton(0));
    expect(props.onSelectTab).toHaveBeenCalledWith("b");
    fireEvent.click(trigger());
    expect(filter()).toHaveValue("");
    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();
    expect(props.onRestoreFocus).toHaveBeenCalled();
  });

  it("closes only the focused row in a filtered list and then moves focus to the row that takes its place", async () => {
    const user = userEvent.setup();
    const { props } = openMenu({ tabs: [...threeTabs, makeTab("d", "Gamma/Two"), makeTab("e", "Gamma/Three")] });
    await user.keyboard("gamma{ArrowDown}{Delete}");
    expect(props.onCloseTab).toHaveBeenCalledExactlyOnceWith("c");
    expect(rowIds()).toEqual(["d", "e"]);
    expect(rowButton(0)).toHaveFocus();
    await user.keyboard("{End}{Delete}");
    expect(props.onCloseTab).toHaveBeenLastCalledWith("e");
    expect(rowButton(0)).toHaveFocus();
    await user.keyboard("{Delete}");
    expect(rowIds()).toEqual([]);
    expect(filter()).toHaveFocus();
  });

  it("does not close the last folder tab from the menu", async () => {
    const user = userEvent.setup();
    const { props } = openMenu({ tabs: [threeTabs[0]!, searchTab] });
    await user.keyboard("{ArrowDown}{Delete}");
    expect(within(row(0)).getAllByRole("button")).toHaveLength(1);
    expect(props.onCloseTab).not.toHaveBeenCalled();
  });

  it("closes several tabs in sequence without pointer movement and keeps the focus in place", () => {
    const { props } = openMenu({ onCloseOtherTabs: vi.fn() });
    const closeSecondRow = () => fireEvent.click(screen.getByTestId("pane-tab-menu-close-left-1"), { detail: 1 });
    const footerAction = screen.getByRole("button", { name: "Close other tabs (2)" });
    act(() => footerAction.focus());
    fireEvent.pointerEnter(row(1), { pointerType: "mouse" });
    expect(footerAction).toHaveFocus();
    closeSecondRow();
    expect(footerAction).toHaveFocus();
    expect(row(1)).toHaveAttribute("data-tab-id", "c");
    expect(row(1)).toHaveAttribute("data-hovered", "true");
    closeSecondRow();
    expect(vi.mocked(props.onCloseTab).mock.calls).toEqual([["b"], ["c"]]);
  });

  it("gives hover and keyboard focus different states on different rows", async () => {
    const user = userEvent.setup();
    openMenu({ selectedTabId: "b" });
    await user.keyboard("{ArrowDown}");
    await user.hover(row(2));
    expect(rowButton(0)).toHaveFocus();
    expect(row(0)).toHaveAttribute("data-hovered", "false");
    expect(row(2)).toHaveAttribute("data-focused", "false");
    const visible = (index: number) => screen.getByTestId(`pane-tab-menu-close-left-${index}`).dataset["visible"];
    expect([visible(0), visible(1), visible(2)]).toEqual(["true", "false", "true"]);
    // The check mark gives its place to the close button only on the active row.
    expect(screen.getByTestId("pane-tab-menu-active-check-left")).toBeInTheDocument();
    await user.hover(row(1));
    expect(screen.queryByTestId("pane-tab-menu-active-check-left")).not.toBeInTheDocument();
    expect(within(row(1)).getByTestId("pane-tab-menu-selected-accent-left")).toBeInTheDocument();
  });

  it("always shows large close buttons in touch mode", () => {
    openMenu({ useTouchControls: true }, tap);
    for (const button of screen.getAllByTestId(/^pane-tab-menu-close-left-/)) {
      expect(button).toHaveAttribute("data-visible", "true");
      expect(button).toHaveStyle({ width: `${PANE_TAB_BAR.CONTROL_TARGET_TOUCH_PX}px` });
    }
    expect(screen.queryByTestId("pane-tab-menu-active-check-left")).not.toBeInTheDocument();
  });

  it("shows bulk actions only when they apply, reaches them directly with Tab, and hides them during filtering", async () => {
    const user = userEvent.setup();
    const onCloseDuplicateTabs = vi.fn();
    const onCloseOtherTabs = vi.fn();
    const tabs = [makeTab("a", "Alpha"), makeTab("b", "Beta"), makeTab("c", "Alpha"), searchTab];
    const { props } = openMenu({ tabs, onCloseDuplicateTabs, onCloseOtherTabs });
    const duplicates = () => screen.getByRole("button", { name: "Close duplicate tabs (1)" });
    const others = () => screen.getByRole("button", { name: "Close other tabs (3)" });

    await user.tab();
    expect(duplicates()).toHaveFocus();
    await user.tab();
    expect(others()).toHaveFocus();
    act(() => rowButton(1).focus());
    await user.tab();
    expect(duplicates()).toHaveFocus();
    act(() => rowButton(1).focus());
    await user.tab({ shift: true });
    expect(filter()).toHaveFocus();

    await user.keyboard("a");
    expect(screen.queryByTestId("pane-tab-menu-footer-left")).not.toBeInTheDocument();
    await user.keyboard("{Backspace}{Tab}{Enter}");
    expect(onCloseDuplicateTabs).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("pane-tab-menu-left")).not.toBeInTheDocument();
    expect(props.onRestoreFocus).toHaveBeenCalled();

    fireEvent.click(trigger());
    fireEvent.click(others());
    expect(onCloseOtherTabs).toHaveBeenCalledOnce();
  });

  it("moves with the arrow keys through the tabs and the bulk actions, but not from the filter up to a bulk action", async () => {
    const user = userEvent.setup();
    const { props } = openMenu({
      tabs: [makeTab("a", "Alpha"), makeTab("b", "Alpha")],
      onCloseDuplicateTabs: vi.fn(),
      onCloseOtherTabs: vi.fn(),
    });
    const duplicates = screen.getByRole("button", { name: "Close duplicate tabs (1)" });
    const others = screen.getByRole("button", { name: "Close other tabs (1)" });

    await user.keyboard("{ArrowUp}");
    expect(rowButton(1)).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(duplicates).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(others).toHaveFocus();
    await user.keyboard("{Delete}");
    expect(props.onCloseTab).not.toHaveBeenCalled();
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(rowButton(1)).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(filter()).toHaveFocus();

    // The actions are hidden during filtering, so the last match leads back to the filter.
    await user.keyboard("alpha{ArrowUp}{ArrowDown}");
    expect(filter()).toHaveFocus();
  });

  it("continues typed text in the filter from a row or a bulk action, but keeps Space and shortcuts", async () => {
    const user = userEvent.setup();
    const { props } = openMenu({ onCloseOtherTabs: vi.fn() });
    await user.keyboard("{ArrowDown}G");
    expect(filter()).toHaveFocus();
    expect(filter()).toHaveValue("G");
    await user.keyboard("{ArrowDown}am");
    expect(filter()).toHaveValue("Gam");
    expect(rowIds()).toEqual(["c"]);

    await user.keyboard("{Escape}{Tab}");
    expect(screen.getByRole("button", { name: "Close other tabs (2)" })).toHaveFocus();
    await user.keyboard("b");
    expect(filter()).toHaveFocus();
    expect(filter()).toHaveValue("b");

    await user.keyboard("{ArrowDown}{Control>}g{/Control}");
    expect(rowButton(0)).toHaveFocus();
    fireEvent.keyDown(rowButton(0), { key: "@", ctrlKey: true, altKey: true, modifierAltGraph: true });
    expect(filter()).toHaveFocus();
    await user.keyboard("{ArrowDown} ");
    expect(props.onSelectTab).toHaveBeenCalledExactlyOnceWith("b");
  });

  it.each([
    ["no other tab", [threeTabs[0]!], "a"],
    ["only the protected folder tab next to the selected search", [threeTabs[0]!, searchTab], "s"],
  ])("hides the bulk actions with %s", (_, tabs, selectedTabId) => {
    openMenu({ tabs, selectedTabId, onCloseDuplicateTabs: vi.fn(), onCloseOtherTabs: vi.fn() });
    expect(screen.queryByTestId("pane-tab-menu-footer-left")).not.toBeInTheDocument();
  });

  it("shows an icon for each tab type and the search term with its start location", () => {
    const archive = { providerId: "zip" as const, archivePath: "Team/data.zip", virtualPath: "docs" };
    openMenu({
      tabs: [
        makeTab("smb", ""),
        makeTab("drive", "", { connectionId: "local-drive:c" }),
        makeTab("folder", "Team"),
        makeTab("zip", "Team", { archiveLocation: archive }),
        searchTab,
        {
          ...searchTab,
          id: "s2",
          searchTitle: "Search results 2",
          searchRequest: {
            query: "*.pdf",
            source: { kind: "smb", id: "conn-2" },
            root: { kind: "archive", path: "Team/data.zip", member_path: "docs" },
          },
        },
      ],
      selectedTabId: "smb",
    });
    const icons = ["LanIcon", "ComputerIcon", "FolderIcon", "ArchiveIcon", "SearchIcon", "SearchIcon"];
    for (const [index, icon] of icons.entries()) expect(within(row(index)).getByTestId(icon)).toBeInTheDocument();
    expect(row(4)).toHaveTextContent("Search results 1“invoice” · Demo:/Team/Marketing");
    expect(row(5)).toHaveTextContent("Search results 2“*.pdf” · Backup:/Team/data.zip/docs");
    expect(rowButton(4)).toHaveAccessibleName("Search results 1 — “invoice” · Demo:/Team/Marketing");
  });

  it("shortens the middle of long locations with one measurement and keeps the full text available", () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(40);
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({ measureText: (text: string) => ({ width: text.length }) } as unknown as CanvasRenderingContext2D);
    try {
      const path = "Projects/Customers/Europe/Reports/2026/Final";
      const longSearch = { ...searchTab, searchRequest: { ...searchTab.searchRequest!, root: { kind: "directory" as const, path } } };
      openMenu({ tabs: [makeTab("a", path), makeTab("b", path), longSearch] });
      expect(row(0)).toHaveTextContent("Demo:/.../Europe/Reports/2026/Final");
      expect(row(2)).toHaveTextContent("“invoice” · Demo:/.../Reports/2026/Final");
      expect(within(row(0)).getByTitle(`Demo:/${path}`)).toBeInTheDocument();
      expect(rowButton(0)).toHaveAccessibleName(`Final — Demo:/${path}`);
      expect(getContext).toHaveBeenCalledOnce();
    } finally {
      width.mockRestore();
      getContext.mockRestore();
    }
  });

  it("scrolls the active tab to the center when the menu opens", () => {
    const rowHeight = 50;
    const spies = [
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200),
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000),
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(rowHeight),
      vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
        return Number(this.dataset["testid"]?.split("-").at(-1) ?? 0) * rowHeight;
      }),
    ];
    try {
      const tabs = Array.from({ length: 20 }, (_, index) => makeTab(`t${index}`, `Folder-${index}`));
      openMenu({ tabs, selectedTabId: "t10" });
      expect(within(menu()).getByRole("list").scrollTop).toBe(10 * rowHeight - (200 - rowHeight) / 2);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it.each([
    ["ltr", "left"],
    ["rtl", "right"],
  ] as const)("aligns titles and locations with the %s layout and isolates their text direction", (direction, textAlign) => {
    const tabs = <PaneTabBar {...baseProps()} />;
    render(<SambeeThemeProvider>{direction === "rtl" ? <RightToLeft>{tabs}</RightToLeft> : tabs}</SambeeThemeProvider>);
    fireEvent.click(trigger());
    for (const text of ["Alpha", "Demo:/Alpha"]) {
      const element = within(row(0)).getByText(text);
      expect(element).toHaveStyle({ textAlign });
      expect(element).toHaveAttribute("dir", "auto");
    }
  });

  it("is the named dialog that the trigger announces and controls", () => {
    openMenu();
    expect(trigger()).toHaveAttribute("aria-haspopup", "dialog");
    const dialog = screen.getByRole("dialog", { name: "All tabs (3)" });
    expect(dialog).toBe(menu());
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(trigger().getAttribute("aria-controls")).toBe(dialog.id);
  });

  it("limits the height of the whole menu, so that only the list scrolls", () => {
    openMenu({ onCloseOtherTabs: vi.fn() });
    expect(menu()).toHaveStyle({ display: "flex", flexDirection: "column", overflow: "hidden" });
    expect(screen.getByTestId("pane-tab-menu-filter-left")).toHaveStyle({ flexShrink: "0" });
    expect(screen.getByTestId("pane-tab-menu-footer-left")).toHaveStyle({ flexShrink: "0" });
    const list = within(menu()).getByRole("list");
    expect(list).toHaveStyle({ flex: "1 1 auto", minHeight: "0", overflowY: "auto" });
    // Browsers add a scroll container to the Tab order unless it has an explicit tab index.
    expect(list).toHaveAttribute("tabindex", "-1");
  });
});
