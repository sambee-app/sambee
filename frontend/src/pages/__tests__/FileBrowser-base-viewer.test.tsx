import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BaseDraft } from "../../bases/baseDraft";
import { keepBase } from "../../bases/keptBase";
import type { NotesBaseSource } from "../../bases/notesBaseSource";
import type { LinkedFile, ViewerLeaveGuard, ViewerNavigation } from "../../hooks/useRoutedViewerEditing";
import api from "../../services/api";
import { authSession } from "../../services/authSession";
import { createMockAuthToken } from "../../test/fixtures/users";
import { type ApiMock, setupSuccessfulApiMocks } from "../../test/helpers";
import { type FileEntry, FileType } from "../../types";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import { mockDirectoryListing, renderBrowserAndFlush } from "./FileBrowser.test.utils";

/** One entry for each source that a base viewer created. `cellGuard` is the guard of the open base for unsaved cells. */
const { sources, saveBase, cellGuard } = vi.hoisted(() => ({
  sources: [] as { dispose: () => void; draft: BaseDraft }[],
  saveBase: vi.fn(),
  cellGuard: { shouldBlock: vi.fn(() => false), requestLeave: vi.fn<ViewerLeaveGuard["requestLeave"]>() },
}));

vi.mock("../../services/api");
vi.mock("@tanstack/react-virtual", () => import("../../__mocks__/@tanstack/react-virtual"));

function FileButtons({ connectionId, navigation, files }: { connectionId: string; navigation?: ViewerNavigation; files: FileButton[] }) {
  return files.map(({ path, viewerId }) => (
    <button type="button" key={path} onClick={() => navigation?.onOpenFile?.({ connectionId, path, viewerId })}>
      {`Open ${path}`}
    </button>
  ));
}
type FileButton = Pick<LinkedFile, "path" | "viewerId">;

const viewerMock = (testId: string, files: FileButton[]) => (props: ViewerComponentProps) => (
  <div role="dialog" data-testid={testId} data-path={props.path}>
    <FileButtons {...props} files={files} />
    <button type="button" onClick={props.onClose}>
      Close viewer
    </button>
    {props.onDeleteRequest && (
      <button type="button" onClick={props.onDeleteRequest}>
        Delete viewed file
      </button>
    )}
  </div>
);

vi.mock("../../components/Viewer/MarkdownViewer", () => ({
  default: viewerMock("note", [
    { path: "Second.md", viewerId: "markdown" },
    { path: "Other.base", viewerId: "base" },
  ]),
}));
vi.mock("../../components/Viewer/TextEditor", () => ({ default: viewerMock("text", []) }));
vi.mock("../../components/Viewer/BaseViewer", async () => {
  const { useEffect } = await import("react");
  const { BaseDraft } = await import("../../bases/baseDraft");
  const Viewer = viewerMock("base", [
    { path: "First.md", viewerId: "markdown" },
    { path: "Projects.base", viewerId: "text" },
  ]);
  return {
    default: (props: ViewerComponentProps) => {
      keepBase({ connectionId: props.connectionId, path: props.path }, () => {
        const draft = new BaseDraft({ save: saveBase, show: () => {} });
        draft.fileRead({ text: BASE, revision: "1", isUtf8: true }, draft.file);
        const source = { dispose: vi.fn(), draft };
        sources.push(source);
        return source as unknown as NotesBaseSource;
      });
      const onGuardChange = props.navigation?.onGuardChange;
      useEffect(() => {
        onGuardChange?.(cellGuard);
        return () => onGuardChange?.(null);
      }, [onGuardChange]);
      return <Viewer {...props} />;
    },
  };
});

const BASE = "views:\n  - type: table\n    name: All\n";
const file = (name: string, mime_type?: string): FileEntry => ({
  name,
  path: name,
  type: FileType.FILE,
  mime_type,
  size: 20,
  modified_at: "2026-01-01T00:00:00Z",
  is_readable: true,
  is_hidden: false,
});
const DIRECTORY = "/browse/smb/test-server-1";
const click = async (name: string | RegExp) => {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
  });
};
const expectViewer = (testId: string, path: string) => waitFor(() => expect(screen.getByTestId(testId)).toHaveAttribute("data-path", path));
const expectFileList = () => waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

describe("a note that a base opened", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cellGuard.shouldBlock.mockReturnValue(false);
    sources.length = 0;
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", token_type: "bearer" }), false);
    setupSuccessfulApiMocks(api as unknown as ApiMock);
    vi.mocked(api.listDirectory).mockResolvedValue({
      ...mockDirectoryListing,
      items: [...mockDirectoryListing.items, file("Projects.base"), file("First.md", "text/markdown")],
    });
    vi.mocked(api.getFileInfo).mockResolvedValue({ type: FileType.FILE, size: 20, mime_type: "text/markdown" } as never);
  });

  const openNote = async () => {
    const { router } = await renderBrowserAndFlush(DIRECTORY);
    await click(/file: projects\.base/i);
    await expectViewer("base", "Projects.base");
    await click("Open First.md");
    await expectViewer("note", "First.md");
    return router;
  };

  it("returns to the base, also after a link to another note, and then to the file list", async () => {
    await openNote();
    await click("Open Second.md");
    await expectViewer("note", "Second.md");
    vi.mocked(api.getFileInfo).mockClear();
    await click("Close viewer");
    await expectViewer("base", "Projects.base");
    // The return does not wait for the server, and it uses the same data.
    expect(api.getFileInfo).not.toHaveBeenCalled();
    expect(sources).toHaveLength(1);
    expect(sources[0]?.dispose).not.toHaveBeenCalled();

    await click("Close viewer");
    await expectFileList();
    expect(sources[0]?.dispose).toHaveBeenCalledTimes(1);
    await click(/file: projects\.base/i);
    await expectViewer("base", "Projects.base");
    expect(sources).toHaveLength(2);
  });

  it("returns to the base with Back, and keeps the return target with Forward", async () => {
    const router = await openNote();
    await act(() => router.navigate(-1));
    await expectViewer("base", "Projects.base");
    expect(sources).toHaveLength(1);
    await act(() => router.navigate(1));
    await expectViewer("note", "First.md");
    await click("Close viewer");
    await expectViewer("base", "Projects.base");
    expect(sources).toHaveLength(1);
    await click("Close viewer");
    await expectFileList();
  });

  it("returns to the base after the deletion of the note", async () => {
    vi.mocked(api.removeFile).mockResolvedValue(undefined);
    const router = await openNote();
    await click("Delete viewed file");
    const dialog = await screen.findByRole("dialog", { name: "Delete file" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    });
    await expectViewer("base", "Projects.base");
    expect(router.state.historyAction).toBe("REPLACE");
    expect(sources).toHaveLength(1);
    expect(sources[0]?.dispose).not.toHaveBeenCalled();
  });

  it("returns to the base if the note does not open", async () => {
    await renderBrowserAndFlush(DIRECTORY);
    await click(/file: projects\.base/i);
    await expectViewer("base", "Projects.base");
    vi.mocked(api.getFileInfo).mockRejectedValue({ response: { status: 404, data: { detail: { code: "file_not_found" } } } });
    await click("Open First.md");
    await click("Close");
    await waitFor(() => expect(screen.getAllByRole("dialog")).toEqual([screen.getByTestId("base")]));
    expect(sources).toHaveLength(1);
  });

  it("returns from the text of the base to the same table, and then to the file list", async () => {
    await renderBrowserAndFlush(DIRECTORY);
    await click(/file: projects\.base/i);
    await click("Open Projects.base");
    await expectViewer("text", "Projects.base");
    await click("Close viewer");
    await expectViewer("base", "Projects.base");
    expect(sources).toHaveLength(1);
    expect(sources[0]?.dispose).not.toHaveBeenCalled();
    await click("Close viewer");
    await expectFileList();
    expect(sources[0]?.dispose).toHaveBeenCalledTimes(1);
  });

  describe("with unsaved changes of the view", () => {
    const openBase = async () => {
      const { router } = await renderBrowserAndFlush(DIRECTORY);
      await click(/file: projects\.base/i);
      await expectViewer("base", "Projects.base");
      return router;
    };
    const draft = () => sources[0]?.draft as BaseDraft;
    const changeView = () => act(() => void draft().change({ type: "rename-view", view: 0, name: "Mine" }));
    const sortView = () => act(() => void draft().change({ type: "sort", view: 0, sort: [{ columnId: "file.name", descending: false }] }));
    const question = () => screen.findByRole("dialog", { name: "Unsaved changes" });
    const isAsked = () => screen.queryByRole("dialog", { name: "Unsaved changes" }) !== null;
    const answer = async (name: string) => {
      const dialog = await question();
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name }));
      });
      await waitFor(() => expect(isAsked()).toBe(false));
    };
    /** Asks the browser like a closed tab. Returns true if the browser warns the user. */
    const closeTab = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

    beforeEach(() => {
      saveBase.mockResolvedValue({ status: "saved", revision: "2" });
    });

    it("keeps them while the user reads notes, and returns without a question", async () => {
      const router = await openNote();
      changeView();
      await click("Open Second.md");
      await expectViewer("note", "Second.md");
      await act(() => router.navigate(-2));
      await expectViewer("base", "Projects.base");
      await act(() => router.navigate(1));
      await expectViewer("note", "First.md");
      await click("Close viewer");
      await expectViewer("base", "Projects.base");
      expect(isAsked()).toBe(false);
      expect(draft().getState().changes).not.toBeNull();
      expect(sources).toHaveLength(1);
      expect(sources[0]?.dispose).not.toHaveBeenCalled();
    });

    it("asks before the user goes from a note to a folder", async () => {
      const router = await openNote();
      changeView();
      await act(() => router.navigate(DIRECTORY));
      expect(await question()).toHaveTextContent("Do you want to save your changes to the base Projects?");
      await answer("Cancel");
      await expectViewer("note", "First.md");
      expect(draft().getState().changes).not.toBeNull();

      await act(() => router.navigate(DIRECTORY));
      await answer("Save");
      await expectFileList();
      expect(saveBase).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("name: Mine"), expect.objectContaining({ text: BASE }));
      expect(sources[0]?.dispose).toHaveBeenCalledOnce();
    });

    it("asks before a link in a note opens another base, because only one base stays in memory", async () => {
      await openNote();
      changeView();
      await click("Open Other.base");
      await answer("Discard");
      await expectViewer("base", "Other.base");
      expect(saveBase).not.toHaveBeenCalled();
      expect(sources).toHaveLength(2);
    });

    it("asks before the base closes", async () => {
      await openBase();
      changeView();
      await click("Close viewer");
      // The table of the base shows the question, and this test has no table.
      expect(draft().getState().isAsking).toBe(true);
      await expectViewer("base", "Projects.base");
      await act(async () => draft().discard());
      await expectFileList();
    });

    it("lets the browser warn before the tab closes, also in a note", async () => {
      await openNote();
      expect(closeTab()).toBe(false);
      changeView();
      expect(closeTab()).toBe(true);
      await click("Close viewer");
      await expectViewer("base", "Projects.base");
      expect(closeTab()).toBe(true);
      act(() => draft().reset());
      await click("Close viewer");
      await expectFileList();
      expect(closeTab()).toBe(false);
    });

    it.each([
      ["failed", { status: "failed", problem: { kind: "connection" } }],
      ["found another version", { status: "changed", current: { text: `${BASE}# Changed\n`, revision: "3", isUtf8: true } }],
    ])("asks about a new sort order if the user saved it, but the save in the background %s", async (_name, result) => {
      let end = (_result: unknown) => {};
      saveBase.mockReturnValueOnce(
        new Promise((resolve) => {
          end = resolve;
        })
      );
      await openBase();
      sortView();
      act(() => void draft().save());
      await click("Open First.md");
      await expectViewer("note", "First.md");
      expect(closeTab()).toBe(true);
      await act(async () => end(result));
      expect(closeTab()).toBe(true);
      await click("Close viewer");
      await expectViewer("base", "Projects.base");
      await click("Close viewer");
      expect(draft().getState().isAsking).toBe(true);
      await act(async () => draft().discard());
      await expectFileList();
    });

    it.each([
      ["large", changeView],
      ["small", sortView],
    ])("loses %s changes only when the text of the base opens", async (size, change) => {
      await openBase();
      change();
      const changed = draft().text;
      /** The user confirms the question about the view, and then decides about the cells that are not saved. */
      const openText = async (answerCells: "proceed" | "reset") => {
        cellGuard.shouldBlock.mockReturnValue(true);
        cellGuard.requestLeave.mockClear();
        await click("Open Projects.base");
        if (size === "large") await act(async () => draft().discard());
        expect(cellGuard.requestLeave).toHaveBeenCalledOnce();
        expect(draft().text).toBe(changed);
        cellGuard.shouldBlock.mockReturnValue(false);
        await act(async () => cellGuard.requestLeave.mock.calls[0]?.[0][answerCells]());
      };
      await openText("reset");
      await expectViewer("base", "Projects.base");
      expect(draft().text).toBe(changed);
      expect(draft().getState().changes).not.toBeNull();

      await openText("proceed");
      await expectViewer("text", "Projects.base");
      expect(draft().text).toBe(BASE);
      await click("Close viewer");
      await expectViewer("base", "Projects.base");
      expect(sources).toHaveLength(1);
      expect(draft().getState().changes).toBeNull();
    });

    it("loses a new sort order without a question if the text of the base opens", async () => {
      await openBase();
      sortView();
      await click("Open Projects.base");
      await expectViewer("text", "Projects.base");
      expect(draft().getState()).toMatchObject({ changes: null, isAsking: false });
      await click("Close viewer");
      await expectViewer("base", "Projects.base");
      expect(draft().text).toBe(BASE);
    });

    it("keeps them if the user stays because of cells that are not saved", async () => {
      await openBase();
      changeView();
      const changed = draft().text;
      cellGuard.shouldBlock.mockReturnValue(true);
      await click("Close viewer");
      await act(async () => draft().discard());
      await act(async () => cellGuard.requestLeave.mock.calls[0]?.[0].reset());
      await expectViewer("base", "Projects.base");
      expect(draft().text).toBe(changed);
      expect(closeTab()).toBe(true);
    });

    it("loses a new sort order without a question", async () => {
      const router = await openNote();
      sortView();
      expect(closeTab()).toBe(false);
      await act(() => router.navigate(DIRECTORY));
      await expectFileList();
      expect(saveBase).not.toHaveBeenCalled();
    });
  });

  it("closes to the file list after a direct link to the note", async () => {
    const { router } = await renderBrowserAndFlush(DIRECTORY);
    await act(() => router.navigate("?file=smb%2Ftest-server-1%2FFirst.md&viewer=markdown"));
    await expectViewer("note", "First.md");
    await click("Close viewer");
    await expectFileList();
  });

  it("shows a base in an archive as text", async () => {
    vi.mocked(api.listArchiveDirectory).mockResolvedValue({
      archive: { path: "notes.zip", size: 1 },
      path: "",
      items: [{ name: "Projects.base", path: "Projects.base", type: FileType.FILE, state: "readable", is_hidden: false }],
      total: 1,
      page_size: 100,
    } as never);
    vi.mocked(api.getFileInfo).mockResolvedValue({ type: FileType.FILE } as never);
    await renderBrowserAndFlush(`${DIRECTORY}/notes.zip`);
    await click(/file: projects\.base/i);
    await waitFor(() => expect(screen.getByTestId("text")).toBeInTheDocument());
    expect(sources).toHaveLength(0);
  });
});
