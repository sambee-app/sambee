import { createTheme, ThemeProvider } from "@mui/material/styles";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { resolveHealthIndicatorColors } from "../../../theme/healthIndicatorColors";
import { resolveThemePalette } from "../../../theme/palette";
import { SambeeThemeProvider } from "../../../theme/ThemeContext";
import { getDefaultTheme } from "../../../theme/themes";
import { DesktopToolbarActions } from "../DesktopToolbarActions";

function renderWithProvider(component: React.ReactElement) {
  return renderWithStyles(<SambeeThemeProvider>{component}</SambeeThemeProvider>);
}

describe("DesktopToolbarActions", () => {
  it("shows help and settings tooltips", async () => {
    const user = userEvent.setup();

    renderWithProvider(<DesktopToolbarActions onOpenHelp={vi.fn()} onOpenDocumentation={vi.fn()} onOpenSettings={vi.fn()} />);

    await user.hover(screen.getByLabelText("Help"));
    expect(await screen.findByText("Help")).toBeInTheDocument();

    await user.unhover(screen.getByLabelText("Help"));
    await user.hover(screen.getByLabelText("Open settings"));
    expect(await screen.findByText("Open settings (Ctrl+,)")).toBeInTheDocument();
  });

  it("opens the help menu and runs its actions and external links", () => {
    const onOpenHelp = vi.fn();
    const onOpenDocumentation = vi.fn();
    const openExternalUrl = vi.spyOn(window, "open").mockImplementation(() => null);

    renderWithProvider(
      <DesktopToolbarActions onOpenHelp={onOpenHelp} onOpenDocumentation={onOpenDocumentation} onOpenSettings={vi.fn()} />
    );

    fireEvent.click(screen.getByLabelText("Help"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Keyboard shortcuts" }));
    expect(onOpenHelp).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText("Help"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Documentation" }));
    expect(onOpenDocumentation).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText("Help"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Issues" }));
    expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/sambee-app/sambee/issues", "_blank", "noopener,noreferrer");

    fireEvent.click(screen.getByLabelText("Help"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Discussions" }));
    expect(openExternalUrl).toHaveBeenCalledWith("https://github.com/sambee-app/sambee/discussions", "_blank", "noopener,noreferrer");
  });

  it("renders distinct status shapes immediately to the right of Settings and hides when disabled", () => {
    const onOpenHealth = vi.fn();
    const { rerender } = renderWithProvider(
      <DesktopToolbarActions
        onOpenHelp={vi.fn()}
        onOpenDocumentation={vi.fn()}
        onOpenSettings={vi.fn()}
        systemHealth={{
          visible: true,
          severity: "warning",
          headline: "One storage volume has low free space.",
          onOpen: onOpenHealth,
        }}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Help",
      "Open settings",
      "System health: Warning. One storage volume has low free space.",
    ]);
    expect(buttons[2]?.querySelector('[data-health-shape="triangle"]')).toBeTruthy();
    expect(buttons[2]?.querySelector('[data-health-symbol="monitor-pulse"]')).toBeTruthy();

    fireEvent.click(buttons[2]!);
    expect(onOpenHealth).toHaveBeenCalledTimes(1);

    rerender(
      <SambeeThemeProvider>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          systemHealth={{
            visible: true,
            severity: "error",
            headline: "CPU temperature is at or above the critical threshold.",
            onOpen: onOpenHealth,
          }}
        />
      </SambeeThemeProvider>
    );
    expect(screen.getByLabelText(/System health: Error\./).querySelector('[data-health-shape="octagon"]')).toBeTruthy();

    rerender(
      <SambeeThemeProvider>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          systemHealth={{ visible: false, severity: "unknown", headline: "", onOpen: onOpenHealth }}
        />
      </SambeeThemeProvider>
    );
    expect(screen.queryByLabelText(/System health:/)).not.toBeInTheDocument();
  });

  it("places Companion status immediately before System health and keeps it when health is hidden", async () => {
    const onOpenCompanion = vi.fn();
    const { rerender } = renderWithProvider(
      <DesktopToolbarActions
        onOpenHelp={vi.fn()}
        onOpenDocumentation={vi.fn()}
        onOpenSettings={vi.fn()}
        companionStatus={{
          status: "syncing",
          headline: "Companion is syncing a saved local change.",
          pendingSyncCount: 1,
          onOpen: onOpenCompanion,
        }}
        systemHealth={{
          visible: true,
          severity: "ok",
          headline: "All checks are OK.",
          onOpen: vi.fn(),
        }}
      />
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Help",
      "Open settings",
      "Background sync: Syncing. Companion is syncing a saved local change. 1 file with unsynced local changes.",
      "System health: OK. All checks are OK.",
    ]);
    const companionButton = screen.getByRole("button", { name: /^Background sync:/ });
    expect(companionButton.querySelector('[data-companion-symbol="plug"]:not([data-companion-shape])')).toBeInTheDocument();
    expect(companionButton).toHaveTextContent(/^1$/);
    expect(buttons[3]?.querySelector('[data-health-symbol="monitor-pulse"]')).toBeInTheDocument();
    fireEvent.click(companionButton);
    expect(onOpenCompanion).toHaveBeenCalledOnce();

    rerender(
      <SambeeThemeProvider>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          companionStatus={{
            status: "ready",
            headline: "Companion has no pending sync work.",
            pendingSyncCount: 0,
            onOpen: onOpenCompanion,
          }}
          systemHealth={{ visible: false, severity: "unknown", headline: "", onOpen: vi.fn() }}
        />
      </SambeeThemeProvider>
    );
    const ready = screen.getByRole("button", { name: /Background sync: Ready.*0 files with unsynced local changes\./ });
    expect(ready).toBe(companionButton);
    expect(ready.querySelector('[data-companion-shape="circle"]')).toBeInTheDocument();
    expect(ready).not.toHaveTextContent(/\d/);
    expect(screen.queryByRole("button", { name: /^System health:/ })).not.toBeInTheDocument();
  });

  it("uses neutral styling for not_paired and warning styling for actionable unreachable state", () => {
    const config = getDefaultTheme("light");
    const theme = createTheme({ palette: resolveThemePalette(config) });
    const colors = resolveHealthIndicatorColors(config, theme.palette);
    theme.palette.healthIndicator = colors;

    const first = renderWithStyles(
      <ThemeProvider theme={theme}>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          companionStatus={{
            status: "not_paired",
            headline: "This browser is not paired with Sambee Companion.",
            pendingSyncCount: null,
            onOpen: vi.fn(),
          }}
        />
      </ThemeProvider>
    );
    const notPairedButton = screen.getByRole("button", { name: /^Background sync: Not paired/ });
    expect(getComputedStyle(notPairedButton).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    first.unmount();

    renderWithStyles(
      <ThemeProvider theme={theme}>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          companionStatus={{
            status: "unreachable",
            headline: "Sambee Companion could not be reached.",
            pendingSyncCount: null,
            onOpen: vi.fn(),
          }}
        />
      </ThemeProvider>
    );
    const unreachableButton = screen.getByRole("button", { name: /^Background sync: Companion unreachable/ });
    expect(unreachableButton).toHaveStyle({
      "background-color": colors.warning.background,
      color: colors.warning.foreground,
    });
  });

  it("caps the visible count but keeps the exact total and sync context in the tooltip", async () => {
    const user = userEvent.setup();
    renderWithProvider(
      <DesktopToolbarActions
        onOpenHelp={vi.fn()}
        onOpenDocumentation={vi.fn()}
        onOpenSettings={vi.fn()}
        companionStatus={{ status: "waiting", headline: "A saved change is waiting to sync.", pendingSyncCount: 105, onOpen: vi.fn() }}
      />
    );
    const label = "Background sync: Waiting to sync. A saved change is waiting to sync. 105 files with unsynced local changes.";
    const button = screen.getByRole("button", { name: label });
    expect(button).toHaveTextContent(/^99\+$/);
    await user.hover(button);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(label);
  });

  it("shows pending sync count on needs_attention when unsynced files exist, and keeps problem symbol when count is 0 or absent", () => {
    const renderToolbar = (status: "needs_attention" | "watching" | "unavailable", pendingSyncCount: number | null) => (
      <SambeeThemeProvider>
        <DesktopToolbarActions
          onOpenHelp={vi.fn()}
          onOpenDocumentation={vi.fn()}
          onOpenSettings={vi.fn()}
          companionStatus={{ status, headline: "Check the sync status.", pendingSyncCount, onOpen: vi.fn() }}
        />
      </SambeeThemeProvider>
    );
    // needs_attention with unsynced files shows the numeric pill alongside the red fill.
    const { rerender } = renderWithStyles(renderToolbar("needs_attention", 12));
    const button = screen.getByRole("button", { name: /Sync needs attention.*12 files with unsynced local changes\./ });
    expect(button.querySelector('[data-companion-shape="octagon"]')).not.toBeInTheDocument();
    expect(button).toHaveTextContent(/^12$/);

    // needs_attention with 0 unsynced files (e.g., clean reopen needing auth recovery) keeps the ! octagon badge.
    rerender(renderToolbar("needs_attention", 0));
    expect(button.querySelector('[data-companion-shape="octagon"]')).toBeInTheDocument();
    expect(button).not.toHaveTextContent(/\d/);

    // Older Companion without pending_sync_count omits the numeric pill on needs_attention and routine states.
    rerender(renderToolbar("needs_attention", null));
    expect(button).toHaveAccessibleName("Background sync: Sync needs attention. Check the sync status.");
    expect(button.querySelector('[data-companion-shape="octagon"]')).toBeInTheDocument();

    rerender(renderToolbar("watching", null));
    expect(button).toHaveAccessibleName("Background sync: Watching local copy. Check the sync status.");
    expect(button).not.toHaveTextContent(/\d/);

    rerender(renderToolbar("unavailable", null));
    expect(button).toHaveAccessibleName("Background sync: Activity Unavailable. Check the sync status.");
    expect(button.querySelector('[data-companion-shape="question-circle"]')).toBeInTheDocument();
  });
});
