import axios, { AxiosHeaders, type AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockAuthToken } from "../../test/fixtures/users";
import { clearAuthConfigCache, getAuthConfig } from "../authConfig";
import { AUTH_DISPATCH_MARGIN_MS, authSession } from "../authSession";
import { getReadyRequestCredentials, getRequestCredentials, invalidateAnonymousAuthPolicy } from "../requestCredentials";

function authConfigResponse(signInMode: "none" | "password_only"): AxiosResponse<unknown> {
  return {
    data: { sign_in_mode: signInMode, oidc: null },
    status: 200,
    statusText: "OK",
    headers: {},
    config: { headers: new AxiosHeaders() },
  };
}

describe("request credentials", () => {
  beforeEach(() => {
    authSession.clear();
    clearAuthConfigCache();
  });

  afterEach(() => {
    authSession.clear();
    clearAuthConfigCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("uses the earlier credential deadline and does not join proactive renewal for a usable token", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const expiry = new Date(now + 60_000).toISOString();
    const refresh = vi.spyOn(authSession, "requestRefresh").mockResolvedValue(createMockAuthToken({ access_token: "unused-response" }));
    authSession.installLogin(
      createMockAuthToken({
        access_token: "usable-token",
        access_token_expires_at: expiry,
        oidc_session_expires_at: new Date(now + AUTH_DISPATCH_MARGIN_MS + 1).toISOString(),
      }),
      true
    );
    const { epoch } = authSession.getIdentity();
    await expect(getRequestCredentials(epoch)).resolves.toMatchObject({ token: "usable-token" });
    expect(refresh).not.toHaveBeenCalled();

    vi.mocked(Date.now).mockReturnValue(now + 1);
    await expect(getRequestCredentials(epoch)).resolves.toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("shares the policy lookup, and a cancelled caller does not cancel the other caller", async () => {
    let respond!: (response: AxiosResponse<unknown>) => void;
    const lookup = vi.spyOn(axios, "get").mockReturnValue(new Promise((resolve) => (respond = resolve)));
    const { epoch } = authSession.getIdentity();
    const abort = new AbortController();
    const cancelled = getRequestCredentials(epoch, { signal: abort.signal });
    const other = getRequestCredentials(epoch);
    abort.abort();

    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    expect(getReadyRequestCredentials(epoch)).toBeNull();
    expect(lookup).toHaveBeenCalledOnce();

    respond(authConfigResponse("none"));
    await expect(other).resolves.toMatchObject({ token: null });
  });

  it("discards invalidated policy results and clears failed lookups for the next attempt", async () => {
    let respond!: (response: AxiosResponse<unknown>) => void;
    const lookup = vi
      .spyOn(axios, "get")
      .mockReturnValueOnce(new Promise((resolve) => (respond = resolve)))
      .mockRejectedValueOnce(new Error("Authentication configuration timed out."))
      .mockResolvedValueOnce(authConfigResponse("none"))
      .mockResolvedValueOnce(authConfigResponse("password_only"));
    const { epoch } = authSession.getIdentity();
    const invalidated = getRequestCredentials(epoch);
    clearAuthConfigCache();
    respond(authConfigResponse("none"));

    await expect(invalidated).rejects.toThrow("changed during lookup");
    await expect(getRequestCredentials(epoch)).rejects.toThrow("timed out");
    await expect(getRequestCredentials(epoch)).resolves.toMatchObject({ token: null });
    invalidateAnonymousAuthPolicy();
    expect(getReadyRequestCredentials(epoch)).toBeNull();
    await expect(getRequestCredentials(epoch)).resolves.toBeNull();
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("limits the dispatch wait without canceling a slower bootstrap policy lookup", async () => {
    vi.useFakeTimers();
    let respond!: (response: AxiosResponse<unknown>) => void;
    const lookup = vi.spyOn(axios, "get").mockReturnValue(new Promise((resolve) => (respond = resolve)));

    const bootstrap = getAuthConfig();
    const dispatch = expect(getRequestCredentials(authSession.getIdentity().epoch)).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(2_500);
    await dispatch;
    expect(lookup).toHaveBeenCalledOnce();
    expect(getReadyRequestCredentials(authSession.getIdentity().epoch)).toBeNull();

    respond(authConfigResponse("none"));
    await expect(bootstrap).resolves.toMatchObject({ sign_in_mode: "none" });
    await expect(getRequestCredentials(authSession.getIdentity().epoch)).resolves.toMatchObject({ token: null });
  });
});
