import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setOidcExchangePending } from "../../services/api";
import * as authConfig from "../../services/authConfig";
import { AuthSessionError, authSession } from "../../services/authSession";
import {
  type BackendAvailabilityStatus,
  getBackendAvailabilitySnapshot,
  markBackendUnavailable,
  resetBackendAvailabilityForTests,
  useBackendAvailability,
} from "../../services/backendAvailability";
import { getBackendAuthCheck, probeBackend, subscribeBackendProbeAuthRejection } from "../../services/backendRecoveryProbe";
import { createMockAuthToken } from "../../test/fixtures/users";
import { useBackendRecoveryMonitor } from "../useBackendRecoveryMonitor";

async function flushAsyncWork(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("useBackendRecoveryMonitor", () => {
  beforeEach(() => {
    resetBackendAvailabilityForTests();
    vi.useFakeTimers();
    authSession.clear();
    vi.spyOn(authConfig, "getCachedAuthConfig").mockReturnValue({ sign_in_mode: "none", oidc: null });
  });

  afterEach(() => {
    setOidcExchangePending(false);
    authSession.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["stalls", "fails"] as const)("records a 401 even when its optional body %s", async (failure) => {
    let closeBody: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (failure === "fails") controller.error(new TypeError("Response stream was interrupted"));
        else closeBody = () => controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 401 })));
    authSession.installLogin(createMockAuthToken({ access_token: "rejected-token" }), false);
    const credentials = { epoch: authSession.getIdentity().epoch, token: "rejected-token" };
    const onRejected = vi.fn();
    const unsubscribe = subscribeBackendProbeAuthRejection(onRejected);

    try {
      const result = expect(probeBackend(credentials, new AbortController().signal)).resolves.toEqual({ ok: false, status: 401 });
      await vi.advanceTimersByTimeAsync(2_500);
      await result;
      expect(getBackendAuthCheck(credentials)).toBe("rejected");
      expect(onRejected).toHaveBeenCalledExactlyOnceWith(credentials);
    } finally {
      unsubscribe();
      closeBody?.();
    }
  });

  it("keeps probing until the backend recovers", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("Network Error"))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const onRecovered = vi.fn();
    const onReconnectNow = vi.fn();

    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(
      ({ status }: { status: BackendAvailabilityStatus }) => useBackendRecoveryMonitor({ status, onRecovered, onReconnectNow }),
      {
        initialProps: { status: "available" as const },
      }
    );

    rerender({ status: "unavailable" });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getBackendAvailabilitySnapshot().status).toBe("reconnecting");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getBackendAvailabilitySnapshot().status).toBe("available");
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith("health-probe-success", true);
    expect(onReconnectNow).toHaveBeenCalledExactlyOnceWith("health-probe-success");
  });

  it("triggers an immediate recovery probe on focus", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const onReconnectNow = vi.fn();

    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(
      ({ status }: { status: BackendAvailabilityStatus }) => useBackendRecoveryMonitor({ status, onReconnectNow }),
      {
        initialProps: { status: "available" as const },
      }
    );

    rerender({ status: "unavailable" });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onReconnectNow).not.toHaveBeenCalled();
  });

  it("proactively probes on focus after resume even when backend still looks available", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const onRecovered = vi.fn();
    const onReconnectNow = vi.fn();

    vi.stubGlobal("fetch", fetchMock);

    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available", onRecovered, onReconnectNow })
    );

    expect(fetchMock).toHaveBeenCalledTimes(0);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith("health-probe-success", false);
    expect(onReconnectNow).not.toHaveBeenCalled();
  });

  it("throttles proactive focus probes while backend remains available", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    vi.stubGlobal("fetch", fetchMock);

    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available" })
    );

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not proactively probe on a normal pageshow during hard reload", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    vi.stubGlobal("fetch", fetchMock);

    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available" })
    );

    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it("reports reachability without signaling socket recovery when a public probe cannot check protected access", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const onRecovered = vi.fn();
    const onReconnectNow = vi.fn();
    vi.mocked(authConfig.getCachedAuthConfig).mockReturnValue({ sign_in_mode: "password_only", oidc: null });
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useBackendRecoveryMonitor({ status: useBackendAvailability().status, onRecovered, onReconnectNow }));

    await act(async () => markBackendUnavailable());

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("http://localhost:3000/api/health", expect.any(Object));
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith("health-probe-success", true);
    expect(onReconnectNow).not.toHaveBeenCalled();
  });

  it("proactively probes on a persisted pageshow restore", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    vi.stubGlobal("fetch", fetchMock);

    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available" })
    );

    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses an authenticated recovery probe when an access token is present", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));

    authSession.setAuthenticated(createMockAuthToken({ access_token: "token-123", token_type: "bearer" }), false);
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(
      ({ status }: { status: BackendAvailabilityStatus }) => useBackendRecoveryMonitor({ status }),
      {
        initialProps: { status: "available" as const },
      }
    );

    rerender({ status: "unavailable" });

    await flushAsyncWork();

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/api/auth/me",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: "Bearer token-123",
        }),
      })
    );
  });

  it("confirms auth recovery only after a same-session replacement token passes the follow-up probe", async () => {
    let finishFollowUp!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockReturnValueOnce(new Promise((resolve) => (finishFollowUp = resolve)));
    const replacement = createMockAuthToken({ access_token: "renewed-token" });
    const refreshMock = vi.spyOn(authSession, "requestRefresh").mockImplementation(async () => {
      authSession.setAuthenticated(replacement, true);
      return replacement;
    });
    const onReconnectNow = vi.fn();
    const onRecovered = vi.fn();

    authSession.installLogin(createMockAuthToken({ access_token: "rejected-token" }), true);
    const epoch = authSession.getIdentity().epoch;
    vi.stubGlobal("fetch", fetchMock);

    renderHook(() => useBackendRecoveryMonitor({ status: "available", onReconnectNow, onRecovered }));

    await act(async () => {
      await probeBackend({ epoch, token: "rejected-token" }, new AbortController().signal);
    });
    expect(authSession.getIdentity().epoch).toBe(epoch);
    expect(refreshMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://localhost:3000/api/auth/me",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer renewed-token" }) })
    );
    expect(onReconnectNow).not.toHaveBeenCalled();
    expect(onRecovered).not.toHaveBeenCalled();

    await act(async () => {
      finishFollowUp(new Response(null, { status: 200 }));
    });

    expect(getBackendAvailabilitySnapshot().status).toBe("available");
    expect(onReconnectNow).toHaveBeenCalledExactlyOnceWith("health-probe-success");
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith("health-probe-success", false);
  });

  it("ignores a late 401 from a probe sent with a superseded token", async () => {
    let finishProbe!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>().mockReturnValue(
      new Promise((resolve) => {
        finishProbe = resolve;
      })
    );
    const refresh = vi.spyOn(authSession, "requestRefresh");
    const rejectPassword = vi.spyOn(authSession, "rejectPasswordCredentials");
    authSession.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer" }), false);
    vi.stubGlobal("fetch", fetchMock);

    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available" })
    );
    act(() => window.dispatchEvent(new Event("focus")));
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer session-a" }) })
    );
    authSession.setAuthenticated(createMockAuthToken({ access_token: "session-b", token_type: "bearer" }), false);
    await act(async () => {
      finishProbe(new Response(null, { status: 401 }));
    });

    expect(refresh).not.toHaveBeenCalled();
    expect(rejectPassword).not.toHaveBeenCalled();
    expect(getBackendAvailabilitySnapshot().status).toBe("available");
    expect(authSession.getAccessToken()).toBe("session-b");
  });

  it("drains a rejection for the new token when the old probe finishes while available", async () => {
    let finishOldProbe!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(new Promise((resolve) => (finishOldProbe = resolve)))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const replacement = createMockAuthToken({ access_token: "recovered" });
    const refresh = vi.spyOn(authSession, "requestRefresh").mockImplementation(async () => {
      authSession.setAuthenticated(replacement, true);
      return replacement;
    });
    const onReconnectNow = vi.fn();
    authSession.installLogin(createMockAuthToken({ access_token: "before-renewal" }), true);
    const { epoch } = authSession.getIdentity();
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useBackendRecoveryMonitor({ status: "available", onReconnectNow }));

    act(() => window.dispatchEvent(new Event("focus")));
    authSession.setAuthenticated(createMockAuthToken({ access_token: "rejected-after-renewal" }), true);
    await act(async () => {
      await probeBackend({ epoch, token: "rejected-after-renewal" }, new AbortController().signal);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refresh).not.toHaveBeenCalled();
    expect(getBackendAvailabilitySnapshot().status).toBe("available");

    await act(async () => finishOldProbe(new Response(null, { status: 401 })));

    expect(fetchMock.mock.calls.map(([, options]) => (options?.headers as Record<string, string>)?.["Authorization"])).toEqual([
      "Bearer before-renewal",
      "Bearer rejected-after-renewal",
      "Bearer rejected-after-renewal",
      "Bearer recovered",
    ]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(onReconnectNow).toHaveBeenCalledExactlyOnceWith("health-probe-success");
  });

  it("requests OIDC sign-in without renewal after an explicit probe rejection", async () => {
    const refresh = vi.spyOn(authSession, "requestRefresh");
    const redirect = vi.spyOn(window.location, "assign").mockImplementation(() => undefined);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ detail: { code: "oidc_reauthentication_required" } }), { status: 401 }));
    authSession.installLogin(createMockAuthToken({ access_token: "revoked-oidc" }), true);
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useBackendRecoveryMonitor({ status: "available" }));
    act(() => window.dispatchEvent(new Event("focus")));
    await flushAsyncWork();

    expect(refresh).not.toHaveBeenCalled();
    expect(authSession.getAccessToken()).toBeNull();
    expect(authSession.getState()).toBe("reauthentication-required");
    expect(redirect).toHaveBeenCalledOnce();
  });

  it("checks current credentials again when a stale probe finishes during an outage", async () => {
    let finishProbe!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockReturnValueOnce(new Promise((resolve) => (finishProbe = resolve)))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const onRecovered = vi.fn();
    const refresh = vi.spyOn(authSession, "requestRefresh");
    authSession.installLogin(createMockAuthToken({ access_token: "older" }), true);
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useBackendRecoveryMonitor({ status: useBackendAvailability().status, onRecovered }));
    await act(async () => markBackendUnavailable());

    await act(async () => {
      authSession.setAuthenticated(createMockAuthToken({ access_token: "newer" }), true);
      finishProbe(new Response(null, { status: 401 }));
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(onRecovered).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(500));

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://localhost:3000/api/auth/me",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer newer" }) })
    );
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith("health-probe-success", true);
  });

  it("keeps a failed callback in control when its protected probe returns 401 afterward", async () => {
    let finishProbe!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockReturnValue(
        new Promise((resolve) => {
          finishProbe = resolve;
        })
      )
    );
    const refresh = vi.spyOn(authSession, "requestRefresh");
    const rejectPassword = vi.spyOn(authSession, "rejectPasswordCredentials");
    authSession.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer" }), false);
    setOidcExchangePending(true);
    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available" })
    );
    act(() => window.dispatchEvent(new Event("focus")));
    setOidcExchangePending(false);
    await act(async () => {
      finishProbe(new Response(null, { status: 401 }));
    });

    expect(refresh).not.toHaveBeenCalled();
    expect(rejectPassword).not.toHaveBeenCalled();
    expect(getBackendAvailabilitySnapshot().status).toBe("available");
  });

  it("ignores a failed A refresh when B arrives during the recovery probe", async () => {
    let failRefresh!: (error: Error) => void;
    const refresh = vi.spyOn(authSession, "requestRefresh").mockReturnValue(
      new Promise((_, reject) => {
        failRefresh = reject;
      })
    );
    const onRecovered = vi.fn();
    authSession.installLogin(createMockAuthToken({ access_token: "session-a" }), true);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 })));
    renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(() =>
      useBackendRecoveryMonitor({ status: "available", onRecovered })
    );
    act(() => window.dispatchEvent(new Event("focus")));
    await flushAsyncWork();
    expect(refresh).toHaveBeenCalledTimes(1);
    authSession.installLogin(createMockAuthToken({ access_token: "session-b" }), true);
    await act(async () => {
      failRefresh(new AuthSessionError("reauthentication-required", "A expired"));
    });

    expect(onRecovered).not.toHaveBeenCalled();
    expect(authSession.getAccessToken()).toBe("session-b");
  });

  it("cancels the wait for renewal without starting a follow-up check", async () => {
    let finishRefresh!: () => void;
    const replacement = createMockAuthToken({ access_token: "replacement" });
    const refresh = vi.spyOn(authSession, "requestRefresh").mockReturnValue(
      new Promise((resolve) => {
        finishRefresh = () => {
          authSession.setAuthenticated(replacement, true);
          resolve(replacement);
        };
      })
    );
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    const onRecovered = vi.fn();
    authSession.installLogin(createMockAuthToken({ access_token: "session-a" }), true);
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = renderHook(() => useBackendRecoveryMonitor({ status: "available", onRecovered }));
    act(() => window.dispatchEvent(new Event("focus")));
    await flushAsyncWork();
    const signal = refresh.mock.calls[0]?.[0]?.signal;
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => finishRefresh());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRecovered).not.toHaveBeenCalled();
  });

  it("does not run the follow-up probe when a sign-in exchange starts during renewal", async () => {
    let finishRefresh!: () => void;
    const replacement = createMockAuthToken({ access_token: "replacement" });
    const refresh = vi.spyOn(authSession, "requestRefresh").mockReturnValue(
      new Promise((resolve) => {
        finishRefresh = () => {
          authSession.setAuthenticated(replacement, true);
          resolve(replacement);
        };
      })
    );
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    const onRecovered = vi.fn();
    const onReconnectNow = vi.fn();
    authSession.installLogin(createMockAuthToken({ access_token: "session-a" }), true);
    vi.stubGlobal("fetch", fetchMock);
    renderHook(() => useBackendRecoveryMonitor({ status: "available", onRecovered, onReconnectNow }));
    act(() => window.dispatchEvent(new Event("focus")));
    await flushAsyncWork();
    expect(refresh).toHaveBeenCalledTimes(1);

    setOidcExchangePending(true);
    await act(async () => finishRefresh());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRecovered).not.toHaveBeenCalled();
    expect(onReconnectNow).not.toHaveBeenCalled();
  });

  it("keeps retrying when an OIDC refresh result is uncertain but the access token is usable", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    const onRecovered = vi.fn();

    vi.spyOn(authSession, "requestRefresh").mockRejectedValue(new AuthSessionError("refresh-uncertain", "Refresh result is uncertain."));
    authSession.setAuthenticated(
      createMockAuthToken({
        access_token: "still-usable-token",
        token_type: "bearer",
        access_token_expires_at: new Date(Date.now() + 60_000).toISOString(),
      }),
      true
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(
      ({ status }: { status: BackendAvailabilityStatus }) => useBackendRecoveryMonitor({ status, onRecovered }),
      {
        initialProps: { status: "available" as const },
      }
    );

    rerender({ status: "unavailable" });
    await flushAsyncWork();

    expect(onRecovered).not.toHaveBeenCalled();
    expect(getBackendAvailabilitySnapshot().status).toBe("reconnecting");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onRecovered).not.toHaveBeenCalled();
  });

  it("rejects a current password credential without refreshing or confirming recovery", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }));
    const onRecovered = vi.fn();
    const onReconnectNow = vi.fn();
    const rejectPassword = vi.spyOn(authSession, "rejectPasswordCredentials");
    const refresh = vi.spyOn(authSession, "requestRefresh");

    authSession.installLogin(createMockAuthToken({ access_token: "rejected-password-token" }), false);
    vi.stubGlobal("fetch", fetchMock);

    renderHook(() => useBackendRecoveryMonitor({ status: "available", onRecovered, onReconnectNow }));
    act(() => window.dispatchEvent(new Event("focus")));
    await flushAsyncWork();

    expect(refresh).not.toHaveBeenCalled();
    expect(rejectPassword).toHaveBeenCalledTimes(1);
    expect(authSession.getAccessToken()).toBeNull();
    expect(onRecovered).not.toHaveBeenCalled();
    expect(onReconnectNow).not.toHaveBeenCalled();
  });

  it("escalates to unavailable after repeated failed probes", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));

    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = renderHook<ReturnType<typeof useBackendRecoveryMonitor>, { status: BackendAvailabilityStatus }>(
      ({ status }: { status: BackendAvailabilityStatus }) => useBackendRecoveryMonitor({ status }),
      {
        initialProps: { status: "available" as const },
      }
    );

    rerender({ status: "reconnecting" });

    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getBackendAvailabilitySnapshot().status).toBe("reconnecting");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    await flushAsyncWork();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    expect(getBackendAvailabilitySnapshot().status).toBe("unavailable");
  });
});
