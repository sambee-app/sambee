import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthSessionError, authSession } from "../../services/authSession";
import companionService, { CompanionNativeEditResponseError } from "../../services/companion";
import { companionSession } from "../../services/companionSession";
import { createMockAuthToken } from "../../test/fixtures/users";
import type { CompanionNativeEditSession, CompanionNativeEditStatus } from "../../types/companionNativeEdit";
import { POLLING_RECOVERY_MS } from "../pollingRecovery";
import type { CompanionStatus } from "../useCompanion";
import {
  deriveCompanionNativeEditDisplayStatus,
  deriveNativeSmbEditCapability,
  useCompanionNativeEditStatus,
} from "../useCompanionNativeEditStatus";

function makeSession(overrides: Partial<CompanionNativeEditSession> = {}): CompanionNativeEditSession {
  return {
    sessionId: "session-1",
    connectionId: "connection-1",
    originalName: "report.docx",
    localName: "report.docx",
    localNameAdjusted: false,
    localNameReason: null,
    state: "watching",
    observationState: "watching",
    syncPhase: "idle",
    reasonCode: "watching",
    reason: "Companion is watching the retained copy.",
    stateChangedAt: "2026-12-09T12:00:00Z",
    localSafety: "verified_safe",
    appUse: "in_use",
    appNames: ["Microsoft Word"],
    sizeBytes: 10,
    reclaimableBytes: 10,
    actions: [{ id: "stop_watching", safe: true, confirmationRequired: false }],
    ...overrides,
  };
}

function makeStatus(overrides: Partial<CompanionNativeEditStatus> = {}): CompanionNativeEditStatus {
  const defaultSessions = overrides.sessions ?? [makeSession()];
  return {
    contractVersion: 1,
    accountId: "account-1",
    serverUrl: "http://localhost:3000",
    generatedAt: "2026-12-09T12:00:00Z",
    freshUntil: "2999-12-09T12:05:00Z",
    connection: { state: "connected", reasonCode: "connected", reason: "Connected" },
    capability: {
      automaticSync: true,
      platform: "windows",
      serverContractVersion: 1,
      companionContractVersion: 1,
      reasonCode: "supported",
      reason: "Automatic sync is supported.",
    },
    sessions: defaultSessions,
    recentSessions: [],
    storage: {
      usedBytes: 10,
      budgetBytes: 1_000,
      siblingsBytes: 0,
      reclaimableBytes: 10,
      retainedCopies: defaultSessions,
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

function companionSnapshot(status: CompanionStatus) {
  return { status, loading: false, refresh: vi.fn().mockResolvedValue(undefined) };
}

describe("useCompanionNativeEditStatus", () => {
  beforeEach(() => {
    localStorage.clear();
    authSession.clear();
    authSession.setAuthenticated(createMockAuthToken({ user_id: "account-1" }), false);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
  });

  afterEach(() => {
    act(() => authSession.clear());
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loads activity only for the authenticated current account and server scope", async () => {
    const request = vi.spyOn(companionService, "getNativeEditStatus").mockResolvedValue(makeStatus());
    const companion = companionSnapshot("paired");

    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));

    await waitFor(() => expect(result.current.activity?.sessions[0]?.sessionId).toBe("session-1"));
    expect(request).toHaveBeenCalledWith(
      { accountId: "account-1", serverUrl: "http://localhost:3000" },
      { signal: expect.any(AbortSignal) }
    );
    expect(result.current.status.status).toBe("watching");
  });

  it.each([
    ["not_paired", "not_paired"],
    ["unpaired", "not_paired"],
    ["unavailable", "not_paired"],
  ] as const)("shows a specific %s fallback without requesting live activity", (status, expected) => {
    const request = vi.spyOn(companionService, "getNativeEditStatus");
    const companion = companionSnapshot(status === "not_paired" ? "unpaired" : status);
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));

    expect(result.current.status.status).toBe(expected);
    expect(request).not.toHaveBeenCalled();
  });

  it("distinguishes an unreachable saved pairing from an unpaired browser", () => {
    localStorage.setItem("companion_secret", "shared-secret");
    const pairedFallback = deriveCompanionNativeEditDisplayStatus("unavailable", null, null);
    localStorage.clear();
    const unpairedFallback = deriveCompanionNativeEditDisplayStatus("unavailable", null, null);

    expect(pairedFallback).toEqual({
      status: "unreachable",
      reasonCode: "unreachable",
      reason: "A saved pairing exists, but Sambee Companion could not be reached.",
    });
    expect(unpairedFallback.status).toBe("not_paired");
  });

  it("does not report checking when there is no account to check", () => {
    authSession.clear();
    const request = vi.spyOn(companionService, "getNativeEditStatus");
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));

    expect(result.current.loading).toBe(false);
    expect(result.current.status.status).toBe("unavailable");
    expect(request).not.toHaveBeenCalled();
  });

  it("lets a slow status check finish and reports an unsupported endpoint as an update requirement", async () => {
    vi.useFakeTimers();
    vi.spyOn(companionService, "getNativeEditStatus").mockImplementation(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject({ response: { status: 404 } }), 7_000);
        })
    );
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));

    expect(result.current.status.status).toBe("checking");
    await act(async () => vi.advanceTimersByTime(7_000));
    expect(result.current.loading).toBe(false);
    expect(result.current.status.status).toBe("update_required");
  });

  it("rejects stale and account-mismatched responses instead of showing them as current", async () => {
    const request = vi
      .spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus({ freshUntil: "2020-01-01T00:00:00Z" }))
      .mockResolvedValueOnce(makeStatus({ accountId: "another-account" }));
    const companion = companionSnapshot("paired");
    const { result, unmount } = renderHook(() => useCompanionNativeEditStatus(companion));

    await waitFor(() => expect(result.current.status.status).toBe("unavailable"));
    expect(result.current.activity).toBeNull();
    await act(async () => result.current.refresh());
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(result.current.activity).toBeNull();
    unmount();
  });

  it("shows the sign-in requirement when no current Sambee access token can be relayed", async () => {
    vi.spyOn(companionService, "getNativeEditStatus").mockRejectedValue(
      new CompanionNativeEditResponseError(
        "authentication_required",
        "Sign in to Sambee again before accessing Companion native-edit status or recovery."
      )
    );
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));

    await waitFor(() => expect(result.current.status.status).toBe("unavailable"));
    expect(result.current.status.reason).toBe("Sign in to Sambee again before accessing Companion native-edit status or recovery.");
    expect(result.current.activity).toBeNull();
  });

  it("ignores an old in-flight response after the authenticated account changes", async () => {
    let resolveOld: ((status: CompanionNativeEditStatus) => void) | undefined;
    const oldRequest = new Promise<CompanionNativeEditStatus>((resolve) => {
      resolveOld = resolve;
    });
    const request = vi
      .spyOn(companionService, "getNativeEditStatus")
      .mockImplementationOnce(() => oldRequest)
      .mockResolvedValue(makeStatus({ accountId: "account-2" }));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));

    await act(async () => {
      authSession.setAuthenticated(createMockAuthToken({ user_id: "account-2", access_token: "second-token" }), false);
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await act(async () => resolveOld?.(makeStatus()));

    await waitFor(() => expect(result.current.activity?.accountId).toBe("account-2"));
    expect(result.current.activity?.accountId).not.toBe("account-1");
  });

  it("keeps expired activity only as last known information and does not use it for recovery actions", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const companion = companionSnapshot("paired");
    vi.spyOn(companionService, "getNativeEditStatus").mockResolvedValue(
      makeStatus({ generatedAt: new Date(now).toISOString(), freshUntil: new Date(now + 500).toISOString() })
    );
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => Promise.resolve());
    expect(result.current.activity).not.toBeNull();

    await act(async () => vi.advanceTimersByTime(501));

    expect(result.current.activity).toBeNull();
    expect(result.current.lastKnownActivity?.sessions[0]?.sessionId).toBe("session-1");
    expect(result.current.status.status).toBe("unavailable");
    const cleanup = vi.spyOn(companionService, "performNativeEditStorageAction");
    await expect(result.current.performStorageAction("remove_stopped_local_copies")).rejects.toThrow(/Refresh Background sync/);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("retains the last known snapshot during a failed poll, restores live actions on recovery, and clears on sign-out", async () => {
    vi.useFakeTimers();
    const first = makeStatus();
    const recovered = makeStatus({ sessions: [makeSession({ state: "syncing" })] });
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("Companion was not reachable"))
      .mockResolvedValue(recovered);
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => Promise.resolve());
    expect(result.current.activity).toBe(first);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.status.status).toBe("unreachable");
    expect(result.current.activity).toBeNull();
    expect(result.current.lastKnownActivity).toBe(first);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.status.status).toBe("syncing");
    expect(result.current.activity).toBe(recovered);
    expect(result.current.lastKnownActivity).toBeNull();

    act(() => authSession.clear());
    expect(result.current.activity).toBeNull();
    expect(result.current.lastKnownActivity).toBeNull();
  });

  it("does not retain a last known snapshot when sign-in is required", async () => {
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValue(new CompanionNativeEditResponseError("authentication_required", "Sign in again"));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await waitFor(() => expect(result.current.activity).not.toBeNull());
    await act(async () => result.current.refresh());
    expect(result.current.activity).toBeNull();
    expect(result.current.lastKnownActivity).toBeNull();
  });

  it("polls only while visible and refreshes on focus", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const request = vi.spyOn(companionService, "getNativeEditStatus").mockResolvedValue(makeStatus());
    const refresh = vi.fn().mockResolvedValue(undefined);
    const { unmount } = renderHook(() => useCompanionNativeEditStatus({ status: "paired", loading: false, refresh }));
    await act(async () => Promise.resolve());
    const initialCalls = request.mock.calls.length;
    expect(initialCalls).toBe(1);

    act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTime(15_000));
    expect(request).toHaveBeenCalledTimes(initialCalls);

    await act(async () => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTime(5_000));
    expect(request.mock.calls.length).toBeGreaterThan(initialCalls + 1);
    unmount();
    const afterUnmount = request.mock.calls.length;
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(request).toHaveBeenCalledTimes(afterUnmount);
  });

  it("keeps the previous toolbar badge through hidden expiry and a failed refresh, without enabling stale actions", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = makeStatus({ freshUntil: new Date(Date.now() + 500).toISOString(), pendingSyncCount: 1 });
    const request = vi
      .spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("Companion did not respond"))
      .mockResolvedValue(makeStatus({ sessions: [], pendingSyncCount: 0 }));
    const companion = companionSnapshot("paired");
    const toolbarStatuses: string[] = [];
    const { result } = renderHook(() => {
      const current = useCompanionNativeEditStatus(companion);
      toolbarStatuses.push(current.toolbar.status);
      return current;
    });
    await act(async () => {});
    expect(result.current.toolbar.status).toBe("watching");
    toolbarStatuses.length = 0;

    act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(result.current.status.status).toBe("unavailable");
    expect(result.current.toolbar.status).toBe("watching");

    await act(async () => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(companion.refresh).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(2);
    expect(result.current.toolbar).toMatchObject({ status: "watching", pendingSyncCount: 1, refreshing: true });
    expect(result.current.activity).toBeNull();
    expect(result.current.lastKnownActivity).toBe(first);
    await expect(result.current.performAction("session-1", "stop_watching")).rejects.toThrow(/Refresh Background sync/);

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "ready", pendingSyncCount: 0, refreshing: false });
    expect(toolbarStatuses).not.toContain("unavailable");
    expect(toolbarStatuses).not.toContain("unreachable");
  });

  it("holds the toolbar badge when expiry runs after sleep but before focus, then shows a confirmed pairing failure", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = makeStatus({ freshUntil: new Date(Date.now() + 500).toISOString() });
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(first)
      .mockRejectedValue({ response: { status: 403, data: { code: "companion_pairing_not_found" } } });
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    // The wall clock can advance during sleep even when the polling clock stops.
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(result.current.activity).toBeNull();
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "pairing_required", refreshing: false });
    expect(result.current.lastKnownActivity).toBeNull();
  });

  it("does not spend wake-up recovery while the visible window is unfocused", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const focused = vi.mocked(document.hasFocus);
    const request = vi
      .spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValue(new Error("Companion did not respond"));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    focused.mockReturnValue(false);
    act(() => window.dispatchEvent(new Event("blur")));
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS + 5_000));
    expect(request.mock.calls.length).toBeGreaterThan(1);
    expect(result.current.activity).toBeNull();

    focused.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });

    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS - 1));
    expect(result.current.toolbar.status).toBe("watching");
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
  });

  it("reports a sustained outage while the window is still visible and unfocused", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const focused = vi.mocked(document.hasFocus);
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValue(new Error("Companion did not respond"));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    focused.mockReturnValue(false);
    act(() => window.dispatchEvent(new Event("blur")));
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => vi.advanceTimersByTimeAsync(34_999));
    expect(result.current.toolbar.status).toBe("watching");
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });

    focused.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
  });

  it("reports a normal outage on a visible unfocused window while still pausing an active recovery on blur", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const focused = vi.mocked(document.hasFocus);
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValueOnce(new Error("Companion did not respond"))
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValue(new Error("Companion did not respond"));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    // Losing focus with no polling gap must not hide a real outage indefinitely.
    focused.mockReturnValue(false);
    act(() => window.dispatchEvent(new Event("blur")));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });

    // Recover, then start a focus recovery and blur mid-recovery to pause the remaining budget.
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: false });

    focused.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));

    focused.mockReturnValue(false);
    act(() => window.dispatchEvent(new Event("blur")));
    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS + 5_000));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: false });

    focused.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS - 2_001));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
  });

  it.each([true, false])(
    "does not spend active recovery budget during sleep when the elapsed clock advances (blur before focus: %s)",
    async (blurBeforeFocus) => {
      vi.useFakeTimers();
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      const focused = vi.mocked(document.hasFocus);
      const baseNow = performance.now.bind(performance);
      let sleepOffsetMs = 0;
      vi.spyOn(performance, "now").mockImplementation(() => baseNow() + sleepOffsetMs);

      vi.spyOn(companionService, "getNativeEditStatus")
        .mockResolvedValueOnce(makeStatus())
        .mockRejectedValue(new Error("Companion did not respond"));
      const companion = companionSnapshot("paired");
      const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
      await act(async () => {});

      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });

      // Spend 5 s awake (one poll tick records lastPollTick; 15 s of recovery remain).
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });

      // Simulate machine sleep where both wall and elapsed clocks jump past recovery.until.
      sleepOffsetMs = 60_000;
      vi.setSystemTime(Date.now() + 60_000);

      if (blurBeforeFocus) {
        focused.mockReturnValue(false);
        act(() => window.dispatchEvent(new Event("blur")));
        expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: false });
        focused.mockReturnValue(true);
      }

      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });

      // Only the unspent 15 s remain; sleep time was not deducted, and awake time was not reset.
      await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS - 5_001));
      expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
    }
  );

  it.each([
    ["native_edit_bearer_invalid", "watching"],
    ["native_edit_bearer_required", "unavailable"],
  ])("handles a transient or confirmed status authorization error on return (%s)", async (code, badge) => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValueOnce({ response: { status: 401, data: { code } } })
      .mockResolvedValue(makeStatus({ sessions: [] }));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar.status).toBe(badge);
    expect(result.current.activity).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "ready", refreshing: false });
  });

  it.each([
    ["transient", "watching"],
    ["refresh-uncertain", "watching"],
    ["unauthenticated", "unavailable"],
  ] as const)("handles AuthSessionError (%s) during focus return", async (code, badge) => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValueOnce(new AuthSessionError(code, "Session refresh failed."))
      .mockResolvedValue(makeStatus({ sessions: [] }));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar.status).toBe(badge);
    expect(result.current.activity).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "ready", refreshing: false });
  });

  it("releases a stalled status request and polls again within the recovery window without flashing", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const refresh = vi.fn(() => new Promise<void>((resolve) => window.setTimeout(resolve, 500)));
    const request = vi
      .spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementation(() => new Promise((resolve) => window.setTimeout(() => resolve(makeStatus({ sessions: [] })), 200)));
    const companion = { status: "paired" as CompanionStatus, loading: false, refresh };
    const toolbarStatuses: string[] = [];
    const { result } = renderHook(() => {
      const current = useCompanionNativeEditStatus(companion);
      toolbarStatuses.push(current.toolbar.status);
      return current;
    });
    await act(async () => {});
    toolbarStatuses.length = 0;

    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(500));
    const signal = request.mock.calls[1]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS - 500));
    expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
    expect(result.current.toolbar).toMatchObject({ status: "ready", refreshing: false });
    expect(toolbarStatuses).not.toContain("unavailable");
    expect(toolbarStatuses).not.toContain("unreachable");
  });

  it("keeps the previous badge when Companion responds but the Sambee backend is temporarily unavailable", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = makeStatus({ pendingSyncCount: 1 });
    const unavailable = makeStatus({
      connection: { state: "unavailable", reasonCode: "contract_unavailable", reason: "The Sambee native-edit contract is unavailable." },
      capability: { ...first.capability, automaticSync: false, reasonCode: "server_contract_unavailable" },
    });
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValue(makeStatus({ sessions: [], pendingSyncCount: 0 }));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.activity).toBe(unavailable);
    expect(result.current.status.status).toBe("unavailable");
    expect(result.current.toolbar).toMatchObject({ status: "watching", pendingSyncCount: 1, refreshing: true });

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "ready", pendingSyncCount: 0, refreshing: false });
  });

  it("reports a persistent outage at the original recovery deadline even after more focus events", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValue(new Error("Companion did not respond"));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    await act(async () => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS - 1));
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
  });

  it("holds the badge if Companion rejects an expired signed request before focus returns", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let rejectPoll!: (error: unknown) => void;
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectPoll = reject;
          })
      )
      .mockResolvedValue(makeStatus({ sessions: [] }));
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});
    await act(async () => vi.advanceTimersByTimeAsync(5_000));

    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => rejectPoll({ response: { status: 403, data: { detail: "Request timestamp too old or too new" } } }));
    expect(result.current.activity).toBeNull();
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "ready", refreshing: false });
  });

  it("does not keep retained or confirmed status after the pairing is replaced", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    let resolveInFlight!: (status: CompanionNativeEditStatus) => void;
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(makeStatus())
      .mockRejectedValueOnce(new Error("Companion did not respond"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInFlight = resolve;
          })
      );
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});
    vi.setSystemTime(Date.now() + 60_000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });
    expect(result.current.lastKnownActivity).not.toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    act(() => companionSession.storeSecret("replacement-test-secret"));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
    expect(result.current.activity).toBeNull();
    expect(result.current.lastKnownActivity).toBeNull();

    // A response started before pairing replacement must not repopulate the new pairing.
    await act(async () => resolveInFlight(makeStatus()));
    expect(result.current.activity).toBeNull();
    act(() => companionSession.clearPairing());
  });

  it("keeps the retained toolbar badge when local drives change during recovery", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = makeStatus({ freshUntil: new Date(Date.now() + 500).toISOString(), pendingSyncCount: 1 });
    let resolveRefresh!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        })
    );
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(first)
      .mockResolvedValue(makeStatus({ sessions: [], pendingSyncCount: 0 }));
    const { result } = renderHook(() => useCompanionNativeEditStatus({ status: "paired", loading: false, refresh }));
    await act(async () => {});

    act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    act(() => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => companionSession.setState("paired", [{ driveId: "usb-1", name: "USB Drive", path: "" }]));
    expect(result.current.toolbar).toMatchObject({ status: "watching", pendingSyncCount: 1, refreshing: true });

    await act(async () => resolveRefresh());
    expect(result.current.toolbar).toMatchObject({ status: "ready", pendingSyncCount: 0, refreshing: false });
    act(() => companionSession.clearPairing());
  });

  it("pauses recovery while hidden so a brief return then hide does not flash a warning, without extending a real outage", async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const first = makeStatus({ freshUntil: new Date(Date.now() + 10_000).toISOString(), pendingSyncCount: 1 });
    let resolveFirstReturn!: () => void;
    const refresh = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstReturn = resolve;
          })
      )
      .mockResolvedValue(undefined);
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(first)
      .mockRejectedValue(new Error("Companion did not respond"));
    const { result } = renderHook(() => useCompanionNativeEditStatus({ status: "paired", loading: false, refresh }));
    await act(async () => {});

    // Brief return starts recovery, then hiding aborts the refresh before freshness expires.
    act(() => window.dispatchEvent(new Event("focus")));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    resolveFirstReturn();

    // Freshness expires and more than POLLING_RECOVERY_MS passes while hidden.
    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS + 10_000));
    expect(result.current.status.status).toBe("unavailable");
    expect(result.current.toolbar).toMatchObject({ status: "watching", pendingSyncCount: 1, refreshing: false });

    // Returning resumes only the remaining recovery budget (18 s, not a fresh 20 s).
    await act(async () => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current.toolbar).toMatchObject({ status: "watching", pendingSyncCount: 1, refreshing: true });
    await act(async () => vi.advanceTimersByTimeAsync(POLLING_RECOVERY_MS - 2_001));
    expect(result.current.toolbar).toMatchObject({ status: "watching", refreshing: true });
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.toolbar).toMatchObject({ status: "unreachable", refreshing: false });
  });

  it("keeps the previous badge on non-Windows platforms when the Sambee backend is temporarily unavailable", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const readyOnMac = makeStatus({
      sessions: [],
      pendingSyncCount: 0,
      capability: {
        automaticSync: false,
        platform: "macos",
        serverContractVersion: 1,
        companionContractVersion: 1,
        reasonCode: "platform_unsupported",
        reason: "Automatic SMB native editing is available only on Windows.",
      },
    });
    const backendUnavailableOnMac = makeStatus({
      sessions: [],
      pendingSyncCount: 0,
      connection: { state: "unavailable", reasonCode: "contract_unavailable", reason: "The Sambee native-edit contract is unavailable." },
      capability: readyOnMac.capability,
    });
    const backendRedirectedOnWindows = makeStatus({
      sessions: [],
      pendingSyncCount: 0,
      connection: {
        state: "unavailable",
        reasonCode: "contract_unavailable",
        reason: "The Sambee native-edit contract rejected a redirect.",
      },
      capability: { ...makeStatus().capability, automaticSync: false, reasonCode: "server_contract_redirected" },
    });
    vi.spyOn(companionService, "getNativeEditStatus")
      .mockResolvedValueOnce(readyOnMac)
      .mockResolvedValueOnce(backendUnavailableOnMac)
      .mockResolvedValueOnce(readyOnMac)
      .mockResolvedValueOnce(backendRedirectedOnWindows);
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await act(async () => {});

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.status.status).toBe("unavailable");
    expect(result.current.toolbar).toMatchObject({ status: "ready", refreshing: true });

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(result.current.toolbar).toMatchObject({ status: "ready", refreshing: false });

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(result.current.toolbar).toMatchObject({ status: "unavailable", refreshing: false });
  });

  it("uses attention, syncing, waiting, watching, then ready priority", () => {
    const base = makeStatus();
    expect(
      deriveCompanionNativeEditDisplayStatus(
        "paired",
        makeStatus({
          ...base,
          sessions: [
            makeSession({ sessionId: "sync", state: "syncing" }),
            makeSession({ sessionId: "attention", state: "needs_attention", reason: "Conflict needs a decision." }),
          ],
        }),
        null
      ).status
    ).toBe("needs_attention");
    expect(
      deriveCompanionNativeEditDisplayStatus("paired", makeStatus({ sessions: [makeSession({ state: "syncing" })] }), null).status
    ).toBe("syncing");
    expect(
      deriveCompanionNativeEditDisplayStatus("paired", makeStatus({ sessions: [makeSession({ state: "waiting_to_sync" })] }), null).status
    ).toBe("waiting");
    expect(deriveCompanionNativeEditDisplayStatus("paired", makeStatus({ sessions: [] }), null).status).toBe("ready");
  });

  it("derives SMB opening capability only from Windows and a matching negotiated contract", () => {
    const status = makeStatus();
    expect(deriveNativeSmbEditCapability(status, "windows").state).toBe("supported");
    expect(deriveNativeSmbEditCapability(status, "macos").state).toBe("unavailable");
    expect(
      deriveNativeSmbEditCapability(
        makeStatus({
          capability: {
            ...status.capability,
            serverContractVersion: 0,
            automaticSync: false,
            reason: "Update Sambee.",
            reasonCode: "server_update_required",
          },
        }),
        "windows"
      )
    ).toEqual({ state: "unavailable", code: "server_update_required", reason: "Update Sambee." });
  });

  it("derives aggregate needs_attention from overallStatus even when older attention items are outside the bounded sessions slice", () => {
    const status = makeStatus({
      overallStatus: "needs_attention",
      sessions: [makeSession({ sessionId: "recent-watching", state: "watching", observationState: "watching" })],
      storage: {
        usedBytes: 20,
        budgetBytes: 1_000,
        siblingsBytes: 0,
        reclaimableBytes: 0,
        retainedCopies: [
          makeSession({ sessionId: "recent-watching", state: "watching", observationState: "watching" }),
          makeSession({
            sessionId: "older-conflict",
            state: "needs_attention",
            syncPhase: "needs_attention",
            reason: "The SMB original changed.",
          }),
        ],
        actions: [],
      },
    });

    expect(deriveCompanionNativeEditDisplayStatus("paired", status, null)).toEqual({
      status: "needs_attention",
      reasonCode: "watching",
      reason: "The SMB original changed.",
    });
  });

  it("does not execute an action Companion did not declare safe", async () => {
    vi.spyOn(companionService, "getNativeEditStatus").mockResolvedValue(
      makeStatus({
        sessions: [
          makeSession({
            actions: [{ id: "stop_watching", safe: false, confirmationRequired: false }],
          }),
        ],
      })
    );
    const action = vi.spyOn(companionService, "performNativeEditAction");
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await waitFor(() => expect(result.current.activity).not.toBeNull());

    await expect(result.current.performAction("session-1", "stop_watching")).rejects.toThrow("Companion did not declare this action safe");
    expect(action).not.toHaveBeenCalled();
  });

  it("does not execute a storage action Companion did not declare safe", async () => {
    vi.spyOn(companionService, "getNativeEditStatus").mockResolvedValue(
      makeStatus({
        storage: {
          usedBytes: 10,
          budgetBytes: 1_000,
          siblingsBytes: 0,
          reclaimableBytes: 0,
          retainedCopies: [],
          actions: [
            {
              id: "remove_stopped_local_copies",
              safe: false,
              confirmationRequired: true,
            },
          ],
        },
      })
    );
    const storageAction = vi.spyOn(companionService, "performNativeEditStorageAction");
    const companion = companionSnapshot("paired");
    const { result } = renderHook(() => useCompanionNativeEditStatus(companion));
    await waitFor(() => expect(result.current.activity).not.toBeNull());

    await expect(result.current.performStorageAction("remove_stopped_local_copies")).rejects.toThrow(
      "Companion did not declare this storage action safe"
    );
    expect(storageAction).not.toHaveBeenCalled();
  });
});
