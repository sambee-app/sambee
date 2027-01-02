import { act, cleanup, fireEvent, render as renderBase, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { forwardRef, type ReactNode, StrictMode, useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from "react";
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRemoveLocationFragment } from "../../../hooks/useRemoveLocationFragment";
import { type ViewerLeaveGuard, WorkspaceNavigationGuard } from "../../../hooks/useRoutedViewerEditing";
import i18n from "../../../i18n";
import { ContentProviderRegistryContext } from "../../../pages/FileBrowser/contentProviders";
import apiService, { ExpiredEditLockError } from "../../../services/api";
import { authSession } from "../../../services/authSession";
import { loadDraft, snapshotRegisteredDrafts } from "../../../services/draftRecovery";
import { FileChangedError } from "../../../services/fileRevision";
import { createStorageBackedTestContentProviderRegistry, readBlobAsText } from "../../../test/helpers";
import { SambeeThemeProvider } from "../../../theme";
import { FOCUS_COLOR_CSS_VARIABLE } from "../../../theme/palette";
import { CODEMIRROR_FIND_HISTORY_STORAGE_KEY, CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY } from "../codeMirrorFindReplaceConstants";
import { readCodeMirrorFindReplaceHistory } from "../codeMirrorFindReplaceHistory";

const contentProviders = createStorageBackedTestContentProviderRegistry();

function ContentProviderTestWrapper({ children }: { children: ReactNode }) {
  return <ContentProviderRegistryContext.Provider value={contentProviders}>{children}</ContentProviderRegistryContext.Provider>;
}

function render(ui: ReactNode) {
  return renderBase(ui, { wrapper: ContentProviderTestWrapper });
}

interface MockTextCodeEditorProps {
  ariaLabel: string;
  className?: string;
  onChange: (text: string) => void;
  onSearchStateChange?: (state: {
    currentMatch: number;
    isSearchOpen: boolean;
    isSearchable: boolean;
    isValid: boolean;
    searchMatches: number;
    searchText: string;
    viewMode: "source";
  }) => void;
  onUserEdit?: () => void;
  readOnly?: boolean;
  searchOpen?: boolean;
  searchCaseSensitive?: boolean;
  searchRegexp?: boolean;
  searchReplaceText?: string;
  searchText?: string;
  searchWholeWord?: boolean;
  text: string;
}

const { mockSetWordWrapEnabled, mockTextEditorCommands, useTextEditorMaxFileSizeBytesPreferenceMock, useTextEditorWordWrapPreferenceMock } =
  vi.hoisted(() => ({
    mockSetWordWrapEnabled: vi.fn(),
    mockTextEditorCommands: {
      nextSearchResult: vi.fn(),
      previousSearchResult: vi.fn(),
      replaceAllSearchResults: vi.fn(),
      replaceCurrentSearchResult: vi.fn(),
    },
    useTextEditorMaxFileSizeBytesPreferenceMock: vi.fn<
      typeof import("../../../pages/FileBrowser/preferences").useTextEditorMaxFileSizeBytesPreference
    >(() => [52_428_800, vi.fn()]),
    useTextEditorWordWrapPreferenceMock: vi.fn(() => [false, mockSetWordWrapEnabled] as const),
  }));

vi.mock("../../../pages/FileBrowser/preferences", () => ({
  useTextEditorMaxFileSizeBytesPreference: useTextEditorMaxFileSizeBytesPreferenceMock,
  useTextEditorWordWrapPreference: useTextEditorWordWrapPreferenceMock,
}));

vi.mock("../TextCodeEditor", () => {
  const MockTextCodeEditor = forwardRef(function MockTextCodeEditor(props: MockTextCodeEditorProps, ref) {
    const latestTextRef = useRef(props.text);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    latestTextRef.current = props.text;

    useImperativeHandle(ref, () => ({
      focus: vi.fn(),
      captureSnapshotSync: () => {
        const editor = textareaRef.current;
        if (!editor) throw new Error("Expected the mounted mock text editor");
        const content = editor.value;
        return { revision: 0, serialize: () => content };
      },
      captureSnapshot: async () => {
        const content = latestTextRef.current;
        return { revision: 0, serialize: () => content };
      },
      flushPendingEdits: vi.fn().mockResolvedValue(undefined),
      getCanonicalText: () => latestTextRef.current,
      getPrimarySelectionText: () => "",
      preserveSelection: vi.fn(),
      restorePreservedSelection: vi.fn().mockReturnValue(true),
      focusCurrentSearchResult: vi.fn().mockReturnValue(true),
      nextSearchResult: mockTextEditorCommands.nextSearchResult,
      previousSearchResult: mockTextEditorCommands.previousSearchResult,
      replaceAllSearchResults: mockTextEditorCommands.replaceAllSearchResults,
      replaceCurrentSearchResult: mockTextEditorCommands.replaceCurrentSearchResult,
    }));

    useEffect(() => {
      props.onSearchStateChange?.({
        searchText: props.searchText ?? "",
        searchMatches: props.searchText ? 2 : 0,
        currentMatch: props.searchText ? 1 : 0,
        isSearchOpen: props.searchOpen ?? false,
        isSearchable: true,
        isValid: true,
        viewMode: "source",
      });
    }, [props.onSearchStateChange, props.searchOpen, props.searchText]);

    return (
      <textarea
        ref={textareaRef}
        aria-label={props.ariaLabel}
        className={props.className}
        readOnly={props.readOnly}
        value={props.text}
        onChange={(event) => {
          latestTextRef.current = event.target.value;
          props.onUserEdit?.();
          props.onChange(event.target.value);
        }}
      />
    );
  });

  return { TextCodeEditor: MockTextCodeEditor };
});

import TextEditor from "../TextEditor";

function RoutedTextEditor() {
  const location = useLocation();
  const navigate = useNavigate();
  const [guard, setGuard] = useState<ViewerLeaveGuard | null>(null);
  const removeFragment = useEffectEvent(useRemoveLocationFragment());
  useEffect(() => {
    if (location.hash.includes("flow=")) removeFragment(["flow"]);
  }, [location.hash]);
  return (
    <>
      {guard ? <WorkspaceNavigationGuard guard={guard} /> : null}
      <TextEditor
        connectionId="conn1"
        path="/docs/readme.txt"
        onClose={() => void navigate("/browse")}
        navigation={{
          mode: new URLSearchParams(location.search).get("mode") === "edit" ? "edit" : "view",
          onGuardChange: setGuard,
          onModeChange: (mode, replace) => {
            const search = new URLSearchParams(location.search);
            if (mode === "edit") search.set("mode", "edit");
            else search.delete("mode");
            if (search.toString() !== new URLSearchParams(location.search).toString())
              void navigate({ search: search.toString() }, { replace });
          },
        }}
      />
    </>
  );
}

function renderRoutedViewer(edit = false, fragment = false) {
  const router = createMemoryRouter(
    [
      { path: "/browse", element: <div>Files</div> },
      { path: "/viewer/*", element: <RoutedTextEditor /> },
    ],
    {
      initialEntries: [
        "/browse",
        {
          pathname: "/viewer",
          search: `?file=smb%2Fdemo%2Fdocs%2Freadme.txt&viewer=text${edit ? "&mode=edit" : ""}`,
          hash: fragment ? "#flow=opaque&keep=1" : "",
          state: { returnTo: "/browse" },
        },
      ],
    }
  );
  render(
    <SambeeThemeProvider>
      <RouterProvider router={router} />
    </SambeeThemeProvider>
  );
  return router;
}

function renderViewer({
  onClose = vi.fn(),
  isReadOnly = false,
  connectionId = "conn1",
}: {
  onClose?: () => void;
  isReadOnly?: boolean;
  connectionId?: string;
} = {}) {
  return render(
    <SambeeThemeProvider>
      <TextEditor connectionId={connectionId} path="/docs/readme.txt" onClose={onClose} isReadOnly={isReadOnly} />
    </SambeeThemeProvider>
  );
}

async function enterEditMode(): Promise<HTMLElement> {
  await waitFor(() => {
    expect(apiService.acquireEditLock).toHaveBeenCalledWith("conn1", "/docs/readme.txt");
  });
  const editor = await screen.findByRole("textbox", { name: "Text editor" });
  await waitFor(() => expect(editor).not.toHaveAttribute("readonly"));
  return editor;
}

describe("TextEditor", () => {
  it("retries a missing content read for the same file without opening an edit session", async () => {
    vi.mocked(apiService.getFileContent)
      .mockRejectedValueOnce({ response: { status: 404, data: { detail: { code: "item_not_found" } } } })
      .mockResolvedValue("recovered text");
    renderViewer({ isReadOnly: true });
    await screen.findByText('File "readme.txt" was not found. It may have been moved or deleted.');
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("recovered text")).toBeInTheDocument();
    expect(apiService.getFileContent).toHaveBeenLastCalledWith("conn1", "/docs/readme.txt", expect.anything());
    expect(apiService.getFileContent).toHaveBeenCalledTimes(2);
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
  });

  it("preserves a dirty editor and lock during a directory-only route replacement", async () => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    const router = renderRoutedViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "retained directory recovery draft" } });
    act(() => snapshotRegisteredDrafts());
    const acquisitions = vi.mocked(apiService.acquireEditLock).mock.calls.length;
    const reads = vi.mocked(apiService.getFileContent).mock.calls.length;
    await act(async () =>
      router.navigate({ pathname: "/viewer/recovered-parent", search: router.state.location.search }, { replace: true })
    );
    expect(screen.getByRole("textbox", { name: "Text editor" })).toBe(editor);
    expect(editor).toHaveValue("retained directory recovery draft");
    expect(loadDraft("conn1", "/docs/readme.txt", "text")?.content).toBe("retained directory recovery draft");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(acquisitions);
    expect(apiService.getFileContent).toHaveBeenCalledTimes(reads);
    expect(screen.queryByRole("dialog", { name: /unsaved/i })).not.toBeInTheDocument();
  });
  it("keeps the mounted draft and recovery data after a confirmed missing-target save", async () => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce({
      response: { status: 404, data: { detail: { code: "item_not_found", message: "private SMB path" } } },
    });
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "unsaved text draft" } });
    const acquisitions = vi.mocked(apiService.acquireEditLock).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/File "readme.txt" was not found/);
    expect(screen.getByRole("textbox", { name: "Text editor" })).toBe(editor);
    expect(editor).toHaveValue("unsaved text draft");
    expect(loadDraft("conn1", "/docs/readme.txt", "text")?.content).toBe("unsaved text draft");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(acquisitions);
    expect(screen.queryByText(/private SMB path/)).not.toBeInTheDocument();
  });
  it("does not show progress for fast acquisition", async () => {
    renderViewer();
    await enterEditMode();
    expect(screen.queryByRole("status", { name: "Checking write access..." })).not.toBeInTheDocument();
  });

  it.each(["lock", "baseline"])("delays content progress while waiting for the %s and keeps typing disabled", async (stage) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const acquire = vi.mocked(apiService.acquireEditLock);
      const lock = await acquire.getMockImplementation()!("conn1", "/docs/readme.txt");
      if (stage === "lock")
        acquire.mockImplementationOnce(async () => {
          await pending;
          return lock;
        });
      else
        vi.mocked(apiService.getFileContent)
          .mockResolvedValueOnce("hello world")
          .mockImplementationOnce(async () => {
            await pending;
            return "fresh baseline";
          });
      renderViewer();
      await act(async () => {});
      expect(acquire).toHaveBeenCalledTimes(1);
      const initialEditor = screen.getByRole("textbox", { name: "Text editor" });
      expect(initialEditor).toHaveAttribute("readonly");
      const save = screen.getByRole("button", { name: "Save" });
      expect(save).toBeDisabled();
      await act(() => vi.advanceTimersByTimeAsync(199));
      expect(screen.queryByRole("status", { name: "Checking write access..." })).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1));
      const status = screen.getByRole("status", { name: "Checking write access..." });
      expect(screen.getByTestId("text-editor-content")).not.toContainElement(status);
      expect(status.closest(".MuiAlert-root")).toBeNull();
      await act(async () => finish());
      expect(screen.queryByRole("status", { name: "Checking write access..." })).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Text editor" })).toBe(initialEditor);
      expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly");
      expect(screen.getByRole("button", { name: "Save" })).toBe(save);
      expect(save).toBeEnabled();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("cancels delayed feedback on unmount and releases a late acquisition", async () => {
    const acquire = vi.mocked(apiService.acquireEditLock);
    const lock = await acquire.getMockImplementation()!("conn1", "/docs/readme.txt");
    let finish!: (value: typeof lock) => void;
    acquire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const timeout = vi.spyOn(window, "setTimeout");
    const clear = vi.spyOn(window, "clearTimeout");
    const { unmount } = renderViewer();
    await waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    const feedbackTimerIndex = timeout.mock.calls.findIndex(([, delay]) => delay === 200);
    expect(feedbackTimerIndex).toBeGreaterThanOrEqual(0);
    const feedbackResult = timeout.mock.results[feedbackTimerIndex];
    if (!feedbackResult) throw new Error("Expected an acquisition feedback timer");
    const feedbackTimer = feedbackResult.value;
    unmount();
    expect(clear).toHaveBeenCalledWith(feedbackTimer);
    await act(async () => finish(lock));
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status", { name: "Checking write access..." })).not.toBeInTheDocument();
  });

  it("reports baseline failures in a toast with details and keeps Retry in the toolbar", async () => {
    vi.mocked(apiService.getFileContent).mockResolvedValueOnce("hello world").mockRejectedValueOnce(new Error("Baseline unavailable"));
    renderViewer();
    const retry = await screen.findByRole("button", { name: "Retry editing" });
    const notice = screen.getByRole("alert");
    expect(notice.closest(".MuiSnackbar-root")).not.toBeNull();
    expect(notice).not.toContainElement(retry);
    expect(notice).toHaveTextContent("The file could not be opened. Check the connection and retry.");
    expect(document.querySelectorAll(".MuiAlert-root")).toHaveLength(1);
    expect(screen.queryByRole("status", { name: "Checking write access..." })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Text editor" })).toHaveAttribute("readonly");
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
  });

  it("keeps toolbar Retry and the read-only badge after dismissing the one-time toast", async () => {
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    renderViewer();
    const retry = await screen.findByRole("button", { name: "Retry editing" });
    const notice = screen.getByText(/This file is being edited in another session\. You can read it here\. Retry editing with/);
    const toast = notice.closest(".MuiAlert-root");
    if (!(toast instanceof HTMLElement)) throw new Error("Expected a read-only toast");
    expect(toast.closest(".MuiSnackbar-root")).not.toBeNull();
    expect(within(toast).getByRole("img", { name: "Retry editing" })).toBeInTheDocument();
    expect(toast).toHaveTextContent("when the other editor is closed.");
    fireEvent.click(within(toast).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(notice).not.toBeInTheDocument());
    expect(screen.getByText("Read only")).toBeInTheDocument();
    expect(retry).toBeEnabled();
    const editor = screen.getByRole("textbox", { name: "Text editor" });
    fireEvent.keyDown(editor, { altKey: true, key: "z" });
    expect(notice).not.toBeInTheDocument();
    fireEvent.click(retry);
    await waitFor(() => expect(editor).not.toHaveAttribute("readonly"));
    expect(screen.queryByRole("button", { name: "Retry editing" })).not.toBeInTheDocument();
  });

  it("keeps the read-only toast during a slow retry without stacking progress banners", async () => {
    const acquire = vi.mocked(apiService.acquireEditLock);
    const lock = await acquire.getMockImplementation()!("conn1", "/docs/readme.txt");
    acquire.mockRejectedValueOnce({ response: { status: 409 } });
    let finish!: (value: typeof lock) => void;
    acquire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    renderViewer();
    const retry = await screen.findByRole("button", { name: "Retry editing" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fireEvent.click(retry);
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(retry).toBeDisabled();
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Text editor" }), { ctrlKey: true, key: "r" });
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("text-editor-content")).not.toContainElement(
        screen.getByRole("status", { name: "Checking write access..." })
      );
      expect(document.querySelectorAll(".MuiAlert-root")).toHaveLength(1);
      await act(async () => finish(lock));
      expect(document.querySelectorAll(".MuiAlert-root")).toHaveLength(0);
      expect(screen.queryByRole("status", { name: "Checking write access..." })).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly");
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it("keeps the lock toast for 15 seconds and leaves Retry available after automatic dismissal", async () => {
    const timeout = vi.spyOn(window, "setTimeout");
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    renderViewer();
    const retry = await screen.findByRole("button", { name: "Retry editing" });
    const notice = screen.getByText(/This file is being edited in another session\. You can read it here\./);
    const dismiss = timeout.mock.calls.find(([, delay]) => delay === 15_000)?.[0];
    if (typeof dismiss !== "function") throw new Error("Expected a 15-second toast dismissal timer");
    act(() => dismiss());
    await waitFor(() => expect(notice).not.toBeInTheDocument());
    expect(retry).toBeEnabled();
    expect(screen.getByText("Read only")).toBeInTheDocument();
  });

  it.each(["r", "R"])("retries with Ctrl+%s only while editing can be retried", async (key) => {
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    renderViewer();
    await screen.findByRole("button", { name: "Retry editing" });
    const editor = screen.getByRole("textbox", { name: "Text editor" });
    editor.focus();
    expect(fireEvent.keyDown(editor, { ctrlKey: true, key })).toBe(false);
    await waitFor(() => expect(editor).not.toHaveAttribute("readonly"));
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
    expect(fireEvent.keyDown(editor, { ctrlKey: true, key })).toBe(true);
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
  });

  it("opens directly for editing and closes to the file list in one step", async () => {
    const onClose = vi.fn();
    renderViewer({ onClose });
    await enterEditMode();
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
  });

  it("opens a legacy view route directly for editing without changing history", async () => {
    const router = renderRoutedViewer();
    await enterEditMode();
    expect(router.state.location.search).not.toContain("mode=edit");
    await act(() => router.navigate(-1));
    expect(await screen.findByText("Files")).toBeInTheDocument();
  });

  it("saves and completes a dirty Close directly", async () => {
    const onClose = vi.fn();
    renderViewer({ onClose });
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "direct edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1);
  });

  afterEach(async () => {
    cleanup();
    await act(async () => {});
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(apiService, "getThemes").mockResolvedValue({ themes: [], site_default_id: "sambee-light" });
    useTextEditorMaxFileSizeBytesPreferenceMock.mockReturnValue([52_428_800, vi.fn()]);
    vi.spyOn(apiService, "supportsEditLocks").mockReturnValue(true);
    vi.spyOn(apiService, "getFileContent").mockResolvedValue("hello world");
    let lockCount = 0;
    vi.spyOn(apiService, "acquireEditLock").mockImplementation(async () => ({
      lock_id: "lock-1",
      lock_capability: "capability-1",
      operation_id: "operation-1",
      file_path: "/docs/readme.txt",
      locked_by: "alice",
      locked_at: "2026-03-23T12:00:00Z",
      // The file can be different after each new lock.
      revision: `revision-${++lockCount}`,
    }));
    vi.spyOn(apiService, "releaseEditLock").mockResolvedValue();
    vi.spyOn(apiService, "writeTextWithEditLock").mockResolvedValue({ revision: null });
    vi.spyOn(apiService, "downloadFile").mockResolvedValue();
    vi.spyOn(apiService, "getFileBlob").mockResolvedValue(new Blob(["test"]));
    mockTextEditorCommands.nextSearchResult.mockReset();
    mockTextEditorCommands.previousSearchResult.mockReset();
    mockTextEditorCommands.replaceAllSearchResults.mockReset();
    mockTextEditorCommands.replaceCurrentSearchResult.mockReset();
    mockSetWordWrapEnabled.mockReset();
  });

  it("shares current unsaved editor text separately from the saved attachment", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const share = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(apiService, "getThemes").mockResolvedValue({ themes: [], site_default_id: "sambee-light" });
      vi.stubGlobal("navigator", { share, canShare: () => true });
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
      const raw = vi
        .spyOn(apiService, "getOriginalFileBlob")
        .mockResolvedValue(new Blob(["saved bytes"], { type: "application/octet-stream" }));
      await act(async () => {
        renderViewer();
      });
      await act(() => vi.runAllTimersAsync());
      expect(apiService.acquireEditLock).toHaveBeenCalledWith("conn1", "/docs/readme.txt");
      const editor = screen.getByRole("textbox", { name: "Text editor" });
      expect(editor).not.toHaveAttribute("readonly");
      fireEvent.change(editor, { target: { value: "unsaved text" } });
      const moreActions = screen.getByRole("button", { name: "More actions" });
      await act(async () => {
        fireEvent.click(moreActions);
      });
      expect(
        within(screen.getByRole("menu")).queryByRole("menuitem", { name: /^(Documentation|Issues|Discussions)$/ })
      ).not.toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "Share as text" }));
      });
      await act(() => vi.runAllTimersAsync());
      expect(share).toHaveBeenCalledExactlyOnceWith({ text: "unsaved text" });
      expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu", { hidden: true })).not.toBeInTheDocument();
      expect(moreActions).toHaveFocus();
      await act(async () => {
        fireEvent.click(moreActions);
      });
      const fileChoice = screen.getByRole("menuitem", { name: "Share as file" });
      expect(fileChoice).not.toHaveAttribute("aria-disabled", "true");
      await act(async () => {
        fireEvent.click(fileChoice);
      });
      await act(() => vi.runAllTimersAsync());
      expect(share).toHaveBeenLastCalledWith({
        files: [expect.objectContaining({ name: "readme.txt", type: "text/plain", size: 11 })],
        title: "readme.txt",
      });
      expect(raw).toHaveBeenCalledTimes(1);
      expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu", { hidden: true })).not.toBeInTheDocument();
      const previousAttachment = share.mock.calls[1]?.[0]?.files[0];
      expect(await readBlobAsText(previousAttachment)).toBe("saved bytes");
      raw.mockResolvedValueOnce(new Blob(["unsaved text"], { type: "application/octet-stream" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      });
      expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1);
      expect(raw).toHaveBeenCalledTimes(2);
      await act(async () => {
        fireEvent.click(moreActions);
      });
      const savedChoice = screen.getByRole("menuitem", { name: "Share as file" });
      expect(savedChoice).not.toHaveAttribute("aria-disabled", "true");
      await act(async () => {
        fireEvent.click(savedChoice);
      });
      await act(() => vi.runAllTimersAsync());
      expect(share).toHaveBeenLastCalledWith({
        files: [expect.objectContaining({ name: "readme.txt", type: "text/plain", size: 12 })],
        title: "readme.txt",
      });
      expect(share.mock.calls[2]?.[0]?.files[0]).not.toBe(previousAttachment);
      expect(screen.queryByRole("menu", { hidden: true })).not.toBeInTheDocument();
      expect(await readBlobAsText(share.mock.calls[2]?.[0]?.files[0])).toBe("unsaved text");
    } finally {
      try {
        cleanup();
        await act(() => vi.runOnlyPendingTimersAsync());
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it.each(["file", "text"])("closes only sharing Details on Escape after a %s failure", async (mode) => {
    const user = userEvent.setup();
    const share = vi.fn().mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
    vi.spyOn(apiService, "getThemes").mockResolvedValue({ themes: [], site_default_id: "sambee-light" });
    vi.stubGlobal("navigator", { share, canShare: () => true });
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
    vi.spyOn(apiService, "getOriginalFileBlob").mockResolvedValue(new Blob(["saved bytes"], { type: "text/plain" }));
    const onClose = vi.fn();
    renderViewer({ onClose });
    await screen.findByRole("textbox", { name: "Text editor" });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const choice = screen.getByRole("menuitem", { name: mode === "file" ? "Share as file" : "Share as text" });
    await waitFor(() => expect(choice).not.toHaveAttribute("aria-disabled", "true"));
    await user.click(choice);
    await user.click(await screen.findByRole("button", { name: "Details" }));
    await screen.findByText(/"reason": "NotAllowedError"/);
    await user.keyboard("{Escape}");
    const details = await screen.findByRole("button", { name: "Details" });
    await waitFor(() => expect(details).toHaveFocus());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Text editor" })).toBeInTheDocument();
    if (mode === "file") expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
    expect(share).toHaveBeenCalledTimes(1);
  });

  it("toggles word wrap with Alt+Z after automatic activation", async () => {
    renderViewer();

    const editor = await enterEditMode();
    editor.focus();
    fireEvent.keyDown(editor, { altKey: true, key: "z" });

    expect(mockSetWordWrapEnabled).toHaveBeenCalledWith(true);
  });

  it("loads virtual text through its provider and blocks editing", async () => {
    const virtualSource = {
      kind: "virtual" as const,
      path: "docs/notes.txt",
      location: {
        kind: "virtual" as const,
        providerId: "zip",
        connectionId: "conn1",
        source: { kind: "physical" as const, connectionId: "conn1", path: "archives/backup.zip" },
        path: "docs",
      },
    };
    const getArchiveMemberSpy = vi
      .spyOn(apiService, "getArchiveMember")
      .mockResolvedValue(new Blob(["virtual text"], { type: "text/plain" }));
    const getFileContentSpy = vi.spyOn(apiService, "getFileContent");
    const acquireLockSpy = vi.spyOn(apiService, "acquireEditLock");

    render(
      <SambeeThemeProvider>
        <TextEditor connectionId="conn1" path="docs/notes.txt" onClose={vi.fn()} virtualSource={virtualSource} />
      </SambeeThemeProvider>
    );

    expect(await screen.findByRole("textbox", { name: "Text editor" })).toHaveValue("virtual text");
    expect(getArchiveMemberSpy).toHaveBeenCalledWith("conn1", "archives/backup.zip", "docs/notes.txt", {
      download: undefined,
      request: { kind: "text" },
      signal: expect.anything(),
    });
    expect(getFileContentSpy).not.toHaveBeenCalled();
    expect(screen.getByText("Read only")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(acquireLockSpy).not.toHaveBeenCalled();
  });

  it("does not reload the file when the active translation changes", async () => {
    const originalLanguage = i18n.language;
    renderViewer();

    await screen.findByRole("textbox", { name: "Text editor" });
    await enterEditMode();
    expect(apiService.getFileContent).toHaveBeenCalledTimes(2);

    await act(async () => {
      await i18n.changeLanguage(originalLanguage === "de" ? "en" : "de");
    });

    expect(apiService.getFileContent).toHaveBeenCalledTimes(2);

    await act(async () => {
      await i18n.changeLanguage(originalLanguage);
    });
  });

  it.each(["newer unsaved revision", "saved revision"])("acknowledges only saved content while the current draft is %s", async (latest) => {
    vi.spyOn(apiService, "getThemes").mockResolvedValue({ themes: [], site_default_id: "sambee-light" });
    vi.spyOn(apiService, "getOriginalFileBlob").mockResolvedValue(new Blob(["saved revision"], { type: "text/plain" }));
    let finishWrite: (() => void) | undefined;
    vi.mocked(apiService.writeTextWithEditLock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () => resolve({ revision: null });
        })
    );
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "saved revision" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1));
    expect(editor).not.toHaveAttribute("readonly");
    fireEvent.change(editor, { target: { value: "newer unsaved revision" } });
    if (latest === "saved revision") fireEvent.change(editor, { target: { value: latest } });
    if (!finishWrite) throw new Error("Expected a pending file write");
    await act(async () => {
      finishWrite?.();
    });

    expect(editor).toHaveValue(latest);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    if (latest !== "saved revision") {
      const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    } else {
      expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument();
    }
    await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1));
  });

  it("closes exactly once on Escape from the viewer dialog", async () => {
    const onClose = vi.fn();
    renderViewer({ onClose });
    await screen.findByRole("textbox", { name: "Text editor" });
    const dialog = screen.getByRole("dialog");
    dialog.focus();

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("blurs toolbar focus on the first Escape and closes once on the next", async () => {
    const onClose = vi.fn();
    renderViewer({ onClose });
    await screen.findByRole("textbox", { name: "Text editor" });
    const close = screen.getByRole("button", { name: "Close" });
    await act(async () => close.focus());

    fireEvent.keyDown(close, { key: "Escape" });
    expect(close).not.toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it.each(["Close", "Escape"])("closes the editor directly on %s", async (action) => {
    const onClose = vi.fn();
    renderViewer({ onClose });

    const editor = await enterEditMode();
    if (action === "Escape") {
      editor.focus();
      fireEvent.keyDown(editor, { key: "Escape" });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    }

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
  });

  it.each(["Save", "Discard"])("closes directly after Close and %s", async (choice) => {
    const onClose = vi.fn();
    renderViewer({ onClose });

    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "updated text" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: choice }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(choice === "Save" ? 1 : 0);
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
  });

  it.each(["Cancel", "failed Save"])("keeps text editing after Close and %s", async (choice) => {
    const onClose = vi.fn();
    if (choice === "failed Save") {
      vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(new Error("Save failed"));
    }
    renderViewer({ onClose });

    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "updated text" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: choice === "Cancel" ? "Cancel" : "Save" }));

    if (choice === "Cancel") {
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument());
    } else {
      await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled());
      expect(dialog).toBeInTheDocument();
    }
    expect(editor).toHaveValue("updated text");
    expect(editor).not.toHaveAttribute("readonly");
    expect(apiService.releaseEditLock).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(["Back", "Close"])("leaves clean editing with %s immediately, and edits again after the lock is released", async (action) => {
    const user = userEvent.setup();
    const router = renderRoutedViewer();
    await enterEditMode();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly"));
    let finishRelease!: () => void;
    vi.mocked(apiService.releaseEditLock).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        })
    );
    const blocked = vi.fn();
    const unsubscribe = router.subscribe((state) => {
      if ([...state.blockers.values()].some((blocker) => blocker.state === "blocked")) blocked();
    });
    try {
      if (action === "Back") await act(() => router.navigate(-1));
      else await user.click(screen.getByRole("button", { name: "Close" }));
      await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1));
      expect(await screen.findByText("Files")).toBeInTheDocument();
      await act(() => router.navigate(action === "Back" ? 1 : -1));
      expect(await screen.findByRole("textbox", { name: "Text editor" })).toHaveAttribute("readonly");
      expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
      await act(async () => {
        finishRelease();
      });
      await enterEditMode();
      await waitFor(() => expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2));
    } finally {
      unsubscribe();
    }
  });

  it("guards routed Back, preserves a cancelled draft, and continues Discard", async () => {
    const router = renderRoutedViewer();
    await enterEditMode();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly"));
    const routedEditor = screen.getByRole("textbox", { name: "Text editor" });
    fireEvent.change(routedEditor, { target: { value: "unsaved routed text" } });
    await act(() => router.navigate(-1));
    let dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(routedEditor).toHaveValue("unsaved routed text");
    expect(router.state.location.pathname).toBe("/viewer");
    expect(apiService.releaseEditLock).not.toHaveBeenCalled();
    await act(() => router.navigate(-1));
    dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    await screen.findByText("Files");
    await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1));
    await act(() => router.navigate(1));
    await waitFor(() => expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2));
  });

  it("discards through routed Close without triggering a second leave confirmation", async () => {
    const router = renderRoutedViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "discarded routed draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
    expect(await screen.findByText("Files")).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/browse");
    expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).not.toBeInTheDocument();
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
    expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
  });

  it.each(["acquired", "failed"])("retries editing after Back and Forward during a late %s acquisition", async (result) => {
    const acquire = vi.mocked(apiService.acquireEditLock);
    const lock = await acquire.getMockImplementation()!("conn1", "/docs/readme.txt");
    let finish!: (value: typeof lock) => void;
    let fail!: (error: Error) => void;
    acquire.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
    );
    const router = renderRoutedViewer(true);
    await screen.findByRole("textbox", { name: "Text editor" });
    await waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    await act(() => router.navigate(-1));
    await screen.findByText("Files");
    await act(async () => {
      if (result === "acquired") finish(lock);
      else fail(new Error("Cancelled acquisition failed"));
    });
    await act(() => router.navigate(1));
    await waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly"));
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(result === "acquired" ? 1 : 0);
    expect(router.state.location.pathname).toBe("/viewer");
  });

  it("acquires a fresh edit session for an editor bookmark", async () => {
    const router = renderRoutedViewer(true);
    await waitFor(() => expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly"));
    expect(router.state.location.search).toContain("mode=edit");
  });

  it.each(["Save", "failed Save"])("guards Back with %s after router-safe fragment cleanup", async (choice) => {
    const router = renderRoutedViewer(false, true);
    await waitFor(() => expect(router.state.location.hash).toBe("#keep=1"));
    expect(router.state.location.state).toEqual({ returnTo: "/browse" });
    await enterEditMode();
    const editor = screen.getByRole("textbox", { name: "Text editor" });
    fireEvent.change(editor, { target: { value: "updated routed text" } });
    const unload = new Event("beforeunload", { cancelable: true });
    fireEvent(window, unload);
    expect(unload.defaultPrevented).toBe(true);
    if (choice === "failed Save") vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(new Error("Save failed"));
    let release!: () => void;
    if (choice === "Save")
      vi.mocked(apiService.releaseEditLock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      );
    await act(() => router.navigate(-1));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1));
    if (choice === "Save") {
      await screen.findByText("Files");
      await act(async () => {
        release();
      });
      expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
      expect(router.state.location.pathname).toBe("/browse");
      await act(() => router.navigate(1));
      expect(router.state.location.hash).toBe("#keep=1");
    } else {
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled());
      expect(router.state.location.pathname).toBe("/viewer");
      expect(editor).toHaveValue("updated routed text");
      expect(apiService.releaseEditLock).not.toHaveBeenCalled();
    }
  });

  it("leaves during acquisition and releases a late lock without restoring the old route", async () => {
    const acquire = vi.mocked(apiService.acquireEditLock);
    const lock = await acquire.getMockImplementation()!("conn1", "/docs/readme.txt");
    let finish!: (value: typeof lock) => void;
    acquire.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const router = renderRoutedViewer(true);
    await waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    await act(() => router.navigate("/browse"));
    expect(await screen.findByText("Files")).toBeInTheDocument();
    await act(async () => {
      finish(lock);
    });
    await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe("/browse");
  });

  it("enters edit mode and saves text changes", async () => {
    renderViewer();

    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "updated text" } });

    fireEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => {
      expect(apiService.writeTextWithEditLock).toHaveBeenCalledWith(
        "conn1",
        "/docs/readme.txt",
        "updated text",
        { lock_id: "lock-1", lock_capability: "capability-1", operation_id: "operation-1" },
        { mimeType: undefined, expectedRevision: "revision-1" }
      );
    });
  });

  it("keeps a read-only connection usable without attempting a lock", async () => {
    renderViewer({ isReadOnly: true });
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    const editor = await screen.findByRole("textbox", { name: "Text editor" });
    expect(editor).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
    editor.focus();
    fireEvent.keyDown(editor, { altKey: true, key: "z" });
    expect(mockSetWordWrapEnabled).toHaveBeenCalledWith(true);
    fireEvent.keyDown(editor, { ctrlKey: true, key: "h" });
    expect(screen.queryByRole("textbox", { name: "Replace" })).not.toBeInTheDocument();
  });

  it("does not overwrite the changes of another program", async () => {
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "mine" } });
    let rejectSave = (_error: Error) => {};
    vi.mocked(apiService.writeTextWithEditLock).mockReturnValueOnce(new Promise((_resolve, reject) => (rejectSave = reject)));
    vi.mocked(apiService.getFileContent).mockResolvedValue("theirs");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: "mine, typed during the save" } });
    act(() => rejectSave(new FileChangedError("revision-9")));
    const dialog = await screen.findByRole("dialog", { name: "File changed" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep my draft" }));
    expect(editor).toHaveValue("mine, typed during the save");
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(2));
    expect(vi.mocked(apiService.writeTextWithEditLock).mock.lastCall?.[4]).toMatchObject({ expectedRevision: "revision-9" });
  });

  it.each([409, 403, 503])("opens read-only after access failure %s without repeatedly acquiring", async (status) => {
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status } });
    renderViewer();
    const editor = await screen.findByRole("textbox", { name: "Text editor" });
    await waitFor(() => expect(screen.getByText("Read only")).toBeInTheDocument());
    expect(editor).toHaveAttribute("readonly");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry editing" }) !== null).toBe(status !== 403);
  });

  it("retries a contended lock and uses a fresh baseline", async () => {
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    renderViewer();
    fireEvent.click(await screen.findByRole("button", { name: "Retry editing" }));
    vi.mocked(apiService.getFileContent).mockResolvedValue("new saved content");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly"));
    expect(screen.getByRole("textbox", { name: "Text editor" })).toHaveValue("new saved content");
    expect(screen.queryByRole("status", { name: /unsaved changes/i })).not.toBeInTheDocument();
  });

  it.each(["Use saved file", "Keep my draft"])("requires a changed-baseline decision after lock loss: %s", async (choice) => {
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "my unsaved draft" } });
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(new ExpiredEditLockError());
    vi.mocked(apiService.getFileContent).mockResolvedValue("another user's revision");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "File changed" });
    const recoveringEditor = screen.getByLabelText("Text editor");
    expect(recoveringEditor).toHaveAttribute("readonly");
    expect(recoveringEditor).toHaveValue("my unsaved draft");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
    expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: choice }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "File changed" })).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Text editor" })).toHaveValue(
      choice === "Keep my draft" ? "my unsaved draft" : "another user's revision"
    );
    expect(screen.getByText("The edit lock expired. Save failed. Your draft is still open.")).toBeInTheDocument();
    expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1);
    if (choice === "Keep my draft") {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(2));
    }
  });

  it.each([
    { choice: "Use saved file", permissionDenied: false },
    { choice: "Keep my draft", permissionDenied: false },
    { choice: "Use saved file", permissionDenied: true },
    { choice: "Keep my draft", permissionDenied: true },
  ])(
    "preserves heartbeat failure after conflict resolution: $choice, permission denied: $permissionDenied",
    async ({ choice, permissionDenied }) => {
      const interval = vi.spyOn(window, "setInterval");
      const heartbeatRequest = vi.spyOn(apiService, "heartbeatEditLock").mockResolvedValue(undefined);
      renderViewer();
      const editor = await enterEditMode();
      fireEvent.change(editor, { target: { value: "my unsaved draft" } });
      vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(new ExpiredEditLockError());
      vi.mocked(apiService.getFileContent).mockResolvedValue("another user's revision");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      const dialog = await screen.findByRole("dialog", { name: "File changed" });
      heartbeatRequest.mockRejectedValueOnce(permissionDenied ? { response: { status: 403 } } : new ExpiredEditLockError());
      const heartbeat = interval.mock.calls.filter(([, delay]) => delay === 30_000).at(-1)?.[0];
      if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");
      await act(async () => heartbeat());
      await waitFor(() => expect(apiService.releaseEditLock).toHaveBeenCalledTimes(2));

      fireEvent.click(within(dialog).getByRole("button", { name: choice }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "File changed" })).not.toBeInTheDocument());
      const currentEditor = screen.getByRole("textbox", { name: "Text editor" });
      expect(currentEditor).toHaveAttribute("readonly");
      expect(currentEditor).toHaveValue(choice === "Keep my draft" ? "my unsaved draft" : "another user's revision");
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      expect(screen.getByText("Read only")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Retry editing" }) !== null).toBe(!permissionDenied);
      expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1);

      if (!permissionDenied) {
        fireEvent.click(screen.getByRole("button", { name: "Retry editing" }));
        await waitFor(() => expect(currentEditor).not.toHaveAttribute("readonly"));
        expect(screen.getByRole("textbox", { name: "Text editor" })).toBe(currentEditor);
        expect(screen.getByRole("textbox", { name: "Text editor" })).toHaveValue(
          choice === "Keep my draft" ? "my unsaved draft" : "another user's revision"
        );
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(2));
      }
    }
  );

  it("does not acquire for a retained transitioning presentation", async () => {
    render(
      <SambeeThemeProvider>
        <TextEditor connectionId="conn1" path="/docs/readme.txt" onClose={vi.fn()} isTransitioning />
      </SambeeThemeProvider>
    );
    await screen.findByRole("textbox", { name: "Text editor" });
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
  });

  it("keeps only one active session through Strict Mode replay", async () => {
    render(
      <StrictMode>
        <SambeeThemeProvider>
          <TextEditor connectionId="conn1" path="/docs/readme.txt" onClose={vi.fn()} />
        </SambeeThemeProvider>
      </StrictMode>
    );
    await enterEditMode();
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
  });

  it.each(["conn1", "local-drive:c"])("restores editing on %s after disconnection and lock expiry", async (connectionId) => {
    const interval = vi.spyOn(window, "setInterval");
    const heartbeatRequest = vi
      .spyOn(apiService, "heartbeatEditLock")
      .mockRejectedValueOnce(new Error("Connection interrupted"))
      .mockRejectedValueOnce(new ExpiredEditLockError())
      .mockResolvedValue(undefined);
    let finishRelease: (() => void) | undefined;
    vi.mocked(apiService.releaseEditLock).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRelease = resolve;
      })
    );
    renderViewer({ connectionId });
    const editor = await screen.findByRole("textbox", { name: "Text editor" });
    await waitFor(() => expect(editor).not.toHaveAttribute("readonly"));
    fireEvent.change(editor, { target: { value: "retained draft" } });
    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");

    await act(async () => heartbeat());
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
    expect(editor).not.toHaveAttribute("readonly");
    await act(async () => heartbeat());
    expect(editor).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
    await act(async () => finishRelease?.());

    const resumedEditor = screen.getByRole("textbox", { name: "Text editor" });
    expect(resumedEditor).toBe(editor);
    expect(resumedEditor).not.toHaveAttribute("readonly");
    expect(resumedEditor).toHaveValue("retained draft");
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
    expect(apiService.acquireEditLock).toHaveBeenLastCalledWith(connectionId, "/docs/readme.txt");
    const resumedHeartbeat = interval.mock.calls.findLast(([, delay]) => delay === 30_000)?.[0];
    if (typeof resumedHeartbeat !== "function") throw new Error("Expected resumed heartbeat interval");
    await act(async () => resumedHeartbeat());
    expect(heartbeatRequest).toHaveBeenCalledTimes(3);
    expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
  });

  it("clears the recovery draft when the reacquired file already matches it", async () => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    const interval = vi.spyOn(window, "setInterval");
    vi.spyOn(apiService, "heartbeatEditLock").mockRejectedValueOnce(new ExpiredEditLockError());
    renderViewer();
    const editor = await enterEditMode();
    const draft = "matching draft";
    fireEvent.change(editor, { target: { value: draft } });
    await waitFor(() => expect(loadDraft("conn1", "/docs/readme.txt", "text")?.content).toBe(draft));

    vi.mocked(apiService.getFileContent).mockResolvedValue(draft);
    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");
    await act(async () => heartbeat());

    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
    expect(editor).toHaveValue(draft);
    expect(editor).not.toHaveAttribute("readonly");
    expect(loadDraft("conn1", "/docs/readme.txt", "text")).toBeNull();
  });

  it.each([
    { status: 403, data: undefined },
    { status: 404, data: { detail: { code: "item_not_found" } } },
  ])("does not recover an expired lock after Save returns $status", async ({ status, data }) => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    const interval = vi.spyOn(window, "setInterval");
    vi.spyOn(apiService, "heartbeatEditLock").mockRejectedValueOnce(new ExpiredEditLockError());
    let rejectSave!: (error: unknown) => void;
    const write = vi.mocked(apiService.writeTextWithEditLock).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectSave = reject;
      })
    );
    renderViewer();
    const editor = await enterEditMode();
    const draft = "keep this draft";
    fireEvent.change(editor, { target: { value: draft } });
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));

    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");
    await act(async () => heartbeat());
    expect(screen.getByRole("button", { name: "Retry editing" })).toBeDisabled();
    await act(async () => rejectSave({ response: { status, data } }));

    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();
    expect(editor).toHaveAttribute("readonly");
    expect(editor).toHaveValue(draft);
    expect(loadDraft("conn1", "/docs/readme.txt", "text")?.content).toBe(draft);
    if (status === 403) expect(screen.queryByRole("button", { name: "Retry editing" })).not.toBeInTheDocument();
    else expect(screen.getByRole("button", { name: "Retry editing" })).toBeEnabled();
  });

  it("keeps an existing draft visible when the saved file grows past the editing limit", async () => {
    const savedContent = "original";
    const draft = "my draft";
    useTextEditorMaxFileSizeBytesPreferenceMock.mockReturnValue([savedContent.length, vi.fn()]);
    vi.mocked(apiService.getFileContent).mockResolvedValue(savedContent);
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: draft } });
    vi.mocked(apiService.getFileContent).mockResolvedValue("The saved file has grown.");
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(new ExpiredEditLockError());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText(/The saved file is too large to edit/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Text editor" })).toBe(editor);
    expect(editor).toHaveValue(draft);
    expect(editor).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(2);

    vi.mocked(apiService.getFileContent).mockResolvedValue(savedContent);
    fireEvent.click(screen.getByRole("button", { name: "Retry editing" }));
    await waitFor(() => expect(editor).not.toHaveAttribute("readonly"));
    expect(editor).toHaveValue(draft);
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(3);
    expect(apiService.writeTextWithEditLock).toHaveBeenCalledTimes(1);
  });

  it("freezes mutations if another editor takes the lock and preserves the draft for manual retry", async () => {
    const interval = vi.spyOn(window, "setInterval");
    vi.spyOn(apiService, "heartbeatEditLock").mockRejectedValueOnce(new ExpiredEditLockError());
    renderViewer();
    const editor = await enterEditMode();
    vi.mocked(apiService.acquireEditLock).mockRejectedValueOnce({ response: { status: 409 } });
    fireEvent.change(editor, { target: { value: "retained after heartbeat loss" } });
    fireEvent.keyDown(editor, { ctrlKey: true, key: "h" });
    await screen.findByRole("textbox", { name: "Replace" });
    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");
    await act(async () => heartbeat());
    const retry = await screen.findByRole("button", { name: "Retry editing" });
    expect(editor).toHaveValue("retained after heartbeat loss");
    expect(editor).toHaveAttribute("readonly");
    expect(screen.queryByRole("textbox", { name: "Replace" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Find" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);
    await act(async () => heartbeat());
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(2);

    fireEvent.click(retry);

    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).not.toHaveAttribute("readonly"));
    expect(screen.getByRole("textbox", { name: "Text editor" })).toHaveValue("retained after heartbeat loss");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(3);
  });

  it("silently retries transient heartbeats and warns only after consecutive failures", async () => {
    const interval = vi.spyOn(window, "setInterval");
    const heartbeatRequest = vi.spyOn(apiService, "heartbeatEditLock").mockRejectedValue(new Error("Connection interrupted"));
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "draft during disconnection" } });
    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");
    await act(async () => heartbeat());
    expect(screen.queryByText(/Could not refresh the edit lock/)).not.toBeInTheDocument();
    heartbeatRequest.mockResolvedValueOnce(undefined);
    await act(async () => heartbeat());
    await act(async () => heartbeat());
    await act(async () => heartbeat());
    expect(screen.queryByText(/Could not refresh the edit lock/)).not.toBeInTheDocument();
    await act(async () => heartbeat());
    expect(await screen.findByText(/Could not refresh the edit lock/)).toBeInTheDocument();
    expect(editor).not.toHaveAttribute("readonly");
    expect(editor).toHaveValue("draft during disconnection");
    expect(apiService.releaseEditLock).not.toHaveBeenCalled();
    expect(apiService.acquireEditLock).toHaveBeenCalledTimes(1);
    heartbeatRequest.mockResolvedValue(undefined);
    await act(async () => heartbeat());
    await waitFor(() => expect(screen.queryByText(/Could not refresh the edit lock/)).not.toBeInTheDocument());
  });

  it("does not overlap heartbeat requests", async () => {
    const interval = vi.spyOn(window, "setInterval");
    let finish!: () => void;
    const heartbeatRequest = vi
      .spyOn(apiService, "heartbeatEditLock")
      .mockResolvedValue(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
    renderViewer();
    await enterEditMode();
    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== "function") throw new Error("Expected heartbeat interval");
    await act(async () => heartbeat());
    await act(async () => heartbeat());
    expect(heartbeatRequest).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    await act(async () => heartbeat());
    expect(heartbeatRequest).toHaveBeenCalledTimes(2);
  });

  it.each(["pagehide", "registered"])("captures current editor text before React publication on %s", async (trigger) => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    renderViewer();
    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "older React draft" } });
    const storage = vi.spyOn(Storage.prototype, "setItem");
    const draftKey = `sambee_oidc_draft:test-user:conn1:text:${encodeURIComponent("/docs/readme.txt")}`;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!valueSetter) throw new Error("Expected the native textarea value setter");
    valueSetter.call(editor, "latest editor revision");
    act(() => {
      if (trigger === "pagehide") window.dispatchEvent(new Event("pagehide"));
      else snapshotRegisteredDrafts();
    });
    expect(loadDraft("conn1", "/docs/readme.txt", "text")).toMatchObject({ baseline: "hello world", content: "latest editor revision" });
    await waitFor(() => expect(storage.mock.calls.filter(([key]) => key === draftKey).length).toBeGreaterThanOrEqual(2));
    expect(
      storage.mock.calls.filter(([key]) => key === draftKey).every(([, value]) => JSON.parse(value).content === "latest editor revision")
    ).toBe(true);
    expect(loadDraft("conn1", "/docs/readme.txt", "text")?.content).toBe("latest editor revision");
    expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
  });

  it("clears the local draft when text returns to its saved baseline", async () => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    renderViewer();

    const editor = await enterEditMode();
    const draftKey = `sambee_oidc_draft:test-user:conn1:text:${encodeURIComponent("/docs/readme.txt")}`;
    fireEvent.change(editor, { target: { value: "updated text" } });

    await waitFor(() => expect(sessionStorage.getItem(draftKey)).not.toBeNull());

    fireEvent.change(editor, { target: { value: "hello world" } });

    await waitFor(() => expect(sessionStorage.getItem(draftKey)).toBeNull());
  });

  it("clears a draft storage warning after a later snapshot succeeds", async () => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    renderViewer();

    const editor = await enterEditMode();
    fireEvent.change(editor, { target: { value: "x".repeat(2 * 1024 * 1024 + 1) } });

    const warning = await screen.findByText("Draft recovery is unavailable because this edit is too large.");
    expect(warning.closest(".MuiSnackbar-root")).not.toBeNull();
    expect(warning.closest(".MuiAlert-root")).toHaveAttribute("role", "status");

    fireEvent.change(editor, { target: { value: "updated text" } });

    await waitFor(() => {
      expect(screen.queryByText("Draft recovery is unavailable because this edit is too large.")).not.toBeInTheDocument();
    });
  });

  it("shows a saved-file viewer behind an explicit recovered draft decision", async () => {
    const userIdSpy = vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    sessionStorage.setItem(
      `sambee_oidc_draft:test-user:conn1:text:${encodeURIComponent("/docs/readme.txt")}`,
      JSON.stringify({ baseline: "hello world", content: "local draft", createdAt: Date.now(), updatedAt: Date.now() })
    );
    renderViewer();

    expect(await screen.findByRole("heading", { name: "Unsaved local draft available" })).toBeInTheDocument();
    expect(screen.getByDisplayValue("hello world")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Unsaved local draft available" }), { key: "Escape" });
    expect(screen.getByRole("heading", { name: "Unsaved local draft available" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Resume editing" }));
    await waitFor(() => expect(apiService.acquireEditLock).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Text editor" })).toHaveValue("local draft"));
    expect(screen.getByRole("status", { name: /unsaved changes/i })).toBeInTheDocument();
    userIdSpy.mockRestore();
  });

  it("retains the recovery dialog when the edit lock cannot be acquired", async () => {
    vi.spyOn(authSession, "getUserId").mockReturnValue("test-user");
    vi.spyOn(apiService, "acquireEditLock").mockRejectedValueOnce(new Error("locked"));
    sessionStorage.setItem(
      `sambee_oidc_draft:test-user:conn1:text:${encodeURIComponent("/docs/readme.txt")}`,
      JSON.stringify({ baseline: "hello world", content: "local draft", createdAt: Date.now(), updatedAt: Date.now() })
    );
    renderViewer();

    await userEvent.click(await screen.findByRole("button", { name: "Resume editing" }));
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBeGreaterThan(0));
    expect(screen.getByRole("heading", { name: "Unsaved local draft available" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume editing" })).toBeEnabled();
  });

  it("opens Text editor shortcuts directly from the toolbar button and F1", async () => {
    const user = userEvent.setup();
    renderViewer();

    await enterEditMode();

    const shortcuts = screen.getByRole("button", { name: "Keyboard shortcuts" });
    await user.hover(shortcuts);
    expect(await screen.findByRole("tooltip", { name: "Keyboard shortcuts (F1)" })).toBeVisible();
    await user.click(shortcuts);

    expect(await screen.findByRole("heading", { name: "Text editor shortcuts" })).toBeInTheDocument();
    expect(screen.getByText("Save")).toBeInTheDocument();
    expect(screen.getByText("Replace")).toBeInTheDocument();
    expect(screen.queryByText("viewer.shortcuts.replace")).not.toBeInTheDocument();
    expect(screen.queryByText("Edit")).not.toBeInTheDocument();
    expect(screen.getByText("Toggle fullscreen")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Text editor shortcuts" })).not.toBeInTheDocument();
    });

    const editor = screen.getByRole("textbox", { name: "Text editor" });
    act(() => editor.focus());
    fireEvent.keyDown(editor, { key: "F1" });

    expect(await screen.findByRole("heading", { name: "Text editor shortcuts" })).toBeInTheDocument();
  });

  it("falls back to read-only large-file mode when the configured limit is exceeded", async () => {
    useTextEditorMaxFileSizeBytesPreferenceMock.mockReturnValue([4, vi.fn()]);
    vi.spyOn(apiService, "getFileContent").mockResolvedValueOnce("this content is too large");

    renderViewer();

    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    expect(await screen.findByText(/exceeds your Text Editor limit/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBe(save);
    expect(save).toBeDisabled();
    expect(save).not.toHaveAttribute("aria-busy");
    expect(screen.queryByRole("button", { name: /^edit$/i })).not.toBeInTheDocument();
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
  });

  it("resets field history navigation when reopening find and replace", async () => {
    localStorage.setItem(CODEMIRROR_FIND_HISTORY_STORAGE_KEY, JSON.stringify(["recent find"]));
    localStorage.setItem(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY, JSON.stringify(["recent replace"]));
    renderViewer();

    const editor = await enterEditMode();
    fireEvent.keyDown(editor, { ctrlKey: true, key: "h" });

    const findInput = await screen.findByRole("textbox", { name: "Find" });
    const replaceInput = screen.getByRole("textbox", { name: "Replace" });
    fireEvent.keyDown(findInput, { key: "ArrowUp" });
    fireEvent.keyDown(replaceInput, { key: "ArrowUp" });

    expect(findInput).toHaveValue("recent find");
    expect(replaceInput).toHaveValue("recent replace");

    fireEvent.click(within(screen.getByTestId("code-mirror-find-replace-popover")).getByRole("button", { name: "Close" }));

    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Find" })).not.toBeInTheDocument();
    });

    fireEvent.keyDown(editor, { ctrlKey: true, key: "h" });

    const reopenedFindInput = await screen.findByRole("textbox", { name: "Find" });
    const reopenedReplaceInput = screen.getByRole("textbox", { name: "Replace" });
    expect(reopenedFindInput).toHaveValue("");
    expect(reopenedReplaceInput).toHaveValue("");

    fireEvent.keyDown(reopenedFindInput, { key: "ArrowDown" });
    fireEvent.keyDown(reopenedReplaceInput, { key: "ArrowDown" });

    expect(reopenedFindInput).toHaveValue("");
    expect(reopenedReplaceInput).toHaveValue("");
  });

  it("opens shared find and replace controls and keeps navigation shortcuts active", async () => {
    const user = userEvent.setup();
    localStorage.setItem(CODEMIRROR_FIND_HISTORY_STORAGE_KEY, JSON.stringify(["recent find"]));
    localStorage.setItem(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY, JSON.stringify(["recent replace"]));
    renderViewer();

    const editor = await enterEditMode();

    fireEvent.keyDown(editor, { ctrlKey: true, key: "h" });

    const findInput = await screen.findByRole("textbox", { name: "Find" });
    const replaceInput = await screen.findByRole("textbox", { name: "Replace" });

    expect(findInput).toHaveAttribute("placeholder", "Search (⇅ for history)");
    expect(replaceInput).toHaveAttribute("placeholder", "Replace (⇅ for history)");
    expect(findInput).toHaveValue("");
    expect(replaceInput).toHaveValue("");
    expect(screen.getByTestId("code-mirror-find-replace-popover")).toBeInTheDocument();

    await waitFor(() => {
      expect(findInput).toHaveFocus();
    });
    await user.keyboard("{Tab}");
    expect(replaceInput).toHaveFocus();

    fireEvent.keyDown(replaceInput, { key: "ArrowDown" });
    expect(replaceInput).toHaveValue("");
    fireEvent.keyDown(replaceInput, { key: "ArrowUp" });
    expect(replaceInput).toHaveValue("recent replace");
    fireEvent.keyDown(replaceInput, { key: "ArrowDown" });
    expect(replaceInput).toHaveValue("");

    fireEvent.change(replaceInput, { target: { value: "draft replacement" } });
    fireEvent.keyDown(replaceInput, { key: "ArrowUp" });
    expect(replaceInput).toHaveValue("recent replace");
    fireEvent.keyDown(replaceInput, { key: "ArrowDown" });
    expect(replaceInput).toHaveValue("draft replacement");

    await act(async () => findInput.focus());
    fireEvent.keyDown(findInput, { key: "ArrowDown" });
    expect(findInput).toHaveValue("");
    fireEvent.keyDown(findInput, { key: "ArrowUp" });
    expect(findInput).toHaveValue("recent find");
    fireEvent.keyDown(findInput, { key: "ArrowDown" });
    expect(findInput).toHaveValue("");

    fireEvent.change(findInput, { target: { value: "hello" } });
    fireEvent.keyDown(findInput, { key: "ArrowUp" });
    expect(findInput).toHaveValue("recent find");
    fireEvent.keyDown(findInput, { key: "ArrowDown" });
    expect(findInput).toHaveValue("hello");

    await waitFor(() => {
      expect(screen.getByText("1 / 2")).toBeInTheDocument();
    });

    fireEvent.keyDown(findInput, { altKey: true, key: "c" });
    fireEvent.keyDown(findInput, { altKey: true, key: "w" });
    fireEvent.keyDown(findInput, { altKey: true, key: "r" });
    expect(readCodeMirrorFindReplaceHistory(CODEMIRROR_FIND_HISTORY_STORAGE_KEY)).toEqual(["recent find"]);
    fireEvent.keyDown(findInput, { key: "F3" });
    expect(readCodeMirrorFindReplaceHistory(CODEMIRROR_FIND_HISTORY_STORAGE_KEY)).toEqual(["hello", "recent find"]);

    fireEvent.change(findInput, { target: { value: "bye" } });
    fireEvent.keyDown(findInput, { key: "F3", shiftKey: true });
    expect(readCodeMirrorFindReplaceHistory(CODEMIRROR_FIND_HISTORY_STORAGE_KEY)).toEqual(["bye", "hello", "recent find"]);
    expect(readCodeMirrorFindReplaceHistory(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY)).toEqual(["recent replace"]);

    const matchCase = screen.getByRole("button", { name: "Match case" });
    expect(matchCase).toHaveAttribute("aria-pressed", "true");
    // The panel has another background than the toolbar.
    const focusColor = (name: string) => getComputedStyle(screen.getByRole("button", { name })).getPropertyValue(FOCUS_COLOR_CSS_VARIABLE);
    expect(focusColor("Match case")).not.toBe("");
    expect(focusColor("Match case")).not.toBe(focusColor("Save"));
    expect(screen.getByRole("button", { name: "Match whole word" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Use regular expression" })).toHaveAttribute("aria-pressed", "true");
    expect(mockTextEditorCommands.nextSearchResult).toHaveBeenCalledTimes(1);
    expect(mockTextEditorCommands.previousSearchResult).toHaveBeenCalledTimes(1);

    await user.hover(screen.getByRole("button", { name: "Next match" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Next match (F3)");

    await user.unhover(screen.getByRole("button", { name: "Next match" }));
    await user.hover(matchCase);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Toggle case-sensitive matching (Alt+C)");

    const replaceAllButton = screen.getByRole("button", { name: "Replace all" });
    await act(async () => replaceAllButton.focus());
    await user.keyboard("{Tab}");
    expect(findInput).toHaveFocus();
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(replaceAllButton).toHaveFocus();

    fireEvent.change(replaceInput, { target: { value: "goodbye" } });
    await act(async () => replaceInput.focus());
    fireEvent.keyDown(replaceInput, { key: "Enter" });
    expect(replaceInput).toHaveFocus();
    expect(readCodeMirrorFindReplaceHistory(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY)).toEqual(["goodbye", "recent replace"]);

    fireEvent.change(replaceInput, { target: { value: "done" } });
    fireEvent.keyDown(replaceInput, { altKey: true, ctrlKey: true, key: "Enter" });
    expect(replaceInput).toHaveFocus();
    expect(readCodeMirrorFindReplaceHistory(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY)).toEqual(["done", "goodbye", "recent replace"]);

    fireEvent.change(replaceInput, { target: { value: "temporary draft" } });
    fireEvent.keyDown(replaceInput, { key: "ArrowUp" });
    expect(replaceInput).toHaveValue("done");

    expect(mockTextEditorCommands.replaceCurrentSearchResult).toHaveBeenCalledTimes(1);
    expect(mockTextEditorCommands.replaceAllSearchResults).toHaveBeenCalledTimes(1);
  });

  it("does not save drafts on close or run replacement shortcuts without an active query", async () => {
    localStorage.removeItem(CODEMIRROR_FIND_HISTORY_STORAGE_KEY);
    localStorage.removeItem(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY);
    renderViewer();

    const editor = await enterEditMode();
    fireEvent.keyDown(editor, { ctrlKey: true, key: "h" });
    const findInput = await screen.findByRole("textbox", { name: "Find" });
    const replaceInput = screen.getByRole("textbox", { name: "Replace" });
    fireEvent.change(replaceInput, { target: { value: "replacement draft" } });
    await act(async () => replaceInput.focus());

    expect(screen.getByRole("button", { name: "Replace all" })).toBeDisabled();
    fireEvent.keyDown(replaceInput, { key: "Enter" });
    fireEvent.keyDown(replaceInput, { key: "Enter", ctrlKey: true, altKey: true });
    expect(mockTextEditorCommands.replaceCurrentSearchResult).not.toHaveBeenCalled();
    expect(mockTextEditorCommands.replaceAllSearchResults).not.toHaveBeenCalled();
    expect(localStorage.getItem(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY)).toBeNull();

    fireEvent.change(findInput, { target: { value: "search draft" } });
    fireEvent.click(within(screen.getByTestId("code-mirror-find-replace-popover")).getByRole("button", { name: "Close" }));
    expect(localStorage.getItem(CODEMIRROR_FIND_HISTORY_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(CODEMIRROR_REPLACE_HISTORY_STORAGE_KEY)).toBeNull();
  });
});
