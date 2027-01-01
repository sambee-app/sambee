import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { releaseBase } from "../../../bases/keptBase";
import type { BaseViewProps } from "../../../bases/ui/BaseView";
import type { ViewerLeaveGuard, ViewerNavigation } from "../../../hooks/useRoutedViewerEditing";
import { ContentProviderRegistryContext } from "../../../pages/FileBrowser/contentProviders";
import { createStorageBackedTestContentProviderRegistry } from "../../../test/helpers";
import BaseViewer from "../BaseViewer";

const { sources, FakeSource } = vi.hoisted(() => {
  const created: InstanceType<typeof Source>[] = [];
  class Source {
    hasUnsavedCells = false;
    failedEdits = 0;
    endSaves = () => {};
    saves = Promise.resolve();
    discardFailedEdits = vi.fn();
    dispose = vi.fn();
    draft = { mustAsk: false, end: vi.fn((then: () => void) => then()) };
    constructor() {
      created.push(this);
    }
    savesSettled = () => this.saves;
    startSaves() {
      this.hasUnsavedCells = true;
      this.saves = new Promise((resolve) => {
        this.endSaves = resolve;
      });
    }
  }
  return { sources: created, FakeSource: Source };
});

vi.mock("../../../bases/notesBaseSource", () => ({ NotesBaseSource: FakeSource }));
vi.mock("../../../pages/FileBrowser/viewerPreferences", async () => {
  const { getCompatibleViewerIds } = await import("../../../utils/FileTypeRegistry");
  return { findViewerId: async (name: string) => getCompatibleViewerIds(name, "")[0] };
});
vi.mock("../../../bases/ui/BaseView", () => ({
  BaseView: ({ title, readOnly, busy, openProblem, onOpenNote, onOpenAsText, onUpdateCompanion }: BaseViewProps) => (
    <div data-testid="view" data-read-only={readOnly} data-busy={busy}>
      <h1>{title}</h1>
      <p>{openProblem?.message}</p>
      <button type="button" onClick={() => onOpenNote("Vault/A.md")}>
        Note
      </button>
      <button type="button" onClick={() => onOpenNote("Vault/tool.exe")}>
        Program
      </button>
      <button type="button" onClick={onOpenAsText}>
        Text
      </button>
      <button type="button" onClick={onUpdateCompanion}>
        Companion
      </button>
    </div>
  ),
}));

const registry = createStorageBackedTestContentProviderRegistry();

function open(props: Partial<Parameters<typeof BaseViewer>[0]> = {}) {
  let guard: ViewerLeaveGuard | null = null;
  const navigation = {
    mode: "view",
    onModeChange: vi.fn(),
    onGuardChange: (next: ViewerLeaveGuard | null) => {
      guard = next;
    },
    onOpenFile: vi.fn(),
    onOpenLocalDrivesSettings: vi.fn(),
  } satisfies ViewerNavigation;
  const { unmount } = render(
    <StrictMode>
      <ContentProviderRegistryContext.Provider value={registry}>
        <BaseViewer connectionId="smb-1" path="Vault/Projects.base" onClose={vi.fn()} navigation={navigation} {...props} />
      </ContentProviderRegistryContext.Provider>
    </StrictMode>
  );
  const [source] = sources;
  if (!source) throw new Error("Expected a source");
  const leave = async () => {
    const transition = { proceed: vi.fn(), reset: vi.fn() };
    await act(async () => guard?.requestLeave(transition));
    return transition;
  };
  return { navigation, source, leave, getGuard: () => guard, unmount, user: userEvent.setup() };
}

beforeEach(() => {
  sources.length = 0;
});
afterEach(releaseBase);

it("opens notes and other files, and explains if there is no viewer", async () => {
  const { user, navigation } = open();
  expect(sources).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Note" }));
  await waitFor(() =>
    expect(navigation.onOpenFile).toHaveBeenCalledExactlyOnceWith({ connectionId: "smb-1", path: "Vault/A.md", viewerId: "markdown" })
  );
  await user.click(screen.getByRole("button", { name: "Program" }));
  expect(await screen.findByText(/tool\.exe/)).toBeInTheDocument();
  expect(navigation.onOpenFile).toHaveBeenCalledTimes(1);

  const [source] = sources;
  source?.draft.end.mockImplementationOnce(() => {});
  await user.click(screen.getByRole("button", { name: "Text" }));
  // The user decided to stay, because they have unsaved changes of the view.
  expect(navigation.onOpenFile).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Text" }));
  expect(navigation.onOpenFile).toHaveBeenLastCalledWith({ connectionId: "smb-1", path: "Vault/Projects.base", viewerId: "text" });
  await user.click(screen.getByRole("button", { name: "Companion" }));
  expect(navigation.onOpenLocalDrivesSettings).toHaveBeenCalled();
});

it("shows the name of the base without its extension", () => {
  open();
  expect(screen.getByRole("dialog", { name: "Projects" })).toBeInTheDocument();
  expect(document.title).toBe("Projects");
});

it("keeps the data of the base for the return from a note", () => {
  open().unmount();
  open();
  expect(sources).toHaveLength(1);
  releaseBase();
  expect(sources[0]?.dispose).toHaveBeenCalledTimes(1);
});

it("tells the table about a read-only connection and a note that opens", () => {
  open({ isReadOnly: true, isTransitioning: true });
  expect(screen.getByTestId("view")).toHaveAttribute("data-read-only", "true");
  expect(screen.getByTestId("view")).toHaveAttribute("data-busy", "true");
});

it("waits for running saves before it leaves the table", async () => {
  const { source, leave, getGuard } = open();
  expect(getGuard()?.shouldBlock()).toBe(false);
  source.startSaves();
  expect(getGuard()?.shouldBlock()).toBe(true);
  const first = await leave();
  const second = await leave();
  expect(second.proceed).not.toHaveBeenCalled();
  await act(async () => source.endSaves());
  // Only the last request counts.
  expect(first.proceed).not.toHaveBeenCalled();
  expect(second.proceed).toHaveBeenCalledTimes(1);
});

it("asks before it gives up values that are not saved", async () => {
  const { source, leave, user } = open();
  source.hasUnsavedCells = true;
  source.failedEdits = 2;
  const kept = await leave();
  const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
  expect(dialog).toHaveTextContent("Sambee could not save 2 cells.");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(kept.reset).toHaveBeenCalledTimes(1);
  expect(source.discardFailedEdits).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Discard changes?" })).not.toBeInTheDocument());

  const left = await leave();
  await user.click(await screen.findByRole("button", { name: "Discard" }));
  expect(source.discardFailedEdits).toHaveBeenCalledTimes(1);
  expect(left.proceed).toHaveBeenCalledTimes(1);
});

it("lets the browser warn before the page closes", () => {
  const { source } = open();
  const close = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(close()).toBe(false);
  source.hasUnsavedCells = true;
  expect(close()).toBe(true);
});
