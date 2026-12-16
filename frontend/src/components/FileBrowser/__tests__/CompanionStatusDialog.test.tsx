import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseCompanionNativeEditStatusResult } from "../../../hooks/useCompanionNativeEditStatus";
import { authSession } from "../../../services/authSession";
import { requireTestValue } from "../../../test/helpers/assertions";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { SambeeThemeProvider } from "../../../theme/ThemeContext";
import type {
  CompanionNativeEditActionResult,
  CompanionNativeEditSession,
  CompanionNativeEditStatus,
} from "../../../types/companionNativeEdit";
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
      { id: "stop_watching", safe: true, confirmationRequired: false },
      { id: "retry_sync", safe: true, confirmationRequired: false },
      { id: "check_publication_status", safe: true, confirmationRequired: false },
      { id: "download_edited_copy", safe: true, confirmationRequired: false },
      { id: "save_as_copy", safe: true, confirmationRequired: false },
      {
        id: "discard_local_edits",
        safe: true,
        confirmationRequired: true,
        requiresExplicitDiscardConfirmation: true,
      },
      { id: "resume_watching", safe: false, confirmationRequired: false },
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
        },
      ],
    },
    ...overrides,
  };
}

function result(overrides: Partial<UseCompanionNativeEditStatusResult> = {}): UseCompanionNativeEditStatusResult {
  return {
    status: { status: "watching", reasonCode: "watching", reason: "Companion is watching a local working copy." },
    toolbar: { status: "watching", headline: "Companion is watching a local working copy.", pendingSyncCount: null, refreshing: false },
    activity: activity(),
    lastKnownActivity: null,
    scope: { accountId: "account-1", serverUrl: "https://sambee.example.com" },
    loading: false,
    nativeSmbEditCapability: { state: "supported", contractVersion: 1, reason: "Supported" },
    refresh: vi.fn().mockResolvedValue(undefined),
    performAction: vi.fn().mockResolvedValue({ accepted: true, message: "Automatic watching stopped.", resultPath: null, status: null }),
    performStorageAction: vi.fn().mockResolvedValue({
      accepted: true,
      message: "Removed 1 stopped local copy/copies and kept 1.",
      outcomes: [
        {
          sessionId: "session-1",
          originalName: "Report 2026.final.docx",
          result: "removed",
          reasonCode: null,
          reason: "The copy was stopped and confirmed clean.",
        },
        {
          sessionId: "session-2",
          originalName: "Draft.docx",
          result: "kept",
          reasonCode: "needs_attention",
          reason: "The local edit needs attention.",
        },
      ],
      status: null,
    }),
    download: vi.fn().mockResolvedValue({
      url: "http://localhost:21549/api/download-intents/intent-token-1",
      fileName: "Report 2026.final.docx",
    }),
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

async function openFileActions(user: ReturnType<typeof userEvent.setup>, name = "Report 2026.final.docx") {
  await user.click(await screen.findByRole("button", { name: `More actions for ${name}` }));
}

function mockWideLayout(initiallyWide: boolean) {
  const matchMedia = window.matchMedia;
  const changes = new EventTarget();
  let wide = initiallyWide;
  let mobile = false;
  vi.stubGlobal("matchMedia", (query: string) => {
    const original = matchMedia.call(window, query);
    if (query !== "(min-width: 48rem)" && !query.includes("max-width")) return original;
    return {
      ...original,
      get matches() {
        return query.includes("max-width") ? mobile : wide;
      },
      addEventListener: changes.addEventListener.bind(changes),
      removeEventListener: changes.removeEventListener.bind(changes),
    };
  });
  return (value: boolean, useDrawer = false) => {
    wide = value;
    mobile = useDrawer;
    act(() => changes.dispatchEvent(new Event("change")));
  };
}

describe("CompanionStatusDialog", () => {
  beforeEach(() => {
    mockWideLayout(true);
  });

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

    expect(screen.getByRole("dialog", { name: "Background Sync" })).toHaveAccessibleDescription(
      "Check the sync status of SMB files you open in desktop apps."
    );
    expect(screen.getByText("Companion unreachable")).toBeInTheDocument();
    expect(screen.getByText("Open Local Drives to check the connection.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open Local Drives" }));
    expect(openSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Check again" })).not.toBeInTheDocument();
  });

  it("shows original and adjusted local names without exposing local paths or secrets", async () => {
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

    const file = screen.getByRole("button", { name: "Report 2026.final.docx Watching" });
    expect(screen.queryByText(/Local name:/)).not.toBeInTheDocument();
    await userEvent.setup().click(file);
    expect(screen.getByText(/Local name: Report_2026.final.docx/)).toBeInTheDocument();
    expect(screen.queryByText(/C:\\Users/)).not.toBeInTheDocument();
    expect(screen.queryByText("private-secret")).not.toBeInTheDocument();
    expect(screen.queryByText("In use by Microsoft Word")).not.toBeInTheDocument();
    expect(screen.getByText("Watching")).toBeInTheDocument();
    expect(screen.getByText(/Updated:.*Local copy:/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Current files (1)" })).toBeInTheDocument();
  });

  it("uses one keyboard disclosure for the file and status without including its actions", async () => {
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness />);
    await user.click(screen.getByRole("button", { name: "Open status" }));
    const file = screen.getByRole("button", { name: "Report 2026.final.docx Watching" });
    await user.click(within(file).getByText("Watching"));
    expect(file).toHaveAttribute("aria-expanded", "true");
    const panel = document.getElementById(file.getAttribute("aria-controls") ?? "");
    expect(panel).toHaveTextContent("Companion is watching this file and will sync changes when you save.");
    await user.keyboard(" ");
    expect(file).toHaveAttribute("aria-expanded", "false");
    expect(file).not.toHaveAttribute("aria-controls");
    await user.keyboard("{Enter}");
    expect(file).toHaveAttribute("aria-expanded", "true");
    await user.tab();
    expect(screen.getByRole("button", { name: "Stop watching" })).toHaveFocus();
    await openFileActions(user);
    expect(file).toHaveAttribute("aria-expanded", "true");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: /More actions for/ })).toHaveFocus();
  });

  it("shows confirmed-save details without repeating routine checks or storage help", async () => {
    const healthy = session({ state: "sync_complete", reasonCode: "sync_complete", appUse: "none", reclaimableBytes: null });
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness status={result({ activity: activity({ sessions: [healthy] }) })} />);
    await user.click(screen.getByRole("button", { name: "Open status" }));
    await user.click(screen.getByRole("button", { name: "Report 2026.final.docx Sync complete" }));
    const row = within(screen.getByTestId("companion-session-session-1"));
    expect(row.getByText("Your latest saved version is synced. Companion will sync future saves.")).toBeInTheDocument();
    expect(row.getByText(/Updated:.*Local copy:/)).toBeInTheDocument();
    expect(row.queryByText(/verified|No app detected|open the file in Sambee/i)).not.toBeInTheDocument();
    expect(screen.getByTestId("companion-storage-summary")).toHaveTextContent(/without changing your local copy/);
  });

  it.each(["compact dialog", "drawer"])(
    "restores focus when a routine action moves into and out of More actions in the %s",
    async (shell) => {
      const setWide = mockWideLayout(true);
      const user = userEvent.setup();
      const row = session({ actions: [{ id: "stop_watching", safe: true, confirmationRequired: false }] });
      renderWithStyles(<DialogHarness status={result({ activity: activity({ sessions: [row], storage: null }) })} />);
      await user.click(screen.getByRole("button", { name: "Open status" }));
      act(() => screen.getByRole("button", { name: "Stop watching" }).focus());
      setWide(false, shell === "drawer");
      const trigger = screen.getByRole("button", { name: /More actions for/ });
      expect(trigger).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("menuitem", { name: "Stop watching" })).toHaveFocus();
      setWide(true);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Report 2026.final.docx Watching" })).toHaveFocus();
    }
  );

  it.each(["same control", "control moved", "user moved focus"])(
    "restores pending action focus only when appropriate: %s",
    async (scenario) => {
      const setWide = mockWideLayout(true);
      let resolve: ((value: CompanionNativeEditActionResult) => void) | undefined;
      const promise = new Promise<CompanionNativeEditActionResult>((resolveAction) => {
        resolve = resolveAction;
      });
      const status = result({ performAction: vi.fn().mockReturnValue(promise) });
      const user = userEvent.setup();
      renderWithStyles(<DialogHarness status={status} />);
      await user.click(screen.getByRole("button", { name: "Open status" }));
      const control = screen.getByRole("button", { name: "Stop watching" });
      await user.click(control);
      expect(control).toBeDisabled();
      const search = screen.getByRole("searchbox");
      if (scenario === "control moved") setWide(false);
      if (scenario === "user moved focus") await user.click(search);
      // jsdom does not move focus when a button becomes disabled.
      if (scenario === "same control") act(() => control.blur());
      await act(async () => requireTestValue(resolve)({ accepted: true, message: "", resultPath: null, status: null }));
      expect(screen.getByText("Stopped watching for new saves.")).toBeInTheDocument();
      expect(
        scenario === "user moved focus"
          ? search
          : scenario === "control moved"
            ? screen.getByRole("button", { name: /More actions for/ })
            : control
      ).toHaveFocus();
    }
  );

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

    expect(screen.getByText("Desktop app editing unavailable")).toBeInTheDocument();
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
    expect(screen.queryByText("Save as copy")).not.toBeInTheDocument();
    const menuButton = screen.getByRole("button", { name: "More actions for Report 2026.final.docx" });
    await openFileActions(user);
    expect(screen.getByRole("menuitem", { name: "Check save status" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Save as copy" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Resume watching" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(menuButton).toHaveFocus();
    expect(screen.getByRole("dialog", { name: "Background Sync" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Stop watching" }));
    await waitFor(() => expect(status.performAction).toHaveBeenCalledWith("session-1", "stop_watching"));
    expect(await screen.findByText("Stopped watching for new saves.")).toBeInTheDocument();
  });

  it("redeems a streaming snapshot download intent inside an isolated hidden iframe without navigating the SPA", async () => {
    vi.spyOn(authSession, "getIdentity").mockReturnValue({ epoch: 1, userId: "account-1" });
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const status = result();
    const user = userEvent.setup();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    await openFileActions(user);
    await user.click(screen.getByRole("menuitem", { name: "Download edited copy" }));

    await waitFor(() => expect(status.download).toHaveBeenCalledWith("session-1"));
    expect(anchorClick).not.toHaveBeenCalled();
    const iframe = document.querySelector("iframe[sandbox='allow-downloads']") as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    expect(iframe?.src).toBe("http://localhost:21549/api/download-intents/intent-token-1");
    expect(iframe?.referrerPolicy).toBe("no-referrer");
    expect(iframe?.hidden).toBe(true);
  });

  it("aborts streaming download redemption if the active account changes mid-flight", async () => {
    const identitySpy = vi.spyOn(authSession, "getIdentity").mockReturnValue({ epoch: 1, userId: "account-1" });
    let resolveDownload: ((value: { url: string; fileName: string }) => void) | undefined;
    const status = result({
      download: vi.fn(
        () =>
          new Promise<{ url: string; fileName: string }>((resolve) => {
            resolveDownload = resolve;
          })
      ),
    });
    const user = userEvent.setup();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    await openFileActions(user);
    await user.click(screen.getByRole("menuitem", { name: "Download edited copy" }));
    identitySpy.mockReturnValue({ epoch: 2, userId: "account-2" });
    resolveDownload?.({ url: "http://localhost:21549/api/download-intents/intent-token-2", fileName: "Report 2026.final.docx" });

    expect(await screen.findByText(/Your Sambee account changed before the download started/)).toBeInTheDocument();
    expect(document.querySelector("iframe[sandbox='allow-downloads']")).toBeNull();
  });

  it.each(["ECONNABORTED", "ETIMEDOUT"])(
    "surfaces an unknown-outcome notice and refreshes status when Save as copy or storage cleanup times out with %s",
    async (code) => {
      const timeoutError = { code, isAxiosError: true, message: "timeout of 700000ms exceeded" };
      const status = result({
        performAction: vi.fn().mockRejectedValue(timeoutError),
        performStorageAction: vi.fn().mockRejectedValue(timeoutError),
      });
      const user = userEvent.setup();
      renderWithStyles(
        <SambeeThemeProvider>
          <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
        </SambeeThemeProvider>
      );
      vi.mocked(status.refresh).mockClear();

      await openFileActions(user);
      await user.click(screen.getByRole("menuitem", { name: "Save as copy" }));
      const notice = await screen.findByText(
        /timed out before Companion returned a final result.*new copy may already exist on the server/i
      );
      expect(notice).toBeInTheDocument();
      expect(status.refresh).toHaveBeenCalledWith({ includeAppUse: true });

      const search = screen.getByRole("searchbox", { name: "Search by file name" });
      await user.type(search, "different file");
      const filteredNotice = screen.getByRole("alert");
      expect(filteredNotice).toHaveTextContent(/new copy may already exist on the server/i);
      expect(screen.getByText("0 of 1 current files")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Clear search" }));
      expect(search).toHaveValue("");

      vi.mocked(status.refresh).mockClear();
      await user.click(screen.getByRole("button", { name: "Remove local copies" }));
      const confirmation = await screen.findByRole("dialog", { name: "Confirm Companion action" });
      await user.click(within(confirmation).getByRole("button", { name: "Remove local copies" }));
      expect(await screen.findByText(/Cleanup timed out before Companion returned a final result/i)).toBeInTheDocument();
      expect(status.refresh).toHaveBeenCalledWith({ includeAppUse: true });
    }
  );

  it.each([
    ["remove_local_copy", "Remove local copy"],
    ["keep_local_copy_only", "Keep local copy only"],
    ["resume_editing_session", "Resume editing"],
  ] as const)("waits for the Companion-required %s confirmation", async (id, label) => {
    const row = session({
      state: "not_watching",
      observationState: "not_watching",
      reasonCode: "watching_stopped",
      actions: [{ id, safe: true, confirmationRequired: true }],
    });
    const status = result({ activity: activity({ sessions: [row] }) });
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness status={status} />);
    await user.click(screen.getByRole("button", { name: "Open status" }));
    await openFileActions(user);
    await user.click(screen.getByRole("menuitem", { name: label }));
    const confirmation = within(await screen.findByRole("dialog", { name: "Confirm Companion action" }));
    expect(status.performAction).not.toHaveBeenCalled();
    if (id === "resume_editing_session") {
      expect(confirmation.getByText(/This is a local copy on your computer\. It may not match the latest shared file/)).toBeInTheDocument();
    }
    await user.click(confirmation.getByRole("button", { name: label }));
    expect(status.performAction).toHaveBeenCalledWith("session-1", id);
    await waitFor(() => expect(screen.getByRole("button", { name: /More actions for/ })).toHaveFocus());
  });

  it("requires explicit discard confirmation and shows local version and estimated reclaimed space", async () => {
    const status = result();
    const user = userEvent.setup();
    const { rerender } = renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    const menuButton = screen.getByRole("button", { name: "More actions for Report 2026.final.docx" });
    await openFileActions(user);
    await user.click(screen.getByRole("menuitem", { name: "Discard local edits" }));
    const firstConfirmation = await screen.findByRole("dialog", { name: "Confirm Companion action" });
    await user.click(within(firstConfirmation).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(menuButton).toHaveFocus());
    await openFileActions(user);
    await user.click(screen.getByRole("menuitem", { name: "Discard local edits" }));
    const confirmation = await screen.findByRole("dialog", { name: "Confirm Companion action" });
    // Localized confirmation appears once with no duplicated English confirmationMessage line.
    expect(within(confirmation).getAllByText(/Close any affected files/)).toHaveLength(1);
    expect(within(confirmation).getByText(/Local file to discard: Report 2026\.final\.docx/)).toBeInTheDocument();
    expect(within(confirmation).getByText(/Estimated space to free:/)).toBeInTheDocument();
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
    await user.click(within(confirmation).getByRole("checkbox", { name: /saved my local changes elsewhere/i }));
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
    const dialog = within(screen.getByRole("dialog", { name: "Background Sync" }));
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
    expect(screen.getAllByText("No current or recent files.")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: /Current files/ })).not.toBeInTheDocument();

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
    expect(screen.getByText("Sambee could not load sync activity.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Local Drives" })).toHaveClass("MuiButton-contained");
    expect(screen.queryByText("No current or recent files.")).not.toBeInTheDocument();
  });

  it("keeps the visible status and focused action unchanged when only the poll timestamps change", async () => {
    const live = result();
    const { rerender } = renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={live} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );
    const summary = screen.getByRole("status");
    const before = summary.textContent;
    const remove = screen.getByRole("button", { name: "Remove local copies" });
    await act(async () => remove.focus());

    rerender(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({ activity: activity({ generatedAt: "2026-12-09T12:02:00Z", freshUntil: "2026-12-09T12:02:30Z" }) })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    expect(screen.getByRole("status").textContent).toBe(before);
    expect(screen.getByRole("button", { name: "Remove local copies" })).toBe(remove);
    expect(remove).toHaveFocus();
  });

  it("keeps last known rows in place but cancels pending cleanup until a fresh check succeeds", async () => {
    const user = userEvent.setup();
    const live = result();
    const renderDialog = (status: UseCompanionNativeEditStatusResult) => (
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );
    const { rerender } = renderWithStyles(renderDialog(live));
    const sessionRow = screen.getByTestId("companion-session-session-1");
    const storage = screen.getByTestId("companion-storage-summary");
    await user.click(within(storage).getByRole("button", { name: "Remove local copies" }));
    expect(screen.getByRole("dialog", { name: "Confirm Companion action" })).toBeInTheDocument();

    rerender(
      renderDialog({
        ...live,
        status: { status: "unreachable", reason: "Could not reach Companion." },
        activity: null,
        lastKnownActivity: live.activity,
      })
    );
    expect(screen.getByText(/Showing last known status/)).toBeInTheDocument();
    expect(screen.getByTestId("companion-session-session-1")).toBe(sessionRow);
    expect(screen.getByTestId("companion-storage-summary")).toBe(storage);
    expect(within(storage).queryByText("Remove local copies")).not.toBeInTheDocument();
    expect(within(sessionRow).queryByText("Discard local edits")).not.toBeInTheDocument();

    rerender(renderDialog(live));
    expect(screen.queryByText(/Showing last known status/)).not.toBeInTheDocument();
    expect(await within(storage).findByRole("button", { name: "Remove local copies" })).toBeEnabled();
    expect(screen.queryByRole("dialog", { name: "Confirm Companion action" })).not.toBeInTheDocument();
    expect(live.performStorageAction).not.toHaveBeenCalled();
  });

  it("closes the per-file menu and keeps details available when activity becomes stale", async () => {
    const user = userEvent.setup();
    const live = result();
    const renderDialog = (status: UseCompanionNativeEditStatusResult) => (
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );
    const { rerender } = renderWithStyles(renderDialog(live));
    await openFileActions(user);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    rerender(renderDialog({ ...live, activity: null, lastKnownActivity: live.activity }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /More actions for/ })).not.toBeInTheDocument();
    const file = screen.getByRole("button", { name: "Report 2026.final.docx Watching" });
    expect(file).toHaveFocus();
    await user.click(file);
    expect(screen.getByText(/Updated:/)).toBeInTheDocument();
    expect(screen.queryByText("In use by Microsoft Word")).not.toBeInTheDocument();

    rerender(renderDialog(live));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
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
    const serverReason = "This Sambee server version does not support automatic desktop editing. Update Sambee to enable it.";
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

  it("uses the drawer Back button and puts file actions in the menu on mobile", async () => {
    const matchMedia = window.matchMedia;
    vi.stubGlobal("matchMedia", (query: string) => ({
      ...matchMedia.call(window, query),
      matches: query.includes("max-width"),
    }));
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness />);

    await user.click(screen.getByRole("button", { name: "Open status" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Background Sync" }));
    expect(dialog.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Stop watching" })).not.toBeInTheDocument();
    await openFileActions(user);
    expect(screen.getByRole("menuitem", { name: "Stop watching" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(dialog.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Background Sync" })).not.toBeInTheDocument());
  });

  it("shows localized app-check states without inferring app closure or unknown reclaimable space", async () => {
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            activity: activity({
              sessions: [
                session({
                  sessionId: "checking",
                  originalName: "Checking.docx",
                  state: "waiting_to_sync",
                  reasonCode: "waiting_for_application",
                  appUse: "checking",
                  appNames: [],
                  reclaimableBytes: null,
                }),
                session({ sessionId: "none", originalName: "None.docx", appUse: "none", appNames: [] }),
                session({
                  sessionId: "unavailable",
                  originalName: "Unknown.docx",
                  state: "not_watching",
                  observationState: "not_watching",
                  reasonCode: "watching_stopped",
                  appUse: "unavailable",
                  appNames: [],
                  actions: [{ id: "resume_watching", safe: true, confirmationRequired: false }],
                }),
              ],
            }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    const user = userEvent.setup();
    expect(screen.getByText("This local copy may not match the current shared file.")).toBeInTheDocument();
    for (const name of ["Checking.docx Waiting to sync", "None.docx Watching", "Unknown.docx Not watching"]) {
      await user.click(screen.getByRole("button", { name }));
    }
    const checking = within(screen.getByTestId("companion-session-checking"));
    expect(checking.getByText("Checking for apps using this copy…")).toBeInTheDocument();
    expect(checking.getByText(/Local copy:/)).toBeInTheDocument();
    expect(checking.queryByText(/can be freed/)).not.toBeInTheDocument();
    expect(screen.queryByText("No app detected")).not.toBeInTheDocument();
    expect(screen.getByText("App check unavailable")).toBeInTheDocument();
    expect(screen.getByText("This local copy may not match the current shared file.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Resume watching" }));
    expect(screen.getByText("Resumed watching for new saves.")).toBeInTheDocument();
  });

  it("requires a safe, Companion-declared confirmation before removing stopped copies and reports outcomes", async () => {
    const retainedCopy = session({
      state: "not_watching",
      observationState: "not_watching",
      sizeBytes: 0,
      reclaimableBytes: 0,
      appUse: "none",
    });
    const nativeActivity = activity({ sessions: [retainedCopy] });
    const status = result({
      activity: {
        ...nativeActivity,
        storage: { ...requireTestValue(nativeActivity.storage), reclaimableBytes: 0, retainedCopies: [retainedCopy] },
      },
    });
    const user = userEvent.setup();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog open onClose={vi.fn()} status={status} onOpenLocalDrivesSettings={vi.fn()} />
      </SambeeThemeProvider>
    );

    const remove = screen.getByRole("button", { name: "Remove local copies" });
    await user.click(remove);
    const confirmation = await screen.findByRole("dialog", { name: "Confirm Companion action" });
    expect(within(confirmation).getByText(/only stopped local copies with no unsynced changes/)).toBeInTheDocument();
    expect(status.performStorageAction).not.toHaveBeenCalled();

    await user.click(within(confirmation).getByRole("button", { name: "Remove local copies" }));
    await waitFor(() => expect(status.performStorageAction).toHaveBeenCalledWith("remove_stopped_local_copies"));
    expect(await screen.findByText("Removed 1 stopped local copy/copies and kept 1.")).toBeInTheDocument();
    expect(screen.getByText(/Removed Report 2026.final.docx/)).toBeInTheDocument();
    expect(screen.getByText(/Kept Draft\.docx\. This local copy needs attention before it can be removed\./)).toBeInTheDocument();
    expect(screen.queryByText(/C:\\|\\\\|local path/i)).not.toBeInTheDocument();
  });

  it("shows empty edit activity above local storage without offering cleanup when there are no retained copies", () => {
    const nativeActivity = activity({ sessions: [], overallStatus: "ready" });
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            status: { status: "ready", reasonCode: "ready", reason: "Companion has no pending sync work." },
            activity: {
              ...nativeActivity,
              storage: {
                ...requireTestValue(nativeActivity.storage),
                usedBytes: 0,
                siblingsBytes: 0,
                retainedCopies: [],
                reclaimableBytes: 0,
              },
            },
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    const summary = screen.getByRole("status");
    expect(within(summary).getByRole("heading", { name: "No changes waiting to sync" })).toBeInTheDocument();
    expect(within(summary).queryByText("Companion has no pending sync work.")).not.toBeInTheDocument();
    const noActivity = screen.getByText("No current or recent files.");
    expect(noActivity).toAppearBefore(screen.getByRole("heading", { name: "Local copies" }));
    expect(screen.getByText(/Space you can free: 0 B/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove local copies" })).not.toBeInTheDocument();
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
                retainedCopies: [session()],
                actions: [
                  {
                    id: "remove_stopped_local_copies",
                    safe: false,
                    confirmationRequired: true,
                  },
                ],
              },
            }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    expect(screen.queryByRole("button", { name: "Remove local copies" })).not.toBeInTheDocument();
  });

  it("supports Escape and restores focus to the status trigger", async () => {
    const user = userEvent.setup();
    renderWithStyles(<DialogHarness />);
    const trigger = screen.getByRole("button", { name: "Open status" });
    await user.click(trigger);
    expect(await screen.findByRole("dialog", { name: "Background Sync" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Background Sync" })).not.toBeInTheDocument());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(trigger).toHaveFocus();
  });

  it("displays the conflict-copy path even when Companion returns a generic action message and requests app use on open", async () => {
    const user = userEvent.setup();
    const status = result({
      activity: activity({
        sessions: [session({ state: "needs_attention", reasonCode: "content_conflict", appUse: "checking", appNames: [] })],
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
    await user.click(screen.getByRole("button", { name: "Report 2026.final.docx Needs attention Review" }));
    expect(screen.getByText("Checking for apps using this copy…")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();

    await openFileActions(user);
    await user.click(screen.getByRole("menuitem", { name: "Save as copy" }));
    expect(await screen.findByText("Saved a separate copy at docs/Report 2026.final (conflict copy).docx.")).toBeInTheDocument();
  });

  it("falls back safely to the server reason string for unknown or prototype-like reason codes", async () => {
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            activity: activity({
              sessions: [
                session({
                  reasonCode: "toString",
                  reason: "Custom fallback reason from Companion.",
                }),
              ],
            }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    await userEvent.setup().click(screen.getByRole("button", { name: "Report 2026.final.docx Watching" }));
    expect(screen.getByText("Custom fallback reason from Companion.")).toBeInTheDocument();
  });

  it("lists the full retained inventory once and searches both current and recent file names", async () => {
    const user = userEvent.setup();
    const current = Array.from({ length: 65 }, (_, index) => session({ sessionId: `file-${index}`, originalName: `File ${index}.docx` }));
    const first = requireTestValue(current[0]);
    const base = activity();
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            activity: activity({
              sessions: current.slice(0, 64),
              recentSessions: [first, session({ sessionId: "recent", originalName: "Archive.txt", state: "removed", actions: [] })],
              storage: {
                ...requireTestValue(base.storage),
                retainedCopies: [{ ...first, originalName: "duplicate" }, ...current.slice(1)],
              },
            }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    const active = within(screen.getByRole("list", { name: "Current files" }));
    expect(active.getAllByRole("listitem")).toHaveLength(65);
    expect(active.getByRole("button", { name: "File 0.docx Watching" })).toBeInTheDocument();
    expect(active.queryByText("duplicate")).not.toBeInTheDocument();
    expect(active.getByRole("button", { name: "File 64.docx Watching" })).toBeInTheDocument();
    expect(screen.queryByText("Archive.txt")).not.toBeInTheDocument();
    const search = screen.getByRole("searchbox", { name: "Search by file name" });
    await user.type(search, "64.DOCX");
    expect(active.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("1 of 65 current files")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(search).toHaveValue("");
    expect(screen.queryByText(/of 65 current files/)).not.toBeInTheDocument();
    await user.type(search, "ARCHIVE");
    expect(screen.getByRole("list", { name: "Recent files" })).toHaveTextContent("Archive.txt");
    expect(screen.getByText("0 of 65 current files")).toBeInTheDocument();
    await user.type(search, " missing");
    expect(screen.getByText("No files match this name.")).toBeInTheDocument();
    await user.clear(search);
    expect(screen.queryByText("Archive.txt")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Recent files (1)" }));
    expect(screen.getByText("Archive.txt")).toBeInTheDocument();
  });

  it("puts attention first and preserves row order, expanded details, and focus on a reordered poll", async () => {
    const normal = session({ sessionId: "normal", originalName: "Normal.docx", actions: [] });
    const another = session({ sessionId: "another", originalName: "Another.docx", actions: [] });
    const conflict = session({
      sessionId: "conflict",
      originalName: "Conflict.docx",
      state: "needs_attention",
      reasonCode: "content_conflict",
    });
    const renderDialog = (sessions: CompanionNativeEditSession[]) => (
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({ activity: activity({ sessions, storage: null }) })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );
    const { rerender } = renderWithStyles(renderDialog([normal, another, conflict]));
    const review = screen.getByRole("button", { name: "Conflict.docx Needs attention Review" });
    expect(within(review).getByText("Review")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review" })).not.toBeInTheDocument();
    expect(screen.getByText("The shared file changed on the server.")).toBeInTheDocument();
    await userEvent.setup().click(review);
    expect(screen.getByText(/The shared file changed on the server\. Save as copy/)).toBeInTheDocument();
    const rows = within(screen.getByRole("list", { name: "Current files" })).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "companion-session-conflict",
      "companion-session-normal",
      "companion-session-another",
    ]);

    const added = session({ sessionId: "new", originalName: "New.docx" });
    rerender(renderDialog([added, another, conflict, normal]));
    const after = within(screen.getByRole("list", { name: "Current files" })).getAllByRole("listitem");
    expect(after.slice(0, 3)).toEqual(rows);
    expect(after[3]).toHaveTextContent("New.docx");
    expect(review).toHaveFocus();
    expect(review).toHaveAttribute("aria-expanded", "true");
  });

  it("localizes the automatic cleanup removal reason in recent edits instead of showing raw fallback text", async () => {
    const user = userEvent.setup();
    const autoRemoved = session({
      sessionId: "auto-removed",
      originalName: "Cleaned.docx",
      state: "removed",
      observationState: "not_watching",
      reasonCode: "local_copy_auto_removed",
      reason: "raw-english-fallback-should-not-appear",
      actions: [],
    });
    renderWithStyles(
      <SambeeThemeProvider>
        <CompanionStatusDialog
          open
          onClose={vi.fn()}
          status={result({
            activity: activity({ sessions: [], recentSessions: [autoRemoved], storage: null }),
          })}
          onOpenLocalDrivesSettings={vi.fn()}
        />
      </SambeeThemeProvider>
    );

    await user.click(screen.getByRole("button", { name: "Recent files (1)" }));
    await user.click(screen.getByRole("button", { name: "Cleaned.docx Removed" }));
    expect(screen.getByText("This synced local copy was removed automatically after inactivity.")).toBeInTheDocument();
    expect(screen.queryByText("raw-english-fallback-should-not-appear")).not.toBeInTheDocument();
  });
});
