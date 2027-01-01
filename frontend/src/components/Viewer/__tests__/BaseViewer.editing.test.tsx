import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode, useState } from "react";
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBase } from "../../../bases/keptBase";
import type { BaseViewProps } from "../../../bases/ui/BaseView";
import { type ViewerLeaveGuard, WorkspaceNavigationGuard } from "../../../hooks/useRoutedViewerEditing";
import { ContentProviderRegistryContext } from "../../../pages/FileBrowser/contentProviders";
import apiService, { ExpiredEditLockError } from "../../../services/api";
import { FileChangedError } from "../../../services/fileRevision";
import { createStorageBackedTestContentProviderRegistry } from "../../../test/helpers";
import { FileType } from "../../../types";
import BaseViewer from "../BaseViewer";

/** Tests how Sambee locks, reads, and writes a base. The table is a stand-in with one button for each action. */

const PATH = "Vault/Projects.base";
const SAVED = `# The team uses this base
filters:
  or:
    - status == "Open"
    - and: [budget > 10, file.ext == "md"] # nested
views:
  - type: table
    name: All
    order: [file.name, status]
pluginSetting: { keep: true }
`;
/** The change that the "Add column" button makes. */
const withColumn = (text: string) => text.replace("order: [file.name, status]", "order: [file.name, status, budget]");
const MINE = withColumn(SAVED);
const THEIRS = SAVED.replace("name: All", "name: Everything");

const { sources, FakeSource } = vi.hoisted(() => {
  const created: InstanceType<typeof Source>[] = [];
  class Source {
    hasUnsavedCells = false;
    failedEdits = 0;
    saves = Promise.resolve();
    showDraft = vi.fn();
    endDraft = vi.fn();
    dispose = vi.fn();
    propertyNames = async () => [];
    constructor() {
      created.push(this);
    }
    discardFailedEdits = vi.fn(() => {
      this.failedEdits = 0;
      this.hasUnsavedCells = false;
    });
    savesSettled = () => this.saves;
  }
  return { sources: created, FakeSource: Source };
});

vi.mock("../../../bases/notesBaseSource", () => ({ NotesBaseSource: FakeSource }));
vi.mock("../../../pages/FileBrowser/viewerPreferences", () => ({ findViewerId: async () => "markdown" }));
vi.mock("../../../bases/ui/BaseView", () => ({
  BaseView: ({ editing, onOpenNote }: BaseViewProps) => (
    <div>
      <output aria-label="Columns">{editing?.base?.views?.[0]?.order?.join(" ") ?? "not in Edit view"}</output>
      <output aria-label="State">
        {[editing?.isDirty && "changed", editing?.isSaving && "saving", editing?.isReadOnly && "read only"].filter(Boolean).join(", ")}
      </output>
      <button type="button" disabled={!editing?.canStart && !editing?.canRetry} onClick={editing?.start}>
        Edit view
      </button>
      <button
        type="button"
        disabled={!editing?.canChange}
        onClick={() => editing?.change({ type: "show-column", view: 0, columnId: "note.budget" })}
      >
        Add column
      </button>
      <button type="button" onClick={editing?.save}>
        Save view
      </button>
      <button type="button" onClick={editing?.leave}>
        Leave
      </button>
      <button type="button" onClick={() => onOpenNote("Vault/A.md")}>
        Note
      </button>
    </div>
  ),
}));

const registry = createStorageBackedTestContentProviderRegistry();

interface PageProps {
  connectionId: string;
  isReadOnly: boolean;
}

function Page({ connectionId, isReadOnly }: PageProps) {
  const { search } = useLocation();
  const navigate = useNavigate();
  const [guard, setGuard] = useState<ViewerLeaveGuard | null>(null);
  const parameters = new URLSearchParams(search);
  const go = (changes: Record<string, string>, replace = false) =>
    void navigate({ search: new URLSearchParams({ ...Object.fromEntries(parameters), ...changes }).toString() }, { replace });
  return (
    <ContentProviderRegistryContext.Provider value={registry}>
      {guard ? <WorkspaceNavigationGuard guard={guard} /> : null}
      {parameters.get("viewer") === "base" ? (
        <BaseViewer
          connectionId={connectionId}
          path={PATH}
          isReadOnly={isReadOnly}
          onClose={vi.fn()}
          navigation={{
            mode: parameters.get("mode") === "edit" ? "edit" : "view",
            onGuardChange: setGuard,
            onModeChange: (mode, replace) => {
              if (mode !== (parameters.get("mode") ?? "view")) go({ mode }, replace);
            },
            onOpenFile: ({ path, viewerId }) => go({ file: `smb/demo/${path}`, viewer: viewerId, mode: "view" }),
          }}
        />
      ) : (
        <p>The note</p>
      )}
    </ContentProviderRegistryContext.Provider>
  );
}

function open({ mode = "view", isReadOnly = false, connectionId = "smb-1" } = {}) {
  const search = new URLSearchParams({ file: `smb/demo/${PATH}`, viewer: "base", mode }).toString();
  const router = createMemoryRouter([{ path: "/viewer", element: <Page connectionId={connectionId} isReadOnly={isReadOnly} /> }], {
    initialEntries: [{ pathname: "/viewer", search }],
  });
  const { unmount } = render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>
  );
  const [source] = sources;
  if (!source) throw new Error("Expected a source");
  const user = userEvent.setup();
  const click = (name: string) => user.click(screen.getByRole("button", { name }));
  const answer = async (dialog: string, button: string) =>
    user.click(within(await screen.findByRole("dialog", { name: dialog })).getByRole("button", { name: button }));
  return { router, source, unmount, click, answer };
}

const columns = () => screen.getByLabelText("Columns").textContent;
const state = () => screen.getByLabelText("State").textContent;
const mode = (router: ReturnType<typeof open>["router"]) => new URLSearchParams(router.state.location.search).get("mode");
const isShown = (dialog: string) => screen.queryByRole("dialog", { name: dialog }) !== null;
const ready = (name: string) => waitFor(() => expect(screen.getByRole("button", { name })).toBeEnabled());
const WITH_BUDGET = "file.name status budget";
const QUESTION = "Unsaved changes";
const CONFLICT = "File changed";

async function edit(options?: Parameters<typeof open>[0]) {
  const opened = open(options);
  await opened.click("Edit view");
  await ready("Add column");
  return opened;
}

/** **Edit view** with one unsaved change. */
async function change(connectionId?: string) {
  const opened = await edit({ connectionId });
  await opened.click("Add column");
  expect(columns()).toBe(WITH_BUDGET);
  return opened;
}

/** The file on the server. Each write makes a new version. */
let file: { text: string; revision: number };
const changeFile = (text: string) => {
  file = { text, revision: file.revision + 1 };
};

beforeEach(() => {
  sources.length = 0;
  file = { text: SAVED, revision: 1 };
  let locks = 0;
  vi.spyOn(apiService, "supportsEditLocks").mockReturnValue(true);
  vi.spyOn(apiService, "acquireEditLock").mockImplementation(async () => ({
    lock_id: `lock-${++locks}`,
    lock_capability: "capability",
    operation_id: "operation",
    file_path: PATH,
    locked_by: "anna",
    locked_at: "2026-12-01T12:00:00Z",
    revision: String(file.revision),
  }));
  vi.spyOn(apiService, "releaseEditLock").mockResolvedValue();
  vi.spyOn(apiService, "getFileInfo").mockImplementation(async (_connection, path) => ({
    path,
    name: path,
    type: FileType.FILE,
    is_readable: true,
    is_hidden: false,
    revision: String(file.revision),
  }));
  vi.spyOn(apiService, "getFileContent").mockImplementation(async (_connection, _path, options) => {
    options?.onRevision?.(String(file.revision));
    return file.text;
  });
  vi.spyOn(apiService, "writeTextWithEditLock").mockImplementation(async (_connection, _path, text, _lock, options) => {
    if (options?.expectedRevision !== String(file.revision)) throw new FileChangedError(String(file.revision));
    changeFile(text);
    return { revision: String(file.revision) };
  });
});
afterEach(() => {
  // The viewer releases its lock.
  cleanup();
  releaseBase();
  vi.restoreAllMocks();
});

describe("start of Edit view", () => {
  it("locks the base, and releases it at the end", async () => {
    const { router, source, click } = await edit();
    expect(mode(router)).toBe("edit");
    expect(columns()).toBe("file.name status");
    expect(source.showDraft).toHaveBeenLastCalledWith(SAVED);
    expect(apiService.acquireEditLock).toHaveBeenCalledExactlyOnceWith("smb-1", PATH);
    await click("Leave");
    await waitFor(() => expect(columns()).toBe("not in Edit view"));
    expect(mode(router)).toBe("view");
    expect(source.endDraft).toHaveBeenLastCalledWith(SAVED);
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
    expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
  });

  it("starts with the address, and repeats the mount of Strict Mode without a second lock", async () => {
    const { router } = open({ mode: "edit" });
    await ready("Add column");
    expect(mode(router)).toBe("edit");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
  });

  it("does not start if another person has the lock, and the user can try again", async () => {
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    const { router, click } = open({ mode: "edit" });
    await screen.findByText(/open for editing in another place/);
    await waitFor(() => expect(mode(router)).toBe("view"));
    expect(columns()).toBe("not in Edit view");
    await click("Edit view");
    await ready("Add column");
  });

  it("does not offer Edit view on a read-only connection", async () => {
    const { router } = open({ mode: "edit", isReadOnly: true });
    await waitFor(() => expect(mode(router)).toBe("view"));
    expect(screen.getByRole("button", { name: "Edit view" })).toBeDisabled();
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
  });

  it.each([
    { problem: "an error in the file", text: "views: [", message: /has an error/ },
    { problem: "characters that a write would damage", text: new Uint8Array([0xff]), message: /encoding UTF-8/ },
  ])("does not start with $problem", async ({ text, message }) => {
    if (typeof text === "string") file.text = text;
    else vi.spyOn(apiService, "getFileContent").mockResolvedValue(text as unknown as string);
    const { click } = open();
    await click("Edit view");
    await screen.findByText(message);
    expect(columns()).toBe("not in Edit view");
    await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1));
  });

  it("does not start while there are cells that are not saved", async () => {
    const { source, click } = open();
    source.failedEdits = 1;
    await click("Edit view");
    await screen.findByText(/cells/);
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
    source.failedEdits = 0;
    await click("Edit view");
    await ready("Add column");
  });
});

describe("save", () => {
  it.each(["smb-1", "local-drive:c"])("writes the complete base to %s, and changes only the edited setting", async (connectionId) => {
    const { source, click } = await change(connectionId);
    expect(state()).toBe("changed");
    expect(source.showDraft).toHaveBeenLastCalledWith(MINE);
    expect(file.text).toBe(SAVED);
    await click("Save view");
    await waitFor(() => expect(state()).toBe(""));
    expect(file.text).toBe(MINE);
    expect(vi.mocked(apiService.writeTextWithEditLock).mock.calls.map(([id, path]) => [id, path])).toEqual([[connectionId, PATH]]);
    // The user can continue, and leaves without a question.
    await ready("Add column");
    await click("Leave");
    await waitFor(() => expect(columns()).toBe("not in Edit view"));
    expect(isShown(QUESTION)).toBe(false);
    expect(source.endDraft).toHaveBeenLastCalledWith(MINE);
  });

  it("blocks changes while it runs", async () => {
    let endWrite = (_result: { revision: string }) => {};
    vi.mocked(apiService.writeTextWithEditLock).mockReturnValueOnce(
      new Promise((resolve) => {
        endWrite = resolve;
      })
    );
    const { click } = await change();
    await click("Save view");
    await waitFor(() => expect(state()).toBe("changed, saving"));
    expect(screen.getByRole("button", { name: "Add column" })).toBeDisabled();
    await act(async () => endWrite({ revision: "2" }));
    await ready("Add column");
    expect(state()).toBe("");
  });

  it("keeps the changes after a failure, and can save them later", async () => {
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce({ response: { status: 503 } });
    const { click } = await change();
    await click("Save view");
    await screen.findByText(/^The base is not saved/);
    expect(state()).toBe("changed");
    await click("Save view");
    await waitFor(() => expect(file.text).toBe(MINE));
    expect(state()).toBe("");
  });

  it("gets an expired lock again, and keeps the changes", async () => {
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(new ExpiredEditLockError());
    const { click } = await change();
    await click("Save view");
    await screen.findByText(/edit lock expired/);
    await ready("Add column");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
    expect(state()).toBe("changed");
    await click("Save view");
    await waitFor(() => expect(file.text).toBe(MINE));
  });

  it("becomes read-only if another person got the lock, until the user tries again", async () => {
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    const { click } = await change();
    await click("Save view");
    await waitFor(() => expect(state()).toBe("changed, read only"));
    expect(screen.getByRole("button", { name: "Add column" })).toBeDisabled();
    await click("Edit view");
    await ready("Add column");
    expect(state()).toBe("changed");
    await click("Save view");
    await waitFor(() => expect(file.text).toBe(MINE));
  });
});

describe("changes of another program", () => {
  it("asks before it replaces them, and can write the complete version of the user", async () => {
    const { click, answer } = await change();
    changeFile(THEIRS);
    await click("Save view");
    await answer(CONFLICT, "Keep my draft");
    await ready("Add column");
    expect(file.text).toBe(THEIRS);
    expect(state()).toBe("changed");
    await click("Save view");
    await waitFor(() => expect(file.text).toBe(MINE));
    expect(state()).toBe("");
  });

  it("can use the saved file", async () => {
    const { source, click, answer } = await change();
    changeFile(THEIRS);
    await click("Save view");
    await answer(CONFLICT, "Use saved file");
    await ready("Add column");
    expect(columns()).toBe("file.name status");
    expect(state()).toBe("");
    expect(source.showDraft).toHaveBeenLastCalledWith(THEIRS);
    await click("Add column");
    await click("Save view");
    await waitFor(() => expect(file.text).toBe(withColumn(THEIRS)));
  });

  it("ends Edit view if the saved file has an error", async () => {
    const { router, source, click, answer } = await change();
    const broken = "views: [";
    changeFile(broken);
    await click("Save view");
    await answer(CONFLICT, "Use saved file");
    await waitFor(() => expect(columns()).toBe("not in Edit view"));
    await waitFor(() => expect(mode(router)).toBe("view"));
    expect(isShown(QUESTION)).toBe(false);
    expect(source.endDraft).toHaveBeenLastCalledWith(broken);
    expect(file.text).toBe(broken);
  });

  it("shows them immediately if there are no unsaved changes", async () => {
    const { source } = await edit();
    changeFile(withColumn(SAVED));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(columns()).toBe(WITH_BUDGET));
    expect(state()).toBe("");
    expect(source.showDraft).toHaveBeenLastCalledWith(MINE);
  });

  it("warns about them if there are unsaved changes", async () => {
    await change();
    changeFile(THEIRS);
    act(() => void window.dispatchEvent(new Event("focus")));
    await screen.findByText(/changed/i, { selector: ".MuiAlert-message *, .MuiAlert-message" });
    expect(columns()).toBe(WITH_BUDGET);
    expect(file.text).toBe(THEIRS);
  });
});

describe("leave question", () => {
  it("asks before a note opens, and stays after Cancel", async () => {
    const { router, click, answer } = await change();
    await click("Note");
    await answer(QUESTION, "Cancel");
    await waitFor(() => expect(isShown(QUESTION)).toBe(false));
    expect(mode(router)).toBe("edit");
    expect(state()).toBe("changed");
    await ready("Add column");
  });

  it("opens the note after Discard, and does not write", async () => {
    const { source, click, answer } = await change();
    await click("Note");
    await answer(QUESTION, "Discard");
    await screen.findByText("The note");
    expect(file.text).toBe(SAVED);
    expect(source.endDraft).toHaveBeenLastCalledWith(SAVED);
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
  });

  it("opens the note after Save", async () => {
    const { source, click, answer } = await change();
    await click("Note");
    await answer(QUESTION, "Save");
    await screen.findByText("The note");
    expect(file.text).toBe(MINE);
    expect(source.endDraft).toHaveBeenLastCalledWith(MINE);
  });

  it("stays and explains the problem if the save fails", async () => {
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce({ response: { status: 503 } });
    const { click, answer } = await change();
    await click("Leave");
    await answer(QUESTION, "Save");
    expect(await within(screen.getByRole("dialog", { name: QUESTION })).findByRole("alert")).toHaveTextContent(/^The base is not saved/);
    await answer(QUESTION, "Save");
    await waitFor(() => expect(columns()).toBe("not in Edit view"));
    expect(file.text).toBe(MINE);
  });

  it("asks which version to keep before it leaves, if another program changed the file", async () => {
    const { click, answer } = await change();
    changeFile(THEIRS);
    await click("Note");
    await answer(QUESTION, "Save");
    await answer(CONFLICT, "Use saved file");
    await waitFor(() => expect(isShown(QUESTION)).toBe(false));
    expect(screen.queryByText("The note")).not.toBeInTheDocument();
    expect(state()).toBe("");
    expect(file.text).toBe(THEIRS);
  });

  it("gives the table the saved base if the viewer closes without the question", async () => {
    const { source, unmount } = await change();
    unmount();
    expect(source.endDraft).toHaveBeenLastCalledWith(SAVED);
    await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1));
  });
});
