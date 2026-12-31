import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { keepBase, textFileSaved } from "../../bases/keptBase";
import type { NotesBaseSource } from "../../bases/notesBaseSource";
import type { LinkedFile, ViewerNavigation } from "../../hooks/useRoutedViewerEditing";
import api from "../../services/api";
import { authSession } from "../../services/authSession";
import { createMockAuthToken } from "../../test/fixtures/users";
import { type ApiMock, setupSuccessfulApiMocks } from "../../test/helpers";
import { type FileEntry, FileType } from "../../types";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import { mockDirectoryListing, renderBrowserAndFlush } from "./FileBrowser.test.utils";

/** One entry for each source that a base viewer created. */
const { sources } = vi.hoisted(() => ({ sources: [] as { dispose: () => void; fileChanged: () => void }[] }));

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
  default: viewerMock("note", [{ path: "Second.md", viewerId: "markdown" }]),
}));
vi.mock("../../components/Viewer/TextEditor", () => ({ default: viewerMock("text", []) }));
vi.mock("../../components/Viewer/BaseViewer", () => {
  const Viewer = viewerMock("base", [
    { path: "First.md", viewerId: "markdown" },
    { path: "Projects.base", viewerId: "text" },
  ]);
  return {
    default: (props: ViewerComponentProps) => {
      keepBase({ connectionId: props.connectionId, path: props.path }, () => {
        const source = { dispose: vi.fn(), fileChanged: vi.fn() };
        sources.push(source);
        return source as unknown as NotesBaseSource;
      });
      return <Viewer {...props} />;
    },
  };
});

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
    // The table reads the base again only if the user saved this file.
    textFileSaved({ connectionId: "conn-1", path: "Other.base" });
    expect(sources[0]?.fileChanged).not.toHaveBeenCalled();
    textFileSaved({ connectionId: "conn-1", path: "Projects.base" });
    expect(sources[0]?.fileChanged).toHaveBeenCalledOnce();

    await click("Close viewer");
    await expectViewer("base", "Projects.base");
    expect(sources).toHaveLength(1);
    expect(sources[0]?.dispose).not.toHaveBeenCalled();
    await click("Close viewer");
    await expectFileList();
    expect(sources[0]?.dispose).toHaveBeenCalledTimes(1);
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
