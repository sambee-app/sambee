import "./FileBrowser-interactions.setup";

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as companionHook from "../../hooks/useCompanion";
import api from "../../services/api";
import type { FilesystemSearchItem, FilesystemSearchRecord } from "../../services/filesystemSearchContract";
import { requireTestValue } from "../../test/helpers/assertions";
import { type FileEntry, FileType } from "../../types";
import { readPaneTabHistoryState } from "../FileBrowser/workspaceTabStorage";
import { renderBrowserAndFlush } from "./FileBrowser.test.utils";
import { cancelledTransferResult, completedTransferResult, setupFileBrowserInteractions } from "./FileBrowser-interactions.setup";

vi.mock("../../services/companion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../services/companion")>()),
  buildCompanionWsUrl: vi.fn().mockResolvedValue(null),
}));

type Publish = (record: FilesystemSearchRecord) => void | Promise<void>;
type User = ReturnType<typeof userEvent.setup>;

const ROOT = "/browse/smb/test-server-1";
const IMAGE = "image/png";
const PAIRED_DRIVE = { id: "c", name: "Drive C" };

function mockPairedCompanion(drives = [PAIRED_DRIVE]) {
  const spy = vi.spyOn(companionHook, "useCompanion").mockReturnValue({
    status: "paired",
    drives,
    initiatePairing: vi.fn(),
    confirmPairing: vi.fn(),
    refresh: vi.fn(),
    refreshFresh: vi.fn().mockResolvedValue({ ok: true, drives }),
    loading: false,
  } as unknown as companionHook.UseCompanionResult);
  onTestFinished(() => spy.mockRestore());
}

function entry(path: string, type: FileType = FileType.FILE): FileEntry {
  return {
    name: path.split("/").at(-1)!,
    path,
    type,
    is_readable: true,
    is_hidden: false,
    ...(path.endsWith(".png") ? { mime_type: IMAGE } : {}),
  };
}

const physical = (path: string, type?: FileType): FilesystemSearchItem => ({
  entry: entry(path, type),
  target: { kind: "physical", path },
});

const member = (archive: string, path: string): FilesystemSearchItem => ({
  entry: entry(path),
  target: { kind: "archive", archive_path: archive, member_path: path },
  archive_state: "readable",
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
}

const listing: Record<string, FileEntry[]> = {
  "": [entry("Documents", FileType.DIRECTORY), entry("Team", FileType.DIRECTORY), entry("cover.png"), entry("photo.png")],
  Documents: [entry("Documents/note.txt")],
  Team: [entry("Team/plan.txt")],
};

describe("Search results", () => {
  setupFileBrowserInteractions();
  let runs: Publish[];

  beforeEach(() => {
    runs = [];
    vi.mocked(api.startFilesystemSearch).mockImplementation((_request, _signal, onRecord) => {
      runs.push(onRecord);
      return new Promise(() => {});
    });
    vi.mocked(api.listDirectory).mockImplementation(async (_connectionId, path = "") => {
      const items = listing[path] ?? [];
      return { path, items, total: items.length };
    });
    vi.mocked(api.getFileInfo).mockImplementation(async (_connectionId, path) =>
      entry(path, path.includes(".") ? FileType.FILE : FileType.DIRECTORY)
    );
    vi.mocked(api.removeFile).mockResolvedValue(undefined);
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn(() => "blob:image");
        static revokeObjectURL = vi.fn();
      }
    );
    return () => vi.unstubAllGlobals();
  });

  const list = (pane = 0) => requireTestValue(screen.getAllByTestId("file-list-container")[pane]);
  const row = (name: RegExp | string, pane = 0) => within(list(pane)).getByRole("button", { name });
  const queryRow = (name: RegExp | string, pane = 0) => within(list(pane)).queryByRole("button", { name });
  const focusedRow = (pane = 0) => list(pane).querySelector('[data-selected="true"]')?.getAttribute("aria-label");
  const selectedTab = (pane = "left") =>
    document.querySelector(`[data-testid^="pane-tab-item-${pane}-"][data-selected="true"]`)?.textContent ?? "";

  async function publishTo(run: number, results: FilesystemSearchItem[]) {
    await act(async () => {
      await requireTestValue(runs[run])({ type: "batch", results });
    });
  }

  async function startSearch(user: User, results: FilesystemSearchItem[], pane = 0): Promise<number> {
    const run = runs.length;
    act(() => list(pane).focus());
    await user.keyboard("/");
    const input = await screen.findByPlaceholderText("Search files and folders");
    await user.clear(input);
    await user.type(input, "photo{Enter}");
    await waitFor(() => expect(runs).toHaveLength(run + 1));
    await publishTo(run, results);
    act(() => list(pane).focus());
    return run;
  }

  async function openFocusedResult(user: User, pane = 0) {
    act(() => list(pane).focus());
    await user.keyboard("{Enter}");
    await act(() => vi.dynamicImportSettled());
    await waitForViewer();
  }

  async function waitForViewer() {
    const viewer = await screen.findByRole("dialog", { name: "" });
    await waitFor(() => expect(viewer.closest("[aria-busy]")).toHaveAttribute("aria-busy", "false"));
    return viewer;
  }

  async function openRecentImage(user: User, path: string) {
    const recent = { id: "recent", connection_id: "conn-1", path, file_name: "photo.png", last_opened_at: "2026-01-01T00:00:00Z" };
    vi.mocked(api.searchRecentFiles).mockResolvedValue({ results: [recent] });
    vi.mocked(api.validateRecentFileTarget).mockResolvedValue(entry(path));
    await user.keyboard("{Control>}k{/Control}");
    await user.type(screen.getByPlaceholderText("Quick navigation"), "photo");
    await user.click(await screen.findByRole("option", { name: /photo\.png/ }));
    await act(() => vi.dynamicImportSettled());
    await waitForViewer();
  }

  async function closeViewer(user: User) {
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "" })).not.toBeInTheDocument());
  }

  const selectTab = (user: User, name: RegExp) => user.click(screen.getByRole("button", { name }));
  const run = (user: User, key: string) => user.keyboard(key);

  describe("viewer return", () => {
    it("keeps the results and the focused row through Close, Back, Forward, and Settings without a new scan", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png")]);
      await openFocusedResult(user);
      await closeViewer(user);
      expect(selectedTab()).toContain("Search results 1");
      await waitFor(() => expect(list()).toHaveFocus());

      await act(() => router.navigate(-1));
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowRight" });
      await waitFor(() => expect(router.state.location.search).toContain("b%2Fphoto.png"));
      await waitForViewer();
      await act(() => router.navigate(-1));
      await waitFor(() => expect(router.state.location.search).toContain("a%2Fphoto.png"));
      await act(() => router.navigate(1));
      await waitForViewer();
      await closeViewer(user);
      expect(focusedRow()).toBe("File: photo.png, in b");

      await user.click(screen.getByRole("button", { name: "Open settings" }));
      await waitFor(() => expect(router.state.location.search).toContain("settings"));
      await act(() => router.navigate(-1));
      await waitFor(() => expect(router.state.location.search).not.toContain("settings"));
      expect(selectedTab()).toContain("Search results 1");
      expect(focusedRow()).toBe("File: photo.png, in b");
      expect(api.startFilesystemSearch).toHaveBeenCalledOnce();
    });

    it.each(["fast", "slow"] as const)("rebuilds the gallery from the recorded search with %s metadata", async (speed) => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png"), physical("c/photo.png")]);
      await openFocusedResult(user);
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowRight" });
      await waitFor(() => expect(router.state.location.search).toContain("b%2Fphoto.png"));
      await waitForViewer();
      await closeViewer(user);
      await selectTab(user, /^Test Server 1 —/);
      await startSearch(user, [physical("b/photo.png"), physical("z/photo.png")]);
      expect(selectedTab()).toContain("Search results 2");

      const metadata = deferred<FileEntry>();
      if (speed === "slow") vi.mocked(api.getFileInfo).mockReturnValueOnce(metadata.promise);
      await act(() => router.navigate(-1));
      expect(selectedTab()).toContain("Search results 1");
      if (speed === "slow") {
        expect(screen.queryByRole("dialog", { name: "" })).not.toBeInTheDocument();
        await act(async () => metadata.resolve(entry("b/photo.png")));
      }
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowRight" });
      await waitFor(() => expect(router.state.location.search).toContain("c%2Fphoto.png"));
      await waitForViewer();
      await closeViewer(user);
      expect(selectedTab()).toContain("Search results 1");
      expect(focusedRow()).toBe("File: photo.png, in c");
      expect(api.startFilesystemSearch).toHaveBeenCalledTimes(2);
    });

    it("carries the origin to the new entry when a deletion replaces the image", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png"), physical("c/photo.png")]);
      await openFocusedResult(user);
      const openedKey = router.state.location.key;
      const viewer = await waitForViewer();
      const deleteButton = within(viewer).getByRole("button", { name: /^Delete/ });
      await waitFor(() => {
        // jsdom does not load images, and the viewer enables Delete only for a visible image.
        for (const image of viewer.querySelectorAll("img")) fireEvent.load(image);
        expect(deleteButton).not.toHaveAttribute("aria-disabled", "true");
        expect(deleteButton).toBeEnabled();
      });
      fireEvent.click(deleteButton);
      await user.click(within(await screen.findByRole("dialog", { name: "Delete file" })).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(router.state.location.search).toContain("b%2Fphoto.png"));
      expect(router.state.location.key).not.toBe(openedKey);
      expect(router.state.historyAction).toBe("REPLACE");
      await waitForViewer();
      await closeViewer(user);
      expect(queryRow("File: photo.png, in a")).not.toBeInTheDocument();

      await selectTab(user, /^Test Server 1 —/);
      await startSearch(user, [physical("b/photo.png")]);
      await act(() => router.navigate(-1));
      expect(selectedTab()).toContain("Search results 1");
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowRight" });
      await waitFor(() => expect(router.state.location.search).toContain("c%2Fphoto.png"));
    });

    it("restores the search with Forward after Back reached an entry that was never shown", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      // React shows only the last of two batched navigations. A page reload also leaves earlier entries unknown.
      await act(async () => {
        await Promise.all([router.navigate(`${ROOT}/Documents`), router.navigate(`${ROOT}/Team`)]);
      });
      await waitFor(() => expect(row("File: plan.txt")).toBeInTheDocument());
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png")]);
      await openFocusedResult(user);
      await closeViewer(user);

      await act(() => router.navigate(-1));
      await waitForViewer();
      await act(() => router.navigate(-1));
      await act(() => router.navigate(-1));
      await waitFor(() => expect(row("File: note.txt")).toBeInTheDocument());
      await act(() => router.navigate(1));
      await act(() => router.navigate(1));
      const viewer = await waitForViewer();
      expect(selectedTab()).toContain("Search results 1");
      fireEvent.keyDown(viewer, { key: "ArrowRight" });
      await waitFor(() => expect(router.state.location.search).toContain("b%2Fphoto.png"));
    });

    it.each([
      ["replaced by the next image", true, -1],
      ["passed during rapid image changes", false, -2],
    ])("restores the search for an entry that was %s but never shown", async (_case, replace, delta) => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png"), physical("c/photo.png")]);
      await openFocusedResult(user);
      const imageUrl = (folder: string) => `${ROOT}?file=${encodeURIComponent(`smb/test-server-1/${folder}/photo.png`)}&viewer=image`;
      // The second navigation starts before React shows the first entry.
      await act(async () => {
        await Promise.all([router.navigate(imageUrl("b"), { replace }), router.navigate(replace ? ROOT : imageUrl("c"))]);
      });
      if (!replace) {
        await waitForViewer();
        await closeViewer(user);
      }
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "" })).not.toBeInTheDocument());
      await selectTab(user, /^Test Server 1 —/);
      await startSearch(user, [physical("b/photo.png")]);

      await act(() => router.navigate(delta));
      await waitFor(() => expect(router.state.location.search).toContain("b%2Fphoto.png"));
      expect(selectedTab()).toContain("Search results 1");
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowRight" });
      await waitFor(() => expect(router.state.location.search).toContain("c%2Fphoto.png"));
    });

    it.each(["row removed", "search closed"] as const)("reopens the viewer without a gallery when the %s", async (change) => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png")]);
      await openFocusedResult(user);
      await closeViewer(user);
      if (change === "row removed") {
        await run(user, "{Delete}");
        await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
        // The dialog returns focus to the list when it has closed.
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        expect(queryRow("File: photo.png, in a")).not.toBeInTheDocument();
      } else {
        fireEvent.keyDown(list(), { key: "-", altKey: true });
      }
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png")]);

      await act(() => router.navigate(-1));
      const viewer = await waitForViewer();
      expect(selectedTab()).toContain(change === "row removed" ? "Search results 1" : "Test Server 1");
      fireEvent.keyDown(viewer, { key: "ArrowRight" });
      expect(router.state.location.search).toContain("a%2Fphoto.png");
      await closeViewer(user);
      await waitFor(() => expect(list()).toHaveFocus());
      expect(selectedTab()).toContain(change === "row removed" ? "Search results 1" : "Test Server 1");
    });

    it("selects the search before the metadata request ends and focuses the list after a missing-file error", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png")]);
      await openFocusedResult(user);
      await closeViewer(user);
      await selectTab(user, /^Test Server 1 —/);
      await user.click(row("Folder: Documents"));
      await waitFor(() => expect(router.state.location.pathname).toBe(`${ROOT}/Documents`));

      const metadata = deferred<FileEntry>();
      vi.mocked(api.getFileInfo).mockReturnValueOnce(metadata.promise);
      await act(() => router.navigate(-2));
      expect(selectedTab()).toContain("Search results 1");
      await act(async () => metadata.reject({ response: { status: 404, data: { detail: { code: "file_not_found" } } } }));
      const error = await screen.findByRole("dialog");
      expect(selectedTab()).toContain("Search results 1");
      await user.click(within(error).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(list()).toHaveFocus());
      expect(selectedTab()).toContain("Search results 1");
    });

    it("restores the folder and its gallery for an image that was opened from the folder", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await waitFor(() => expect(row("File: cover.png")).toBeInTheDocument());
      await user.click(row("File: cover.png"));
      await act(() => vi.dynamicImportSettled());
      await waitForViewer();
      await closeViewer(user);
      await startSearch(user, [physical("cover.png"), physical("a/other.png")]);

      await act(() => router.navigate(-1));
      expect(selectedTab()).toContain("Test Server 1");
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowRight" });
      await waitFor(() => expect(new URLSearchParams(router.state.location.search).get("file")).toBe("smb/test-server-1/photo.png"));
    });

    it("keeps a Quick Navigation image alone and does not move focus to an equal result", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("b/photo.png")]);
      await openRecentImage(user, "b/photo.png");
      await closeViewer(user);
      expect(focusedRow()).toBe("File: photo.png, in a");

      await act(() => router.navigate(-1));
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowLeft" });
      expect(router.state.location.search).toContain("b%2Fphoto.png");
      expect(selectedTab()).toContain("Search results 1");
      await closeViewer(user);
      expect(focusedRow()).toBe("File: photo.png, in a");
    });

    it.each([
      ["a Quick Navigation image over a search", "Search results 1"],
      ["a result of a closed search", "Test Server 1"],
    ])("does not share a folder gallery with %s on a direct jump", async (origin, expectedTab) => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await waitFor(() => expect(row("File: photo.png")).toBeInTheDocument());
      await user.click(row("File: photo.png"));
      await act(() => vi.dynamicImportSettled());
      await waitForViewer();
      await closeViewer(user);
      await startSearch(user, [physical("photo.png"), physical("a/zebra.png")]);
      if (expectedTab === "Search results 1") await openRecentImage(user, "photo.png");
      else await openFocusedResult(user);
      await closeViewer(user);
      if (expectedTab !== "Search results 1") fireEvent.keyDown(list(), { key: "-", altKey: true });
      const image = () => new URLSearchParams(router.state.location.search).get("file");

      // Both viewer entries show the same file. Only their origins are different.
      await act(() => router.navigate(-1));
      await waitForViewer();
      await act(() => router.navigate(-2));
      await waitForViewer();
      expect(selectedTab()).toContain("Test Server 1");
      await act(() => router.navigate(2));
      const viewer = await waitForViewer();
      expect(selectedTab(), origin).toContain(expectedTab);
      fireEvent.keyDown(viewer, { key: "ArrowLeft" });
      expect(image()).toBe("smb/test-server-1/photo.png");
      await act(() => router.navigate(-2));
      fireEvent.keyDown(await waitForViewer(), { key: "ArrowLeft" });
      await waitFor(() => expect(image()).toBe("smb/test-server-1/cover.png"));
    });

    it("does not attach the gallery of a ZIP folder to a result of a closed search", async () => {
      vi.mocked(api.listArchiveDirectory).mockResolvedValue({
        archive: { path: "one.zip", size: 100 },
        path: "",
        items: ["x.png", "y.png"].map((name) => ({ name, path: name, type: FileType.FILE, state: "readable" as const, is_hidden: false })),
        page_size: 100,
      });
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(`${ROOT}/one.zip`);
      await waitFor(() => expect(row("File: x.png")).toBeInTheDocument());
      await startSearch(user, [member("one.zip", "x.png"), member("one.zip", "y.png")]);
      await openFocusedResult(user);
      await closeViewer(user);
      fireEvent.keyDown(list(), { key: "-", altKey: true });
      await waitFor(() => expect(row("File: y.png")).toBeInTheDocument());

      await act(() => router.navigate(-1));
      expect(within(await waitForViewer()).queryByRole("button", { name: /next/i })).not.toBeInTheDocument();
      await closeViewer(user);
      expect(row("File: y.png")).toBeInTheDocument();
      // An image that was opened from the same ZIP folder keeps the gallery of the folder.
      await user.click(row("File: x.png"));
      await waitFor(async () => expect(within(await waitForViewer()).getByRole("button", { name: /next/i })).toBeEnabled());
    });

    it("restores the results after a folder was opened from them", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("a/photo.png"), physical("Team", FileType.DIRECTORY)]);
      await run(user, "{ArrowDown}");
      await waitFor(() => expect(focusedRow()).toContain("photo.png"));
      await openFocusedResult(user);
      await closeViewer(user);
      await user.click(row("Folder: Team"));
      await waitFor(() => expect(router.state.location.pathname).toBe(`${ROOT}/Team`));

      await act(() => router.navigate(-1));
      await waitForViewer();
      await closeViewer(user);
      expect(selectedTab()).toContain("Search results 1");
      expect(focusedRow()).toBe("File: photo.png, in a");
    });

    it("restores only the pane of the viewer in dual-pane mode", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Team`);
      await waitFor(() => expect(row("File: plan.txt", 1)).toBeInTheDocument());
      await startSearch(user, [physical("a/photo.png")]);
      await openFocusedResult(user);
      await closeViewer(user);
      await selectTab(user, /^Test Server 1 —/);
      await act(() => router.navigate(`${ROOT}?p2=smb/test-server-1/Documents`));
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());

      await act(() => router.navigate(-2));
      await waitForViewer();
      expect(selectedTab("left")).toContain("Search results 1");
      await closeViewer(user);
      expect(row("File: plan.txt", 1)).toBeInTheDocument();
      expect(focusedRow()).toBe("File: photo.png, in a");
    });
  });

  describe("folder routes", () => {
    it.each(["pointer", "keyboard"] as const)("keeps the folder route when a search is selected by %s", async (method) => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      await startSearch(user, [physical("a/photo.png")]);
      await selectTab(user, /^Test Server 1 —/);
      await user.click(row("Folder: Team"));
      await waitFor(() => expect(router.state.location.pathname).toBe(`${ROOT}/Team`));
      await waitFor(() => expect(row("File: plan.txt")).toBeInTheDocument());

      if (method === "pointer") await selectTab(user, /^Search results 1$/);
      else {
        act(() => list().focus());
        fireEvent.keyDown(list(), { key: "ArrowRight" });
      }
      expect(selectedTab()).toContain("Search results 1");
      await run(user, "{Tab}");
      await waitFor(() => expect(router.state.location.search).toContain("active=2"));
      act(() => list(1).focus());
      await run(user, "{Backspace}");
      await waitFor(() => expect(router.state.location.search).not.toContain("Documents"));

      expect(router.state.location.pathname).toBe(`${ROOT}/Team`);
      expect(selectedTab()).toContain("Search results 1");
      const tabs = readPaneTabHistoryState(router.state.location.state);
      expect(tabs?.leftTabId).toBe(screen.getByTestId("pane-tab-item-left-0").getAttribute("data-tab-id"));
      await selectTab(user, /^Team —/);
      expect(readPaneTabHistoryState(router.state.location.state)?.leftTabId).toBe(tabs?.leftTabId);
    });

    it("shows a different folder in a folder tab on Back and does not move an unrelated tab", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      await user.click(row("Folder: Team"));
      await waitFor(() => expect(row("File: plan.txt")).toBeInTheDocument());
      // Close the tab that showed both folders, and keep an unrelated folder tab.
      fireEvent.keyDown(list(), { key: "+", altKey: true });
      await act(() => router.navigate(`${ROOT}/Documents`));
      await waitFor(() => expect(row("File: note.txt")).toBeInTheDocument());
      fireEvent.click(screen.getByRole("button", { name: /^Close Team tab/ }));
      await startSearch(user, [physical("a/photo.png")]);

      await act(() => router.navigate(-2));
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      expect(selectedTab()).toContain("Test Server 1");
      expect(screen.getByRole("button", { name: /^Documents —/ })).toBeInTheDocument();
      await selectTab(user, /^Search results 1$/);
      expect(row("File: photo.png, in a")).toBeInTheDocument();
    });

    it("keeps the search when the drive list changes", async () => {
      mockPairedCompanion();
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(`${ROOT}/Team`);
      await waitFor(() => expect(row("File: plan.txt")).toBeInTheDocument());
      await startSearch(user, [physical("Team/photo.png")]);
      mockPairedCompanion([PAIRED_DRIVE, { id: "d", name: "Drive D" }]);
      await run(user, "{Control>}{F2}{/Control}");
      expect(selectedTab()).toContain("Search results 1");
      expect(row("File: photo.png")).toBeInTheDocument();
      expect(router.state.location.pathname).toBe(`${ROOT}/Team`);
      expect(api.startFilesystemSearch).toHaveBeenCalledOnce();
    });

    it.each([true, false])("closes the searches of a drive that disappears in the background (search selected: %s)", async (selected) => {
      mockPairedCompanion();
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}/Team?p2=local/c`);
      await waitFor(() => expect(row("Folder: Team", 1)).toBeInTheDocument());
      await startSearch(user, [physical("a/smb.txt")]);
      await startSearch(user, [physical("a/drive.txt")], 1);
      if (!selected) await user.click(within(screen.getByTestId("pane-tab-item-right-0")).getAllByRole("button")[0]!);
      mockPairedCompanion([]);
      await run(user, "{Control>}{F2}{/Control}");
      await waitFor(() => expect(screen.queryByText("drive.txt")).not.toBeInTheDocument());
      expect(screen.getAllByRole("button", { name: /^Search results \d$/ })).toHaveLength(1);
      expect(selectedTab()).toContain("Search results 1");
      expect(row(/smb\.txt/)).toBeInTheDocument();
    });

    it("shows the folder view if the drive of the selected search and of the folder disappears", async () => {
      mockPairedCompanion();
      const user = userEvent.setup();
      await renderBrowserAndFlush("/browse/local/c");
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      await startSearch(user, [physical("a/drive.txt")]);
      const signal = vi.mocked(api.startFilesystemSearch).mock.calls[0]![1];
      mockPairedCompanion([]);
      await run(user, "{Control>}{F2}{/Control}");
      await waitFor(() => expect(screen.queryByRole("button", { name: /^Search results/ })).not.toBeInTheDocument());
      expect(signal.aborted).toBe(true);
      expect(screen.queryByText("drive.txt")).not.toBeInTheDocument();
    });

    it("opens a local result from the inactive pane on its own connection", async () => {
      mockPairedCompanion();
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(`${ROOT}?p2=local/c`);
      await waitFor(() => expect(row("Folder: Team", 1)).toBeInTheDocument());
      act(() => list(1).focus());
      await waitFor(() => expect(router.state.location.search).toContain("active=2"));
      await startSearch(user, [physical("a/photo.png")], 1);
      await act(() => router.navigate(`${ROOT}?p2=smb/test-server-1/Documents`));
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());

      await selectTab(user, /^Search results 1$/);
      await waitFor(() => expect(router.state.location.search).toContain("active=2"));
      expect(router.state.location.search).toContain("Documents");
      await openFocusedResult(user, 1);
      const params = new URLSearchParams(router.state.location.search);
      expect(params.get("file")).toBe("local/c/a/photo.png");
      expect(params.get("active")).toBe("2");
      expect(params.get("p2")).toBe("smb/test-server-1/Documents");
      await closeViewer(user);
      expect(selectedTab("right")).toContain("Search results 1");
    });
  });

  describe("actions", () => {
    const failure = (status: number, code?: string) => ({
      isAxiosError: true,
      message: "Request failed",
      response: { status, data: code ? { detail: { code, message: code } } : {} },
    });
    const confirm = async (user: User, name: string) => {
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name }));
      return dialog;
    };
    const selectAll = async (user: User, pane = 0) => {
      act(() => list(pane).focus());
      await run(user, "{Control>}a{/Control}");
    };
    const listedPaths = () => vi.mocked(api.listDirectory).mock.calls.map(([connectionId, path]) => `${connectionId}:${path}`);

    it("deletes real items once, includes selected descendants, and updates the searches of both panes", async () => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      const results = [physical("a/same.txt"), physical("b/same.txt"), physical("Team", FileType.DIRECTORY), physical("Team/plan.txt")];
      const first = await startSearch(user, results);
      const second = await startSearch(user, [...results, physical("Team2/plan.txt")], 1);
      await waitFor(() => expect(row("File: plan.txt, in Team", 1)).toBeInTheDocument());

      await selectAll(user);
      await run(user, "{Delete}");
      const dialog = await screen.findByRole("dialog");
      for (const path of ["a/same.txt", "b/same.txt", "Team"]) expect(dialog).toHaveTextContent(`Test Server 1:/${path}`);
      expect(dialog).not.toHaveTextContent("plan.txt");
      await confirm(user, "Delete");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      expect(vi.mocked(api.removeFile).mock.calls.map(([, path]) => path)).toEqual(["a/same.txt", "b/same.txt"]);
      expect(vi.mocked(api.deleteItem).mock.calls.map(([, path]) => path)).toEqual(["Team"]);
      expect(queryRow(/same|Team|plan/, 0)).not.toBeInTheDocument();
      expect(within(list(1)).getAllByRole("button", { name: /plan|same|Team/ })).toHaveLength(1);
      await publishTo(first, [physical("Team/late.txt"), physical("Team2/new.txt")]);
      await publishTo(second, [physical("Team/late.txt"), physical("Team2/new.txt")]);
      for (const pane of [0, 1]) {
        expect(queryRow("File: late.txt, in Team", pane)).not.toBeInTheDocument();
        expect(row(/new\.txt/, pane)).toBeInTheDocument();
      }
    });

    it.each(["search", "folder"] as const)("keeps only the failed items after a partial delete in a %s tab", async (source) => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(ROOT);
      await waitFor(() => expect(row("File: cover.png")).toBeInTheDocument());
      const remove = source === "search" ? vi.mocked(api.removeFile) : vi.mocked(api.deleteItem);
      remove.mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(failure(403, "file_access_denied"));
      if (source === "search") await startSearch(user, [physical("a/one.txt"), physical("b/two.txt")]);
      else {
        await run(user, "{End}");
        await waitFor(() => expect(focusedRow()).toBe("File: photo.png"));
        await run(user, "{Insert}{ArrowUp}");
        await waitFor(() => expect(focusedRow()).toBe("File: cover.png"));
        await run(user, "{Insert}");
      }
      const [deletedName, failedName] = source === "search" ? ["one.txt", "two.txt"] : ["cover.png", "photo.png"];
      if (source === "search") await selectAll(user);
      vi.mocked(api.listDirectory).mockClear();
      await run(user, "{Delete}");
      const dialog = await confirm(user, "Delete");
      await waitFor(() => expect(dialog).toHaveTextContent(/do not have permission/));
      expect(dialog).toHaveTextContent(failedName);
      expect(dialog).not.toHaveTextContent(deletedName);
      if (source === "search") {
        expect(queryRow(/one\.txt/)).not.toBeInTheDocument();
      } else await waitFor(() => expect(listedPaths()).toContain("conn-1:"));

      await confirm(user, "Delete");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(remove).toHaveBeenCalledTimes(3);
      expect(remove.mock.calls.filter(([, path]) => path.endsWith(deletedName))).toHaveLength(1);
    });

    it.each([
      ["a file that is now a folder", physical("a/item"), "is now a folder"],
      ["a folder that is now a file", physical("a/item.dir", FileType.DIRECTORY), "is no longer a folder"],
    ])("does not delete %s", async (_case, result, message) => {
      vi.mocked(api.removeFile).mockRejectedValue(failure(400, "not_a_file"));
      const user = userEvent.setup();
      await renderBrowserAndFlush(ROOT);
      await startSearch(user, [result]);
      await run(user, "{Delete}");
      const dialog = await confirm(user, "Delete");
      await waitFor(() => expect(dialog).toHaveTextContent(message));
      expect(api.deleteItem).not.toHaveBeenCalled();
      expect(within(list()).getByText(/item/)).toBeInTheDocument();
    });

    it("asks for a Companion update if an older version cannot delete a single file", async () => {
      mockPairedCompanion();
      vi.mocked(api.removeFile).mockRejectedValue(failure(404));
      const user = userEvent.setup();
      await renderBrowserAndFlush("/browse/local/c");
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      await startSearch(user, [physical("a/old.txt")]);
      await run(user, "{Delete}");
      const dialog = await confirm(user, "Delete");
      await waitFor(() => expect(dialog).toHaveTextContent("Update Sambee Companion to delete files from search results"));
      expect(api.deleteItem).not.toHaveBeenCalled();
    });

    it("does not delete the file that replaced a folder in a folder tab", async () => {
      vi.mocked(api.getFileInfo).mockResolvedValue(entry("Documents"));
      const user = userEvent.setup();
      await renderBrowserAndFlush(ROOT);
      await waitFor(() => expect(row("Folder: Documents")).toBeInTheDocument());
      act(() => list().focus());
      await run(user, "{Delete}");
      const dialog = await confirm(user, "Delete");
      await waitFor(() => expect(dialog).toHaveTextContent("is no longer a folder"));
      expect(api.deleteItem).not.toHaveBeenCalled();
    });

    it("keeps the renamed row, its focus, and its selection in both panes, and uses its new path", async () => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
      const results = [physical("a/photo.png"), physical("z/other.png")];
      const first = await startSearch(user, results);
      await startSearch(user, results, 1);
      act(() => list().focus());
      await waitFor(() => expect(focusedRow()).toContain("other.png"));
      await run(user, "{ArrowDown}");
      await waitFor(() => expect(focusedRow()).toContain("photo.png"));
      await run(user, "{Insert}{F2}");
      const input = within(await screen.findByRole("dialog")).getByRole("textbox");
      await user.clear(input);
      await user.type(input, "zebra.txt{Enter}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(row("File: zebra.txt, in a (selected)")).toHaveAttribute("data-selected", "true"));
      expect(row("File: zebra.txt, in a", 1)).toBeInTheDocument();
      expect(queryRow(/photo\.png/, 1)).not.toBeInTheDocument();

      await publishTo(first, [physical("a/photo.png"), physical("a/zebra.txt")]);
      expect(within(list()).getAllByRole("button", { name: /zebra|photo/ })).toHaveLength(1);
      act(() => list().focus());
      await run(user, "{Delete}");
      await confirm(user, "Delete");
      await waitFor(() => expect(api.removeFile).toHaveBeenCalledExactlyOnceWith("conn-1", "a/zebra.txt"));
    });

    it("renames the focused item if a ZIP member is checked", async () => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(ROOT);
      await startSearch(user, [member("one.zip", "a.txt"), physical("docs/b.txt")]);
      await run(user, "{Insert}{ArrowDown}");
      await waitFor(() => expect(focusedRow()).toContain("b.txt"));
      expect(within(screen.getByTestId("file-operations-toolbar")).getByRole("button", { name: "Rename" })).toBeEnabled();
      await run(user, "{F2}");
      const dialog = await screen.findByRole("dialog", { name: "Rename file" });
      expect(within(dialog).getByRole("textbox", { name: "New name" })).toHaveValue("b.txt");
      expect(dialog).toHaveTextContent("Test Server 1:/docs");
    });

    describe("local shortcuts", () => {
      async function searchForShortcut(user: User, target: string, type: FileType = FileType.FILE) {
        mockPairedCompanion();
        vi.mocked(api.resolveLocalActivation).mockResolvedValue({ drive_id: "c", path: target, item: entry(target, type) });
        const { router } = await renderBrowserAndFlush("/browse/local/c");
        await waitFor(() => expect(row("Folder: Team")).toBeInTheDocument());
        await startSearch(user, [physical("a/app.lnk"), physical("a/photo.png")]);
        return router;
      }

      it("opens the target file in its viewer and returns to the shortcut", async () => {
        const user = userEvent.setup();
        const router = await searchForShortcut(user, "pictures/target.png");
        await openFocusedResult(user);
        expect(new URLSearchParams(router.state.location.search).get("file")).toBe("local/c/pictures/target.png");
        expect(api.resolveLocalActivation).toHaveBeenCalledExactlyOnceWith("local-drive:c", "a/app.lnk");
        await closeViewer(user);
        expect(selectedTab()).toContain("Search results 1");
        expect(focusedRow()).toContain("app.lnk");
      });

      it.each(["{Enter}", "{Shift>}{Enter}{/Shift}"])("opens the target folder in a folder tab with %s", async (key) => {
        const user = userEvent.setup();
        const router = await searchForShortcut(user, "Team", FileType.DIRECTORY);
        await run(user, key);
        await waitFor(() => expect(router.state.location.pathname).toBe("/browse/local/c/Team"));
        await waitFor(() => expect(row("File: plan.txt")).toBeInTheDocument());
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: /^Search results 1$/ })).toBeInTheDocument();
      });

      it("uses the target file in the viewer picker", async () => {
        vi.mocked(api.openLocalFile).mockResolvedValue(undefined);
        const user = userEvent.setup();
        await searchForShortcut(user, "tools/app.exe");
        await run(user, "{Shift>}{Enter}{/Shift}");
        const picker = await screen.findByRole("dialog", { name: "Choose Viewer" });
        expect(within(picker).getByDisplayValue("app.exe")).toBeInTheDocument();
        await user.click(within(picker).getByRole("option", { name: /Open in native app/ }));
        await user.click(within(picker).getByRole("button", { name: "Open" }));
        await waitFor(() => expect(api.openLocalFile).toHaveBeenCalledExactlyOnceWith("local-drive:c", "tools/app.exe", expect.anything()));
        expect(api.resolveLocalActivation).toHaveBeenCalledOnce();
      });

      it("ignores a target that arrives after another tab was selected", async () => {
        const user = userEvent.setup();
        const router = await searchForShortcut(user, "pictures/target.png");
        const resolution = deferred<Awaited<ReturnType<typeof api.resolveLocalActivation>>>();
        vi.mocked(api.resolveLocalActivation).mockReturnValueOnce(resolution.promise);
        await run(user, "{Enter}");
        await user.click(within(screen.getByTestId("pane-tab-item-left-0")).getAllByRole("button")[0]!);
        await act(async () => resolution.resolve({ drive_id: "c", path: "pictures/target.png", item: entry("pictures/target.png") }));
        expect(router.state.location.search).not.toContain("file=");
        expect(selectedTab()).not.toContain("Search results");
      });
    });

    it("copies items from different folders and keeps their rows", async () => {
      vi.mocked(api.copyItem).mockResolvedValue(completedTransferResult);
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());
      await startSearch(user, [physical("a/one.txt"), physical("b/two.txt")]);
      await selectAll(user);
      await run(user, "{F5}");
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Test Server 1:/a/one.txt");
      expect(dialog).toHaveTextContent("Test Server 1:/b/two.txt");
      vi.mocked(api.listDirectory).mockClear();
      await confirm(user, "Copy");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(vi.mocked(api.copyItem).mock.calls.map(([, source, target]) => [source, target])).toEqual([
        ["a/one.txt", "Documents/one.txt"],
        ["b/two.txt", "Documents/two.txt"],
      ]);
      expect(row(/one\.txt/)).toBeInTheDocument();
      await waitFor(() => expect(listedPaths()).toContain("conn-1:Documents"));
    });

    it("moves items and removes only the rows of confirmed sources", async () => {
      vi.mocked(api.moveItem)
        .mockResolvedValueOnce({ ...completedTransferResult, effects: { source: "mutated", destination: "mutated" } })
        .mockResolvedValueOnce({
          status: "completed_with_source_retained",
          replaced: false,
          effects: { source: "unchanged", destination: "mutated" },
          error: { code: "source_delete_failed", detail: "" },
        })
        .mockResolvedValueOnce(cancelledTransferResult);
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());
      await startSearch(user, [physical("a/one.txt"), physical("b/two.txt"), physical("c/three.txt")]);
      await selectAll(user);
      await run(user, "{F6}");
      await confirm(user, "Move");
      await waitFor(() => expect(api.moveItem).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(within(list()).queryByText("one.txt")).not.toBeInTheDocument());
      expect(within(list()).getByText("two.txt")).toBeInTheDocument();
      expect(within(list()).getByText("three.txt")).toBeInTheDocument();
    });

    it("blocks a batch if an item is already in the destination", async () => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());
      await startSearch(user, [physical("a/one.txt"), physical("Documents/note.txt")]);
      await selectAll(user);
      await run(user, "{F5}");
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Some selected items are already in the destination directory");
      expect(within(dialog).getByRole("button", { name: "Copy" })).toBeDisabled();
    });

    it("extracts a ZIP result next to its real source in single-pane mode", async () => {
      vi.mocked(api.prepareArchiveOperation).mockRejectedValue(failure(500));
      const user = userEvent.setup();
      await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("deep/folder/bundle.zip")]);
      await run(user, "{Alt>}{F9}{/Alt}");
      expect(await screen.findByRole("dialog")).toHaveTextContent("Test Server 1:/deep/folder/bundle.zip");
      await confirm(user, "Extract");
      await waitFor(() =>
        expect(api.prepareArchiveOperation).toHaveBeenCalledWith(
          expect.objectContaining({ source_path: "deep/folder/bundle.zip", destination_path: "deep/folder/bundle" })
        )
      );
    });

    it.each([
      ["different folders", ["x/a.txt", "y/a.txt"], undefined],
      ["the same folder", ["x/a.txt", "x/b.txt"], "x"],
      ["one folder", ["x/a.txt"], "x"],
    ])("copies ZIP members from %s with the extraction flow", async (_case, paths, basePath) => {
      vi.mocked(api.prepareArchiveOperation).mockRejectedValue(failure(500));
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());
      await startSearch(
        user,
        paths.map((path) => member("deep/one.zip", path))
      );
      await selectAll(user);
      await run(user, "{F5}");
      const dialog = await screen.findByRole("dialog");
      for (const text of ["Test Server 1:/deep/one.zip", ...paths]) expect(dialog).toHaveTextContent(text);
      await confirm(user, "Extract");
      await waitFor(() => expect(api.prepareArchiveOperation).toHaveBeenCalledOnce());
      const request = vi.mocked(api.prepareArchiveOperation).mock.calls[0]?.[0];
      expect(request).toMatchObject({ source_path: "deep/one.zip", destination_path: "Documents", selected_member_paths: paths });
      expect(request?.member_base_path).toBe(basePath);
      expect(api.copyItem).not.toHaveBeenCalled();
    });

    it.each([
      ["a mixed selection", [physical("a.txt"), member("one.zip", "b.txt")]],
      ["members of two ZIP files", [member("one.zip", "b.txt"), member("two.zip", "b.txt")]],
    ])("explains why %s cannot be copied", async (_case, results) => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());
      await startSearch(user, results);
      await selectAll(user);
      await run(user, "{F5}");
      expect(await screen.findByText("Select only items outside ZIP files, or only items from one ZIP file.")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      await run(user, "{Delete}");
      expect(await screen.findByText(/Items inside a ZIP file cannot be changed/)).toBeInTheDocument();
    });

    it("never writes to a results tab", async () => {
      const user = userEvent.setup();
      await renderBrowserAndFlush(`${ROOT}?p2=smb/test-server-1/Documents`);
      await waitFor(() => expect(row("File: note.txt", 1)).toBeInTheDocument());
      await startSearch(user, [physical("bundle.zip")]);
      for (const key of ["{F7}", "{Shift>}{F7}{/Shift}", "{Alt>}{F5}{/Alt}"]) {
        await run(user, key);
        expect(await screen.findByText(/not available in search results/)).toBeInTheDocument();
      }
      const toolbar = screen.getByTestId("file-operations-toolbar");
      expect(within(toolbar).getByRole("button", { name: "Upload" })).toBeDisabled();
      expect(within(toolbar).getByRole("button", { name: "New folder" })).toBeDisabled();

      act(() => list(1).focus());
      await waitFor(() => expect(within(toolbar).getByRole("button", { name: "New folder" })).toBeEnabled());
      for (const key of ["{F5}", "{F6}", "{Alt>}{F5}{/Alt}"]) {
        await run(user, key);
        expect(await screen.findByText(/Search results cannot receive files/)).toBeInTheDocument();
      }
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it("opens the real parent folder of a result and focuses the item", async () => {
      const user = userEvent.setup();
      const { router } = await renderBrowserAndFlush(ROOT);
      await startSearch(user, [physical("Team/plan.txt")]);
      await run(user, "{Control>}p{/Control}");
      await user.type(await screen.findByPlaceholderText("Run a command"), "containing");
      await user.click(await screen.findByText("Open Containing Folder"));
      await waitFor(() => expect(router.state.location.pathname).toBe(`${ROOT}/Team`));
      await waitFor(() => expect(focusedRow()).toBe("File: plan.txt"));
      expect(screen.getByRole("button", { name: /^Search results 1$/ })).toBeInTheDocument();
    });
  });
});
