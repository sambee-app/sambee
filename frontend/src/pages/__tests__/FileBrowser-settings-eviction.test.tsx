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

  it("evicts inactive tabs and clears selection and anchor on settings change", async () => {
    let conn1Fetch = 0;
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => {
      if (connId === "conn-1") {
        conn1Fetch += 1;
        return makeListing(path, ["alpha.txt", "beta.txt", "gamma.txt"]);
      }
      return makeListing(path, ["other.txt"]);
    });

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("alpha.txt");

    // Select alpha.txt via the row selection checkbox and verify selection is active
    fireEvent.click(screen.getByRole("checkbox", { name: "Select: alpha.txt" }));
    expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);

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

    // Reactivate tab 1 (conn-1) — must fetch fresh listing and must NOT restore old selection or anchor
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await waitFor(() => expect(conn1Fetch).toBeGreaterThan(conn1CallsBefore));
    await screen.findAllByText("alpha.txt");
    expect(screen.queryByText(/item.*selected/i)).not.toBeInTheDocument();

    // Shift-clicking gamma.txt must select only gamma.txt (old anchor alpha.txt was cleared)
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Select: gamma.txt" }), { shiftKey: true });
      await Promise.resolve();
    });
    expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);
  });

  it("closes active and inactive affected Live Search tabs, reloads replacement folder, and keeps unrelated searches open", async () => {
    const conn1Aborts: AbortSignal[] = [];
    let publishConn1!: (record: FilesystemSearchRecord) => void;
    let abortConn2: AbortSignal | undefined;
    let conn1Fetches = 0;

    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => {
      if (connId === "conn-1") {
        conn1Fetches += 1;
        return makeListing(path, [`conn1-v${conn1Fetches}.txt`]);
      }
      return makeListing(path, ["conn2-file.txt"]);
    });

    vi.mocked(api.startFilesystemSearch).mockImplementation((request, signal, onRecord) => {
      if (request.source.id === "conn-1") {
        conn1Aborts.push(signal);
        publishConn1 = onRecord;
      } else {
        abortConn2 = signal;
      }
      return new Promise(() => {});
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb%2Ftest-server-2&active=1");
    await screen.findAllByText("conn1-v1.txt");
    await screen.findAllByText("conn2-file.txt");

    const user = userEvent.setup();
    const lists = screen.getAllByTestId("file-list-container");

    // Start first Live Search on left pane (conn-1) -> becomes inactive once we start a second search
    act(() => lists[0]!.focus());
    await user.keyboard("/");
    const searchInput1 = await screen.findByPlaceholderText("Search files and folders");
    await user.type(searchInput1, "first{Enter}");
    await waitFor(() => expect(conn1Aborts).toHaveLength(1));

    // Start second Live Search on left pane (conn-1) -> active matching search (first search is now inactive)
    await user.keyboard("/");
    const searchInput2 = await screen.findByPlaceholderText("Search files and folders");
    await user.clear(searchInput2);
    await user.type(searchInput2, "second{Enter}");
    await waitFor(() => expect(conn1Aborts).toHaveLength(2));

    // Start unrelated Live Search on right pane (conn-2)
    act(() => screen.getAllByTestId("file-list-container")[1]!.focus());
    await user.keyboard("/");
    const rightSearchInput = await screen.findByPlaceholderText("Search files and folders");
    await user.clear(rightSearchInput);
    await user.type(rightSearchInput, "unrelated{Enter}");
    await waitFor(() => expect(abortConn2).toBeDefined());

    const conn1FetchesBefore = conn1Fetches;

    // Edit conn-1 — both active and inactive conn-1 searches close, replacement folder tab reloads, conn-2 search stays open
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    expect(conn1Aborts[0]!.aborted).toBe(true);
    expect(conn1Aborts[1]!.aborted).toBe(true);
    expect(abortConn2!.aborted).toBe(false);
    await waitFor(() => expect(conn1Fetches).toBeGreaterThan(conn1FetchesBefore));
    await screen.findAllByText(`conn1-v${conn1Fetches}.txt`);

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
  });

  it("shows a folder of a remaining connection after the connection of the selected search is removed", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}.txt`]));
    vi.mocked(api.startFilesystemSearch).mockImplementation((_request, searchSignal) => {
      signal = searchSignal;
      return new Promise(() => {});
    });
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("conn-1.txt");
    const user = userEvent.setup();
    act(() => screen.getByTestId("file-list-container").focus());
    await user.keyboard("/");
    await user.type(await screen.findByPlaceholderText("Search files and folders"), "report{Enter}");
    await waitFor(() => expect(signal).toBeDefined());

    vi.mocked(api.getConnections).mockResolvedValue(mockConnections.filter((connection) => connection.id !== "conn-1"));
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    await screen.findAllByText("conn-2.txt");
    expect(router.state.location.pathname).toBe("/browse/smb/test-server-2");
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByRole("button", { name: /^Search results/ })).not.toBeInTheDocument();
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

  it("evicts all local drives and applies removal fallback on confirmed unpair even when status probe fails", async () => {
    const drives = [
      { id: "c", name: "Drive C", drive_type: "fixed" as const },
      { id: "d", name: "Drive D", drive_type: "fixed" as const },
    ];
    const companion = mockCompanionState({ drives });
    vi.mocked(companion.refreshFresh).mockResolvedValueOnce({ ok: false, status: "unavailable" });
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-row.txt`]));

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?p2=local%2Fc&active=1");
    await screen.findAllByText("conn-1-row.txt");
    await screen.findAllByText("local-drive:c-row.txt");

    const smbCallsBefore = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-1").length;
    await act(async () => {
      emitSettingsChange?.({ kind: "local-drives", action: "unpaired" });
      await Promise.resolve();
    });

    expect(companion.refreshFresh).toHaveBeenCalledWith({ clearDrives: true });
    // Confirmed unpairing applies fallback (closes removed right local pane) instead of leaving a failed catalog alert
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("p2")).toBeNull());
    expect(screen.getAllByText("conn-1-row.txt").length).toBeGreaterThan(0);
    expect(screen.queryByText("local-drive:c-row.txt")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-1").length).toBe(smbCallsBefore);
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
      connId === "conn-1" ? makeListing(path, ["alpha.txt", "beta.txt", "gamma.txt"]) : makeListing(path, ["other.txt"])
    );

    const user = userEvent.setup();
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("alpha.txt");

    // Select alpha.txt via checkbox and confirm selection before closing tab
    fireEvent.click(screen.getByRole("checkbox", { name: "Select: alpha.txt" }));
    expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);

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
    expect(screen.queryByText(/item.*selected/i)).not.toBeInTheDocument();

    // Shift-clicking gamma.txt selects only gamma.txt (old anchor alpha.txt was cleared)
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Select: gamma.txt" }), { shiftKey: true });
      await Promise.resolve();
    });
    expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);
  });

  it("evicts only the matching tabs of a bulk Undo record when settings change", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") =>
      makeListing(path, connId === "conn-1" ? ["alpha.txt"] : ["other.txt"])
    );
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("alpha.txt");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select: alpha.txt" }));
    const openTab = async (count: number) => {
      fireEvent.click(screen.getByTestId("pane-tab-add-left"));
      await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(count));
    };
    await openTab(2);
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("other.txt");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select: other.txt" }));
    await openTab(3);

    fireEvent.click(screen.getByTestId("pane-tab-all-tabs-left"));
    fireEvent.click(screen.getByRole("button", { name: "Close other tabs (2)" }));
    expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(1);
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(3);

    const selectTab = (index: number) =>
      fireEvent.click(within(screen.getByTestId(`pane-tab-item-left-${index}`)).getAllByRole("button")[0]!);
    selectTab(1);
    await waitFor(() => expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0));
    selectTab(0);
    await screen.findAllByText("alpha.txt");
    expect(screen.queryByText(/item.*selected/i)).not.toBeInTheDocument();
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

  it("does not re-resolve an unrelated LOADING local ZIP during an SMB edit", async () => {
    const companion = mockCompanionState();
    const pendingLocalZip = deferred<ReturnType<typeof makeArchiveListing>>();
    let localZipCalls = 0;

    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "slow.zip",
      path: "slow.zip",
      type: FileType.FILE,
      size: 100,
      is_readable: true,
      is_hidden: false,
    } as FileEntry);
    vi.mocked(api.listArchiveDirectory).mockImplementation((connId) => {
      if (connId === "local-drive:c") {
        localZipCalls += 1;
        // First call is route resolution; second call is pane archive load (held pending)
        if (localZipCalls === 1) return Promise.resolve(makeArchiveListing("slow.zip", ["local-item.txt"]));
        return pendingLocalZip.promise;
      }
      return Promise.resolve(makeArchiveListing("slow.zip", ["smb-item.txt"]));
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1/slow.zip?p2=local%2Fc%2Fslow.zip&active=1");
    await screen.findAllByText("smb-item.txt");
    await waitFor(() => expect(localZipCalls).toBe(2));

    const getInfoBefore = vi.mocked(api.getFileInfo).mock.calls.length;
    const smbZipBefore = vi.mocked(api.listArchiveDirectory).mock.calls.filter(([id]) => id === "conn-1").length;
    vi.mocked(companion.refreshFresh).mockClear();

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    await waitFor(() =>
      expect(vi.mocked(api.listArchiveDirectory).mock.calls.filter(([id]) => id === "conn-1").length).toBe(smbZipBefore + 1)
    );
    expect(localZipCalls).toBe(2);
    expect(vi.mocked(api.getFileInfo).mock.calls.length).toBe(getInfoBefore);
    expect(vi.mocked(companion.refreshFresh)).not.toHaveBeenCalled();

    // Resolving the original in-flight local ZIP load completes cleanly
    await act(async () => {
      pendingLocalZip.resolve(makeArchiveListing("slow.zip", ["local-item.txt"]));
      await Promise.resolve();
    });
    await screen.findAllByText("local-item.txt");
  });

  it("evicts an inactive retained ZIP tab and clears its selection and anchor on settings change", async () => {
    let zipFetches = 0;
    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "bundle.zip",
      path: "bundle.zip",
      type: FileType.FILE,
      size: 100,
      is_readable: true,
      is_hidden: false,
    } as FileEntry);
    vi.mocked(api.listArchiveDirectory).mockImplementation(async () => {
      zipFetches += 1;
      return makeArchiveListing("bundle.zip", ["alpha.txt", "beta.txt", "gamma.txt"]);
    });
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => makeListing(path, ["other.txt"]));

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/bundle.zip");
    await screen.findAllByText("alpha.txt");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select: alpha.txt" }));
    expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("other.txt");

    const fetchesBefore = zipFetches;
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await waitFor(() => expect(zipFetches).toBeGreaterThan(fetchesBefore));
    await screen.findAllByText("alpha.txt");
    expect(screen.queryByText(/item.*selected/i)).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "Select: gamma.txt" }), { shiftKey: true });
      await Promise.resolve();
    });
    expect(screen.getAllByText("1 item selected").length).toBeGreaterThan(0);
  });

  it("clears recovery snapshot on local pairing change and on failed listing refresh across remounts", async () => {
    const companion = mockCompanionState();
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/local/c",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "local-drive:c",
        path: "",
        items: [{ name: "stale-local.txt", path: "stale-local.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false }],
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "stale-local.txt",
        selectedFileNames: ["stale-local.txt"],
        viewInfo: null,
        scrollOffset: 0,
      },
      right: null,
    });

    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => makeListing(path, ["fresh-local.txt"]));
    const localMount = await renderBrowserAndFlush("/browse/local/c");
    await screen.findAllByText("stale-local.txt");

    const pendingProbe = deferred<CompanionProbeOutcome>();
    vi.mocked(companion.refreshFresh).mockReturnValueOnce(pendingProbe.promise);
    act(() => {
      emitSettingsChange?.({ kind: "local-drives", action: "paired" });
    });

    localMount.unmount();
    cleanup();
    await renderBrowserAndFlush("/browse/local/c");
    expect(screen.queryByText("stale-local.txt")).not.toBeInTheDocument();
    await screen.findAllByText("fresh-local.txt");
    cleanup();

    // Failed listing refresh after SMB catalog succeeds must also leave snapshot cleared across remount
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/smb/test-server-1",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "conn-1",
        path: "",
        items: [{ name: "stale-smb.txt", path: "stale-smb.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false }],
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "stale-smb.txt",
        selectedFileNames: ["stale-smb.txt"],
        viewInfo: null,
        scrollOffset: 0,
      },
      right: null,
    });

    let failNext = true;
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => {
      if (failNext) {
        failNext = false;
        throw { response: { status: 500, data: { detail: "Share unavailable" } } };
      }
      return makeListing(path, ["recovered-smb.txt"]);
    });

    const smbMount = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("stale-smb.txt");

    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });
    await screen.findByRole("alert");
    expect(loadBrowserRecoverySnapshot("/browse/smb/test-server-1")).toBeNull();

    smbMount.unmount();
    cleanup();
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    expect(screen.queryByText("stale-smb.txt")).not.toBeInTheDocument();
    await screen.findAllByText("recovered-smb.txt");
  });

  it("reloads a retained hidden right pane after an SMB edit instead of leaving a spinner when reopened", async () => {
    let conn2Version = 0;
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => {
      if (connId === "conn-2") {
        conn2Version += 1;
        return makeListing(path, [`conn2-v${conn2Version}.txt`]);
      }
      return makeListing(path, ["conn1-file.txt"]);
    });

    const user = userEvent.setup();
    await renderBrowserAndFlush("/browse/smb/test-server-1?p2=smb%2Ftest-server-2&active=1");
    await screen.findAllByText("conn1-file.txt");
    await screen.findAllByText("conn2-v1.txt");

    // Hide the right pane (single-pane mode)
    await user.click(screen.getByRole("button", { name: "Toggle dual-pane view" }));
    await waitFor(() => expect(screen.queryByText("conn2-v1.txt")).not.toBeInTheDocument());

    // Edit conn-2 while right pane is hidden
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-2" });
      await Promise.resolve();
    });

    // Reopen dual-pane mode — right pane must show fresh listing, not an infinite spinner
    await user.click(screen.getByRole("button", { name: "Toggle dual-pane view" }));
    await screen.findAllByText("conn2-v2.txt");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("tracks SMB and local-drives catalog failure notices independently", async () => {
    const companion = mockCompanionState();
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => makeListing(path, ["conn1-only.txt"]));

    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("conn1-only.txt");

    // Fail SMB catalog for unrelated conn-2 and fail local-drives catalog while only conn-1 is visible
    vi.mocked(api.getConnections).mockRejectedValueOnce({ response: { data: { detail: "SMB catalog error" } } });
    vi.mocked(companion.refreshFresh).mockResolvedValueOnce({ ok: false, status: "unavailable" });

    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-2" });
      emitSettingsChange?.({ kind: "local-drives", action: "paired" });
      await Promise.resolve();
    });

    // SMB notice is at head of notification queue
    await screen.findByText("SMB catalog error");

    // Succeed SMB refresh — SMB notice clears while local-drives failure notice surfaces and stays Retryable
    vi.mocked(api.getConnections).mockResolvedValueOnce(mockConnections);
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-2" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByText("SMB catalog error")).not.toBeInTheDocument());
    const localRetry = await screen.findByRole("button", { name: "Retry" });

    // Clicking the remaining Retry invokes Companion refresh, not SMB getConnections
    const smbCallsBefore = vi.mocked(api.getConnections).mock.calls.length;
    vi.mocked(companion.refreshFresh).mockResolvedValueOnce({
      ok: true,
      drives: [{ id: "c", name: "Drive C", drive_type: "fixed" }],
      status: "paired",
    });
    await act(async () => {
      fireEvent.click(localRetry);
      await Promise.resolve();
    });
    expect(vi.mocked(companion.refreshFresh)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.getConnections).mock.calls.length).toBe(smbCallsBefore);
  });

  it("shows a single inline alert on an affected tab and shows loading state when retrying a failed local-drives catalog", async () => {
    const companion = mockCompanionState();
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-item.txt`]));

    const { router } = await renderBrowserAndFlush("/browse/local/c");
    await screen.findAllByText("local-drive:c-item.txt");

    // Open tab 2 on SMB conn-1
    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-1");
    });
    await screen.findAllByText("conn-1-item.txt");

    // Fail local-drives catalog while SMB tab is active -> persistent notification appears (1 alert, 1 Retry)
    vi.mocked(companion.refreshFresh).mockResolvedValueOnce({ ok: false, status: "unavailable" });
    await act(async () => {
      emitSettingsChange?.({ kind: "local-drives", action: "paired" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1));

    // Switch back to inactive local-drive tab -> inline alert shows and persistent notification hides (still 1 alert, 1 Retry)
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    const inlineAlert = await within(screen.getByTestId("file-list-container")).findByRole("alert");
    await waitFor(() => {
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    });

    // Switching back to the unrelated SMB tab restores the persistent notification
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-1")).getAllByRole("button")[0]!);
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1));

    // Return to local-drive tab and click Retry -> pane transitions immediately to loading indicator
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    const retryBtn = within(await within(screen.getByTestId("file-list-container")).findByRole("alert")).getByRole("button", {
      name: "Retry",
    });
    expect(inlineAlert).toBeDefined();

    const retryProbe = deferred<CompanionProbeOutcome>();
    vi.mocked(companion.refreshFresh).mockReturnValueOnce(retryProbe.promise);
    fireEvent.click(retryBtn);
    expect(screen.getByRole("progressbar")).toBeInTheDocument();

    await act(async () => {
      retryProbe.resolve({ ok: true, drives: [{ id: "c", name: "Drive C", drive_type: "fixed" }], status: "paired" });
      await Promise.resolve();
    });
    await screen.findAllByText("local-drive:c-item.txt");
  });

  it("clears a removed hidden right pane local drive on unpair so reopening dual-pane does not stay stuck loading", async () => {
    const companion = mockCompanionState();
    vi.mocked(companion.refreshFresh).mockResolvedValueOnce({ ok: true, drives: [], status: "unpaired" });
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-entry.txt`]));

    const user = userEvent.setup();
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1?p2=local%2Fc&active=1");
    await screen.findAllByText("conn-1-entry.txt");
    await screen.findAllByText("local-drive:c-entry.txt");

    // Hide the right pane (retaining local-drive:c while in single-pane mode)
    await user.click(screen.getByRole("button", { name: "Toggle dual-pane view" }));
    await waitFor(() => expect(screen.queryByText("local-drive:c-entry.txt")).not.toBeInTheDocument());

    // Unpair local drives while right pane is hidden
    await act(async () => {
      emitSettingsChange?.({ kind: "local-drives", action: "unpaired" });
      await Promise.resolve();
    });

    // Reopen dual-pane mode -> right pane must replace the removed drive instead of spinning forever on local/c
    await user.click(screen.getByRole("button", { name: "Toggle dual-pane view" }));
    await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("p2")).toBe("smb/test-server-1"));
    await waitFor(() => {
      const lists = screen.getAllByTestId("file-list-container");
      expect(lists).toHaveLength(2);
      expect(within(lists[0]!).getByText("conn-1-entry.txt")).toBeInTheDocument();
      expect(within(lists[1]!).getByText("conn-1-entry.txt")).toBeInTheDocument();
    });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("defers route resolution during a pending catalog refresh so a folder named reports.zip opens as a folder, not a ZIP", async () => {
    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "reports.zip",
      path: "reports.zip",
      type: FileType.DIRECTORY,
      size: 0,
      is_readable: true,
      is_hidden: false,
    } as FileEntry);
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") =>
      path === "reports.zip" ? makeListing(path, ["inside-folder.txt"]) : makeListing(path, ["root-file.txt"])
    );

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("root-file.txt");

    // Hold SMB catalog refresh in pending state
    const pendingCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(pendingCatalog.promise);
    vi.mocked(api.getFileInfo).mockClear();
    vi.mocked(api.listArchiveDirectory).mockClear();

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    // Navigate to a regular folder named reports.zip while the catalog refresh is still pending
    await act(async () => {
      await router.navigate("/browse/smb/test-server-1/reports.zip");
    });
    expect(api.getFileInfo).not.toHaveBeenCalled();
    expect(api.listArchiveDirectory).not.toHaveBeenCalled();

    // Complete the catalog refresh -> route resolution checks item type and loads reports.zip as a physical directory
    await act(async () => {
      pendingCatalog.resolve(mockConnections);
      await Promise.resolve();
    });
    await screen.findAllByText("inside-folder.txt");
    expect(api.getFileInfo).toHaveBeenCalledWith("conn-1", "reports.zip", undefined);
    expect(api.listArchiveDirectory).not.toHaveBeenCalled();
  });

  it("stops loading and retries route resolution when a deferred .zip route fails item-info after catalog recovery", async () => {
    vi.mocked(api.getFileInfo)
      .mockRejectedValueOnce(new Error("item info failed"))
      .mockResolvedValueOnce({
        name: "docs.zip",
        path: "docs.zip",
        type: FileType.FILE,
        size: 100,
        is_readable: true,
        is_hidden: false,
      } as FileEntry);
    vi.mocked(api.listArchiveDirectory).mockResolvedValue(makeArchiveListing("docs.zip", ["resolved-member.txt"]));
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => makeListing(path, ["root-file.txt"]));

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("root-file.txt");

    const pendingCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(pendingCatalog.promise);
    vi.mocked(api.getFileInfo).mockClear();
    vi.mocked(api.listDirectory).mockClear();

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    await act(async () => {
      await router.navigate("/browse/smb/test-server-1/docs.zip");
    });

    // Catalog succeeds, but getFileInfo fails -> spinner must stop and show inline Retry (not physical listDirectory)
    await act(async () => {
      pendingCatalog.resolve(mockConnections);
      await Promise.resolve();
    });
    const alert = await within(screen.getByTestId("file-list-container")).findByRole("alert");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(api.listDirectory).not.toHaveBeenCalled();

    // Clicking Retry resolves the route again via getFileInfo instead of requesting a physical directory listing
    await act(async () => {
      fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
      await Promise.resolve();
    });
    await screen.findAllByText("resolved-member.txt");
    expect(api.getFileInfo).toHaveBeenCalledTimes(2);
    expect(api.listDirectory).not.toHaveBeenCalled();
  });

  it("skips physical listing reloads when Refresh is clicked while a resumed deferred ZIP route is still resolving", async () => {
    const infoDeferred = deferred<FileEntry>();
    vi.mocked(api.getFileInfo).mockReturnValueOnce(infoDeferred.promise);
    vi.mocked(api.listArchiveDirectory).mockImplementation(async (_connId, archivePath, virtualPath = "") => {
      if (virtualPath === "") {
        return {
          archive: { path: archivePath, size: 100 },
          path: "",
          items: [{ name: "sub", path: "sub", type: FileType.DIRECTORY, state: "readable" as const, is_hidden: false }],
          page_size: 100,
        };
      }
      return makeArchiveListing(archivePath, ["nested-member.txt"]);
    });
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => {
      if (path === "docs.zip/sub") {
        throw { response: { status: 404, data: { detail: { code: "directory_not_found" } } } };
      }
      return makeListing(path, ["root-file.txt"]);
    });

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("root-file.txt");

    const pendingCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(pendingCatalog.promise);
    vi.mocked(api.listDirectory).mockClear();

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    await act(async () => {
      await router.navigate("/browse/smb/test-server-1/docs.zip/sub");
    });

    // Catalog completes -> deferred route resolution starts (getFileInfo held pending)
    await act(async () => {
      pendingCatalog.resolve(mockConnections);
      await Promise.resolve();
    });
    await waitFor(() => expect(api.getFileInfo).toHaveBeenCalledWith("conn-1", "docs.zip", undefined));

    // Click Refresh while getFileInfo is still in flight -> must NOT request physical listDirectory or redirect to share root
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      await Promise.resolve();
    });
    expect(api.listDirectory).not.toHaveBeenCalled();

    // Resolve item lookup -> stays on /browse/smb/test-server-1/docs.zip/sub and renders the nested ZIP member
    await act(async () => {
      infoDeferred.resolve({
        name: "docs.zip",
        path: "docs.zip",
        type: FileType.FILE,
        size: 100,
        is_readable: true,
        is_hidden: false,
      } as FileEntry);
      await Promise.resolve();
    });
    await screen.findAllByText("nested-member.txt");
    expect(router.state.location.pathname).toBe("/browse/smb/test-server-1/docs.zip/sub");
    expect(api.listDirectory).not.toHaveBeenCalled();
  });

  it("resumes an interrupted ZIP navigation after a settings save instead of reloading a removed previous folder", async () => {
    const staleInfo = deferred<FileEntry>();
    let settingsSaved = false;

    vi.mocked(api.getFileInfo)
      .mockReturnValueOnce(staleInfo.promise)
      .mockResolvedValueOnce({
        name: "docs.zip",
        path: "docs.zip",
        type: FileType.FILE,
        size: 100,
        is_readable: true,
        is_hidden: false,
      } as FileEntry);
    vi.mocked(api.listArchiveDirectory).mockResolvedValue(makeArchiveListing("docs.zip", ["zip-target.txt"]));
    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => {
      if (path === "OldFolder" && settingsSaved) {
        throw { response: { status: 404, data: { detail: { code: "directory_not_found" } } } };
      }
      return makeListing(path, path === "OldFolder" ? ["old-folder-file.txt"] : ["root-file.txt"]);
    });

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/OldFolder");
    await screen.findAllByText("old-folder-file.txt");

    // Open a valid ZIP link while its item lookup is held pending
    await act(async () => {
      await router.navigate("/browse/smb/test-server-1/docs.zip");
    });
    await waitFor(() => expect(api.getFileInfo).toHaveBeenCalledTimes(1));

    // Save a settings change on conn-1 that makes OldFolder unavailable (404)
    settingsSaved = true;
    vi.mocked(api.listDirectory).mockClear();
    const pendingCatalog = deferred<Connection[]>();
    vi.mocked(api.getConnections).mockReturnValueOnce(pendingCatalog.promise);

    act(() => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
    });

    // Stale pre-change lookup resolves late -> must be ignored
    await act(async () => {
      staleInfo.resolve({
        name: "docs.zip",
        path: "docs.zip",
        type: FileType.FILE,
        size: 100,
        is_readable: true,
        is_hidden: false,
      } as FileEntry);
      await Promise.resolve();
    });

    // Catalog completes -> must resume docs.zip via fresh getFileInfo instead of reloading OldFolder (no 404 redirect to root)
    await act(async () => {
      pendingCatalog.resolve(mockConnections);
      await Promise.resolve();
    });

    await screen.findAllByText("zip-target.txt");
    expect(router.state.location.pathname).toBe("/browse/smb/test-server-1/docs.zip");
    expect(api.getFileInfo).toHaveBeenCalledTimes(2);
    expect(api.listDirectory).not.toHaveBeenCalled();
  });

  it.each(["saving", "deleting"] as const)(
    "keeps a cross-connection ZIP lookup on share B intact when %s share A finishes first",
    async (action) => {
      const shareBZipInfo = deferred<FileEntry>();

      vi.mocked(api.getFileInfo).mockImplementation((connId) => {
        if (connId === "conn-2") return shareBZipInfo.promise;
        return Promise.reject(new Error(`Unexpected getFileInfo for ${connId}`));
      });
      vi.mocked(api.listArchiveDirectory).mockImplementation(async (connId, archivePath) =>
        connId === "conn-2" ? makeArchiveListing(archivePath, ["share-b-zip-file.txt"]) : makeArchiveListing(archivePath, [])
      );
      vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") =>
        makeListing(path, [connId === "conn-1" ? "share-a-file.txt" : "share-b-file.txt"])
      );

      const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
      await screen.findAllByText("share-a-file.txt");

      // Open a ZIP on share B (conn-2) from share A (conn-1), holding B's item lookup pending
      await act(async () => {
        await router.navigate("/browse/smb/test-server-2/bundle.zip");
      });
      await waitFor(() => expect(api.getFileInfo).toHaveBeenCalledWith("conn-2", "bundle.zip", undefined));

      // Save or delete share A (conn-1) and complete A's catalog refresh BEFORE B's ZIP lookup finishes
      vi.mocked(api.listDirectory).mockClear();
      if (action === "deleting") {
        vi.mocked(api.getConnections).mockResolvedValueOnce([mockConnections[1]!]);
      }
      await act(async () => {
        emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
        await Promise.resolve();
      });
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-2/bundle.zip");
      expect(api.listDirectory).not.toHaveBeenCalled();

      // Now B's ZIP lookup finishes -> pane must display share B's ZIP contents matching the URL (not share A or B's root)
      await act(async () => {
        shareBZipInfo.resolve({
          name: "bundle.zip",
          path: "bundle.zip",
          type: FileType.FILE,
          size: 100,
          is_readable: true,
          is_hidden: false,
        } as FileEntry);
        await Promise.resolve();
      });

      await screen.findAllByText("share-b-zip-file.txt");
      expect(router.state.location.pathname).toBe("/browse/smb/test-server-2/bundle.zip");
      expect(screen.queryByText("share-a-file.txt")).not.toBeInTheDocument();
      expect(api.listDirectory).not.toHaveBeenCalled();
    }
  );

  it("keeps a mixed-case /Browse URL on its current share when saving settings for an unrelated share", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") =>
      makeListing(path, [connId === "conn-2" && path === "DeepFolder" ? "deep-file.txt" : `${connId}-root.txt`])
    );

    const { router } = await renderBrowserAndFlush("/Browse/smb/test-server-2/DeepFolder");
    await screen.findAllByText("deep-file.txt");

    const conn2CallsBefore = vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2").length;

    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    expect(router.state.location.pathname).toBe("/Browse/smb/test-server-2/DeepFolder");
    expect(screen.getAllByText("deep-file.txt").length).toBeGreaterThan(0);
    expect(vi.mocked(api.listDirectory).mock.calls.filter(([id]) => id === "conn-2")).toHaveLength(conn2CallsBefore);
  });

  it("does not reload the folder the user is leaving when a same-share settings save settles during navigation", async () => {
    const firstFolderB = deferred<DirectoryListing>();
    let folderBAttempts = 0;

    vi.mocked(api.listDirectory).mockImplementation(async (_connId, path = "") => {
      if (path === "FolderB") {
        folderBAttempts += 1;
        if (folderBAttempts === 1) return firstFolderB.promise;
        return makeListing(path, ["folder-b-file.txt"]);
      }
      return makeListing(path, ["folder-a-file.txt"]);
    });

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/FolderA");
    await screen.findAllByText("folder-a-file.txt");

    // Navigate to FolderB on the same share while FolderB listing is held pending
    await act(async () => {
      await router.navigate("/browse/smb/test-server-1/FolderB");
    });
    await waitFor(() => expect(folderBAttempts).toBe(1));

    // Save settings for conn-1 -> must open FolderB after catalog settles without re-requesting FolderA
    vi.mocked(api.listDirectory).mockClear();
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });

    await screen.findAllByText("folder-b-file.txt");
    expect(router.state.location.pathname).toBe("/browse/smb/test-server-1/FolderB");
    expect(vi.mocked(api.listDirectory).mock.calls.some(([, path]) => path === "FolderA")).toBe(false);
  });

  it("surfaces the catalog Retry notification when leaving a tab that failed inline, and hides it again on return", async () => {
    vi.mocked(api.listDirectory).mockImplementation(async (connId, path = "") => makeListing(path, [`${connId}-file.txt`]));

    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("conn-1-file.txt");

    // Add tab 2 on unrelated conn-2, then switch back to tab 1 (conn-1)
    fireEvent.click(screen.getByTestId("pane-tab-add-left"));
    await waitFor(() => expect(screen.getAllByTestId(/^pane-tab-item-left-/)).toHaveLength(2));
    await act(async () => {
      await router.navigate("/browse/smb/test-server-2");
    });
    await screen.findAllByText("conn-2-file.txt");
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await screen.findAllByText("conn-1-file.txt");

    // Fail SMB catalog while affected tab 1 IS active -> inline alert shows, no duplicate toast
    vi.mocked(api.getConnections).mockRejectedValueOnce({ response: { data: { detail: "SMB catalog offline" } } });
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });
    await within(screen.getByTestId("file-list-container")).findByRole("alert");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);

    // Switch to unrelated tab 2 -> persistent catalog failure notification with Retry appears automatically
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-1")).getAllByRole("button")[0]!);
    await screen.findAllByText("conn-2-file.txt");
    await screen.findByText("SMB catalog offline");
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);

    // Switch back to affected tab 1 -> duplicate toast hides again (still 1 alert, 1 Retry)
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
    await within(screen.getByTestId("file-list-container")).findByRole("alert");
    await waitFor(() => {
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    });

    // Leave to tab 2 and dismiss the toast -> stays dismissed on tab 2
    fireEvent.click(within(screen.getByTestId("pane-tab-item-left-1")).getAllByRole("button")[0]!);
    await screen.findByText("SMB catalog offline");
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByText("SMB catalog offline")).not.toBeInTheDocument());
  });

  it("ignores a late background loadConnections response after a newer SMB settings refresh", async () => {
    saveBrowserRecoverySnapshot({
      savedAt: Date.now(),
      routeUrl: "/browse/smb/test-server-1",
      activePaneId: "left",
      paneMode: "single",
      connections: mockConnections,
      left: {
        connectionId: "conn-1",
        path: "",
        items: [{ name: "snap.txt", path: "snap.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false }],
        sortBy: "name",
        sortDirection: "asc",
        focusedIndex: 0,
        focusedFileName: "snap.txt",
        selectedFileNames: [],
        viewInfo: null,
        scrollOffset: 0,
      },
      right: null,
    });

    const staleBackgroundCatalog = deferred<Connection[]>();
    const updatedConnections: Connection[] = [{ ...mockConnections[0]!, name: "Renamed Server 1" }, mockConnections[1]!];

    vi.mocked(api.getConnections).mockReturnValueOnce(staleBackgroundCatalog.promise).mockResolvedValueOnce(updatedConnections);

    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await screen.findAllByText("snap.txt");

    // Newer SMB settings refresh completes before the earlier background-revalidate call
    await act(async () => {
      emitSettingsChange?.({ kind: "smb", connectionId: "conn-1" });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getAllByText("Renamed Server 1").length).toBeGreaterThan(0));

    // Late background catalog resolves with old name — must NOT overwrite newer catalog
    await act(async () => {
      staleBackgroundCatalog.resolve(mockConnections);
      await Promise.resolve();
    });
    expect(screen.getAllByText("Renamed Server 1").length).toBeGreaterThan(0);
  });
});
