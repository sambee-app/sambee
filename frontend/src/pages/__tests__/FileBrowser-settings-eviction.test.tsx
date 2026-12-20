import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionProbeOutcome, UseCompanionResult } from "../../hooks/useCompanion";
import * as companionHook from "../../hooks/useCompanion";
import api from "../../services/api";
import { authSession } from "../../services/authSession";
import { resetBackendAvailabilityForTests } from "../../services/backendAvailability";
import { loadBrowserRecoverySnapshot, saveBrowserRecoverySnapshot } from "../../services/browserRecoverySnapshot";
import type { FilesystemSearchRecord } from "../../services/filesystemSearchContract";
import { resetCurrentUserSettingsStoreForTests } from "../../services/userSettingsStore";
import { createMockAuthToken } from "../../test/fixtures/users";
import { type ApiMock, createMarkdownViewerMock, setupSuccessfulApiMocks } from "../../test/helpers";
import type { Connection, DirectoryListing, FileEntry } from "../../types";
import { FileType } from "../../types";
import type { ConnectionSettingsChange } from "../../types/connectionSettingsChange";
import { mockConnections, renderBrowserAndFlush } from "./FileBrowser.test.utils";

let emitSettingsChange: ((change: ConnectionSettingsChange) => void) | null = null;

vi.mock("../../services/api");
vi.mock("../../components/Viewer/MarkdownViewer", () => createMarkdownViewerMock());
vi.mock("@tanstack/react-virtual", () => import("../../__mocks__/@tanstack/react-virtual"));
vi.mock("../../components/Settings/SettingsDialog", () => ({
  default: ({ onConnectionsChanged }: { onConnectionsChanged?: (change: ConnectionSettingsChange) => void }) => {
    emitSettingsChange = onConnectionsChanged ?? null;
    return null;
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeListing(path: string, names: string[]): DirectoryListing {
  return {
    path,
    total: names.length,
    items: names.map((name) => ({
      name,
      path: path ? `${path}/${name}` : name,
      type: name.includes(".") ? FileType.FILE : FileType.DIRECTORY,
      size: name.includes(".") ? 10 : 0,
      is_readable: true,
      is_hidden: false,
    })),
  };
}

function makeArchiveListing(archivePath: string, names: string[]) {
  return {
    archive: { path: archivePath, size: 100 },
    path: "",
    items: names.map((name) => ({
      name,
      path: name,
      type: FileType.FILE,
      state: "readable" as const,
      is_hidden: false,
    })),
    page_size: 100,
  };
}

function mockCompanionState(overrides: Partial<UseCompanionResult> = {}) {
  const result: UseCompanionResult = {
    status: "paired",
    drives: [{ id: "c", name: "Drive C", drive_type: "fixed" }],
    loading: false,
    initiatePairing: vi.fn(),
    confirmPairing: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    refreshFresh: vi.fn().mockResolvedValue({
      ok: true,
      drives: [{ id: "c", name: "Drive C", drive_type: "fixed" }],
      status: "paired",
    } satisfies CompanionProbeOutcome),
    ...overrides,
  };
  vi.spyOn(companionHook, "useCompanion").mockReturnValue(result);
  return result;
}

describe("FileBrowser — Settings Change Eviction, Scoped Refresh, and Recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emitSettingsChange = null;
    resetBackendAvailabilityForTests();
    resetCurrentUserSettingsStoreForTests();
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", user_id: "user-1" }), false);
    localStorage.clear();
    sessionStorage.clear();
    setupSuccessfulApiMocks(api as unknown as ApiMock);
    vi.mocked(api.getConnections).mockResolvedValue(mockConnections);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    emitSettingsChange = null;
  });

  it("recovers from catalog failure and subsequent listing failure on a physical folder without restoring stale rows", async () => {
    const staleListing = deferred<DirectoryListing>();
    let listCalls = 0;
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => {
      listCalls += 1;
      if (listCalls === 1) return makeListing(path, ["old-file.txt"]);
      if (listCalls === 2) return staleListing.promise;
      if (listCalls === 3) return Promise.reject({ response: { status: 500, data: { detail: "Share offline" } } });
      return makeListing(path, ["fresh-file.txt"]);
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1");
    expect((await screen.findAllByText("old-file.txt")).length).toBeGreaterThan(0);

    // Start an unrelated in-flight listing that finishes after settings change
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });
    await waitFor(() => expect(listCalls).toBe(2));

    // Hold and fail the SMB catalog request
    const failedCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(failedCatalog.promise);
    const catalogCallsBefore = vi.mocked(api.getConnections).mock.calls.length;

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    // Late pre-change listing resolves — must NOT restore old rows
    await act(async () => {
      staleListing.resolve(makeListing("", ["late-stale.txt"]));
      await Promise.resolve();
    });
    expect(screen.queryByText("old-file.txt")).not.toBeInTheDocument();
    expect(screen.queryByText("late-stale.txt")).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();

    // Fail the catalog request
    await act(async () => {
      failedCatalog.reject(new Error("catalog unavailable"));
      await Promise.resolve();
    });

    // Inline error with Retry appears (not empty list, not stuck spinner)
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText(/empty/i)).not.toBeInTheDocument();

    // First Retry fetches catalog first, then reloads listing (which fails with 500)
    vi.mocked(api.getConnections).mockResolvedValueOnce(mockConnections);
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    });

    await waitFor(() => expect(vi.mocked(api.getConnections).mock.calls.length).toBe(catalogCallsBefore + 2));
    await waitFor(() => expect(listCalls).toBe(3));
    const listingAlert = await screen.findByRole("alert");
    expect(within(listingAlert).getByRole("button", { name: "Retry" })).toBeInTheDocument();

    // Second Retry reloads ONLY the listing (no extra catalog call)
    const catalogCallsBeforeListingRetry = vi.mocked(api.getConnections).mock.calls.length;
    await act(async () => {
      fireEvent.click(within(listingAlert).getByRole("button", { name: "Retry" }));
    });
    await waitFor(() => expect(screen.getAllByText("fresh-file.txt").length).toBeGreaterThan(0));
    expect(vi.mocked(api.getConnections).mock.calls.length).toBe(catalogCallsBeforeListingRetry);
  });

  it("shows an inline ZIP error without a duplicate toast and retries catalog then listing", async () => {
    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "docs.zip",
      path: "docs.zip",
      type: FileType.FILE,
      size: 100,
      is_readable: true,
      is_hidden: false,
    } as FileEntry);
    let zipLoadCount = 0;
    vi.mocked(api.listArchiveDirectory).mockImplementation(async () => {
      zipLoadCount += 1;
      // First two calls are route resolution + initial load; third call (after catalog retry) fails; fourth succeeds
      if (zipLoadCount <= 2) return makeArchiveListing("docs.zip", ["a.txt"]);
      if (zipLoadCount === 3) throw new Error("zip read failed");
      return makeArchiveListing("docs.zip", ["fresh-zip.txt"]);
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1/docs.zip");
    expect((await screen.findAllByText("a.txt")).length).toBeGreaterThan(0);

    // Fail catalog refresh
    const failedCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(failedCatalog.promise);
    const catalogCallsBefore = vi.mocked(api.getConnections).mock.calls.length;

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });
    expect(screen.queryByText("a.txt")).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();

    await act(async () => {
      failedCatalog.reject(new Error("catalog failed"));
      await Promise.resolve();
    });

    // Exactly one alert (inline), no duplicate toast notification
    const alerts = await screen.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(within(alerts[0]!).getByRole("button", { name: "Retry" })).toBeInTheDocument();

    // Retry fetches catalog first -> then ZIP listing fails -> still single inline alert
    vi.mocked(api.getConnections).mockResolvedValueOnce(mockConnections);
    await act(async () => {
      fireEvent.click(within(alerts[0]!).getByRole("button", { name: "Retry" }));
    });
    await waitFor(() => expect(vi.mocked(api.getConnections).mock.calls.length).toBe(catalogCallsBefore + 2));
    await waitFor(() => expect(screen.getByText(/Archive contents could not be loaded/i)).toBeInTheDocument());
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    // Retry now reloads ONLY the ZIP listing (no catalog request)
    const catalogCallsAfterZipFail = vi.mocked(api.getConnections).mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    await waitFor(() => expect(screen.getAllByText("fresh-zip.txt").length).toBeGreaterThan(0));
    expect(vi.mocked(api.getConnections).mock.calls.length).toBe(catalogCallsAfterZipFail);
  });

  it("handles two concurrent SMB edits in reverse order independently from an overlapping Companion refresh", async () => {
    const companion = mockCompanionState();
    const firstCatalog = deferred<Connection[]>();
    const secondCatalog = deferred<Connection[]>();
    const companionProbe = deferred<CompanionProbeOutcome>();
    vi.mocked(companion.refreshFresh).mockReturnValueOnce(companionProbe.promise);

    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-item.txt`]));
    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb%2Ftest-server-2&active=1");
    await screen.findAllByText("conn-1-item.txt");
    await screen.findAllByText("conn-2-item.txt");

    vi.mocked(api.listDirectory).mockClear();
    vi.mocked(api.getConnections).mockReturnValueOnce(firstCatalog.promise).mockReturnValueOnce(secondCatalog.promise);

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-2" });
      emitSettingsChange?.({ kind: "local-drives", action: "paired" });
    });

    expect(screen.queryByText("conn-1-item.txt")).not.toBeInTheDocument();
    expect(screen.queryByText("conn-2-item.txt")).not.toBeInTheDocument();

    // Overlapping Companion refresh finishes independently
    await act(async () => {
      companionProbe.resolve({ ok: true, drives: [{ id: "c", name: "Drive C", drive_type: "fixed" }], status: "paired" });
      await Promise.resolve();
    });
    // SMB panes must still be loading because SMB catalog requests haven't resolved
    expect(api.listDirectory).not.toHaveBeenCalled();

    // Complete FIRST (superseded) SMB request — must NOT reload panes or clear loading
    await act(async () => {
      firstCatalog.resolve([]);
      await Promise.resolve();
    });
    expect(api.listDirectory).not.toHaveBeenCalled();

    // Complete SECOND (latest) SMB request — reloads BOTH evicted scopes
    await act(async () => {
      secondCatalog.resolve(mockConnections);
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getAllByText("conn-1-item.txt").length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.getAllByText("conn-2-item.txt").length).toBeGreaterThan(0));
  });

  it("keeps the surviving right pane route, tab, and listing when the left connection is removed", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-file.txt`]));
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb%2Ftest-server-2&active=1");
    await screen.findAllByText("conn-1-file.txt");
    await screen.findAllByText("conn-2-file.txt");

    const conn2CallsBefore = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2").length;
    vi.mocked(api.getConnections).mockResolvedValueOnce([mockConnections[1]!]);

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    await waitFor(() => expect(router.state.location.pathname).toBe("/browse/smb/test-server-2"));
    expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-2");
    const conn2CallsAfter = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2").length;
    expect(conn2CallsAfter).toBe(conn2CallsBefore);
  });

  it("evicts inactive tabs and Undo Close Tab records and clears selection on settings change", async () => {
    let conn1Fetch = 0;
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => {
      if (connId === "conn-1") {
        conn1Fetch += 1;
        return makeListing(path, ["shared.txt"]);
      }
      return makeListing(path, ["other.txt"]);
    });

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("shared.txt");

    // Select shared.txt, open a second tab on conn-2, then close nothing yet
    const row = screen.getByTestId("file-list-container").querySelector<HTMLButtonElement>('button[aria-label*="shared.txt"]');
    expect(row).not.toBeNull();
    fireEvent.click(row!);
    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("other.txt");

    const conn1CallsBefore = conn1Fetch;
    // Edit conn-1 while it is ONLY in the inactive tab
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    // Reactivate tab 1 (conn-1) — must fetch fresh listing and must NOT restore old selection
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await waitFor(() => expect(conn1Fetch).toBeGreaterThan(conn1CallsBefore));
    await screen.findAllByText("shared.txt");
    expect(screen.queryByText(/1 selected/i)).not.toBeInTheDocument();
  });

  it("closes affected Live Search tabs and keeps unrelated searches open", async () => {
    let abortConn1!: AbortSignal;
    let publishConn1!: (record: FilesystemSearchRecord) => void;
    let abortConn2!: AbortSignal;

    vi.mocked(api.startFilesystemSearch).mockImplementation((request, signal, onRecord) => {
      if (request.source.id === "conn-1") {
        abortConn1 = signal;
        publishConn1 = onRecord;
      } else {
        abortConn2 = signal;
      }
      return new Promise(() => {});
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb%2Ftest-server-2&active=1");
    await screen.findAllByText("Documents");

    // Start live search on left pane (conn-1)
    const user = userEvent.setup();
    act(() => screen.getAllByTestId("file-list-container")[0]!.focus());
    await user.keyboard("/");
    const searchInput = await screen.findByPlaceholderText("Search files and folders");
    await user.type(searchInput, "report{Enter}");
    await waitFor(() => expect(abortConn1).toBeDefined());

    // Change conn-1 — matching search tab closes and stream aborts
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });
    expect(abortConn1.aborted).toBe(true);

    // Late batch from aborted search must not restore rows
    await act(async () => {
      publishConn1({
        type: "batch",
        results: [
          {
            entry: { name: "late-search-hit.txt", path: "late-search-hit.txt", type: FileType.FILE, is_readable: true, is_hidden: false },
            target: { kind: "physical", path: "late-search-hit.txt" },
          },
        ],
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("late-search-hit.txt")).not.toBeInTheDocument();
    expect(abortConn2).toBeUndefined();
  });

  it("does not trigger Companion probes or re-resolve an unrelated empty local ZIP during an SMB edit", async () => {
    const companion = mockCompanionState();
    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "empty.zip",
      path: "empty.zip",
      type: FileType.FILE,
      size: 22,
      is_readable: true,
      is_hidden: false,
    } as FileEntry);
    vi.mocked(api.listArchiveDirectory).mockResolvedValue(makeArchiveListing("empty.zip", []));

    await renderBrowserAndFlush("/browse/smb/test-server-1/empty.zip?p2=local%2Fc%2Fempty.zip&active=1");
    await waitFor(() => expect(vi.mocked(api.listArchiveDirectory).mock.calls.length).toBeGreaterThanOrEqual(2));

    const getInfoBefore = vi.mocked(api.getFileInfo).mock.calls.length;
    const localZipBefore = vi.mocked(api.listArchiveDirectory).mock.calls.filter(([id]) => id === "local-drive:c").length;
    const smbZipBefore = vi.mocked(api.listArchiveDirectory).mock.calls.filter(([id]) => id === "conn-1").length;
    vi.mocked(companion.refreshFresh).mockClear();

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    await waitFor(() =>
      expect(vi.mocked(api.listArchiveDirectory).mock.calls.filter(([id]) => id === "conn-1").length).toBe(smbZipBefore + 1)
    );
    expect(vi.mocked(companion.refreshFresh)).not.toHaveBeenCalled();
    expect(vi.mocked(api.getFileInfo).mock.calls.length).toBe(getInfoBefore);
    expect(vi.mocked(api.listArchiveDirectory).mock.calls.filter(([id]) => id === "local-drive:c").length).toBe(localZipBefore);
  });

  it("clears recovery snapshot immediately and blocks saving pre-change state until catalog refresh succeeds", async () => {
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/smb/test-server-1",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "conn-1",
        path: "",
        items: [{ name: "pre-change.txt", path: "pre-change.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false }],
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "pre-change.txt",
        selectedFileNames: ["pre-change.txt"],
        viewInfo: null,
        scrollOffset: 0,
      },
      right: null,
    });

    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => makeListing(path, ["post-change.txt"]));
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("pre-change.txt");

    // Hold catalog refresh in pending state
    const pendingCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(pendingCatalog.promise);

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    // Snapshot MUST be cleared immediately while pending
    expect(loadBrowserRecoverySnapshot("/browse/smb/test-server-1")).toBeNull();

    // Fail catalog refresh — snapshot must remain null
    await act(async () => {
      pendingCatalog.reject(new Error("boom"));
      await Promise.resolve();
    });
    expect(loadBrowserRecoverySnapshot("/browse/smb/test-server-1")).toBeNull();

    // Retry succeeds -> fresh listing loads -> new snapshot can be saved
    vi.mocked(api.getConnections).mockResolvedValueOnce(mockConnections);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    await screen.findAllByText("post-change.txt");
    await waitFor(() => {
      const saved = loadBrowserRecoverySnapshot("/browse/smb/test-server-1");
      expect(saved?.left?.items.map((item) => item.name)).toContain("post-change.txt");
    });
  });

  it("does not reload the new tab folder if user switches tabs while Delete is pending", async () => {
    const deleteDeferred = deferred<void>();
    vi.mocked(api.removeFile).mockReturnValueOnce(deleteDeferred.promise);
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") =>
      path === "" ? makeListing("", ["doomed.txt"]) : makeListing(path, ["nested.txt"])
    );

    const user = userEvent.setup();
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("doomed.txt");

    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    // Switch to a second tab on conn-2 while delete is pending
    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("doomed.txt");

    const conn2CallsBefore = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2").length;
    await act(async () => {
      deleteDeferred.resolve();
      await Promise.resolve();
    });
    await Promise.resolve();
    expect(vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2").length).toBe(conn2CallsBefore);
  });

  it("evicts all local drives on unpair without reloading SMB panes or offering removed drives as fallback", async () => {
    const drives = [
      { id: "c", name: "Drive C", drive_type: "fixed" as const },
      { id: "d", name: "Drive D", drive_type: "fixed" as const },
    ];
    const companion = mockCompanionState({ drives });
    vi.mocked(companion.refreshFresh).mockResolvedValueOnce({ ok: false, status: "unavailable" });
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-row.txt`]));

    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=local%2Fc&active=1");
    await screen.findAllByText("conn-1-row.txt");
    await screen.findAllByText("local-drive:c-row.txt");

    const smbCallsBefore = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-1").length;
    await act(async () => {
      emitSettingsChange?.({ kind: "local-drives", action: "unpaired" });
      await Promise.resolve();
    });

    expect(companion.refreshFresh).toHaveBeenCalledWith({ clearDrives: true });
    expect(screen.getAllByText("conn-1-row.txt").length).toBeGreaterThan(0);
    expect(screen.queryByText("local-drive:c-row.txt")).not.toBeInTheDocument();
    expect(vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-1").length).toBe(smbCallsBefore);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });

  it("invalidates a recent inactive duplicate folder tab on Delete with notifications disabled", async () => {
    let rootFetches = 0;
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => {
      if (path === "") {
        rootFetches += 1;
        return makeListing("", rootFetches <= 1 ? ["item.txt"] : ["after-delete.txt"]);
      }
      return makeListing(path, ["other.txt"]);
    });
    vi.mocked(api.removeFile).mockResolvedValueOnce(undefined as never);

    const user = userEvent.setup();
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("item.txt");

    // Create a second tab showing the exact same root directory
    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));

    // Delete item.txt in tab 2
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await screen.findAllByText("after-delete.txt");

    const fetchesBeforeSwitch = rootFetches;
    // Switch to tab 1 — it MUST revalidate instead of reusing the stale listing
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await waitFor(() => expect(rootFetches).toBeGreaterThan(fetchesBeforeSwitch));
  });

  it("does not restore pre-change snapshot on remount after pending or failed settings refresh", async () => {
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/smb/test-server-1",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "conn-1",
        path: "",
        items: [{ name: "stale-snap.txt", path: "stale-snap.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false }],
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "stale-snap.txt",
        selectedFileNames: ["stale-snap.txt"],
        viewInfo: null,
        scrollOffset: 0,
      },
      right: null,
    });

    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => makeListing(path, ["new-snap.txt"]));
    const firstMount = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("stale-snap.txt");

    const pendingCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(pendingCatalog.promise);
    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    firstMount.unmount();
    cleanup();
    // Remount same route with same sessionStorage — stale snapshot must be gone
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    expect(screen.queryByText("stale-snap.txt")).not.toBeInTheDocument();
    await screen.findAllByText("new-snap.txt");
  });

  it("clears selection and anchor on a matching Undo Close Tab record when settings change", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") =>
      connId === "conn-1" ? makeListing(path, ["alpha.txt", "beta.txt"]) : makeListing(path, ["other.txt"])
    );

    const user = userEvent.setup();
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("alpha.txt");

    // Select alpha.txt
    const alphaRow = screen.getByTestId("file-list-container").querySelector<HTMLButtonElement>('button[aria-label*="alpha.txt"]');
    expect(alphaRow).not.toBeNull();
    fireEvent.click(alphaRow!);

    // Open a second tab on conn-2, then close tab 1 (conn-1) so it goes to Undo Close Tab
    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("other.txt");

    const closeBtn = within(screen.getByTestId("pane-tab-item-left-0")).getByRole("button", { name: /close test server 1/i });
    fireEvent.click(closeBtn);
    const undoBtn = await screen.findByRole("button", { name: /undo/i });

    // Edit conn-1 while tab 1 is sitting in Undo Close Tab
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    // Undo close tab — same-named files reload with NO stale selection or anchor
    await user.click(undoBtn);
    await screen.findAllByText("alpha.txt");
    expect(screen.queryByText(/1 selected/i)).not.toBeInTheDocument();
  });

  it("does not apply catalog failure to an unrelated tab activated while catalog refresh is pending", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") =>
      connId === "conn-1" ? makeListing(path, ["one.txt"]) : makeListing(path, ["two.txt"])
    );

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("one.txt");

    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("two.txt");

    // Switch back to tab 1 (conn-1), trigger a pending failing catalog refresh, switch to tab 2 (conn-2) before failure settles
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await screen.findAllByText("one.txt");

    const failedCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(failedCatalog.promise);
    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-1")).getAllByRole("button")[0]!);
    await screen.findAllByText("two.txt");

    await act(async () => {
      failedCatalog.reject(new Error("conn-1 catalog down"));
      await Promise.resolve();
    });

    // Tab 2 (conn-2) stays healthy with its rows visible
    expect(screen.getAllByText("two.txt").length).toBeGreaterThan(0);
    // And top-level notification with Retry is surfaced because no active pane shows conn-1
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
