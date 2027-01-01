import { createMockAuthToken } from "../../test/fixtures/users";
/**
 * FileBrowser — URL Routing Tests (Phase 3)
 * ==========================================
 *
 * Verifies:
 * - Single-pane typed URLs load correctly
 * - Dual-pane mode is restored when ?p2= is present in the URL
 * - Right pane connection and path are restored from ?p2=type/id/path
 * - Active pane is restored from ?active=2
 * - Invalid typed p2 targets are handled gracefully
 * - Local-drive routes participate in URL restoration
 * - URL query param constants are correct
 */

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as companionHook from "../../hooks/useCompanion";
import api from "../../services/api";
import { authSession } from "../../services/authSession";
import { resetCurrentUserSettingsStoreForTests } from "../../services/userSettingsStore";
import { type ApiMock, createMockCurrentUserSettings, setupSuccessfulApiMocks } from "../../test/helpers";
import { FileType } from "../../types";
import type { ViewerComponentProps, ViewerId } from "../../utils/FileTypeRegistry";
import { type BrowseRouteState, parseBrowseRoute, serializeBrowseRoute } from "../FileBrowser/routing";
import { ACTIVE_PANE_QUERY_KEY, RIGHT_PANE_QUERY_KEY } from "../FileBrowser/types";
import { getStoredWorkspaceRoute, type PersistedWorkspaceTabsRecord, WORKSPACE_COPY_PREFIX } from "../FileBrowser/workspaceTabStorage";
import { mockConnections, mockDirectoryListing, renderBrowserAndFlush } from "./FileBrowser.test.utils";

const expectDirectoryLoad = (connectionId: string, path: string) => {
  expect(api.listDirectory).toHaveBeenCalledWith(
    connectionId,
    path,
    expect.objectContaining({
      signal: expect.any(AbortSignal),
    })
  );
};

function expectWorkspaceLaunch(open: MockInstance<typeof window.open>, route: BrowseRouteState) {
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\/browse\?workspace-copy=/), "_blank", "noopener,noreferrer");
  const launch = new URL(String(open.mock.calls[0]?.[0]), window.location.origin);
  const snapshot = localStorage.getItem(WORKSPACE_COPY_PREFIX + launch.searchParams.get("workspace-copy"));
  if (!snapshot) throw new Error("Missing staged workspace");
  expect(serializeBrowseRoute(getStoredWorkspaceRoute(JSON.parse(snapshot) as PersistedWorkspaceTabsRecord))).toBe(
    serializeBrowseRoute(route)
  );
}

// Mock the API module
vi.mock("../../services/api");
vi.mock("../AccountSettings", () => ({ AccountSettings: () => <div>Account content</div> }));

// Mock components using lazy mock factories
vi.mock("../../components/Viewer/MarkdownViewer", () => ({
  default: ({ onClose, navigation, path, isTransitioning, onDeleteRequest }: ViewerComponentProps) => {
    return (
      <div role="dialog" data-testid="markdown-viewer" data-mode={navigation?.mode} data-path={path} data-pending={isTransitioning}>
        Markdown Viewer
        <button type="button" onClick={() => navigation?.onModeChange("edit")}>
          Enter editor
        </button>
        <button type="button" onClick={() => navigation?.onModeChange("view")}>
          Leave editor
        </button>
        <button type="button" onClick={onClose}>
          Close Viewer
        </button>
        {onDeleteRequest && (
          <button type="button" onClick={onDeleteRequest}>
            Delete viewed file
          </button>
        )}
      </div>
    );
  },
}));
vi.mock("../../components/Settings/SettingsDialog", () => ({
  default: ({
    open,
    category,
    onNavigate,
    onClose,
    onConnectionsChanged,
  }: {
    open: boolean;
    category: string;
    onNavigate: (value: string) => void;
    onClose: () => void;
    onConnectionsChanged: (change: { kind: "smb"; connectionId: string } | { kind: "local-drives"; action: "paired" | "unpaired" }) => void;
  }) =>
    open ? (
      <div data-testid="settings-dialog" data-category={category}>
        <button type="button" onClick={() => onNavigate("account")}>
          Account category
        </button>
        <button type="button" onClick={() => onNavigate("connections")}>
          Connections category
        </button>
        <button type="button" onClick={onClose}>
          Close Settings
        </button>
        <button type="button" onClick={() => onConnectionsChanged({ kind: "smb", connectionId: "conn-1" })}>
          Refresh Connections
        </button>
      </div>
    ) : null,
}));
// @tanstack/react-virtual mock
vi.mock("@tanstack/react-virtual", () => import("../../__mocks__/@tanstack/react-virtual"));

describe("FileBrowser — URL Routing (Phase 3)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", token_type: "bearer" }), false);
    localStorage.removeItem("selectedConnectionId");
    localStorage.removeItem("dual-pane-mode");
    localStorage.removeItem("active-pane");
    localStorage.removeItem("companion_secret");

    setupSuccessfulApiMocks(api as unknown as ApiMock);
  });

  describe("default pane layout", () => {
    beforeEach(() => {
      localStorage.clear();
      sessionStorage.clear();
      resetCurrentUserSettingsStoreForTests();
      const settings = createMockCurrentUserSettings();
      vi.mocked(api.getCurrentUserSettings).mockResolvedValue({
        ...settings,
        browser: { ...settings.browser, pane_mode: "dual" },
      });
    });

    it("opens two panes on a fresh desktop workspace", async () => {
      const { router } = await renderBrowserAndFlush("/browse");
      await waitFor(() => expect(screen.getAllByTestId("file-list-container")).toHaveLength(2));
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1");
      expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-1");
      expect(new URLSearchParams(router.state.location.search).get("active")).toBeNull();
    });

    it("opens the selected local drive in both panes", async () => {
      vi.spyOn(companionHook, "useCompanion").mockReturnValue({
        status: "paired",
        drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }],
        loading: false,
        initiatePairing: vi.fn(),
        confirmPairing: vi.fn(),
        refresh: vi.fn(),
        refreshFresh: vi
          .fn()
          .mockResolvedValue({ ok: true, drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }], status: "paired" }),
      });
      const settings = createMockCurrentUserSettings();
      vi.mocked(api.getCurrentUserSettings).mockResolvedValue({
        ...settings,
        browser: { ...settings.browser, pane_mode: "dual", selected_connection_id: "local-drive:c" },
      });

      const { router } = await renderBrowserAndFlush("/browse");
      await waitFor(() => expect(router.state.location.pathname).toBe("/browse/local/c"));
      await waitFor(() => expect(screen.getAllByTestId("file-list-container")).toHaveLength(2));
      expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("local/c");
    });

    it("opens both panes when a local drive is selected from the welcome screen", async () => {
      vi.mocked(api.getConnections).mockResolvedValue([]);
      vi.spyOn(companionHook, "useCompanion").mockReturnValue({
        status: "paired",
        drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }],
        loading: false,
        initiatePairing: vi.fn(),
        confirmPairing: vi.fn(),
        refresh: vi.fn(),
        refreshFresh: vi
          .fn()
          .mockResolvedValue({ ok: true, drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }], status: "paired" }),
      });

      const { router } = await renderBrowserAndFlush("/browse");
      await screen.findByText(/adding your first SMB network share/i);
      await userEvent.setup().click(screen.getByRole("combobox", { name: /select connection/i }));
      await userEvent.setup().click(screen.getByText("Test drive"));
      await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("local/c"));
      await waitFor(() => expect(screen.getAllByTestId("file-list-container")).toHaveLength(2));
      expect(screen.queryByText("Welcome to Sambee!")).not.toBeInTheDocument();
    });

    it("does not show the welcome screen when a selected local drive fails to load", async () => {
      vi.mocked(api.getConnections).mockResolvedValue([]);
      vi.mocked(api.listDirectory).mockRejectedValue(new Error("Local drive unavailable"));
      await renderBrowserAndFlush("/browse/local/c");
      await screen.findByRole("alert");
      expect(screen.queryByText("Welcome to Sambee!")).not.toBeInTheDocument();
    });

    it("respects a saved single-pane preference", async () => {
      vi.mocked(api.getCurrentUserSettings).mockResolvedValue(createMockCurrentUserSettings());
      const { router } = await renderBrowserAndFlush("/browse");
      await waitFor(() => expect(router.state.location.pathname).toBe("/browse/smb/test-server-1"));
      expect(screen.getAllByTestId("file-list-container")).toHaveLength(1);
      expect(new URLSearchParams(router.state.location.search).has("p2")).toBe(false);
    });

    it("keeps a direct single-pane link single", async () => {
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents");
      await waitFor(() => expectDirectoryLoad("conn-1", "Documents"));
      expect(screen.getAllByTestId("file-list-container")).toHaveLength(1);
      expect(router.state.location.search).toBe("");
    });

    it("keeps the welcome screen single and opens two panes after the first connection is added", async () => {
      vi.mocked(api.getConnections).mockResolvedValue([]);
      const { router } = await renderBrowserAndFlush("/browse");
      await screen.findByText(/adding your first SMB network share/i);
      expect(screen.queryAllByTestId("file-list-container")).toHaveLength(0);
      expect(api.updateCurrentUserSettings).not.toHaveBeenCalledWith({ field: "browser.pane_mode", value: "single" }, expect.anything());

      await userEvent.setup().click(screen.getByRole("button", { name: "adding your first SMB network share" }));
      vi.mocked(api.getConnections).mockResolvedValue(mockConnections);
      await userEvent.setup().click(await screen.findByRole("button", { name: "Refresh Connections" }));
      await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-1"));
      await waitFor(() => expect(screen.getAllByTestId("file-list-container")).toHaveLength(2));
      await userEvent.setup().click(screen.getByRole("button", { name: "Close Settings" }));
      await waitFor(() => {
        expect(screen.queryByTestId("settings-dialog")).not.toBeInTheDocument();
        expect(screen.getAllByTestId("file-list-container")).toHaveLength(2);
      });
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1");
      expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-1");
      expect(new URLSearchParams(router.state.location.search).has("settings")).toBe(false);
    });

    it("keeps a fresh mobile workspace in single-pane mode", async () => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query.includes("max-width"),
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }))
      );
      const { router } = await renderBrowserAndFlush("/browse");
      await waitFor(() => expect(router.state.location.pathname).toBe("/browse/smb/test-server-1"));
      expect(screen.getAllByTestId("file-list-container")).toHaveLength(1);
      expect(new URLSearchParams(router.state.location.search).has("p2")).toBe(false);
      expect(api.updateCurrentUserSettings).not.toHaveBeenCalledWith({ field: "browser.pane_mode", value: "single" }, expect.anything());
    });
  });

  // --------------------------------------------------------------------------
  // Constants
  // --------------------------------------------------------------------------

  describe("URL query param constants", () => {
    it.each(["", "&mode=view", "&mode=edit"])("normalizes legacy text mode without changing other route state: %s", (mode) => {
      const route = parseBrowseRoute({
        targetType: "smb",
        targetId: "demo",
        searchParams: new URLSearchParams(`file=smb%2Fdemo%2Fnotes.txt&viewer=text${mode}&q=keep`),
      });
      expect(route.viewer).toMatchObject({ viewerId: "text", mode: "view" });
      const serialized = new URL(serializeBrowseRoute(route), "http://localhost");
      expect(serialized.searchParams.has("mode")).toBe(false);
      expect(serialized.searchParams.get("q")).toBe("keep");
    });

    it("round trips independent viewer targets, edit intent, settings, and unrelated query state", () => {
      const route: BrowseRouteState = {
        left: { kind: "smb", targetId: "test-server-1", path: "Documents" },
        right: { kind: "local", targetId: "drive %", path: "" },
        activePaneId: "right",
        viewer: {
          file: {
            kind: "smb",
            targetId: "other server",
            path: "archive.zip/notes/100% #.md",
            virtualLocation: { providerId: "zip", sourcePath: "archive.zip", virtualPath: "notes/100% #.md" },
          },
          paneId: "right",
          viewerId: "markdown",
          mode: "edit",
        },
        settings: "admin-users",
        extraSearch: "q=someone&page=2",
      };
      const url = new URL(serializeBrowseRoute(route), "http://localhost");
      expect(parseBrowseRoute({ targetType: "smb", targetId: "test-server-1", path: "Documents", searchParams: url.searchParams })).toEqual(
        route
      );
    });

    it.each([
      "file=smb%2Fdemo%2Ffile.txt&viewer=unknown",
      "file=smb%2Fdemo%2Ffile.txt&viewer=text&pane=2",
      "file=smb%2Fdemo%2Fimage.png&viewer=image&mode=edit",
      "file=smb%2Fdemo%2F%25broken&viewer=text&virtual=invalid",
    ])("ignores invalid workspace descriptors: %s", (search) => {
      expect(parseBrowseRoute({ searchParams: new URLSearchParams(search) }).viewer).toBeUndefined();
    });

    it("opens a base in Edit view", () => {
      const searchParams = new URLSearchParams("file=smb%2Fdemo%2FProjects.base&viewer=base&mode=edit");
      const route = parseBrowseRoute({ targetType: "smb", targetId: "demo", searchParams });
      expect(route.viewer).toMatchObject({ viewerId: "base", mode: "edit" });
      expect(new URL(serializeBrowseRoute(route), "http://localhost").searchParams.get("mode")).toBe("edit");
    });

    it("opens a base from an archive only as text", () => {
      const parse = (viewerId: ViewerId) => {
        const route: BrowseRouteState = {
          left: { kind: "smb", targetId: "demo", path: "" },
          right: null,
          activePaneId: "left",
          viewer: {
            file: {
              kind: "smb",
              targetId: "demo",
              path: "archive.zip/Projects.base",
              virtualLocation: { providerId: "zip", sourcePath: "archive.zip", virtualPath: "Projects.base" },
            },
            paneId: "left",
            viewerId,
            mode: "view",
          },
        };
        const url = new URL(serializeBrowseRoute(route), "http://localhost");
        return parseBrowseRoute({ targetType: "smb", targetId: "demo", path: "", searchParams: url.searchParams }).viewer?.viewerId;
      };
      expect(parse("text")).toBe("text");
      expect(parse("base")).toBeUndefined();
    });

    it("RIGHT_PANE_QUERY_KEY is 'p2'", () => {
      expect(RIGHT_PANE_QUERY_KEY).toBe("p2");
    });

    it("ACTIVE_PANE_QUERY_KEY is 'active'", () => {
      expect(ACTIVE_PANE_QUERY_KEY).toBe("active");
    });

    it("serializes independent virtual locations as slash-delimited pane paths", () => {
      const route = {
        left: {
          kind: "smb" as const,
          targetId: "test-server-1",
          path: "Archives",
          virtualLocation: { providerId: "zip", sourcePath: "Archives/left.zip", virtualPath: "docs" },
        },
        right: {
          kind: "smb" as const,
          targetId: "test-server-2",
          path: "Backups",
          virtualLocation: { providerId: "zip", sourcePath: "Backups/right.zip", virtualPath: "inside" },
        },
        activePaneId: "right" as const,
      };

      const url = serializeBrowseRoute(route);
      expect(url).toBe("/browse/smb/test-server-1/Archives/left.zip/docs?p2=smb%2Ftest-server-2%2FBackups%2Fright.zip%2Finside&active=2");

      const parsedUrl = new URL(url, "http://localhost");
      expect(
        parseBrowseRoute({
          targetType: "smb",
          targetId: "test-server-1",
          path: "Archives/left.zip/docs",
          searchParams: parsedUrl.searchParams,
        })
      ).toEqual({
        left: { kind: "smb", targetId: "test-server-1", path: "Archives/left.zip/docs" },
        right: { kind: "smb", targetId: "test-server-2", path: "Backups/right.zip/inside" },
        activePaneId: "right",
      });
    });
  });

  describe("settings dialog routing", () => {
    it("commits category navigation synchronously while retaining category history", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?settings=appearance");
      await screen.findByTestId("settings-dialog");
      const navigate = vi.spyOn(router, "navigate");
      await user.click(screen.getByRole("button", { name: "Account category" }));
      expect(navigate).toHaveBeenCalledWith(
        expect.objectContaining({ search: "?settings=account" }),
        expect.objectContaining({ flushSync: true })
      );
      expect(screen.getByTestId("settings-dialog")).toHaveAttribute("data-category", "account");
      await act(() => router.navigate(-1));
      expect(screen.getByTestId("settings-dialog")).toHaveAttribute("data-category", "appearance");
      await act(() => router.navigate(1));
      expect(screen.getByTestId("settings-dialog")).toHaveAttribute("data-category", "account");
    });

    it("uses observed mobile category history even when the main view was a direct link", async () => {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query.includes("max-width"),
          media: query,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }))
      );
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?settings=main");
      const drawer = await screen.findByRole("dialog");
      await user.click(within(drawer).getByText("Account", { exact: true }));
      expect(router.state.location.search).toContain("settings=account");
      await user.click(screen.getByRole("button", { name: "Go back" }));
      await waitFor(() => expect(router.state.location.search).toContain("settings=main"));
      await act(() => router.navigate(1));
      await waitFor(() => expect(router.state.location.search).toContain("settings=account"));
    });
    it("records settings Close and retraces category history with Back and Forward", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
      await user.click(await screen.findByRole("button", { name: /open settings/i }));
      const initialCategory = (await screen.findByTestId("settings-dialog")).getAttribute("data-category");
      await user.click(await screen.findByRole("button", { name: "Account category" }));
      await user.click(screen.getByRole("button", { name: "Connections category" }));
      expect(router.state.location.search).toContain("settings=connections");
      await act(() => router.navigate(-1));
      expect(screen.getByTestId("settings-dialog")).toHaveAttribute("data-category", "account");
      await user.click(screen.getByRole("button", { name: "Close Settings" }));
      await waitFor(() => expect(router.state.location.search).not.toContain("settings="));
      await act(() => router.navigate(-1));
      expect(await screen.findByTestId("settings-dialog")).toBeInTheDocument();
      expect(screen.getByTestId("settings-dialog")).toHaveAttribute("data-category", "account");
      await act(() => router.navigate(-1));
      expect(screen.getByTestId("settings-dialog")).toHaveAttribute("data-category", initialCategory);
      await act(() => router.navigate(2));
      await waitFor(() => expect(screen.queryByTestId("settings-dialog")).not.toBeInTheDocument());
    });

    it("dismisses a direct category link without leaving the workspace", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?settings=account");
      await user.click(await screen.findByRole("button", { name: "Close Settings" }));
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1");
      expect(router.state.location.search).not.toContain("settings=");
    });
    it("opens the requested settings category from the settings query parameter", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?settings=admin-authentication#flow=test-flow");

      const dialog = await screen.findByTestId("settings-dialog");

      expect(dialog).toHaveAttribute("data-category", "admin-authentication");
    });

    it("opens the File Search settings category from the settings query parameter", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?settings=admin-file-search");

      const dialog = await screen.findByTestId("settings-dialog");

      expect(dialog).toHaveAttribute("data-category", "admin-file-search");
    });
  });

  describe("viewer history", () => {
    beforeEach(() => {
      vi.mocked(api.removeFile).mockReset().mockResolvedValue(undefined);
      vi.mocked(api.listDirectory).mockResolvedValue({
        ...mockDirectoryListing,
        items: [
          ...mockDirectoryListing.items,
          {
            name: "readme.md",
            path: "readme.md",
            type: FileType.FILE,
            mime_type: "text/markdown",
            size: 20,
            is_readable: true,
            is_hidden: false,
          },
        ],
      });
      vi.mocked(api.getFileInfo).mockResolvedValue({ type: FileType.FILE, size: 20, mime_type: "text/markdown" } as never);
    });

    it("deletes only the confirmed file and replaces its history entry", async () => {
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
      vi.mocked(api.removeFile).mockResolvedValue(undefined);
      fireEvent.click(await screen.findByRole("button", { name: /file: readme\.md/i }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete viewed file" }));
      const dialog = await screen.findByRole("dialog", { name: "Delete file" });
      expect(within(dialog).getByText("readme.md")).toBeVisible();
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument());
      expect(api.removeFile).toHaveBeenCalledExactlyOnceWith("conn-1", "readme.md");
      expect(api.deleteItem).not.toHaveBeenCalled();
      expect(router.state.historyAction).toBe("REPLACE");
      await act(() => router.navigate(-1));
      expect(router.state.location.search).toBe("");
    });

    it("dismisses a confirmation on Back without deleting and reopens the viewer on Forward", async () => {
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
      fireEvent.click(await screen.findByRole("button", { name: /file: readme\.md/i }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete viewed file" }));
      const confirm = within(await screen.findByRole("dialog", { name: "Delete file" })).getByRole("button", { name: "Delete" });
      await act(async () => {
        const back = router.navigate(-1);
        fireEvent.click(confirm);
        await back;
      });
      expect(api.removeFile).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog", { name: "Delete file" })).not.toBeInTheDocument();
      await act(() => router.navigate(1));
      expect(await screen.findByTestId("markdown-viewer")).toBeVisible();
      expect(screen.queryByRole("dialog", { name: "Delete file" })).not.toBeInTheDocument();
    });

    it("submits a pending confirmation once and leaves a new viewer open when it finishes", async () => {
      let finish: (() => void) | undefined;
      vi.mocked(api.removeFile).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      fireEvent.click(await screen.findByRole("button", { name: "Delete viewed file" }));
      const confirm = within(await screen.findByRole("dialog", { name: "Delete file" })).getByRole("button", { name: "Delete" });
      act(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });
      expect(api.removeFile).toHaveBeenCalledTimes(1);
      expect(confirm).toBeDisabled();
      await act(() => router.navigate("?file=smb%2Ftest-server-1%2Fother.md&viewer=markdown"));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-path", "other.md"));
      await act(async () => finish?.());
      expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-path", "other.md");
    });

    it.each([404, 405])("does not fall back when an older Companion returns %s", async (status) => {
      vi.spyOn(companionHook, "useCompanion").mockReturnValue({
        status: "paired",
        drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }],
        loading: false,
        initiatePairing: vi.fn(),
        confirmPairing: vi.fn(),
        refresh: vi.fn(),
        refreshFresh: vi
          .fn()
          .mockResolvedValue({ ok: true, drives: [{ id: "c", name: "Test drive", drive_type: "fixed" }], status: "paired" }),
      });
      vi.mocked(api.removeFile).mockRejectedValueOnce({ response: { status, data: {} } });
      await renderBrowserAndFlush("/browse/local/c/Users?file=local%2Fc%2FUsers%2Freadme.md&viewer=markdown");
      fireEvent.click(await screen.findByRole("button", { name: "Delete viewed file" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Delete file" }));
      await act(async () => {
        fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
      });
      expect(await dialog.findByRole("alert")).toHaveTextContent("Update Sambee Companion to delete files from the viewer.");
      expect(api.removeFile).toHaveBeenCalledExactlyOnceWith("local-drive:c", "Users/readme.md");
      expect(api.deleteItem).not.toHaveBeenCalled();
    });

    it.each([
      ["smb_mutation_uncertain", 409, "Sambee could not confirm the deletion.", false],
      ["file_timeout", 504, "Sambee could not confirm the deletion.", false],
      ["smb_recovery_busy", 409, "The SMB connection is recovering.", true],
      ["not_a_file", 409, "This path is a folder, not a file.", true],
      ["item_not_found", 404, "Sambee could not find this file.", true],
      ["file_access_denied", 403, "You do not have permission to delete this file.", true],
      [undefined, 404, "Sambee could not delete the file.", true],
    ])("displays the error for %s and controls retries", async (code, status, message, retryable) => {
      vi.mocked(api.removeFile).mockRejectedValue({ response: { status, data: { detail: { code } } } });
      await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      fireEvent.click(await screen.findByRole("button", { name: "Delete viewed file" }));
      const dialog = within(await screen.findByRole("dialog", { name: "Delete file" }));
      const confirm = dialog.getByRole("button", { name: "Delete" });
      await act(async () => {
        fireEvent.click(confirm);
      });
      expect(await dialog.findByRole("alert")).toHaveTextContent(message);
      if (retryable) expect(confirm).toBeEnabled();
      else expect(confirm).toBeDisabled();
      await act(async () => {
        fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      });
      expect(Boolean(screen.queryByRole("button", { name: "Delete viewed file" }))).toBe(retryable);
    });
    it("restores a file viewer without the secure-context UUID method", async () => {
      const getRandomValues = crypto.getRandomValues.bind(crypto);
      vi.stubGlobal("crypto", { getRandomValues });

      await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");

      expect(await screen.findByTestId("markdown-viewer")).toHaveAttribute("data-path", "readme.md");
    });

    it("pushes a viewer location and restores it with Back and Forward", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
      await user.click(await screen.findByRole("button", { name: /file: readme\.md/i }));
      expect(await screen.findByTestId("markdown-viewer")).toBeInTheDocument();
      expect(new URLSearchParams(router.state.location.search).get("viewer")).toBe("markdown");
      await act(() => router.navigate(-1));
      await waitFor(() => expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument());
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1");
      await act(() => router.navigate(1));
      expect(await screen.findByTestId("markdown-viewer")).toBeInTheDocument();
    });

    it.each([false, true])("records viewer Close and restores the file with Back (direct link: %s)", async (direct) => {
      const user = userEvent.setup();
      const directory = "/browse/smb/test-server-1/Documents";
      const viewer = `${directory}?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown&keep=1#anchor`;
      const { router } = await renderBrowserAndFlush(direct ? viewer : `${directory}?keep=1#anchor`);
      if (!direct) await user.click(await screen.findByRole("button", { name: /file: readme\.md/i }));
      await user.click(await screen.findByRole("button", { name: "Close Viewer" }));
      await waitFor(() => expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument());
      expect(router.state.location.pathname).toBe(directory);
      expect(router.state.location.search).toBe("?keep=1");
      expect(router.state.location.hash).toBe("#anchor");

      await act(() => router.navigate(-1));
      expect(await screen.findByTestId("markdown-viewer")).toBeInTheDocument();
      if (!direct) {
        await act(() => router.navigate(-1));
        await waitFor(() => expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument());
        expect(router.state.location.pathname).toBe(directory);
        await act(() => router.navigate(1));
        expect(await screen.findByTestId("markdown-viewer")).toBeInTheDocument();
      }
      await act(() => router.navigate(1));
      await waitFor(() => expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument());
    });

    it("records edit exit without overwriting the prior editor entry", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      await user.click(await screen.findByRole("button", { name: "Enter editor" }));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "edit"));
      await user.click(screen.getByRole("button", { name: "Leave editor" }));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "view"));
      await act(() => router.navigate(-1));
      expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "edit");
      await act(() => router.navigate(-1));
      expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "view");
      await act(() => router.navigate(2));
      expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "view");
    });

    it("records settings Close while preserving its underlying viewer", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(
        "/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown&settings=account&keep=1#anchor"
      );
      await screen.findByTestId("markdown-viewer");
      await user.click(await screen.findByRole("button", { name: "Close Settings" }));
      await waitFor(() => expect(screen.queryByTestId("settings-dialog")).not.toBeInTheDocument());
      expect(screen.getByTestId("markdown-viewer")).toBeInTheDocument();
      expect(router.state.location.search).toContain("keep=1");
      expect(router.state.location.hash).toBe("#anchor");
      await act(() => router.navigate(-1));
      expect(await screen.findByTestId("settings-dialog")).toHaveAttribute("data-category", "account");
      await act(() => router.navigate(1));
      await waitFor(() => expect(screen.queryByTestId("settings-dialog")).not.toBeInTheDocument());
      expect(screen.getByTestId("markdown-viewer")).toBeInTheDocument();
    });

    it("opens a fresh viewer URL without a file-row click", async () => {
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      expect(await screen.findByTestId("markdown-viewer")).toBeInTheDocument();
      expect(router.state.location.search).toContain("viewer=markdown");
      expect(api.getFileInfo).toHaveBeenCalled();
    });

    it("keeps the same viewer mounted through delayed file navigation and Back", async () => {
      const first = "/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown";
      const second = "/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Fother.md&viewer=markdown";
      const { router } = await renderBrowserAndFlush(first);
      const outgoing = await screen.findByTestId("markdown-viewer");
      let finishMetadata!: (metadata: never) => void;
      vi.mocked(api.getFileInfo).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishMetadata = resolve;
          })
      );
      await act(() => router.navigate(second));
      expect(screen.getByTestId("markdown-viewer")).toBe(outgoing);
      expect(outgoing).toHaveAttribute("data-path", "readme.md");
      expect(outgoing).toHaveAttribute("data-pending", "true");
      expect(screen.queryByRole("dialog", { name: /^loading$/i })).not.toBeInTheDocument();
      await act(async () => finishMetadata({ type: FileType.FILE, size: 20, mime_type: "text/markdown" } as never));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-path", "other.md"));
      const incoming = screen.getByTestId("markdown-viewer");
      vi.mocked(api.getFileInfo).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishMetadata = resolve;
          })
      );
      await act(() => router.navigate(-1));
      expect(screen.getByTestId("markdown-viewer")).toBe(incoming);
      expect(incoming).toHaveAttribute("data-path", "other.md");
      await act(async () => finishMetadata({ type: FileType.FILE, size: 20, mime_type: "text/markdown" } as never));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-path", "readme.md"));
    });

    it("preserves the outgoing viewer after failed replacement and retries the failed identity", async () => {
      const user = userEvent.setup();
      const directory = "/browse/smb/test-server-1?p2=smb%2Ftest-server-1%2FDocuments";
      const { router } = await renderBrowserAndFlush(`${directory}&file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown`);
      const outgoing = await screen.findByTestId("markdown-viewer");
      vi.mocked(api.getFileInfo).mockRejectedValueOnce({
        response: { status: 403, data: { detail: { code: "file_access_denied", message: "private server detail" } } },
      });
      await act(() => router.navigate(`${directory}&file=smb%2Ftest-server-1%2Fother.md&viewer=markdown`));
      await screen.findByRole("button", { name: /^retry$/i });
      expect(screen.getByTestId("markdown-viewer")).toBe(outgoing);
      expect(outgoing).toHaveAttribute("data-path", "readme.md");
      expect(screen.queryByText(/private server detail/)).not.toBeInTheDocument();
      expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-1/Documents");
      await user.click(screen.getByRole("button", { name: /^retry$/i }));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-path", "other.md"));
      expect(api.getFileInfo).toHaveBeenLastCalledWith("conn-1", "other.md", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    });

    it("cancels a pending file change on Escape and ignores its late metadata", async () => {
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      await screen.findByTestId("markdown-viewer");
      let finishMetadata!: (metadata: never) => void;
      vi.mocked(api.getFileInfo).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishMetadata = resolve;
          })
      );
      await act(() => router.navigate("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Fother.md&viewer=markdown"));
      const user = userEvent.setup();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(router.state.location.search).not.toContain("viewer="));
      await act(async () => finishMetadata({ type: FileType.FILE, size: 20, mime_type: "text/markdown" } as never));
      expect(screen.queryByTestId("markdown-viewer")).not.toBeInTheDocument();
    });

    it("offers retry for an unavailable file and closes a direct link safely", async () => {
      const user = userEvent.setup();
      vi.mocked(api.getFileInfo).mockRejectedValueOnce(new Error("File unavailable"));
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      await waitFor(() => expect(screen.getByText("The file could not be opened. Check the connection and retry.")).toBeInTheDocument());
      await user.click(screen.getByRole("button", { name: /retry/i }));
      expect(await screen.findByTestId("markdown-viewer")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Close Viewer" }));
      await waitFor(() => expect(router.state.location.search).not.toContain("viewer="));
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1");
    });

    it.each([1, 2])("reuses resolved viewer metadata after %s failed attempts", async (failures) => {
      const user = userEvent.setup();
      for (let attempt = 0; attempt < failures; attempt += 1) {
        vi.mocked(api.getFileInfo).mockRejectedValueOnce(new Error("File unavailable"));
      }
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2Freadme.md&viewer=markdown");
      for (let attempt = 0; attempt < failures; attempt += 1) {
        await screen.findByText("The file could not be opened. Check the connection and retry.");
        await user.click(screen.getByRole("button", { name: /retry/i }));
      }
      await screen.findByTestId("markdown-viewer");
      expect(api.getFileInfo).toHaveBeenCalledTimes(failures + 1);
      await user.click(screen.getByRole("button", { name: "Enter editor" }));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "edit"));
      await user.click(screen.getByRole("button", { name: "Leave editor" }));
      await waitFor(() => expect(screen.getByTestId("markdown-viewer")).toHaveAttribute("data-mode", "view"));
      await act(() => router.navigate(`${router.state.location.pathname}${router.state.location.search}&settings=account`));
      expect(await screen.findByTestId("settings-dialog")).toHaveAttribute("data-category", "account");
      await act(() => router.navigate(-1));
      await act(() => router.navigate(1));
      expect(api.getFileInfo).toHaveBeenCalledTimes(failures + 1);
    });

    it("normalizes an invalid workspace descriptor while preserving unrelated query and hash", async () => {
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?file=bad&viewer=unknown&settings=unknown&keep=1#anchor");
      await waitFor(() => expect(router.state.location.search).toBe("?keep=1"));
      expect(router.state.location.hash).toBe("#anchor");
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1");
    });
  });

  // --------------------------------------------------------------------------
  // Single-pane backward compatibility
  // --------------------------------------------------------------------------

  describe("location commands", () => {
    it.each(["left", "right"] as const)("copies both panes with %s active", async (activePaneId) => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const user = userEvent.setup();
      const left = { kind: "smb" as const, targetId: "test-server-1", path: "Reports # ready" };
      const right = { kind: "local" as const, targetId: "c", path: "100% # ready" };
      const initialUrl = serializeBrowseRoute({ left, right, activePaneId, extraSearch: "keep=1" });
      const { router } = await renderBrowserAndFlush(initialUrl);
      await waitFor(() => {
        expectDirectoryLoad("conn-1", left.path);
        expectDirectoryLoad("local-drive:c", right.path);
      });

      await user.keyboard("{Control>}{Alt>}t{/Alt}{/Control}");

      expectWorkspaceLaunch(open, { left, right, activePaneId });
      expect(router.state.location.pathname + router.state.location.search).toBe(initialUrl);
    });

    it.each(["left", "right"] as const)("copies the workspace from command search with %s active", async (activePaneId) => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const user = userEvent.setup();
      await renderBrowserAndFlush(
        `/browse/smb/test-server-1/Documents?p2=smb/test-server-2/Pictures&active=${activePaneId === "right" ? "2" : "1"}`
      );
      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Documents");
        expectDirectoryLoad("conn-2", "Pictures");
      });
      await user.keyboard("{Control>}p{/Control}");
      await user.click(await screen.findByText("Open Workspace in New Browser Tab"));
      expectWorkspaceLaunch(open, {
        left: { kind: "smb", targetId: "test-server-1", path: "Documents" },
        right: { kind: "smb", targetId: "test-server-2", path: "Pictures" },
        activePaneId,
      });
    });

    it("does not repeat new tabs or handle location shortcuts in an input", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      await renderBrowserAndFlush("/browse/smb/test-server-1/Documents");
      await waitFor(() => expectDirectoryLoad("conn-1", "Documents"));
      fireEvent.keyDown(document, { key: "t", ctrlKey: true, altKey: true, repeat: true });
      expect(open).not.toHaveBeenCalled();

      const user = userEvent.setup();
      await user.keyboard("{Control>}k{/Control}");
      await user.keyboard("{Control>}{Alt>}t{/Alt}{/Control}");
      expect(open).not.toHaveBeenCalled();
    });

    it.each([
      ["left", "ArrowLeft"],
      ["left", "ArrowRight"],
      ["right", "ArrowLeft"],
      ["right", "ArrowRight"],
    ] as const)("matches locations with %s active and %s, preserving focus and history", async (activePaneId, key) => {
      const user = userEvent.setup();
      const left = { kind: "smb" as const, targetId: "test-server-1", path: "Documents" };
      const right = { kind: "smb" as const, targetId: "test-server-2", path: "Pictures" };
      const initialUrl = serializeBrowseRoute({ left, right, activePaneId, extraSearch: "keep=1" });
      const { router } = await renderBrowserAndFlush(initialUrl);
      await waitFor(() => {
        expectDirectoryLoad("conn-1", left.path);
        expectDirectoryLoad("conn-2", right.path);
      });
      const lists = screen.getAllByTestId("file-list-container");
      const activeList = lists[activePaneId === "left" ? 0 : 1]!;
      act(() => activeList.focus());
      const source = key === "ArrowLeft" ? right : left;

      await user.keyboard(`{Control>}{${key}}{/Control}`);

      await waitFor(() =>
        expect(router.state.location.pathname + router.state.location.search).toBe(
          serializeBrowseRoute({ left: source, right: source, activePaneId, extraSearch: "keep=1" })
        )
      );
      await waitFor(() => expect(screen.getAllByTestId("file-list-container")[activePaneId === "left" ? 0 : 1]).toHaveFocus());
      const matchedKey = router.state.location.key;
      await user.keyboard(`{Control>}{${key}}{/Control}`);
      expect(router.state.location.key).toBe(matchedKey);

      await act(() => router.navigate(-1));
      await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe(initialUrl));
    });

    it("matches a local-drive root even when the file lists are empty", async () => {
      vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path = "") => ({ path, items: [], total: 0 }));
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=local/c&active=2");
      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Documents");
        expectDirectoryLoad("local-drive:c", "");
      });
      await user.keyboard("{Control>}{ArrowLeft}{/Control}");
      await waitFor(() => expect(router.state.location.pathname).toBe("/browse/local/c"));
      expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("local/c");
      expect(new URLSearchParams(router.state.location.search).get("active")).toBe("2");
    });

    it("does not match locations in single-pane mode or while an input has focus", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents");
      await waitFor(() => expectDirectoryLoad("conn-1", "Documents"));
      const initialKey = router.state.location.key;
      await user.keyboard("{Control>}{ArrowLeft}{/Control}");
      expect(router.state.location.key).toBe(initialKey);

      await act(() => router.navigate("/browse/smb/test-server-1/Documents?p2=smb/test-server-2/Pictures"));
      await waitFor(() => expectDirectoryLoad("conn-2", "Pictures"));
      const dualKey = router.state.location.key;
      await user.keyboard("{Control>}k{/Control}");
      await user.keyboard("{Control>}{ArrowRight}{/Control}");
      expect(router.state.location.key).toBe(dualKey);
    });

    it("does not add history when matching locations with a noncanonical query order", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?active=2&p2=smb/test-server-1/Documents");
      await waitFor(() => expectDirectoryLoad("conn-1", "Documents"));
      const initialKey = router.state.location.key;
      await user.keyboard("{Control>}{ArrowLeft}{/Control}{Control>}{ArrowRight}{/Control}");
      expect(router.state.location.key).toBe(initialKey);
    });

    it("keeps archive subdirectories when opening a tab and matching the other pane", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      vi.mocked(api.listArchiveDirectory).mockImplementation(async (_connectionId, archivePath, virtualPath = "") => ({
        archive: { path: archivePath, size: 1 },
        path: virtualPath,
        items:
          virtualPath === "" ? [{ name: "nested", path: "nested", type: FileType.DIRECTORY, state: "readable", is_hidden: false }] : [],
        total: virtualPath === "" ? 1 : 0,
        page_size: 100,
      }));
      vi.mocked(api.getFileInfo).mockImplementation(
        async (_connectionId, path) => ({ type: path === "Archives/backup.zip" ? FileType.FILE : FileType.DIRECTORY }) as never
      );
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(
        "/browse/smb/test-server-1/Documents?p2=smb/test-server-2/Archives/backup.zip/nested&active=2"
      );
      await waitFor(() => {
        expect(api.listArchiveDirectory).toHaveBeenCalledWith("conn-2", "Archives/backup.zip", "nested", {
          pageSize: 100,
          signal: expect.any(AbortSignal),
        });
      });
      await user.keyboard("{Control>}{Alt>}t{/Alt}{/Control}");
      expectWorkspaceLaunch(open, {
        left: { kind: "smb", targetId: "test-server-1", path: "Documents" },
        right: {
          kind: "smb",
          targetId: "test-server-2",
          path: "Archives/backup.zip/nested",
          virtualLocation: { providerId: "zip", sourcePath: "Archives/backup.zip", virtualPath: "nested" },
        },
        activePaneId: "right",
      });
      await user.keyboard("{Control>}{ArrowLeft}{/Control}");
      await waitFor(() => expect(router.state.location.pathname).toBe("/browse/smb/test-server-2/Archives/backup.zip/nested"));
      expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-2/Archives/backup.zip/nested");
      await waitFor(() =>
        expect(
          vi.mocked(api.listArchiveDirectory).mock.calls.filter(([, , path, options]) => path === "nested" && options?.signal)
        ).toHaveLength(2)
      );
    });

    it("blocks commands while a pane location is loading", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      let finishLoading!: (value: typeof mockDirectoryListing) => void;
      const pendingListing = new Promise<typeof mockDirectoryListing>((resolve) => {
        finishLoading = resolve;
      });
      vi.mocked(api.listDirectory).mockImplementation(async (connectionId) =>
        connectionId === "conn-2" ? pendingListing : mockDirectoryListing
      );
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=smb/test-server-2/Pictures&active=2");
      await waitFor(() => expectDirectoryLoad("conn-2", "Pictures"));
      const initialKey = router.state.location.key;
      await user.keyboard("{Control>}{Alt>}t{/Alt}{/Control}{Control>}{ArrowLeft}{/Control}");
      expect(open).not.toHaveBeenCalled();
      expect(router.state.location.key).toBe(initialKey);
      await act(async () => finishLoading(mockDirectoryListing));
      await user.keyboard("{Control>}{Alt>}t{/Alt}{/Control}");
      expectWorkspaceLaunch(open, {
        left: { kind: "smb", targetId: "test-server-1", path: "Documents" },
        right: { kind: "smb", targetId: "test-server-2", path: "Pictures" },
        activePaneId: "right",
      });
    });
  });

  describe("single-pane typed routes", () => {
    it("opens the current location in a new tab without changing the route", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?keep=1");
      await waitFor(() => expectDirectoryLoad("conn-1", "Documents"));

      await user.keyboard("{Control>}{Alt>}t{/Alt}{/Control}");

      expectWorkspaceLaunch(open, {
        left: { kind: "smb", targetId: "test-server-1", path: "Documents" },
        right: null,
        activePaneId: "left",
      });
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-1/Documents");
      expect(router.state.location.search).toBe("?keep=1");
      open.mockRestore();
    });

    it("loads single-pane mode from a clean URL without query params", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1");

      // Should load and display files in single pane
      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      await waitFor(() => {
        expectDirectoryLoad("conn-1", "");
      });

      // Files should render
      await waitFor(() => {
        const docs = screen.getAllByText("Documents");
        expect(docs.length).toBeGreaterThan(0);
      });
    });

    it("loads single-pane mode with a subpath", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1/Documents");

      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Documents");
      });
    });

    it("serializes archive navigation and restores a virtual archive deep link", async () => {
      vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path = "") => ({
        path,
        items:
          path === "Archives"
            ? [
                {
                  name: "backup.zip",
                  path: "Archives/backup.zip",
                  type: FileType.FILE,
                  is_readable: true,
                  is_hidden: false,
                },
              ]
            : [],
        total: path === "Archives" ? 1 : 0,
      }));
      vi.mocked(api.listArchiveDirectory).mockImplementation(async (_connectionId, archivePath, virtualPath = "") => ({
        archive: { path: archivePath, size: 1 },
        path: virtualPath,
        items:
          virtualPath === ""
            ? [{ name: "nested", path: "nested", type: FileType.DIRECTORY, state: "readable", is_hidden: false }]
            : [{ name: "member.txt", path: "nested/member.txt", type: FileType.FILE, state: "readable", is_hidden: false }],
        total: 1,
        page_size: 100,
      }));
      vi.mocked(api.getFileInfo).mockImplementation(
        async (_connectionId, path) =>
          ({
            type: path === "Archives/backup.zip" ? FileType.FILE : FileType.DIRECTORY,
          }) as never
      );

      const user = userEvent.setup();
      await renderBrowserAndFlush("/browse/smb/test-server-1/Archives");

      await user.click(await screen.findByRole("button", { name: /file: backup\.zip/i }));
      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1/Archives/backup.zip");
      });

      await user.click(await screen.findByRole("button", { name: /folder: nested/i }));
      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1/Archives/backup.zip/nested");
      });

      await user.keyboard("{Backspace}");
      await user.keyboard("{Backspace}");
      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1/Archives");
      });
    });

    it("hydrates an archive deep link through its virtual provider", async () => {
      vi.mocked(api.listArchiveDirectory).mockImplementation(async (_connectionId, archivePath, virtualPath = "") => ({
        archive: { path: archivePath, size: 1 },
        path: virtualPath,
        items:
          virtualPath === ""
            ? [{ name: "nested", path: "nested", type: FileType.DIRECTORY, state: "readable", is_hidden: false }]
            : [{ name: "member.txt", path: "nested/member.txt", type: FileType.FILE, state: "readable", is_hidden: false }],
        total: 1,
        page_size: 100,
      }));
      vi.mocked(api.getFileInfo).mockImplementation(
        async (_connectionId, path) =>
          ({
            type: path === "Archives/backup.zip" ? FileType.FILE : FileType.DIRECTORY,
          }) as never
      );

      await renderBrowserAndFlush("/browse/smb/test-server-1/Archives/backup.zip/nested");
      await waitFor(() => {
        expect(api.listArchiveDirectory).toHaveBeenCalledWith("conn-1", "Archives/backup.zip", "nested", {
          pageSize: 100,
          signal: expect.any(AbortSignal),
        });
      });
      expect((await screen.findAllByText("member.txt")).length).toBeGreaterThan(0);
    });

    it("keeps physical directory semantics for a directory named with an archive extension", async () => {
      vi.mocked(api.getFileInfo).mockResolvedValue({ type: FileType.DIRECTORY } as never);

      await renderBrowserAndFlush("/browse/smb/test-server-1/folder.zip/child");

      await waitFor(() => {
        expectDirectoryLoad("conn-1", "folder.zip/child");
      });
      expect(api.listArchiveDirectory).not.toHaveBeenCalled();
    });

    it("replaces a missing archive route with its deepest existing physical ancestor", async () => {
      vi.mocked(api.getFileInfo).mockImplementation(async (_connectionId, path) => {
        if (path === "Existing/missing.zip") {
          throw { isAxiosError: true, response: { status: 404 } };
        }
        return { type: FileType.DIRECTORY } as never;
      });

      await renderBrowserAndFlush("/browse/smb/test-server-1/Existing/missing.zip");

      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1/Existing");
        expectDirectoryLoad("conn-1", "Existing");
      });
    });

    it("replaces an invalid archive route with the physical parent directory", async () => {
      vi.mocked(api.getFileInfo).mockImplementation(
        async (_connectionId, path) =>
          ({
            type: path === "Archives/broken.zip" ? FileType.FILE : FileType.DIRECTORY,
          }) as never
      );
      vi.mocked(api.listArchiveDirectory).mockRejectedValue({ isAxiosError: true, response: { status: 422 } });

      await renderBrowserAndFlush("/browse/smb/test-server-1/Archives/broken.zip/nested");

      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1/Archives");
        expectDirectoryLoad("conn-1", "Archives");
      });
    });
  });

  // --------------------------------------------------------------------------
  // Dual-pane restoration from URL
  // --------------------------------------------------------------------------

  describe("dual-pane restoration from URL", () => {
    it("activates dual-pane mode when ?p2= is present", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/test-server-2");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      // Both panes should request directory listings
      await waitFor(() => {
        expectDirectoryLoad("conn-1", "");
      });

      await waitFor(() => {
        expectDirectoryLoad("conn-2", "");
      });
    });

    it("restores right pane path from ?p2=type/id/path/segments", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=smb/test-server-2/Pictures");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      // Left pane should load Documents
      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Documents");
      });

      // Right pane should load Pictures
      await waitFor(() => {
        expectDirectoryLoad("conn-2", "Pictures");
      });
    });

    it("restores both panes to the same connection", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=smb/test-server-1/Pictures");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      // Both calls should use conn-1 with different paths
      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Documents");
      });

      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Pictures");
      });
    });

    it("persists dual-pane mode through the current-user settings store when restored from URL", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/test-server-2");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      await waitFor(() => {
        expect(api.updateCurrentUserSettings).toHaveBeenCalledWith(
          { field: "browser.pane_mode", value: "dual" },
          { signal: expect.any(AbortSignal) }
        );
      });
    });
  });

  // --------------------------------------------------------------------------
  // Active pane restoration
  // --------------------------------------------------------------------------

  describe("active pane restoration from URL", () => {
    it("defaults to left pane when ?active is absent", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/test-server-2");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1?p2=smb/test-server-2");
      });
    });

    it("restores right pane as active when ?active=2", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/test-server-2&active=2");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      await waitFor(() => {
        expect(screen.getByTestId("router-location")).toHaveTextContent("/browse/smb/test-server-1?p2=smb/test-server-2&active=2");
      });
    });
  });

  // --------------------------------------------------------------------------
  // Edge cases
  // --------------------------------------------------------------------------

  describe("edge cases", () => {
    it("ignores malformed encoded right-pane paths without breaking the left pane", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb%2Ftest-server-2%2Fbad%25name&active=2");

      await waitFor(() => expectDirectoryLoad("conn-1", ""));
      expect(vi.mocked(api.listDirectory).mock.calls.some(([connectionId]) => connectionId === "conn-2")).toBe(false);
    });

    it("preserves valid encoded percent signs in right-pane paths", () => {
      const route = serializeBrowseRoute({
        left: { kind: "smb", targetId: "test-server-1", path: "" },
        right: { kind: "smb", targetId: "test-server-2", path: "100% ready" },
        activePaneId: "right",
      });
      const url = new URL(route, "http://localhost");
      expect(parseBrowseRoute({ targetType: "smb", targetId: "test-server-1", searchParams: url.searchParams }).right?.path).toBe(
        "100% ready"
      );
    });

    it("ignores invalid SMB p2 targets gracefully", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb/nonexistent-server/photos");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      // Left pane should still load normally
      await waitFor(() => {
        expectDirectoryLoad("conn-1", "");
      });

      // Right pane should NOT have loaded (invalid connection slug)
      // Only conn-1 calls should exist
      const listDirCalls = vi.mocked(api.listDirectory).mock.calls;
      const conn2Calls = listDirCalls.filter((call) => call[0] === "conn-2");
      expect(conn2Calls).toHaveLength(0);
    });

    it("handles p2 with no path (root of connection)", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=smb/test-server-2");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      // Right pane should load root
      await waitFor(() => {
        expectDirectoryLoad("conn-2", "");
      });
    });

    it("loads local drives from typed left-pane URLs", async () => {
      await renderBrowserAndFlush("/browse/local/c/Users");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      await waitFor(() => {
        expectDirectoryLoad("local-drive:c", "Users");
      });
    });

    it("restores a local drive in the right pane from p2", async () => {
      await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=local/c/Users");

      await waitFor(() => {
        expect(api.getConnections).toHaveBeenCalled();
      });

      await waitFor(() => {
        expectDirectoryLoad("conn-1", "Documents");
      });

      await waitFor(() => {
        expectDirectoryLoad("local-drive:c", "Users");
      });
    });

    it("opens local-drive recovery rather than retrying a rejected left-pane signature", async () => {
      vi.mocked(api.listDirectory).mockRejectedValue({
        response: { status: 403, data: { code: "companion_auth_signature_mismatch", detail: "Invalid authentication" } },
      });

      await renderBrowserAndFlush("/browse/local/c/Users");

      await waitFor(() => expect(screen.getByText(/Sambee Companion rejected this browser's pairing/i)).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reload Sambee" })).toBeInTheDocument();
      await userEvent.setup().click(screen.getByRole("button", { name: "Local Drives" }));
      expect(await screen.findByTestId("settings-dialog")).toHaveAttribute("data-category", "local-drives");
    });

    it("identifies the failing pane when a local drive rejects a signature in dual-pane mode", async () => {
      vi.mocked(api.listDirectory).mockImplementation(async (connectionId) => {
        if (connectionId === "local-drive:c") {
          throw { response: { status: 403, data: { code: "companion_auth_signature_mismatch", detail: "Invalid authentication" } } };
        }
        return mockDirectoryListing;
      });

      await renderBrowserAndFlush("/browse/smb/test-server-1?p2=local/c/Users");

      const alert = (await screen.findByText(/Sambee Companion rejected this browser's pairing/i)).closest("[role='alert']");
      expect(alert?.closest("[data-pane-id]")).toHaveAttribute("data-pane-id", "right");
      expect(alert).not.toHaveTextContent("Right pane:");
      expect(alert).toHaveTextContent(/Sambee Companion rejected this browser's pairing/i);
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    });

    it("recognizes the old browser signing protocol without presenting Retry", async () => {
      vi.mocked(api.listDirectory).mockRejectedValue({
        response: {
          status: 403,
          data: { code: "companion_browser_update_required", detail: "Sambee browser is out of date. Reload the page." },
        },
      });

      await renderBrowserAndFlush("/browse/local/c/Users");

      await waitFor(() => expect(screen.getByText(/Sambee Companion rejected this browser's pairing/i)).toBeInTheDocument());
      expect(screen.getByRole("button", { name: "Reload Sambee" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    });

    it("opens pairing settings when Companion has removed this origin's pairing", async () => {
      localStorage.setItem("companion_secret", "old-secret");
      vi.mocked(api.listDirectory).mockRejectedValue({
        response: { status: 403, data: { code: "companion_pairing_not_found", detail: "Not paired with this origin" } },
      });

      await renderBrowserAndFlush("/browse/local/c/Users");

      await waitFor(() => expect(screen.getByText(/This browser is not paired with Sambee Companion/i)).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Reload Sambee" })).not.toBeInTheDocument();
      await userEvent.setup().click(screen.getByRole("button", { name: "Local Drives" }));
      expect(await screen.findByTestId("settings-dialog")).toHaveAttribute("data-category", "local-drives");
    });

    it("opens pairing settings when the browser secret is missing", async () => {
      vi.mocked(api.listDirectory).mockRejectedValue(new Error("Not paired with companion"));

      await renderBrowserAndFlush("/browse/local/c/Users");

      await waitFor(() => expect(screen.getByText(/This browser is not paired with Sambee Companion/i)).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Reload Sambee" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Local Drives" })).toBeInTheDocument();
    });

    it("keeps Retry for unrelated local-drive permission errors", async () => {
      localStorage.setItem("companion_secret", "valid-secret");
      vi.mocked(api.listDirectory).mockRejectedValue({ response: { status: 403, data: { detail: "Permission denied" } } });

      await renderBrowserAndFlush("/browse/local/c/Users");

      await waitFor(() => expect(screen.getByText("You do not have permission to open this folder.")).toBeInTheDocument());
      expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Local Drives" })).not.toBeInTheDocument();
    });

    it("keeps Retry for a temporary local-drive network failure", async () => {
      localStorage.setItem("companion_secret", "valid-secret");
      vi.mocked(api.listDirectory).mockRejectedValue(new Error("Network Error"));

      await renderBrowserAndFlush("/browse/local/c/Users");

      expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Local Drives" })).not.toBeInTheDocument();
    });
  });
});
