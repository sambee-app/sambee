import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeEditStatusResponse } from "../../types";
import { NativeEditStatus } from "../NativeEditStatus";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: listenMock,
}));

const STATUS: NativeEditStatusResponse = {
  runtimeAvailable: true,
  automaticSmbSupported: true,
  overall: "needs_attention",
  sessions: [
    {
      sessionId: "target-1",
      originalName: "Quarterly report.docx",
      localName: "Quarterly report.docx",
      localNameAdjusted: false,
      state: "needs_attention",
      observation: "watching",
      syncPhase: "needs_attention",
      stateChangedAtEpochSeconds: 1_700_000_000,
      pendingSnapshots: 1,
      needsAttention: "content_conflict",
      waitingForWriter: false,
      hasUncertainPublication: false,
      hasLocalOnlyPause: false,
      sizeBytes: 2_400_000,
      localSafety: "unverified",
      appNames: ["Word"],
      appUseAvailable: true,
      reclaimableBytes: null,
      discardReclaimableBytes: 4_800_000,
      discardVersion: "reviewed-local-version",
      conflictCopyConfirmed: false,
      confirmedConflictCopyPath: null,
      actions: ["download_edited_copy", "stop_watching", "save_as_copy", "discard_local_edits"],
    },
  ],
  retainedCopies: [],
  reclaimableBytes: 0,
  migrations: [
    {
      migrationId: "migration-1",
      originalName: "Legacy draft.docx",
      recoverable: true,
      reason: "The previous manual session could not be verified with a current grant.",
    },
  ],
  storage: {
    budgetBytes: 32 * 1024 ** 3,
    retainedWorkingFiles: 2_400_000,
    siblings: 0,
    snapshots: 2_400_000,
    partialTransfers: 0,
    outstandingReservations: 0,
    totalCharged: 4_800_000,
    sharedCaptureAllowance: 2_400_000,
  },
};

function statusWithSession(overrides: Partial<NativeEditStatusResponse["sessions"][number]>): NativeEditStatusResponse {
  const status = structuredClone(STATUS);
  status.sessions = [{ ...status.sessions[0]!, ...overrides }];
  status.migrations = [];
  return status;
}

describe("NativeEditStatus", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    listenMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_native_edit_status") return STATUS;
      return undefined;
    });
    listenMock.mockResolvedValue(vi.fn());
  });

  afterEach(cleanup);

  it("renders durable session, storage, and migration recovery without local paths or redundant close button", async () => {
    render(<NativeEditStatus />);

    expect(await screen.findByText("Quarterly report.docx")).toBeInTheDocument();
    expect(screen.getByText("Legacy draft.docx")).toBeInTheDocument();
    expect(screen.getByText("The previous manual session could not be verified with a current grant.")).toBeInTheDocument();
    expect(screen.getByText(/The shared file changed on the server/)).toBeInTheDocument();
    expect(screen.getByText("Sync needs attention")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    expect(screen.queryByText(/C:\\\\|\/home\/|operation-/i)).not.toBeInTheDocument();
  });

  it("refreshes detailed status from the Background Sync header", async () => {
    render(<NativeEditStatus />);

    const refresh = await screen.findByRole("button", { name: "Refresh status" });
    const title = screen.getByRole("heading", { name: "Background Sync" });
    expect(title.closest("header")).toContainElement(refresh);
    expect(refresh).toBeEnabled();

    invokeMock.mockClear();
    fireEvent.click(refresh);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_native_edit_status", { includeDialogDetails: true }));
  });

  it("shows legacy-recovery banner text when attention is caused only by legacy edit recovery items", async () => {
    const legacyOnlyStatus: NativeEditStatusResponse = {
      ...structuredClone(STATUS),
      sessions: [],
      retainedCopies: [],
      startupRecoveryIssueCount: 0,
    };
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_native_edit_status") return legacyOnlyStatus;
      return undefined;
    });

    render(<NativeEditStatus />);

    expect(await screen.findByText("Legacy edit recovery needs attention")).toBeInTheDocument();
    expect(
      screen.getByText("Export or discard the legacy items below to clear this notice. No current files need attention.")
    ).toBeInTheDocument();
    expect(screen.queryByText("Sync needs attention")).not.toBeInTheDocument();
  });

  it("pauses timer and event refreshes while hidden and refreshes on return", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      render(<NativeEditStatus />);
      const onStatusChanged = listenMock.mock.calls[0]![1] as () => void;

      await act(async () => {
        onStatusChanged();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(invokeMock).not.toHaveBeenCalled();

      await act(async () => {
        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(invokeMock).toHaveBeenNthCalledWith(1, "get_native_edit_status", { includeDialogDetails: false });
      expect(invokeMock).toHaveBeenNthCalledWith(2, "get_native_edit_status", { includeDialogDetails: true });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(invokeMock).toHaveBeenCalledTimes(3);
      expect(invokeMock).toHaveBeenNthCalledWith(3, "get_native_edit_status", { includeDialogDetails: false });

      await act(async () => {
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        onStatusChanged();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(invokeMock).toHaveBeenCalledTimes(3);

      await act(async () => {
        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(invokeMock).toHaveBeenCalledTimes(5);
      expect(invokeMock).toHaveBeenNthCalledWith(4, "get_native_edit_status", { includeDialogDetails: false });
      expect(invokeMock).toHaveBeenNthCalledWith(5, "get_native_edit_status", { includeDialogDetails: true });
    } finally {
      cleanup();
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });

  it("uses runtime commands and a native save dialog for edited-copy export", async () => {
    render(<NativeEditStatus />);
    await screen.findByText("Quarterly report.docx");

    const downloadButtons = screen.getAllByRole("button", { name: "Download edited copy" });
    fireEvent.click(downloadButtons[downloadButtons.length - 1]!);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("export_native_edit_copy", {
        sessionId: "target-1",
      });
    });
    expect(invokeMock).not.toHaveBeenCalledWith(
      expect.stringMatching(/finish|discard_editing|recovery_upload|resolve_conflict/),
      expect.anything()
    );
  });

  it("requires explicit confirmation before discarding conflicted local edits without a confirmed SMB conflict copy", async () => {
    render(<NativeEditStatus />);
    await screen.findByText("Quarterly report.docx");

    expect(screen.getByText(/Other local files:/)).toBeInTheDocument();
    expect(screen.getByText(/Space you can free:/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discard local edits" }));
    expect(await screen.findByRole("heading", { name: "Confirm Companion action" })).toBeInTheDocument();
    expect(screen.getByText(/Close any affected files/)).toBeInTheDocument();
    expect(screen.getByText(/Local file to discard: Quarterly report\.docx/)).toBeInTheDocument();
    const continueButton = screen.getByRole("button", { name: "Continue" });
    expect(continueButton).toBeDisabled();
    expect(invokeMock).not.toHaveBeenCalledWith("discard_native_edit_local_edits", expect.anything());

    fireEvent.click(screen.getByRole("checkbox"));
    expect(continueButton).toBeEnabled();
    fireEvent.click(continueButton);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("discard_native_edit_local_edits", {
        sessionId: "target-1",
        discardVersion: "reviewed-local-version",
        confirmedDiscardWithoutCopy: true,
      });
    });
  });

  it("hides discard_local_edits until a reviewed discardVersion is present", async () => {
    const status = statusWithSession({
      discardVersion: null,
      actions: ["download_edited_copy", "save_as_copy", "discard_local_edits"],
    });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_native_edit_status") return status;
      return undefined;
    });

    render(<NativeEditStatus />);
    const article = (await screen.findByText("Quarterly report.docx")).closest("article");
    expect(article).not.toBeNull();
    const scoped = within(article!);

    expect(scoped.getByRole("button", { name: "Save as copy" })).toBeInTheDocument();
    expect(scoped.queryByRole("button", { name: "Discard local edits" })).not.toBeInTheDocument();
  });

  it("shows a local recovery warning when startup recovery issues exist", async () => {
    const status = { ...statusWithSession({}), startupRecoveryIssueCount: 2 };
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_native_edit_status") return status;
      return undefined;
    });

    render(<NativeEditStatus />);
    const warning = await screen.findByRole("alert");
    expect(within(warning).getByRole("heading", { name: "Local recovery attention" })).toBeInTheDocument();
    expect(within(warning).getByText(/Companion found 2 local recovery issue\(s\) at startup/)).toBeInTheDocument();
    expect(within(warning).getByText(/Companion logs/)).toBeInTheDocument();
  });

  it("displays the conflict-copy path after save_as_copy and ignores cancelled exports", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_native_edit_status") return STATUS;
      if (command === "save_native_edit_as_copy") return { destinationPath: "docs/Quarterly report (conflict copy).docx" };
      if (command === "export_native_edit_copy") return false;
      return undefined;
    });

    render(<NativeEditStatus />);
    await screen.findByText("Quarterly report.docx");

    fireEvent.click(screen.getByRole("button", { name: "Save as copy" }));
    expect(await screen.findByText("Saved a separate copy at docs/Quarterly report (conflict copy).docx.")).toBeInTheDocument();

    const downloadButtons = screen.getAllByRole("button", { name: "Download edited copy" });
    fireEvent.click(downloadButtons[downloadButtons.length - 1]!);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("export_native_edit_copy", { sessionId: "target-1" });
    });
    expect(screen.queryByText(/Export completed/)).not.toBeInTheDocument();
  });

  it("offers retry only when the runtime declares retryable work for an otherwise safe waiting copy", async () => {
    const status = statusWithSession({
      state: "waiting_to_sync",
      syncPhase: "idle",
      needsAttention: null,
      pendingSnapshots: 1,
      actions: ["stop_watching", "retry_sync"],
    });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_native_edit_status") return status;
      return undefined;
    });

    render(<NativeEditStatus />);
    const retry = await screen.findByRole("button", { name: "Retry sync" });
    fireEvent.click(retry);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("retry_native_edit_sync", { sessionId: "target-1" });
    });
  });

  it("preserves removal details only until the retained file version changes", async () => {
    let statusChangedListener: (() => void) | undefined;
    let olderVersion = "checked-older-version";
    listenMock.mockImplementation(async (event: string, handler: () => void) => {
      if (event === "automatic-native-edit-status-changed") {
        statusChangedListener = handler;
      }
      return vi.fn();
    });

    const recentStopped = {
      ...STATUS.sessions[0]!,
      sessionId: "target-1",
      originalName: "Recent.docx",
      observation: "not_watching" as const,
      state: "not_watching" as const,
      needsAttention: null,
      sizeBytes: 2048,
      fileVersion: "checked-recent-version",
      localSafety: "verified_safe" as const,
      appNames: [],
      appUseAvailable: true,
      reclaimableBytes: 2048,
      actions: ["resume_watching" as const, "remove_local_copy" as const],
    };
    const extraStopped = {
      ...recentStopped,
      sessionId: "target-33",
      originalName: "Older Retained.docx",
      sizeBytes: 4096,
      fileVersion: olderVersion,
      reclaimableBytes: 4096,
    };
    const stripDetails = (session: typeof recentStopped) => ({
      ...session,
      localSafety: "unavailable" as const,
      appNames: [],
      appUseAvailable: false,
      reclaimableBytes: null,
      actions: ["resume_watching" as const],
    });

    invokeMock.mockImplementation(async (command: string, args?: { includeDialogDetails?: boolean }) => {
      if (command !== "get_native_edit_status") return undefined;
      if (args?.includeDialogDetails) {
        return {
          ...STATUS,
          sessions: [recentStopped],
          retainedCopies: [recentStopped, extraStopped],
          reclaimableBytes: 6144,
        };
      }
      return {
        ...STATUS,
        sessions: [stripDetails(recentStopped)],
        retainedCopies: [stripDetails(recentStopped), stripDetails({ ...extraStopped, fileVersion: olderVersion })],
        reclaimableBytes: 0,
      };
    });

    render(<NativeEditStatus />);

    // Wait for initial detailed dialog load to complete.
    await screen.findByText(/Space you can free: 6 KiB/);
    const olderArticle = (await screen.findByText("Older Retained.docx")).closest("article");
    expect(olderArticle).not.toBeNull();
    expect(within(olderArticle!).getByRole("button", { name: "Remove local copy" })).toBeInTheDocument();

    // Trigger a basic background refresh (includeDialogDetails: false).
    expect(statusChangedListener).toBeDefined();
    statusChangedListener!();

    await waitFor(() => {
      const basicCalls = invokeMock.mock.calls.filter(
        ([cmd, args]) => cmd === "get_native_edit_status" && !(args as { includeDialogDetails?: boolean })?.includeDialogDetails
      );
      expect(basicCalls.length).toBeGreaterThanOrEqual(2);
    });

    // Reclaimable total and older retained copy's Remove local copy action must remain intact.
    expect(screen.getByText(/Space you can free: 6 KiB/)).toBeInTheDocument();
    const olderAfterPoll = screen.getByText("Older Retained.docx").closest("article");
    expect(within(olderAfterPoll!).getByRole("button", { name: "Remove local copy" })).toBeInTheDocument();

    fireEvent.click(within(olderAfterPoll!).getByRole("button", { name: "Remove local copy" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    olderVersion = "newer-same-size-version";
    await act(async () => statusChangedListener!());
    expect(await screen.findByText(/The local copy changed/)).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByText(/Space you can free: 2 KiB/)).toBeInTheDocument();
    expect(within(olderAfterPoll!).queryByRole("button", { name: "Remove local copy" })).not.toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("remove_native_edit_local_copy", expect.anything());
  });

  it("keeps healthy synced rows compact, preserves Sync complete across polls, separates removed files, and supports search", async () => {
    let statusChangedListener: (() => void) | undefined;
    listenMock.mockImplementation(async (event: string, handler: () => void) => {
      if (event === "automatic-native-edit-status-changed") statusChangedListener = handler;
      return vi.fn();
    });

    const synced = {
      ...STATUS.sessions[0]!,
      sessionId: "note-1",
      originalName: "note.txt",
      localName: "note.txt",
      state: "sync_complete" as const,
      observation: "watching" as const,
      syncPhase: "idle" as const,
      needsAttention: null,
      sizeBytes: 874,
      fileVersion: "v1",
      localSafety: "verified_safe" as const,
      appNames: [],
      appUseAvailable: true,
      reclaimableBytes: null,
      discardVersion: null,
      actions: ["stop_watching" as const],
    };
    const removed = {
      ...synced,
      sessionId: "alarm-1",
      originalName: "alarmLog.txt",
      localName: "alarmLog.txt",
      state: "removed" as const,
      observation: "not_watching" as const,
      localSafety: "unavailable" as const,
      appUseAvailable: false,
      sizeBytes: null,
      fileVersion: null,
      actions: [],
    };

    invokeMock.mockImplementation(async (command: string, args?: { includeDialogDetails?: boolean }) => {
      if (command !== "get_native_edit_status") return undefined;
      if (args?.includeDialogDetails) {
        return { ...STATUS, overall: "watching", sessions: [synced, removed], retainedCopies: [synced], migrations: [] };
      }
      return {
        ...STATUS,
        overall: "watching",
        sessions: [{ ...synced, state: "watching", localSafety: "unavailable", appUseAvailable: false }, removed],
        retainedCopies: [{ ...synced, state: "watching", localSafety: "unavailable", appUseAvailable: false }],
        migrations: [],
      };
    });

    render(<NativeEditStatus />);

    expect(await screen.findByRole("heading", { name: "Current files (1)" })).toBeInTheDocument();
    expect(await screen.findByText("Sync complete")).toBeInTheDocument();
    expect(screen.queryByText("alarmLog.txt")).not.toBeInTheDocument();
    expect(screen.queryByText(/Unavailable can be reclaimed/)).not.toBeInTheDocument();

    // Basic background poll keeps Sync complete for unchanged fileVersion.
    await act(async () => statusChangedListener?.());
    expect(screen.getByText("Sync complete")).toBeInTheDocument();

    // Expanding healthy row shows plain copy and size without routine checks.
    fireEvent.click(screen.getByRole("button", { name: /note\.txt/ }));
    expect(screen.getByText("Your latest saved version is synced. Companion will sync future saves.")).toBeInTheDocument();
    expect(screen.getByText(/Updated:.*Local copy: 874 B/)).toBeInTheDocument();
    expect(screen.queryByText(/No app detected|verified/)).not.toBeInTheDocument();

    // Expanding Recent files shows removed file without active safety/app warnings.
    fireEvent.click(screen.getByRole("button", { name: "Recent files (1)" }));
    fireEvent.click(screen.getByRole("button", { name: /alarmLog\.txt/ }));
    expect(screen.getByText("The local copy was removed from your computer.")).toBeInTheDocument();
    expect(screen.queryByText(/Do not remove it|App check unavailable/)).not.toBeInTheDocument();

    // Search filters both lists and shows inline count + Clear search.
    const search = screen.getByRole("searchbox", { name: "Search by file name" });
    fireEvent.input(search, { target: { value: "alarm" } });
    expect(screen.getByText("0 of 1 current files")).toBeInTheDocument();
    expect(screen.getByText("alarmLog.txt")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search).toHaveValue("");
    expect(screen.queryByText(/current files/)).not.toBeInTheDocument();
  });
});
