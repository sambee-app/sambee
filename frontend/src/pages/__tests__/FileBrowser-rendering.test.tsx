import { createMockAuthToken } from "../../test/fixtures/users";
/**
 * Browser Component - Rendering Tests
 * Tests for basic rendering, loading states, errors, and empty states
 */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileBrowserAlerts } from "../../components/FileBrowser/FileBrowserAlerts";
import * as companionHook from "../../hooks/useCompanion";
import * as companionNativeEditHook from "../../hooks/useCompanionNativeEditStatus";
import * as systemHealthMonitoring from "../../hooks/useSystemHealthMonitoring";
import api from "../../services/api";
import { authSession } from "../../services/authSession";
import { markBackendAvailable, markBackendReconnecting, resetBackendAvailabilityForTests } from "../../services/backendAvailability";
import { emitBackendRecoveryConfirmed } from "../../services/backendRecoveryEvents";
import { saveBrowserRecoverySnapshot } from "../../services/browserRecoverySnapshot";
import { logger } from "../../services/logger";
import {
  type ApiMock,
  createForbiddenError,
  createMarkdownViewerMock,
  createSettingsDialogMock,
  createTimeoutError,
  setupSuccessfulApiMocks,
} from "../../test/helpers";
import { renderWithStyles as render } from "../../test/utils/renderWithStyles";
import { SambeeThemeProvider } from "../../theme/ThemeContext";
import type { CompanionDownloadMetadata } from "../../types";
import { setCompanionDesktopPlatformForTesting } from "../../utils/platform";
import { mockConnections, mockDirectoryListing, renderBrowser, renderBrowserAndFlush } from "./FileBrowser.test.utils";

const expectDirectoryLoad = (connectionId: string, path: string) => {
  expect(api.listDirectory).toHaveBeenCalledWith(
    connectionId,
    path,
    expect.objectContaining({
      signal: expect.any(AbortSignal),
    })
  );
};

const windowsDownloads: CompanionDownloadMetadata = {
  source: "feed",
  version: "1.0.0",
  notes: "",
  assets: { "windows-x64": "https://downloads.example.test/Sambee-Companion.exe" },
};

function mockWindowsArchitecture(architecture: "x86" | "arm") {
  vi.stubGlobal("navigator", {
    ...window.navigator,
    platform: "Win32",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    maxTouchPoints: 0,
    userAgentData: {
      platform: "Windows",
      getHighEntropyValues: async () => ({ architecture, bitness: "64" }),
    },
  });
}

// Mock the API module
vi.mock("../../services/api");

// Mock components using lazy mock factories
vi.mock("../../components/Viewer/MarkdownViewer", () => createMarkdownViewerMock());
vi.mock("../../components/Settings/SettingsDialog", () => createSettingsDialogMock());
// @tanstack/react-virtual mock - explicitly import the mock
vi.mock("@tanstack/react-virtual", () => import("../../__mocks__/@tanstack/react-virtual"));

describe("Browser Component - Rendering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCompanionDesktopPlatformForTesting(undefined);
    resetBackendAvailabilityForTests();
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", token_type: "bearer" }), false);
    localStorage.removeItem("selectedConnectionId");
    sessionStorage.clear();

    // Use mock factory for successful API responses
    setupSuccessfulApiMocks(api as unknown as ApiMock);
  });

  it("restores the previous pane snapshot without showing connection bootstrap loading", async () => {
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/smb/test-server-1",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "conn-1",
        path: "",
        items: mockDirectoryListing.items,
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "Documents",
        selectedFileNames: [],
        viewInfo: null,
        scrollOffset: 0,
      },
      right: null,
    });

    renderBrowser("/browse/smb/test-server-1");

    expect((await screen.findAllByText("Documents")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Loading connections/i)).not.toBeInTheDocument();
  });

  it.each([new Error("offline"), createForbiddenError()])(
    "keeps a recovered listing visible when background connections fail: %s",
    async (failure) => {
      saveBrowserRecoverySnapshot({
        savedAt: Date.now(),
        routeUrl: "/browse/smb/test-server-1",
        activePaneId: "left",
        paneMode: "single",
        connections: mockConnections,
        left: {
          connectionId: "conn-1",
          path: "",
          items: mockDirectoryListing.items,
          sortBy: "name",
          sortDirection: "asc",
          focusedIndex: 0,
          focusedFileName: "Documents",
          selectedFileNames: [],
          viewInfo: null,
          scrollOffset: 0,
        },
        right: null,
      });
      vi.mocked(api.getConnections).mockRejectedValueOnce(failure);
      const logSpy = vi.spyOn(logger, "error");

      await renderBrowserAndFlush("/browse/smb/test-server-1");
      await waitFor(() => expect(logSpy).toHaveBeenCalledWith("Error loading connections", { error: failure }, "browser"));
      expect((await screen.findAllByText("Documents")).length).toBeGreaterThan(0);
      expect(screen.queryByText(/Failed to load connections|Access denied/i)).not.toBeInTheDocument();
      logSpy.mockRestore();
    }
  );

  it("retries a failed connection bootstrap without reloading the workspace", async () => {
    vi.mocked(api.getConnections).mockRejectedValueOnce(createTimeoutError());
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("Failed to load connections");
    await userEvent.click(within(error).getByRole("button", { name: "Retry" }));

    expect((await screen.findAllByText("Documents")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Failed to load connections")).not.toBeInTheDocument();
  });

  it("ignores stale recovery navigation and legacy viewer state for an explicit URL", async () => {
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/smb/test-server-1",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "conn-1",
        path: "",
        items: mockDirectoryListing.items,
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "Documents",
        selectedFileNames: [],
        viewInfo: {
          path: "readme.md",
          mimeType: "text/markdown",
          viewerId: "markdown",
          sessionId: "recovered-viewer",
        },
        scrollOffset: 0,
      },
      right: null,
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1/Documents");

    await waitFor(() => {
      expectDirectoryLoad("conn-1", "Documents");
    });
    expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1/Documents");
    expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument();
  });

  it.each([
    ["toolbar", "Escape"],
    ["toolbar", "Close"],
    ["command palette", "Escape"],
  ])("returns focus to the file list after opening System Health from the %s and closing it with %s", async (source, action) => {
    const healthSpy = vi.spyOn(systemHealthMonitoring, "useSystemHealthMonitoring").mockReturnValue({
      visible: true,
      severity: "ok",
      headline: "All monitored checks are OK.",
      incompleteCoverage: false,
      coverageNotes: [],
      lastUpdatedAt: null,
      backendUnavailable: false,
      snapshot: null,
      localDrives: [],
      companionUpdateRequired: false,
    });
    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1");
      const user = userEvent.setup();
      const healthButton = screen.getByRole("button", { name: /^System health:/ });
      if (source === "command palette") {
        await user.keyboard("{Control>}p{/Control}");
        await user.type(await screen.findByPlaceholderText("Run a command"), "system health");
        await screen.findByText("Open System Health", { exact: true });
        await user.keyboard("{Enter}");
      } else {
        await user.click(healthButton);
      }
      expect(await screen.findByRole("dialog", { name: "System Health" })).toBeInTheDocument();
      if (action === "Escape") {
        await user.keyboard("{Escape}");
      } else {
        await user.click(screen.getByRole("button", { name: "Close" }));
      }
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "System Health" })).not.toBeInTheDocument());
      await waitFor(() => expect(screen.getByTestId("file-list-container")).toHaveFocus());
      expect(healthButton).not.toHaveFocus();
    } finally {
      healthSpy.mockRestore();
    }
  });

  it.each(["toolbar", "command palette", "local-drive toolbar"])(
    "returns focus to the file list after opening Background Sync from the %s",
    async (source) => {
      setCompanionDesktopPlatformForTesting("windows");
      mockWindowsArchitecture("x86");
      vi.mocked(api.getCompanionDownloads).mockResolvedValueOnce(windowsDownloads);
      const localCompanion =
        source === "local-drive toolbar"
          ? vi.spyOn(companionHook, "useCompanion").mockReturnValue({
              status: "paired",
              drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }],
              loading: false,
              initiatePairing: vi.fn(),
              confirmPairing: vi.fn(),
              refresh: vi.fn(),
              refreshFresh: vi
                .fn()
                .mockResolvedValue({ ok: true, drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }], status: "paired" }),
            })
          : null;
      try {
        const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
        if (localCompanion) {
          await act(() => router.navigate("/browse/local/c/Users"));
          await waitFor(() => expectDirectoryLoad("local-drive:c", "Users"));
        }
        const syncButton = await screen.findByRole("button", { name: /^Background sync:/ });
        const user = userEvent.setup();
        if (source === "command palette") {
          await user.keyboard("{Control>}p{/Control}");
          await user.type(await screen.findByPlaceholderText("Run a command"), "companion status");
          await screen.findByText("Open background sync status", { exact: true });
          await user.keyboard("{Enter}");
        } else {
          await user.click(syncButton);
        }

        expect(await screen.findByRole("dialog", { name: "Background Sync" })).toBeInTheDocument();
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Background Sync" })).not.toBeInTheDocument());
        await waitFor(() => expect(screen.getByTestId("file-list-container")).toHaveFocus());
      } finally {
        localCompanion?.mockRestore();
        vi.unstubAllGlobals();
        setCompanionDesktopPlatformForTesting(undefined);
      }
    }
  );

  it("hides the Companion icon and command when the metadata only offers another architecture", async () => {
    mockWindowsArchitecture("arm");
    vi.mocked(api.getCompanionDownloads).mockResolvedValueOnce(windowsDownloads);
    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1");
      expect(api.getCompanionDownloads).toHaveBeenCalledOnce();
      expect(screen.queryByRole("button", { name: /^Background sync:/ })).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.keyboard("{Control>}p{/Control}");
      await user.type(await screen.findByPlaceholderText("Run a command"), "companion status");
      expect(screen.queryByText("Open background sync status", { exact: true })).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows Background Sync for a paired Companion when the installer lookup fails", async () => {
    setCompanionDesktopPlatformForTesting("windows");
    mockWindowsArchitecture("x86");
    const error = new Error("Installer metadata unavailable");
    vi.mocked(api.getCompanionDownloads).mockRejectedValueOnce(error);
    const warnSpy = vi.spyOn(logger, "warn");
    const companionSpy = vi.spyOn(companionHook, "useCompanion").mockReturnValue({
      status: "paired",
      drives: [],
      loading: false,
      initiatePairing: vi.fn(),
      confirmPairing: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      refreshFresh: vi.fn().mockResolvedValue({ ok: true, drives: [], status: "paired" }),
    });
    let unmount: (() => void) | undefined;
    try {
      ({ unmount } = await renderBrowserAndFlush("/browse/smb/test-server-1"));
      await waitFor(() =>
        expect(warnSpy).toHaveBeenCalledWith("Could not determine Companion installer availability", { error }, "companion")
      );
      expect(screen.getByRole("button", { name: /^Background sync:/ })).toBeInTheDocument();

      const user = userEvent.setup();
      await user.keyboard("{Control>}p{/Control}");
      await user.type(await screen.findByPlaceholderText("Run a command"), "companion status");
      expect(await screen.findByText("Open background sync status", { exact: true })).toBeInTheDocument();
    } finally {
      unmount?.();
      companionSpy.mockRestore();
      warnSpy.mockRestore();
      vi.unstubAllGlobals();
      setCompanionDesktopPlatformForTesting(undefined);
    }
  });

  it.each([
    ["success", undefined, "Request sent to Sambee Companion."],
    [
      "error",
      new Error("The Sambee server requires an automatic-sync update."),
      "Native edit could not start: The Sambee server requires an automatic-sync update.",
    ],
  ] as const)("shows the correct native-edit %s feedback", async (_kind, failure, expected) => {
    setCompanionDesktopPlatformForTesting("windows");
    mockWindowsArchitecture("x86");
    vi.mocked(api.getCompanionDownloads).mockResolvedValueOnce(windowsDownloads);
    const companionSpy = vi.spyOn(companionHook, "useCompanion").mockReturnValue({
      status: "paired",
      drives: [],
      initiatePairing: vi.fn(),
      confirmPairing: vi.fn(),
      refresh: vi.fn().mockResolvedValue(undefined),
      refreshFresh: vi.fn().mockResolvedValue({ ok: true, drives: [], status: "paired" }),
      loading: false,
    });
    const statusSpy = vi.spyOn(companionNativeEditHook, "useCompanionNativeEditStatus").mockReturnValue({
      status: { status: "ready", reason: "Companion has no pending sync work." },
      toolbar: { status: "ready", headline: "Companion has no pending sync work.", pendingSyncCount: null, refreshing: false },
      activity: null,
      lastKnownActivity: null,
      scope: { accountId: "account-1", serverUrl: "http://localhost:3000" },
      loading: false,
      nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Automatic sync is supported." },
      refresh: vi.fn().mockResolvedValue(undefined),
      performAction: vi.fn(),
      performStorageAction: vi.fn(),
      download: vi.fn(),
    });
    const dispatch = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    if (failure) vi.mocked(api.getCompanionUri).mockRejectedValue(failure);
    else vi.mocked(api.getCompanionUri).mockResolvedValue("sambee://open?token=opaque&nativeEditContract=1&mode=automatic-sync");
    let unmount: (() => void) | undefined;
    try {
      ({ unmount } = await renderBrowserAndFlush("/browse/smb/test-server-1"));
      await screen.findByRole("button", { name: /^Background sync:/ });
      fireEvent.click(await screen.findByRole("button", { name: "File: readme.txt" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "File: readme.txt" })).toHaveAttribute("data-selected", "true"));
      const focused = document.activeElement;
      vi.useFakeTimers();
      await act(async () => {
        fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });
      });

      expect(screen.getByText(expected)).toBeInTheDocument();
      expect(document.activeElement).toBe(focused);
      expect(screen.queryByText(/Opening in Sambee Companion/)).not.toBeInTheDocument();
      if (failure) {
        expect(dispatch).not.toHaveBeenCalled();
        await act(async () => vi.advanceTimersByTime(3_000));
        expect(screen.getByText(expected)).toBeInTheDocument();
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Open background sync status" }));
        });
        expect(screen.getByRole("dialog", { name: "Background Sync" })).toBeInTheDocument();
      } else {
        expect(dispatch).toHaveBeenCalledOnce();
        expect(screen.queryByRole("button", { name: "Open background sync status" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: /^Background sync:/ })).toBeInTheDocument();

        await act(async () => {
          fireEvent(window, new Event("blur"));
        });
        await act(async () => vi.advanceTimersByTime(2_999));
        expect(screen.getByText(expected)).toBeInTheDocument();
        await act(async () => vi.advanceTimersByTime(1));
        expect(screen.queryByText(expected)).not.toBeInTheDocument();
        await act(async () => {
          fireEvent(window, new Event("focus"));
        });
        expect(screen.queryByText(expected)).not.toBeInTheDocument();
      }
    } finally {
      unmount?.();
      vi.useRealTimers();
      dispatch.mockRestore();
      companionSpy.mockRestore();
      statusSpy.mockRestore();
      vi.unstubAllGlobals();
      setCompanionDesktopPlatformForTesting(undefined);
    }
  });

  it("displays connection selector with available connections", async () => {
    await renderBrowserAndFlush();

    // Optimized: Use findByRole instead of waitFor + getByRole
    const combobox = await screen.findByRole("combobox");
    expect(combobox).toBeInTheDocument();
  });

  it("shows breadcrumb navigation", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    // Now shows connection name in breadcrumb instead of "Root"
    // Use getAllByText and filter to avoid collision with connection selector combobox
    const serverNameElements = await screen.findAllByText("Test Server 1");
    const breadcrumbElement = serverNameElements.find((el) => el.tagName === "P" && el.className.includes("MuiTypography"));
    expect(breadcrumbElement).toBeInTheDocument();
  });

  it("renders file and folder list", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    // Wait for connections to load first
    await waitFor(() => {
      expect(api.getConnections).toHaveBeenCalled();
    });

    // Wait for directory listing to be called
    await waitFor(() => {
      expectDirectoryLoad("conn-1", "");
    });

    // Wait for directories and files to render
    // Use getAllByText since "Documents" may appear multiple times (e.g., in status bar)
    await waitFor(() => {
      const documentsElements = screen.getAllByText("Documents");
      expect(documentsElements.length).toBeGreaterThan(0);
    });
    expect(screen.getByText("Pictures")).toBeInTheDocument();
    expect(screen.getByText("readme.txt")).toBeInTheDocument();
  });

  it("renders one toolbar without cross-pane commands in single-pane mode", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await screen.findAllByText("Documents");

    expect(screen.getAllByTestId("file-operations-toolbar")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "New folder" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Move" })).not.toBeInTheDocument();
    expect(screen.getAllByTestId("status-bar-focused-file-name")).toHaveLength(1);
  });

  it("renders one toolbar with transfer commands and an aligned status bar for each dual pane", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/test-server-2");

    await waitFor(() => {
      expectDirectoryLoad("conn-1", "");
      expectDirectoryLoad("conn-2", "");
    });

    expect(screen.getAllByTestId("file-operations-toolbar")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Move" })).toBeInTheDocument();
    expect(screen.getAllByTestId("status-bar-focused-file-name")).toHaveLength(2);
  });

  it("keeps permitted creation and refresh commands available in an empty directory", async () => {
    vi.mocked(api.listDirectory).mockResolvedValue({ items: [], path: "", total: 0 });

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    expect(await screen.findByText(/This directory is empty/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New folder" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
    expect(screen.queryByTestId("status-bar-focused-file-name")).not.toBeInTheDocument();
  });

  it("keeps the toolbar visible while mutation commands are disabled on a read-only connection", async () => {
    vi.mocked(api.getConnections).mockResolvedValue([{ ...mockConnections[0], access_mode: "read_only" }]);

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await screen.findAllByText("Documents");
    expect(screen.getByRole("button", { name: "New folder" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("hides the toolbar and status bars in compact layout", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: /max-width/.test(query),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1");

      await screen.findAllByText("Documents");
      expect(screen.queryByTestId("file-operations-toolbar")).not.toBeInTheDocument();
      expect(screen.queryByTestId("status-bar-focused-file-name")).not.toBeInTheDocument();
      await screen.findByRole("button", { name: "Create new item" });
      fireEvent.click(screen.getByRole("button", { name: "Create new item" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
      expect(await screen.findByRole("dialog")).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("enters and exits compact selection mode through explicit controls", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: /max-width/.test(query),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1");

      await screen.findByRole("button", { name: "More actions for readme.txt" });
      fireEvent.click(screen.getByRole("button", { name: "More actions for readme.txt" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Select" }));
      expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole("button", { name: /folder: documents/i }));
      expect(screen.getAllByText("2 items selected").length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
      expect(await screen.findByRole("button", { name: "Create new item" })).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("enables parent navigation at an archive root in compact layout", async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: /max-width/.test(query),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "archive.zip", size: 1 },
      path: "",
      items: [{ name: "inside.txt", path: "inside.txt", type: "file", state: "readable", is_hidden: false }],
      total: 1,
      page_size: 100,
    } as never);

    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1/archive.zip");

      await screen.findByRole("button", { name: /file: inside\.txt/i });
      expect(screen.getAllByText("archive.zip").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByRole("button", { name: "Navigate to parent directory" })).toBeEnabled();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("displays loading state while fetching files", async () => {
    // Mock a delayed response
    vi.mocked(api.listDirectory).mockImplementation(() => new Promise<typeof mockDirectoryListing>(() => {}));

    renderBrowser("/browse/smb/test-server-1");

    // Loading should appear briefly
    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalled();
    });
  });

  it("shows reconnecting banner while backend realtime connection is recovering", async () => {
    await act(async () => {
      render(
        <SambeeThemeProvider>
          <FileBrowserAlerts
            error={null}
            companionLifecycleStatus={null}
            loadingConnections={false}
            connectionsCount={1}
            backendAvailabilityStatus="reconnecting"
          />
        </SambeeThemeProvider>
      );
    });

    expect(screen.getByText(/reconnecting to backend/i)).toBeInTheDocument();
  });

  it("gives a standard user the linked connection onboarding when no connections are available", async () => {
    const openConnectionsSettings = vi.fn();

    await act(async () => {
      render(
        <SambeeThemeProvider>
          <FileBrowserAlerts
            error={null}
            companionLifecycleStatus={null}
            loadingConnections={false}
            connectionsCount={0}
            backendAvailabilityStatus="available"
            onOpenConnectionsSettings={openConnectionsSettings}
          />
        </SambeeThemeProvider>
      );
    });

    const connectionLink = screen.getByRole("button", { name: "adding your first SMB network share" });
    fireEvent.click(connectionLink);

    expect(openConnectionsSettings).toHaveBeenCalledOnce();
    expect(screen.queryByText(/Please contact an administrator/i)).not.toBeInTheDocument();
  });

  it("shows error state when API fails", async () => {
    vi.mocked(api.listDirectory).mockRejectedValue({
      response: { data: { detail: "Connection failed" } },
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => expect(screen.getByText("Failed to load directory contents. Please try again.")).toBeInTheDocument());
    expect(screen.queryByText(/This directory is empty/i)).not.toBeInTheDocument();
  });

  it("shows a typed companion lifecycle alert from the route query", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?companion_status=renewal_required");

    await waitFor(() =>
      expect(screen.getByText(/The companion edit session expired before the file could be finished/i)).toBeInTheDocument()
    );
  });

  it("shows the auth-failed companion lifecycle alert from the route query", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?companion_status=auth_failed");

    await waitFor(() => expect(screen.getByText(/The companion could not finish signing in to the Sambee backend/i)).toBeInTheDocument());
  });

  it("shows the recovery-required companion lifecycle alert from the route query", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?companion_status=recovery_required");

    await waitFor(() => expect(screen.getByText(/The companion has an unfinished recovery item for this file/i)).toBeInTheDocument());
  });

  it("ignores unknown companion lifecycle statuses in the route query", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?companion_status=not_real");

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalled();
    });

    expect(screen.queryByText(/The companion /i)).not.toBeInTheDocument();
  });

  it("dismisses the typed companion lifecycle alert while retaining recovery access", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?companion_status=lock_lost");

    await waitFor(() => expect(screen.getByText(/The companion lost the active edit lock for this file/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    await waitFor(() => {
      expect(screen.queryByText(/The companion lost the active edit lock for this file/i)).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Companion recovery" })).toBeInTheDocument();
  });

  it("refreshes the visible pane automatically when backend availability recovers", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(1);
    });

    act(() => {
      markBackendReconnecting("socket closed");
    });

    act(() => {
      markBackendAvailable();
    });

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(2);
    });
    expectDirectoryLoad("conn-1", "");
  });

  it("keeps the previous file list visible if the recovery refresh times out", async () => {
    vi.mocked(api.listDirectory).mockResolvedValueOnce(mockDirectoryListing).mockRejectedValueOnce(createTimeoutError());

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    expect((await screen.findAllByText("Documents")).length).toBeGreaterThan(0);

    act(() => {
      markBackendReconnecting("socket closed");
    });

    act(() => {
      markBackendAvailable();
    });

    expect(screen.getAllByText("Documents").length).toBeGreaterThan(0);
    expect(screen.queryByText(/This directory is empty/i)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText(/Directory listing timed out. The remote share took too long to respond/i)).toBeInTheDocument()
    );
    expect(screen.getAllByText("Documents").length).toBeGreaterThan(0);
  });

  it("refreshes both visible panes automatically when dual-pane backend availability recovers", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/test-server-2&active=2");

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(2);
    });
    expectDirectoryLoad("conn-1", "");
    expectDirectoryLoad("conn-2", "");

    act(() => {
      markBackendReconnecting("socket closed");
    });

    act(() => {
      markBackendAvailable();
    });

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(4);
    });
    expectDirectoryLoad("conn-1", "");
    expectDirectoryLoad("conn-2", "");
  });

  it("refreshes the visible pane when a proactive recovery probe succeeds without a status transition", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(1);
    });

    act(() => {
      emitBackendRecoveryConfirmed("health-probe-success");
    });

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(2);
    });
    expectDirectoryLoad("conn-1", "");
  });

  it("shows retryable timeout state when directory loading times out", async () => {
    vi.mocked(api.listDirectory).mockRejectedValueOnce(createTimeoutError()).mockResolvedValueOnce(mockDirectoryListing);

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() =>
      expect(screen.getByText(/Directory listing timed out. The remote share took too long to respond/i)).toBeInTheDocument()
    );

    const retryButton = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryButton);

    expect((await screen.findAllByText("Documents")).length).toBeGreaterThan(0);
    expect(api.listDirectory).toHaveBeenCalledTimes(2);
  });

  it("shows message when no connections are configured", async () => {
    vi.mocked(api.getConnections).mockResolvedValue([]);

    await renderBrowserAndFlush();

    // Optimized: Use findByText instead of waitFor + getByText
    expect(await screen.findByText(/adding your first SMB network share/i)).toBeInTheDocument();
  });

  it("displays empty directory message when folder is empty", async () => {
    vi.mocked(api.listDirectory).mockResolvedValue({
      items: [],
      path: "",
      total: 0,
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    // Optimized: Use findByText instead of waitFor + getByText
    expect(await screen.findByText(/This directory is empty/i)).toBeInTheDocument();
  });
});
