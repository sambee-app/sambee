import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockAuthToken } from "../../test/fixtures/users";
import { server } from "../../test/mocks/server";
import { type AuthSessionError, AuthSessionManager, OIDC_REFRESH_LOCK_TIMEOUT_MS, OIDC_REFRESH_REQUEST_TIMEOUT_MS } from "../authSession";

const OIDC_REFRESH_URL = "http://localhost:3000/api/auth/oidc/refresh";

describe("AuthSessionManager", () => {
  let session: AuthSessionManager | null = null;

  afterEach(() => {
    session?.clear();
    session = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not publish an identity change when an anonymous OIDC refresh returns 401", async () => {
    server.use(
      http.post(OIDC_REFRESH_URL, () => HttpResponse.json({ detail: { code: "oidc_reauthentication_required" } }, { status: 401 }))
    );
    session = new AuthSessionManager();
    const onIdentityChange = vi.fn();
    session.subscribeToIdentity(onIdentityChange);

    await expect(session.requestRefresh()).rejects.toMatchObject<Partial<AuthSessionError>>({ code: "reauthentication-required" });

    expect(session.getState()).toBe("reauthentication-required");
    expect(onIdentityChange).not.toHaveBeenCalled();
  });

  it.each(["expired", "rejected"] as const)("preserves an uncertain OIDC session until its token is %s", async (reason) => {
    server.use(
      http.post(OIDC_REFRESH_URL, ({ request }) => {
        expect(request.headers.get("X-Sambee-OIDC-Refresh-Generation")).toBe("7");
        return HttpResponse.json({ detail: { code: "oidc_refresh_uncertain" } }, { status: 401 });
      })
    );
    session = new AuthSessionManager();
    const deadline = Date.now() + 60_000;
    const redirect = vi.fn();
    session.setReauthenticationHandler(redirect);
    session.setAuthenticated(
      createMockAuthToken({
        access_token: "still-usable-token",
        token_type: "bearer",
        access_token_expires_at: new Date(deadline).toISOString(),
        oidc_refresh_generation: 7,
      }),
      true
    );

    await expect(session.requestRefresh()).rejects.toMatchObject<Partial<AuthSessionError>>({ code: "refresh-uncertain" });

    expect(session.getState()).toBe("refresh-uncertain");
    expect(session.getAccessToken()).toBe("still-usable-token");
    expect(session.hasUsableAccessToken()).toBe(true);
    expect(redirect).not.toHaveBeenCalled();

    if (reason === "rejected") {
      expect(session.canRecoverRejectedAccess({ epoch: session.getIdentity().epoch, token: "still-usable-token" })).toBe(false);
    } else {
      const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
      try {
        await expect(session.refreshIfNeeded()).rejects.toMatchObject({ code: "reauthentication-required" });
      } finally {
        clock.mockRestore();
      }
    }

    expect(session.getState()).toBe("reauthentication-required");
    expect(session.getAccessToken()).toBeNull();
    expect(redirect).toHaveBeenCalledExactlyOnceWith();
  });

  it("requires controlled reauthorization at a no-refresh absolute deadline", async () => {
    const deadline = Date.now() + 10_000;
    session = new AuthSessionManager();
    const redirect = vi.fn();
    session.setReauthenticationHandler(redirect);
    session.setAuthenticated(
      createMockAuthToken({
        access_token: "no-refresh-token",
        token_type: "bearer",
        user_id: "user-1",
        oidc_session_capability: "reauthorization_only",
        oidc_session_expires_at: new Date(deadline).toISOString(),
        access_token_expires_at: new Date(deadline).toISOString(),
      }),
      true
    );
    expect(session.hasUsableAccessToken()).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    try {
      await expect(session.refreshIfNeeded()).rejects.toMatchObject<Partial<AuthSessionError>>({ code: "reauthentication-required" });
      expect(session.hasUsableAccessToken()).toBe(false);
      expect(redirect).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("verifies a new login cookie despite an expired deadline from the previous session", async () => {
    const deadline = Date.now() + 10_000;
    let refreshRequests = 0;
    server.use(
      http.post(OIDC_REFRESH_URL, () => {
        refreshRequests += 1;
        return HttpResponse.json({ access_token: "new-session", token_type: "bearer", user_id: "user-2" });
      })
    );
    session = new AuthSessionManager();
    session.setAuthenticated(
      createMockAuthToken({
        access_token: "old-session",
        token_type: "bearer",
        user_id: "user-1",
        oidc_session_expires_at: new Date(deadline).toISOString(),
        access_token_expires_at: new Date(deadline).toISOString(),
      }),
      true
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    try {
      await expect(session.requestRefresh({ newLogin: true })).resolves.toMatchObject({ access_token: "new-session" });
      expect(refreshRequests).toBe(1);
      expect(session.getUserId()).toBe("user-2");
    } finally {
      clock.mockRestore();
    }
  });

  it("does not reuse or apply an in-flight refresh from before the new login", async () => {
    let releaseOldRefresh!: () => void;
    const oldRefreshWait = new Promise<void>((resolve) => {
      releaseOldRefresh = resolve;
    });
    let refreshRequests = 0;
    server.use(
      http.post(OIDC_REFRESH_URL, async () => {
        refreshRequests += 1;
        if (refreshRequests === 1) {
          await oldRefreshWait;
          return HttpResponse.json({ access_token: "old-session", token_type: "bearer", user_id: "user-1" });
        }
        return HttpResponse.json({ access_token: "new-session", token_type: "bearer", user_id: "user-2" });
      })
    );
    session = new AuthSessionManager();
    session.setAuthenticated(createMockAuthToken({ access_token: "expired-session", token_type: "bearer", user_id: "user-1" }), true);
    const oldRefresh = session.requestRefresh();
    const oldFailure = expect(oldRefresh).rejects.toThrow();
    await vi.waitFor(() => expect(refreshRequests).toBe(1));

    await expect(session.requestRefresh({ newLogin: true })).resolves.toMatchObject({ access_token: "new-session" });
    releaseOldRefresh();
    await oldFailure;
    expect(refreshRequests).toBe(2);
    expect(session.getAccessToken()).toBe("new-session");
    expect(session.getUserId()).toBe("user-2");
  });

  it("restores a no-refresh session from its cookie after a page reload", async () => {
    const deadline = new Date(Date.now() + 60_000).toISOString();
    let refreshRequests = 0;
    server.use(
      http.post(OIDC_REFRESH_URL, () => {
        refreshRequests += 1;
        return HttpResponse.json({
          access_token: "restored-token",
          token_type: "bearer",
          user_id: "user-1",
          oidc_session_capability: "reauthorization_only",
          oidc_session_expires_at: deadline,
          access_token_expires_at: deadline,
        });
      })
    );
    session = new AuthSessionManager();
    const redirect = vi.fn();
    session.setReauthenticationHandler(redirect);

    await expect(session.bootstrap()).resolves.toBe("active");

    expect(session.getAccessToken()).toBe("restored-token");
    expect(session.isBootstrapComplete()).toBe(true);
    expect(refreshRequests).toBe(1);
    expect(redirect).not.toHaveBeenCalled();
  });

  it("publishes identity epochs for login and clear, but not same-user token refresh", () => {
    session = new AuthSessionManager();
    const identities: Array<{ epoch: number; userId: string | null }> = [];
    session.subscribeToIdentity((identity) => identities.push(identity));

    session.setAuthenticated(createMockAuthToken({ access_token: "first-token", token_type: "bearer", user_id: "user-1" }), true);
    session.setAuthenticated(createMockAuthToken({ access_token: "refreshed-token", token_type: "bearer", user_id: "user-1" }), true);
    session.clear();
    session.setAuthenticated(createMockAuthToken({ access_token: "second-token", token_type: "bearer", user_id: "user-1" }), true);

    expect(identities).toEqual([
      { epoch: 1, userId: "user-1" },
      { epoch: 2, userId: null },
      { epoch: 3, userId: "user-1" },
    ]);
  });

  it("advances the epoch once per explicit login and when OIDC replaces the browser session", () => {
    session = new AuthSessionManager();
    const identities = vi.fn();
    session.subscribeToIdentity(identities);
    const passwordToken = createMockAuthToken({ user_id: "user-1" });
    const oidcToken = (sid: string, version: number) =>
      createMockAuthToken({
        user_id: "user-2",
        access_token: `header.${btoa(JSON.stringify({ sid, version })).replace(/=+$/, "")}.signature`,
      });

    session.installLogin(passwordToken, false);
    session.installLogin(passwordToken, false);
    session.installLogin(oidcToken("session-1", 1), true);
    session.setAuthenticated(oidcToken("session-1", 2), true);
    session.setAuthenticated(oidcToken("session-2", 1), true);

    expect(identities.mock.calls.map(([identity]) => identity)).toEqual([
      { epoch: 1, userId: "user-1" },
      { epoch: 2, userId: "user-1" },
      { epoch: 3, userId: "user-2" },
      { epoch: 4, userId: "user-2" },
    ]);
  });

  it("keeps the local refresh generation after a sibling renews", async () => {
    let onRefreshHint!: (event: MessageEvent) => void;
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        addEventListener(_type: string, callback: (event: MessageEvent) => void) {
          onRefreshHint = callback;
        }
        postMessage() {}
      }
    );
    const sentGenerations: Array<string | null> = [];
    server.use(
      http.post(OIDC_REFRESH_URL, ({ request }) => {
        sentGenerations.push(request.headers.get("X-Sambee-OIDC-Refresh-Generation"));
        return HttpResponse.json(createMockAuthToken({ access_token: "renewed", oidc_refresh_generation: 8 }));
      })
    );
    session = new AuthSessionManager();
    session.setAuthenticated(
      createMockAuthToken({ oidc_refresh_generation: 7, access_token_expires_at: new Date(Date.now() + 60_000).toISOString() }),
      true
    );
    onRefreshHint(new MessageEvent("message", { data: { type: "completed", generation: 8 } }));

    await session.requestRefresh();

    expect(sentGenerations).toEqual(["7"]);
    expect(session.getAccessToken()).toBe("renewed");
  });

  it.each(["success", "failure"])("keeps a new login when an older bootstrap refresh finishes with %s", async (outcome) => {
    let finishRefresh!: () => void;
    const refreshWait = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    server.use(
      http.post(OIDC_REFRESH_URL, async () => {
        await refreshWait;
        return outcome === "success"
          ? HttpResponse.json({ access_token: "old-session", token_type: "bearer", user_id: "same-user" })
          : HttpResponse.json({ detail: { code: "oidc_reauthentication_required" } }, { status: 401 });
      })
    );
    session = new AuthSessionManager();
    const identities: number[] = [];
    session.subscribeToIdentity(({ epoch }) => identities.push(epoch));
    const bootstrap = session.bootstrap();
    await vi.waitFor(() => expect(session?.getState()).toBe("refreshing"));
    session.setAuthenticated(createMockAuthToken({ access_token: "new-session", token_type: "bearer", user_id: "same-user" }), true);
    session.completeLoginBootstrap();
    finishRefresh();
    await bootstrap;

    expect(session.getAccessToken()).toBe("new-session");
    expect(session.getState()).toBe("active");
    expect(session.isBootstrapComplete()).toBe(true);
    expect(identities).toEqual([1]);
  });

  it.each(["success", "failure"])("does not share an older %s refresh with a new login", async (outcome) => {
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldWait = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const newWait = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    let requests = 0;
    server.use(
      http.post(OIDC_REFRESH_URL, async () => {
        requests += 1;
        if (requests === 1) {
          await oldWait;
          return outcome === "success"
            ? HttpResponse.json({ access_token: "old-refresh", token_type: "bearer", user_id: "same-user" })
            : HttpResponse.json({ detail: { code: "oidc_reauthentication_required" } }, { status: 401 });
        }
        await newWait;
        return HttpResponse.json({ access_token: "new-refresh", token_type: "bearer", user_id: "same-user" });
      })
    );
    session = new AuthSessionManager();
    session.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer", user_id: "same-user" }), true);
    const oldRefresh = session.requestRefresh();
    const oldFailure = expect(oldRefresh).rejects.toThrow();
    await vi.waitFor(() => expect(requests).toBe(1));

    session.beginNewLogin();
    session.setAuthenticated(createMockAuthToken({ access_token: "session-b", token_type: "bearer", user_id: "same-user" }), true);
    const newRefresh = session.requestRefresh();
    await vi.waitFor(() => expect(requests).toBe(2));
    releaseOld();
    await oldFailure;
    const joinedRefresh = session.requestRefresh();
    expect(requests).toBe(2);
    releaseNew();

    await expect(newRefresh).resolves.toMatchObject({ access_token: "new-refresh" });
    await expect(joinedRefresh).resolves.toMatchObject({ access_token: "new-refresh" });
    expect(requests).toBe(2);
    expect(session.getAccessToken()).toBe("new-refresh");
    expect(session.getState()).toBe("active");
  });

  it("does not dispatch a queued refresh after a new login", async () => {
    let releaseLock!: () => void;
    const lockWait = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    vi.stubGlobal("navigator", {
      locks: {
        request: async (_name: string, _options: unknown, callback: () => Promise<unknown>) => {
          await lockWait;
          return callback();
        },
      },
    });
    let requests = 0;
    server.use(
      http.post(OIDC_REFRESH_URL, () => {
        requests += 1;
        return HttpResponse.json({ access_token: "old-refresh", token_type: "bearer" });
      })
    );
    session = new AuthSessionManager();
    session.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer" }), true);
    const oldRefresh = session.requestRefresh();
    const oldFailure = expect(oldRefresh).rejects.toThrow();
    session.beginNewLogin();
    session.setAuthenticated(createMockAuthToken({ access_token: "session-b", token_type: "bearer" }), true);
    releaseLock();

    await oldFailure;
    expect(requests).toBe(0);
    expect(session.getAccessToken()).toBe("session-b");
    expect(session.getState()).toBe("active");
  });

  it.each(["reauthorization_only", "renewable"] as const)(
    "does not repeatedly refresh %s sessions whose token already reaches the session deadline",
    async (capability) => {
      const now = Date.now();
      const deadline = now + 4 * 60_000;
      const earlierExpiry = now + 2 * 60_000;
      let refreshRequests = 0;
      server.use(
        http.post(OIDC_REFRESH_URL, () => {
          refreshRequests += 1;
          return HttpResponse.json({
            access_token: "capped-token",
            token_type: "bearer",
            user_id: "user-1",
            oidc_session_capability: capability,
            oidc_session_expires_at: new Date(deadline).toISOString(),
            access_token_expires_at: new Date(deadline).toISOString(),
          });
        })
      );
      session = new AuthSessionManager();
      session.setAuthenticated(
        createMockAuthToken({
          access_token: "earlier-token",
          token_type: "bearer",
          user_id: "user-1",
          oidc_session_capability: capability,
          oidc_session_expires_at: new Date(deadline).toISOString(),
          access_token_expires_at: new Date(earlierExpiry).toISOString(),
        }),
        true
      );

      // An earlier token shorter than the session deadline still refreshes once to reach the deadline.
      await session.refreshIfNeeded();
      expect(refreshRequests).toBe(1);
      expect(session.getAccessToken()).toBe("capped-token");

      // Repeated calls while the token already reaches the deadline do not trigger redundant refreshes.
      await session.refreshIfNeeded();
      await session.refreshIfNeeded();
      expect(refreshRequests).toBe(1);

      // Once the session deadline passes, reauthentication is still required.
      const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
      try {
        await expect(session.refreshIfNeeded()).rejects.toMatchObject<Partial<AuthSessionError>>({
          code: "reauthentication-required",
        });
      } finally {
        clock.mockRestore();
      }
    }
  );

  it("configures refreshClient with the bounded OIDC HTTP refresh timeout", () => {
    session = new AuthSessionManager();
    const internal = session as unknown as { refreshClient: { defaults: { timeout?: number } } };
    expect(internal.refreshClient.defaults.timeout).toBe(OIDC_REFRESH_REQUEST_TIMEOUT_MS);
  });

  it("times out stalled Web Lock acquisition for callers without a cancel signal and clears the timer once granted", async () => {
    vi.useFakeTimers();
    const lockSignals: AbortSignal[] = [];
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, options: { signal?: AbortSignal }, _callback: () => Promise<unknown>) =>
          new Promise((_resolve, reject) => {
            if (options.signal) {
              lockSignals.push(options.signal);
              options.signal.addEventListener("abort", () => reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")), {
                once: true,
              });
            }
          }),
      },
    });
    session = new AuthSessionManager();

    const bootstrapPromise = session.bootstrap();
    await vi.advanceTimersByTimeAsync(OIDC_REFRESH_LOCK_TIMEOUT_MS - 1);
    expect(lockSignals).toHaveLength(1);
    expect(lockSignals[0]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(bootstrapPromise).resolves.toBe("transiently-unavailable");
    expect(lockSignals[0]?.aborted).toBe(true);
    expect(session.getState()).toBe("transiently-unavailable");

    // Verify lock timer is cleared when lock is granted so a long-running refresh callback is not aborted by lock timeout.
    session.clear();
    let releaseRefresh!: () => void;
    const refreshWait = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let grantedLockSignal: AbortSignal | undefined;
    vi.stubGlobal("navigator", {
      locks: {
        request: async (_name: string, options: { signal?: AbortSignal }, callback: () => Promise<unknown>) => {
          grantedLockSignal = options.signal;
          return callback();
        },
      },
    });
    const refreshPost = vi
      .spyOn((session as unknown as { refreshClient: { post: (...args: unknown[]) => Promise<unknown> } }).refreshClient, "post")
      .mockImplementation(async () => {
        await refreshWait;
        return { data: { access_token: "granted-token", token_type: "bearer" } };
      });
    try {
      const grantedRefresh = session.requestRefresh();
      await vi.advanceTimersByTimeAsync(OIDC_REFRESH_LOCK_TIMEOUT_MS + 5_000);
      expect(grantedLockSignal?.aborted).toBe(false);
      releaseRefresh();
      await expect(grantedRefresh).resolves.toMatchObject({ access_token: "granted-token" });
    } finally {
      refreshPost.mockRestore();
    }
  });

  it.each(["new-login", "superseded-token"] as const)(
    "does not overwrite active state when a stale Web Lock wait times out after %s",
    async (mode) => {
      vi.useFakeTimers();
      vi.stubGlobal("navigator", {
        locks: {
          request: (_name: string, options: { signal?: AbortSignal }, _callback: () => Promise<unknown>) =>
            new Promise((_resolve, reject) => {
              options.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")), {
                once: true,
              });
            }),
        },
      });
      session = new AuthSessionManager();
      session.setAuthenticated(
        createMockAuthToken({
          access_token: "token-before",
          token_type: "bearer",
          access_token_expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        }),
        true
      );
      const staleRefresh = session.requestRefresh();
      const staleRejection = expect(staleRefresh).rejects.toMatchObject<Partial<AuthSessionError>>({
        code: mode === "new-login" ? "unauthenticated" : "transient",
      });

      if (mode === "new-login") {
        session.beginNewLogin();
      }
      session.setAuthenticated(
        createMockAuthToken({
          access_token: "token-after",
          token_type: "bearer",
          access_token_expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
        }),
        true
      );
      const internal = session as unknown as { refreshTimer: number | null };
      const activeTimerBeforeTimeout = internal.refreshTimer;

      await vi.advanceTimersByTimeAsync(OIDC_REFRESH_LOCK_TIMEOUT_MS);
      await staleRejection;

      expect(session.getState()).toBe("active");
      expect(session.getAccessToken()).toBe("token-after");
      expect(internal.refreshTimer).toBe(activeTimerBeforeTimeout);
    }
  );

  it.each(["lock", "http"] as const)(
    "unblocks aborted callers waiting on %s without aborting the shared refresh for other callers",
    async (waitStage) => {
      let releaseWait!: () => void;
      const wait = new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
      let lockSignal: AbortSignal | undefined;
      if (waitStage === "lock") {
        vi.stubGlobal("navigator", {
          locks: {
            request: async (_name: string, options: { signal?: AbortSignal }, callback: () => Promise<unknown>) => {
              lockSignal = options.signal;
              await wait;
              return callback();
            },
          },
        });
      }
      let refreshCalls = 0;
      server.use(
        http.post(OIDC_REFRESH_URL, async () => {
          refreshCalls += 1;
          if (waitStage === "http") {
            await wait;
          }
          return HttpResponse.json({
            access_token: "shared-refreshed-token",
            token_type: "bearer",
            access_token_expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
          });
        })
      );

      session = new AuthSessionManager();
      session.setAuthenticated(
        createMockAuthToken({
          access_token: "expiring-token",
          token_type: "bearer",
          access_token_expires_at: new Date(Date.now() + 60_000).toISOString(),
        }),
        true
      );

      const caller1 = new AbortController();
      const caller2 = new AbortController();
      const waiter1 = session.refreshIfNeeded({ signal: caller1.signal });
      const waiter2 = session.requestRefresh({ signal: caller2.signal });
      const sharedCaller = session.requestRefresh();

      caller1.abort();
      await expect(waiter1).rejects.toMatchObject({ name: "AbortError" });
      caller2.abort();
      await expect(waiter2).rejects.toMatchObject({ name: "AbortError" });

      expect(lockSignal?.aborted ?? false).toBe(false);
      releaseWait();
      await expect(sharedCaller).resolves.toMatchObject({ access_token: "shared-refreshed-token" });
      expect(refreshCalls).toBe(1);
      expect(session.getAccessToken()).toBe("shared-refreshed-token");
    }
  );
});
