import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import companionService, { type DriveInfo, getCompanionAuthProtocolStatus, hasStoredSecret } from "../../services/companion";
import { useCompanion } from "../useCompanion";

vi.mock("../../services/companion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/companion")>();
  return {
    ...actual,
    default: {
      ...actual.default,
      checkHealth: vi.fn(),
      getPairStatus: vi.fn(),
      getDrives: vi.fn(),
      initiatePairing: vi.fn(),
      confirmPairing: vi.fn(),
    },
    getCompanionAuthProtocolStatus: vi.fn(() => "compatible"),
    hasStoredSecret: vi.fn(() => true),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const DRIVE_C: DriveInfo = { id: "c", name: "Drive C", drive_type: "fixed" };
const DRIVE_D: DriveInfo = { id: "d", name: "Drive D", drive_type: "fixed" };

describe("useCompanion fresh probes and unpairing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCompanionAuthProtocolStatus).mockReturnValue("compatible");
    vi.mocked(hasStoredSecret).mockReturnValue(true);
  });

  it("uses a new probe for refreshFresh, ignores a stale background probe, and distinguishes failure from empty", async () => {
    const oldHealth = deferred<{ status: string } | null>();
    const newHealth = deferred<{ status: string } | null>();

    vi.mocked(companionService.checkHealth)
      .mockReturnValueOnce(oldHealth.promise as never)
      .mockReturnValueOnce(newHealth.promise as never);
    vi.mocked(companionService.getPairStatus).mockResolvedValue({ status: "paired" } as never);
    vi.mocked(companionService.getDrives).mockResolvedValue([DRIVE_D]);

    const { result } = renderHook(() => useCompanion());
    await waitFor(() => expect(companionService.checkHealth).toHaveBeenCalledTimes(1));

    let freshPromise!: ReturnType<typeof result.current.refreshFresh>;
    act(() => {
      freshPromise = result.current.refreshFresh();
    });
    expect(companionService.checkHealth).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(true);

    // Resolve stale background probe as healthy/empty while fresh probe is still running
    await act(async () => {
      oldHealth.resolve(null);
      await Promise.resolve();
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.drives).toEqual([]);

    // Resolve fresh probe with DRIVE_D
    await act(async () => {
      newHealth.resolve({ status: "ok" });
      const outcome = await freshPromise;
      expect(outcome).toEqual({ ok: true, drives: [DRIVE_D], status: "paired" });
    });
    expect(result.current.status).toBe("paired");
    expect(result.current.drives).toEqual([DRIVE_D]);
    expect(result.current.loading).toBe(false);
  });

  it("reports failure separately and retains last known drives when drive fetch fails after pairing", async () => {
    vi.mocked(companionService.checkHealth).mockResolvedValue({ status: "ok" } as never);
    vi.mocked(companionService.getPairStatus).mockResolvedValue({ status: "paired" } as never);
    vi.mocked(companionService.getDrives).mockResolvedValueOnce([DRIVE_C]).mockRejectedValueOnce(new Error("drive fetch failed"));

    const { result } = renderHook(() => useCompanion());
    await waitFor(() => expect(result.current.drives).toEqual([DRIVE_C]));

    let outcome: Awaited<ReturnType<typeof result.current.refreshFresh>> | undefined;
    await act(async () => {
      outcome = await result.current.refreshFresh();
    });
    expect(outcome).toEqual({ ok: false, status: "paired" });
    expect(result.current.drives).toEqual([DRIVE_C]);
  });

  it("clears drives immediately on confirmed unpairing and keeps them empty if status probe fails or pre-unpair probe finishes late", async () => {
    vi.mocked(companionService.checkHealth).mockResolvedValueOnce({ status: "ok" } as never);
    vi.mocked(companionService.getPairStatus).mockResolvedValueOnce({ status: "paired" } as never);
    vi.mocked(companionService.getDrives).mockResolvedValueOnce([DRIVE_C, DRIVE_D]);

    const { result } = renderHook(() => useCompanion());
    await waitFor(() => expect(result.current.drives).toEqual([DRIVE_C, DRIVE_D]));

    // Start a slow pre-unpair background probe
    const staleDrives = deferred<DriveInfo[]>();
    vi.mocked(companionService.checkHealth).mockResolvedValueOnce({ status: "ok" } as never);
    vi.mocked(companionService.getPairStatus).mockResolvedValueOnce({ status: "paired" } as never);
    vi.mocked(companionService.getDrives).mockReturnValueOnce(staleDrives.promise);
    act(() => {
      void result.current.refresh();
    });
    await waitFor(() => expect(companionService.getDrives).toHaveBeenCalledTimes(2));

    // Confirm unpairing: secret is already cleared, status probe fails
    vi.mocked(hasStoredSecret).mockReturnValue(false);
    vi.mocked(companionService.checkHealth).mockRejectedValueOnce(new Error("companion unreachable"));

    let outcome: Awaited<ReturnType<typeof result.current.refreshFresh>> | undefined;
    await act(async () => {
      outcome = await result.current.refreshFresh({ clearDrives: true });
    });

    expect(outcome).toEqual({ ok: false, status: "unavailable" });
    expect(result.current.drives).toEqual([]);

    // Pre-unpair probe resolves late — must NOT restore drives
    await act(async () => {
      staleDrives.resolve([DRIVE_C, DRIVE_D]);
      await Promise.resolve();
    });
    expect(result.current.drives).toEqual([]);
    expect(result.current.status).toBe("unavailable");
  });

  it("shares the in-flight refreshFresh probe so a background detect() cannot preempt it", async () => {
    const freshHealth = deferred<{ status: string } | null>();
    vi.mocked(companionService.checkHealth)
      .mockResolvedValueOnce(null as never) // initial mount fails -> installs retry listeners
      .mockReturnValueOnce(freshHealth.promise as never);
    vi.mocked(companionService.getPairStatus).mockResolvedValue({ status: "paired" } as never);
    vi.mocked(companionService.getDrives).mockResolvedValue([DRIVE_C]);

    const { result } = renderHook(() => useCompanion());
    await waitFor(() => expect(result.current.status).toBe("reconnecting"));
    expect(companionService.checkHealth).toHaveBeenCalledTimes(1);

    let freshPromise!: ReturnType<typeof result.current.refreshFresh>;
    act(() => {
      freshPromise = result.current.refreshFresh();
    });
    expect(companionService.checkHealth).toHaveBeenCalledTimes(2);

    // Background focus/refresh fires while refreshFresh() is in flight — must reuse it, not preempt it
    act(() => {
      window.dispatchEvent(new Event("focus"));
      void result.current.refresh();
    });
    expect(companionService.checkHealth).toHaveBeenCalledTimes(2);

    let outcome: Awaited<ReturnType<typeof result.current.refreshFresh>> | undefined;
    await act(async () => {
      freshHealth.resolve({ status: "ok" });
      outcome = await freshPromise;
    });
    expect(outcome).toEqual({ ok: true, drives: [DRIVE_C], status: "paired" });
    expect(result.current.status).toBe("paired");
    expect(result.current.drives).toEqual([DRIVE_C]);
    expect(result.current.loading).toBe(false);
  });
});
