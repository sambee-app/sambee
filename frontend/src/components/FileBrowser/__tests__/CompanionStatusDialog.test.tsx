import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UseCompanionNativeEditStatusResult } from "../../../hooks/useCompanionNativeEditStatus";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { SambeeThemeProvider } from "../../../theme/ThemeContext";
import type { CompanionNativeEditSession, CompanionNativeEditStatus } from "../../../types/companionNativeEdit";
import { CompanionStatusDialog } from "../CompanionStatusDialog";

function session(overrides: Partial<CompanionNativeEditSession> = {}): CompanionNativeEditSession {
  return {
    sessionId: "session-1",
    connectionId: "smb-1",
    originalName: "Report 2026.final.docx",
    localName: "Report 2026.final.docx",
    localNameAdjusted: false,
    localNameReason: null,
    state: "watching",
    observationState: "watching",
    syncPhase: "idle",
    reasonCode: "watching",
    reason: "Companion is watching the retained local copy.",
    stateChangedAt: "2026-12-09T12:00:00Z",
    localSafety: "verified_safe",
    appUse: "in_use",
    appNames: ["Microsoft Word"],
    sizeBytes: 12_345,
    reclaimableBytes: 12_345,
    actions: [
      { id: "stop_watching", safe: true, confirmationRequired: false, confirmationMessage: null },
      { id: "retry_sync", safe: true, confirmationRequired: false, confirmationMessage: null },
      { id: "check_publication_status", safe: true, confirmationRequired: false, confirmationMessage: null },
      { id: "download_edited_copy", safe: true, confirmationRequired: false, confirmationMessage: null },
      { id: "save_as_copy", safe: true, confirmationRequired: false, confirmationMessage: null },
      {
        id: "discard_local_edits",
        safe: true,
        confirmationRequired: true,
        confirmationMessage: "Close Report 2026.final.docx before continuing. Companion will discard the retained local version.",
        requiresExplicitDiscardConfirmation: true,
      },
      { id: "resume_watching", safe: false, confirmationRequired: false, confirmationMessage: null },
    ],
    discardReclaimableBytes: 24_690,
    conflictCopyConfirmed: false,
    discardVersion: "reviewed-local-version",
    confirmedConflictCopyPath: null,
    ...overrides,
  };
}

function activity(overrides: Partial<CompanionNativeEditStatus> = {}): CompanionNativeEditStatus {
  const defaultSession = session();
  return {
    contractVersion: 1,
    accountId: "account-1",
    serverUrl: "https://sambee.example.com",
    generatedAt: "2026-12-09T12:01:00Z",
    freshUntil: "2999-12-09T12:05:00Z",
    overallStatus: "watching",
    connection: { state: "connected", reasonCode: "connected", reason: "Companion is connected." },
    capability: {
      automaticSync: true,
      platform: "windows",
      serverContractVersion: 1,
      companionContractVersion: 1,
      reasonCode: "supported",
      reason: "Automatic sync is supported.",
    },
    sessions: [defaultSession],
    recentSessions: [],
    storage: {
      usedBytes: 12_345,
      budgetBytes: 100_000,
      siblingsBytes: 2_048,
      reclaimableBytes: 12_345,
      retainedCopies: [defaultSession],
      actions: [
        {
          id: "remove_stopped_local_copies",
          safe: true,
          confirmationRequired: true,
          confirmationMessage: "Only stopped, confirmed-clean copies will be removed. This action does not delete backups or SMB files.",
        },
      ],
    },
    ...overrides,
  };
}

function result(overrides: Partial<UseCompanionNativeEditStatusResult> = {}): UseCompanionNativeEditStatusResult {
  return {
    status: { status: "watching", reason: "Companion is watching a local working copy." },
    activity: activity(),
    scope: { accountId: "account-1", serverUrl: "https://sambee.example.com" },
    loading: false,
    nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
    refresh: vi.fn().mockResolvedValue(undefined),
    performAction: vi.fn().mockResolvedValue({ accepted: true, message: "Watching stopped.", resultPath: null, status: null }),
    performStorageAction: vi.fn().mockResolvedValue({
      accepted: true,
      message: "Removed 1 stopped local copy and kept 1 copy.",
      outcomes: [
        {
          sessionId: "session-1",
          originalName: "Report 2026.final.docx",
          result: "removed",
          reason: "The copy was stopped and confirmed clean.",
        },
        {
          sessionId: "session-2",
          originalName: "Draft.docx",
          result: "kept",
          reason: "The local edit needs attention.",
        },
      ],
      status: null,
    }),
    download: vi.fn().mockResolvedValue({ blob: new Blob(["edited"]), fileName: "Report 2026.final.docx" }),
    ...overrides,
  };
}

function DialogHarness({ status = result() }: { status?: UseCompanionNativeEditStatusResult }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <SambeeThemeProvider>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        Open status
      </button>
      <CompanionStatusDialog
        open={open}
        onClose={() => setOpen(false)}
        status={status}
        restoreFocusEl={triggerRef.current}
        onOpenLocalDrivesSettings={vi.fn()}
      />
    </SambeeThemeProvider>
  );
}

describe("CompanionStatusDialog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("always opens for an unpaired or unreachable Companion and links to Local Drives setup", async () => {
    const openSettings = vi.fn();
    const status = result({
      status: { status: "unreachable", reason: "A saved pairing exists, but Companion could not be reached." },
      activity: null,
      scope: { accountId: "account-1", serverUrl: "https://sambee.example.com" },
    });
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={openSettings} />
      </SambeeThemeProvider>
    );
    const user = userEvent.setup();

    expect(screen.getByRole("dialog", { name: "Companion Status" })).toBeInTheDocument();
    expect(screen.getByText("Companion unreachable")).toBeInTheDocument();
    expect(screen.getByText("Open Local Drives to check the connection.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open Local Drives" }));
    expect(openSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
  });

  it("shows original and adjusted local names without exposing local paths or secrets", () => {
    const adjusted = {
      ...session({
        localName: "Report_2026.final.docx",
        localNameAdjusted: true,
        localNameReason: "The operating system rejected a character in the original name.",
      }),
      local_path: "C:\\Users\\private\\Report.docx",
      secret: "private-secret",
    } as CompanionNativeEditSession;
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({ activity: activity({ sessions: [adjusted] }) })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    expect(screen.getByText("Report 2026.final.docx")).toBeInTheDocument();
    expect(screen.getByText(/Local name: Report_2026.final.docx/)).toBeInTheDocument();
    expect(screen.queryByText(/C:\\Users/)).not.toBeInTheDocument();
    expect(screen.queryByText("private-secret")).not.toBeInTheDocument();
    expect(screen.getByText("In use by Microsoft Word")).toBeInTheDocument();
    expect(screen.getByText(/may not reflect the latest SMB version/i)).toBeInTheDocument();
    expect(screen.getByText("Watching")).toBeInTheDocument();
    expect(screen.getByText(/State changed/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Active edits" })).toBeInTheDocument();
  });

  it("opens for an incompatible automatic-sync contract and names the actual reason", () => {
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            status: { status: "ready", reason: "Companion has no pending sync work." },
            nativeSmbEditCapability: {
              state: "unavailable",
              code: "server_update_required",
              reason: "Update the Sambee server to automatic-sync contract v1.",
            },
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    expect(screen.getByText("Native SMB editing unavailable")).toBeInTheDocument();
    expect(screen.getByText("Update the Sambee server to automatic-sync contract v1.")).toBeInTheDocument();
  });

  it("renders only actions Companion declares safe and executes them in the current session scope", async () => {
    const status = result();
    const user = userEvent.setup();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    expect(screen.getByRole("button", { name: "Stop watching" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check publication status" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save as copy" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resume watching" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Stop watching" }));
    await waitFor(() => expect(status.performAction).toHaveBeenCalledWith("session-1", "stop_watching"));
    expect(await screen.findByText("Watching stopped.")).toBeInTheDocument();
  });

  it("downloads a snapshot with its original SMB file name", async () => {
    const createObjectUrl = vi.fn(() => "blob:edited-copy");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectUrl;
        static revokeObjectURL = revokeObjectUrl;
      }
    );
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const status = result();
    const user = userEvent.setup();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    await user.click(screen.getByRole("button", { name: "Download edited copy" }));

    await waitFor(() => expect(status.download).toHaveBeenCalledWith("session-1"));
    expect(anchorClick).toHaveBeenCalledOnce();
    const anchor = anchorClick.mock.instances[0] as HTMLAnchorElement;
    expect(anchor.download).toBe("Report 2026.final.docx");
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:edited-copy");
  });

  it("requires explicit discard confirmation and shows local version and estimated reclaimed space", async () => {
    const status = result();
    const user = userEvent.setup();
    const { rerender } = renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    expect(screen.getByText(/Sibling files:/)).toBeInTheDocument();
    expect(screen.getByText(/Reclaimable:/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Discard local edits" }));
    const confirmation = await screen.findByRole("dialog", { name: "Confirm Companion action" });
    expect(within(confirmation).getByText(/Close any affected documents/)).toBeInTheDocument();
    expect(within(confirmation).getByText(/Local version to discard: Report 2026\.final\.docx/)).toBeInTheDocument();
    expect(within(confirmation).getByText(/Estimated reclaimed space:/)).toBeInTheDocument();
    const confirmButton = within(confirmation).getByRole("button", { name: "Discard local edits" });
    expect(confirmButton).toBeDisabled();
    expect(status.performAction).not.toHaveBeenCalled();

    rerender(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={{ ...status, activity: activity({ sessions: [session({ discardVersion: "later-local-version" })] }) }}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    await user.click(within(confirmation).getByRole("checkbox", { name: /saved my local edit elsewhere/i }));
    expect(confirmButton).toBeEnabled();
    await user.click(confirmButton);
    await waitFor(() =>
      expect(status.performAction).toHaveBeenCalledWith("session-1", "discard_local_edits", {
        confirmedDiscardWithoutCopy: true,
        discardVersion: "reviewed-local-version",
      })
    );
  });

  it("shows one pairing instruction and makes setup the primary action when unpaired", () => {
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            status: { status: "not_paired", reason: "This browser is not paired with Sambee Companion." },
            activity: null,
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    const dialog = within(screen.getByRole("dialog", { name: "Companion Status" }));
    expect(dialog.getByText("Open Local Drives to pair this browser with Companion.")).toBeInTheDocument();
    expect(dialog.queryByText("This browser is not paired with Sambee Companion.")).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Open Local Drives" })).toHaveClass("MuiButton-contained");
    expect(dialog.getByRole("button", { name: "Close" })).toHaveClass("MuiButton-outlined");
  });

  it("distinguishes an empty activity list from a failed activity check", () => {
    const { rerender } = renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({ activity: activity({ sessions: [], storage: null }) })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    expect(screen.getAllByText("No active or recent edits.")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Active edits" })).not.toBeInTheDocument();

    rerender(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            status: { status: "unavailable", reason: "The Companion activity request timed out." },
            activity: null,
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    expect(screen.getByText("Activity Unavailable")).toBeInTheDocument();
    expect(screen.getByText("Sambee could not load edit or sync activity.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Local Drives" })).toHaveClass("MuiButton-contained");
    expect(screen.queryByText("No active or recent edits.")).not.toBeInTheDocument();
  });

  it("shows one checking line, then directs confirmed update requirements to Companion Preferences only", () => {
    const renderStatus = (state: "checking" | "update_required") => (
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({ status: { status: state, reason: "Test status detail" }, loading: state === "checking", activity: null })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    const { rerender } = renderWithStyles(renderStatus("checking"));
    expect(screen.getByRole("status")).toHaveTextContent(/^Checking Companion…$/);
    rerender(renderStatus("update_required"));
    expect(screen.getByRole("status")).toHaveTextContent("Companion Update Required");
    expect(screen.getByText(/open Preferences in the Companion app/)).toBeInTheDocument();
    expect(screen.queryByText(/updates automatically/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")).toEqual([screen.getByRole("button", { name: "Close" })]);
  });

  it("preserves server-update reasons instead of directing users to Companion Preferences", () => {
    const serverReason =
      "This Sambee server does not provide the V1 native-edit status contract. Update Sambee to enable automatic editing.";
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            status: { status: "update_required", reason: serverReason },
            activity: activity({
              connection: { state: "update_required", reasonCode: "update_required", reason: serverReason },
              capability: {
                automaticSync: false,
                platform: "windows",
                serverContractVersion: null,
                companionContractVersion: 1,
                reasonCode: "companion_server_update_required",
                reason: serverReason,
              },
            }),
            nativeSmbEditCapability: { state: "unavailable", code: "companion_server_update_required", reason: serverReason },
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    expect(screen.getByRole("status")).toHaveTextContent(serverReason);
    expect(screen.queryByText(/open Preferences in the Companion app/)).not.toBeInTheDocument();
  });

  it("uses the drawer Back button without a duplicate footer Close button", async () => {
    const matchMedia = window.matchMedia;
    vi.stubGlobal("matchMedia", (query: string) => ({
      ...matchMedia.call(window, query),
      matches: query.includes("max-width"),
    }));
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness />);

    await user.click(screen.getByRole("button", { name: "Open status" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Companion Status" }));
    expect(dialog.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Companion Status" })).not.toBeInTheDocument());
  });

  it("shows localized app-check states without inferring app closure", () => {
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            activity: activity({
              sessions: [
                session({ sessionId: "checking", appUse: "checking", appNames: [] }),
                session({ sessionId: "none", originalName: "None.docx", appUse: "none", appNames: [] }),
                session({ sessionId: "unavailable", originalName: "Unknown.docx", appUse: "unavailable", appNames: [] }),
              ],
            }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    expect(screen.getByText("Checking for apps using this copy…")).toBeInTheDocument();
    expect(screen.getByText("No app detected")).toBeInTheDocument();
    expect(screen.getByText("App check unavailable")).toBeInTheDocument();
  });

  it("requires a safe, Companion-declared confirmation before removing stopped copies and reports outcomes", async () => {
    const status = result();
    const user = userEvent.setup();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    const remove = screen.getByRole("button", { name: "Remove stopped local copies" });
    await user.click(remove);
    const confirmation = await screen.findByRole("dialog", { name: "Confirm Companion action" });
    expect(within(confirmation).getByText(/Only stopped, confirmed-clean copies will be removed/)).toBeInTheDocument();
    expect(status.performStorageAction).not.toHaveBeenCalled();

    await user.click(within(confirmation).getByRole("button", { name: "Remove stopped local copies" }));
    await waitFor(() => expect(status.performStorageAction).toHaveBeenCalledWith("remove_stopped_local_copies"));
    expect(await screen.findByText("Removed 1 stopped local copy and kept 1 copy.")).toBeInTheDocument();
    expect(screen.getByText(/Removed Report 2026.final.docx/)).toBeInTheDocument();
    expect(screen.getByText(/Kept Draft.docx. The local edit needs attention/)).toBeInTheDocument();
    expect(screen.queryByText(/C:\\|\\\\|local path/i)).not.toBeInTheDocument();
  });

  it("does not show a global storage action Companion did not declare safe", () => {
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            activity: activity({
              storage: {
                usedBytes: 10,
                budgetBytes: 100,
                siblingsBytes: 0,
                reclaimableBytes: 0,
                retainedCopies: [],
                actions: [
                  {
                    id: "remove_stopped_local_copies",
                    safe: false,
                    confirmationRequired: true,
                    confirmationMessage: "No safe copy can be removed.",
                  },
                ],
              },
            }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    expect(screen.queryByRole("button", { name: "Remove stopped local copies" })).not.toBeInTheDocument();
  });

  it("supports Escape and restores focus to the status trigger", async () => {
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness />);
    const trigger = screen.getByRole("button", { name: "Open status" });
    await user.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Companion Status" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Companion Status" })).not.toBeInTheDocument());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(trigger).toHaveFocus();
  });

  it("displays the conflict-copy path even when Companion returns a generic action message and requests app use on open", async () => {
    const user = userEvent.setup();
    const status = result({
      activity: activity({
        sessions: [
          session({
            appUse: "checking",
            appNames: [],
          }),
        ],
      }),
      performAction: vi.fn().mockResolvedValue({
        accepted: true,
        message: "The protected snapshot was published as an SMB sibling copy.",
        resultPath: "docs/Report 2026.final (conflict copy).docx",
        status: null,
      }),
    });

    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    expect(status.refresh).toHaveBeenCalledWith({ includeAppUse: true });
    expect(screen.getByText("Checking for apps using this copy…")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save as copy" }));
    expect(await screen.findByText("A conflict copy was saved at docs/Report 2026.final (conflict copy).docx.")).toBeInTheDocument();
  });
});
