import type { AxiosResponse } from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockAuthToken } from "../../test/fixtures/users";
import type {
  AdvancedSystemSettings,
  AuthToken,
  CompanionDownloadMetadata,
  Connection,
  ConnectionCreate,
  CurrentUserSettings,
  DirectoryListing,
  SmbSettings,
  User,
} from "../../types";
import { FileType } from "../../types";
import { randomUuid } from "../../utils/randomUuid";

// Mock axios before importing the API service - use factory function
// The factory needs to define the mock instance inside
vi.mock("axios", () => {
  const mockAxiosInstance = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    request: vi.fn(),
    interceptors: {
      request: {
        use: vi.fn(),
        eject: vi.fn(),
      },
      response: {
        use: vi.fn(),
        eject: vi.fn(),
      },
    },
  };

  return {
    default: {
      create: vi.fn(() => mockAxiosInstance),
      get: vi.fn(),
      isAxiosError: vi.fn((error: unknown) => Boolean(error && typeof error === "object" && "isAxiosError" in error)),
      isCancel: vi.fn(() => false),
    },
  };
});

// Get reference to the mocked functions for assertions
import axios from "axios";
// Now import the API service (it will use the mocked axios.create)
import apiService, {
  ExpiredEditLockError,
  OIDC_FINALIZATION_REQUEST_TIMEOUT_MS,
  setOidcExchangePending,
  startControlledReauthentication,
} from "../api";
import { clearAuthConfigCache, getAuthConfig } from "../authConfig";
import { AUTH_DISPATCH_MARGIN_MS, AuthSessionError, authSession, OIDC_REFRESH_REQUEST_TIMEOUT_MS } from "../authSession";
import { getBackendAvailabilitySnapshot, markBackendUnavailable, resetBackendAvailabilityForTests } from "../backendAvailability";
import * as backendRouter from "../backendRouter";
import { companionSession } from "../companionSession";
import {
  INACTIVITY_TIMEOUT_MS,
  TRANSFER_CANCEL_LOG_THRESHOLD_MS,
  TRANSFER_METADATA_TIMEOUT_MS,
  TRANSFER_PHASES,
  TRANSFER_SOURCE_BLOCK_DEADLINE_MS,
  TRANSFER_SOURCE_HEADERS_TIMEOUT_MS,
  TRANSFER_START_READY_TIMEOUT_MS,
  TRANSFER_TICKET_TIMEOUT_MS,
  TRANSFER_VERIFIED_DELETE_TIMEOUT_MS,
  TRANSFER_WS_CONNECT_TIMEOUT_MS,
} from "../crossBackendTransferContract";
import * as draftRecovery from "../draftRecovery";
import { logger } from "../logger";
import { requiresExplicitSignIn } from "../oidcAuth";

const mockedAxios = vi.mocked(axios);
const mockAxiosInstance = mockedAxios.create() as ReturnType<typeof mockedAxios.create> & {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  put: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
};
const requestInterceptorUse = vi.mocked(mockAxiosInstance.interceptors.request.use);
const requestInterceptorHandlers = requestInterceptorUse.mock.calls[0] as
  | [
      ((config: { url?: string; method?: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<unknown>)?,
      ((error: unknown) => Promise<never>)?,
    ]
  | undefined;
const requestHandler = requestInterceptorHandlers?.[0];
const responseInterceptorUse = vi.mocked(mockAxiosInstance.interceptors.response.use);
const responseInterceptorHandlers = responseInterceptorUse.mock.calls[0] as
  | [((response: AxiosResponse) => AxiosResponse | Promise<AxiosResponse>)?, ((error: unknown) => Promise<never>)?]
  | undefined;
const responseSuccessHandler = responseInterceptorHandlers?.[0];
const responseErrorHandler = responseInterceptorHandlers?.[1];

describe("API Service", () => {
  const fetchMock = vi.fn();
  const uploadRequests: MockUploadRequest[] = [];

  class MockUploadRequest {
    upload = { onprogress: null as ((event: ProgressEvent) => void) | null, onload: null as (() => void) | null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    onabort: (() => void) | null = null;
    status = 200;
    statusText = "OK";
    responseText = JSON.stringify({ status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } });
    url = "";
    headers: Record<string, string> = {};
    body: File | null = null;
    open(_method: string, url: string) {
      this.url = url;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    send(file: File) {
      this.body = file;
      uploadRequests.push(this);
    }
    abort() {
      this.onabort?.();
    }
  }

  beforeEach(() => {
    setOidcExchangePending(false);
    // Clear localStorage
    localStorage.clear();
    sessionStorage.clear();
    authSession.clear();
    clearAuthConfigCache();
    resetBackendAvailabilityForTests();

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("XMLHttpRequest", MockUploadRequest);
    uploadRequests.length = 0;

    // Reset all mock function calls
    vi.clearAllMocks();
    mockedAxios.get.mockReset().mockResolvedValue({ data: { sign_in_mode: "none", oidc: null } });
  });

  afterEach(() => {
    vi.useRealTimers();
    setOidcExchangePending(false);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  describe("OIDC request classification", () => {
    it("does not refresh or redirect when a request made before sign-in returns 401", async () => {
      const config = await requestHandler?.({ url: "/themes", method: "get", headers: {} });
      authSession.setAuthenticated(createMockAuthToken({ access_token: "password-session", user_id: "user-1" }), false);
      const refresh = vi
        .spyOn(authSession, "requestRefresh")
        .mockRejectedValue(new AuthSessionError("reauthentication-required", "No OIDC session"));
      const error = { response: { status: 401, headers: {} }, message: "Unauthorized", config };

      await expect(responseErrorHandler?.(error as never)).rejects.toBe(error);
      expect(refresh).not.toHaveBeenCalled();
      expect(authSession.getAccessToken()).toBe("password-session");
      expect(window.location.assign).not.toHaveBeenCalled();
    });

    it.each(["oidc_reauthentication_required", undefined])("ignores obsolete token 401s (%s)", async (code) => {
      authSession.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer", user_id: "same-user" }), true);
      const request = (await requestHandler?.({ url: "/themes", method: "get", headers: {} })) as { headers: Record<string, string> };
      authSession.setAuthenticated(createMockAuthToken({ access_token: "session-b", token_type: "bearer", user_id: "same-user" }), true);
      markBackendUnavailable("Recovery in progress");
      const availabilityBeforeFailure = getBackendAvailabilitySnapshot();
      const refresh = vi.spyOn(authSession, "requestRefresh");
      const snapshot = vi.spyOn(draftRecovery, "snapshotRegisteredDrafts");
      const error = {
        response: { status: 401, data: code ? { detail: { code } } : {}, headers: {} },
        message: "Unauthorized",
        config: request,
      };

      await expect(responseErrorHandler?.(error as never)).rejects.toBe(error);
      expect(refresh).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(window.location.assign).not.toHaveBeenCalled();
      expect(getBackendAvailabilitySnapshot()).toBe(availabilityBeforeFailure);
      const currentRequest = (await requestHandler?.({ url: "/themes", method: "get", headers: {} })) as {
        headers: Record<string, string>;
      };
      expect(currentRequest.headers["Authorization"]).toBe("Bearer session-b");
      responseSuccessHandler?.({ config: { method: "get", url: "/themes" }, status: 200, statusText: "OK" } as never);
      expect(window.location.assign).not.toHaveBeenCalled();
    });

    it("keeps current-token 401 handling and never replays a write", async () => {
      authSession.setAuthenticated(createMockAuthToken({ access_token: "session-b", token_type: "bearer" }), true);
      const readConfig = await requestHandler?.({ url: "/themes", method: "get", headers: {} });
      const refresh = vi.spyOn(authSession, "requestRefresh").mockImplementation(async () => {
        const renewed = createMockAuthToken({ access_token: "renewed", token_type: "bearer" });
        authSession.setAuthenticated(renewed, true);
        return renewed;
      });
      const error = {
        response: { status: 401, headers: {} },
        message: "Unauthorized",
        config: readConfig,
      };
      mockAxiosInstance.request.mockResolvedValue({ data: {} });
      await expect(responseErrorHandler?.(error as never)).resolves.toEqual({ data: {} });
      expect(refresh).toHaveBeenCalledOnce();
      expect(mockAxiosInstance.request).toHaveBeenCalledWith(
        expect.objectContaining({ _fixedRequestCredentials: expect.objectContaining({ token: "renewed" }) })
      );

      const writeError = { ...error, config: await requestHandler?.({ url: "/settings", method: "post", headers: {} }) };
      await expect(responseErrorHandler?.(writeError as never)).rejects.toBe(writeError);
      expect(mockAxiosInstance.request).toHaveBeenCalledTimes(1);
    });

    it("keeps the rejected password account's drafts and requests explicit sign-in without OIDC", async () => {
      authSession.installLogin(createMockAuthToken({ access_token: "password-token", user_id: "password-account" }), false);
      const config = await requestHandler?.({ url: "/themes", method: "get", headers: {} });
      const refresh = vi.spyOn(authSession, "requestRefresh");
      const snapshot = vi.fn(() => expect(authSession.getUserId()).toBe("password-account"));
      const unregister = draftRecovery.registerDraftSnapshot(snapshot);
      try {
        const error = { response: { status: 401, headers: {} }, message: "Unauthorized", config };
        await expect(responseErrorHandler?.(error as never)).rejects.toBe(error);
        expect(snapshot).toHaveBeenCalledOnce();
        expect(refresh).not.toHaveBeenCalled();
        expect(mockAxiosInstance.post).not.toHaveBeenCalled();
        expect(authSession.getAccessToken()).toBeNull();
        expect(requiresExplicitSignIn()).toBe(true);
        expect(window.location.assign).toHaveBeenCalledOnce();
      } finally {
        unregister();
      }
    });

    it.each(["oidc_reauthentication_required", undefined])("recovers a rejected uncertain OIDC session (%s)", async (code) => {
      if (vi.isMockFunction(authSession.requestRefresh)) vi.mocked(authSession.requestRefresh).mockRestore();
      authSession.installLogin(createMockAuthToken({ access_token: "oidc-token", user_id: "oidc-account" }), true);
      mockAxiosInstance.post.mockRejectedValueOnce({ response: { status: 401, data: { detail: { code: "oidc_refresh_uncertain" } } } });
      await expect(authSession.requestRefresh()).rejects.toMatchObject({ code: "refresh-uncertain" });
      const config = await requestHandler?.({ url: "/themes", method: "get", headers: {} });

      const error = { response: { status: 401, headers: {}, data: { detail: { code } } }, message: "Unauthorized", config };
      await expect(responseErrorHandler?.(error as never)).rejects.toBe(error);

      expect(mockAxiosInstance.post).toHaveBeenCalledOnce();
      expect(mockAxiosInstance.request).not.toHaveBeenCalled();
      expect(authSession.getAccessToken()).toBeNull();
      expect(authSession.getState()).toBe("reauthentication-required");
      expect(requiresExplicitSignIn()).toBe(false);
      expect(window.location.assign).toHaveBeenCalledOnce();
    });

    it("uses request wording when checked credentials expire before a normal read retry", async () => {
      const config = {
        url: "/settings",
        method: "get",
        headers: {},
        _oidcRetried: true,
        _fixedRequestCredentials: { epoch: authSession.getIdentity().epoch, token: "expired-token", deadline: Date.now() },
      };

      await expect(requestHandler?.(config)).rejects.toThrow("Sign in and try the request again.");
    });

    it("does not send an empty-directory removal if the session changes while preparing the request", async () => {
      let finishRefresh!: () => void;
      let noteRefreshStarted!: () => void;
      const refreshStarted = new Promise<void>((resolve) => (noteRefreshStarted = resolve));
      const refresh = vi.spyOn(authSession, "refreshIfNeeded").mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishRefresh = resolve;
            noteRefreshStarted();
          })
      );
      const dispatch = vi.fn();
      mockAxiosInstance.delete.mockImplementationOnce(async (_path, config) => {
        dispatch(await requestHandler?.({ ...config, headers: {}, method: "delete", url: _path }));
      });

      try {
        const sessionEpoch = authSession.getIdentity().epoch;
        const removal = apiService.removeEmptyDirectory("source", "root", { sessionEpoch });
        await refreshStarted;
        authSession.notifyNewLogin();
        finishRefresh();
        await expect(removal).rejects.toMatchObject({ code: "session-changed" });
        expect(dispatch).not.toHaveBeenCalled();
      } finally {
        refresh.mockRestore();
      }
    });

    it.each(["success", "failure", "sign-out"])("does not act on A's 401 after supersession (%s)", async (outcome) => {
      authSession.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer" }), true);
      const config = await requestHandler?.({ url: "/themes", method: "get", headers: {} });
      let finishRefresh!: (response: AuthToken) => void;
      let failRefresh!: (reason: Error) => void;
      const refresh = new Promise<AuthToken>((resolve, reject) => {
        finishRefresh = resolve;
        failRefresh = reject;
      });
      vi.spyOn(authSession, "requestRefresh").mockReturnValue(refresh);
      const snapshot = vi.spyOn(draftRecovery, "snapshotRegisteredDrafts");
      const error = {
        response: { status: 401, headers: {} },
        message: "Unauthorized",
        config,
      };
      const pending = responseErrorHandler?.(error as never);
      if (outcome === "sign-out") authSession.clear();
      else authSession.installLogin(createMockAuthToken({ access_token: "session-b", token_type: "bearer" }), true);
      if (outcome === "failure") failRefresh(new Error("Refresh failed"));
      else finishRefresh(createMockAuthToken({ access_token: "old-refresh", token_type: "bearer" }));

      await expect(pending).rejects.toBe(error);
      expect(authSession.getAccessToken()).toBe(outcome === "sign-out" ? null : "session-b");
      expect(mockAxiosInstance.request).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
      expect(window.location.assign).not.toHaveBeenCalled();
    });

    it("does not redirect for a request-time refresh failure after B arrives", async () => {
      let failRefresh!: (reason: Error) => void;
      const refreshIfNeeded = vi.spyOn(authSession, "refreshIfNeeded").mockReturnValue(
        new Promise((_, reject) => {
          failRefresh = reject;
        })
      );
      authSession.setAuthenticated(createMockAuthToken({ access_token: "session-a", token_type: "bearer" }), true);
      const request = requestHandler?.({ url: "/themes", method: "get", headers: {} });
      authSession.setAuthenticated(createMockAuthToken({ access_token: "session-b", token_type: "bearer" }), true);
      failRefresh(new AuthSessionError("reauthentication-required", "Session expired"));
      await expect(request).rejects.toMatchObject({ code: "reauthentication-required" });
      expect(window.location.assign).not.toHaveBeenCalled();
      refreshIfNeeded.mockRestore();
    });

    it("suppresses exchange-time 401s even when they arrive after a failed exchange", async () => {
      authSession.installLogin(createMockAuthToken({ access_token: "old-oidc-token" }), true);
      setOidcExchangePending(true);
      const refresh = vi.spyOn(authSession, "requestRefresh");
      const config = await requestHandler?.({ url: "/themes", method: "get", headers: {} });
      expect(refresh).not.toHaveBeenCalled();
      const error = {
        response: { status: 401, data: { detail: { code: "oidc_reauthentication_required" } }, headers: {} },
        message: "Unauthorized",
        config,
      };
      await expect(responseErrorHandler?.(error as never)).rejects.toBe(error);
      expect(window.location.assign).not.toHaveBeenCalled();
      setOidcExchangePending(false);
      await expect(responseErrorHandler?.(error as never)).rejects.toBe(error);
      expect(window.location.assign).not.toHaveBeenCalled();
      const currentRequest = await requestHandler?.({ url: "/themes", method: "get", headers: {} });
      await expect(responseErrorHandler?.({ ...error, config: currentRequest } as never)).rejects.toMatchObject({
        response: error.response,
      });
      expect(window.location.assign).toHaveBeenCalledOnce();
    });

    it("refreshes before authenticated OIDC session-control requests", async () => {
      const refreshIfNeeded = vi.spyOn(authSession, "refreshIfNeeded").mockResolvedValue();

      await requestHandler?.({ url: "/auth/oidc/sessions", headers: {} });

      expect(refreshIfNeeded).toHaveBeenCalledOnce();
    });

    it("does not refresh before the public OIDC grant exchange", async () => {
      const refreshIfNeeded = vi.spyOn(authSession, "refreshIfNeeded").mockResolvedValue();

      await requestHandler?.({ url: "/auth/oidc/exchange", headers: {} });

      expect(refreshIfNeeded).not.toHaveBeenCalled();
    });

    it("forwards AbortSignal to proactive refresh and honors _skipProactiveRefresh", async () => {
      const refreshIfNeeded = vi.spyOn(authSession, "refreshIfNeeded").mockResolvedValue();
      const controller = new AbortController();

      await requestHandler?.({ url: "/browse/smb-1/info", method: "get", headers: {}, signal: controller.signal });
      expect(refreshIfNeeded).toHaveBeenCalledWith({ signal: controller.signal });

      refreshIfNeeded.mockClear();
      await requestHandler?.({
        url: "/browse/smb-1/info",
        method: "get",
        headers: {},
        signal: controller.signal,
        _skipProactiveRefresh: true,
      } as never);
      expect(refreshIfNeeded).not.toHaveBeenCalled();
    });

    it("aborts a pending 401 safe-GET refresh wait without retrying or redirecting when config.signal aborts", async () => {
      let resolveSharedRefresh!: (token: AuthToken) => void;
      const sharedRefresh = new Promise<AuthToken>((resolve) => {
        resolveSharedRefresh = resolve;
      });
      const requestRefresh = vi.spyOn(authSession, "requestRefresh").mockImplementation(
        (options) =>
          new Promise<AuthToken>((resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), {
              once: true,
            });
            void sharedRefresh.then(resolve, reject);
          })
      );
      const controller = new AbortController();
      authSession.installLogin(createMockAuthToken({ access_token: "oidc-token" }), true);
      const error = {
        response: { status: 401, headers: {} },
        message: "Unauthorized",
        config: await requestHandler?.({ url: "/browse/smb-1/info", method: "get", headers: {}, signal: controller.signal }),
      };

      const pending = responseErrorHandler?.(error as never);
      expect(requestRefresh).toHaveBeenCalledWith({ signal: controller.signal });

      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      expect(mockAxiosInstance.request).not.toHaveBeenCalled();
      expect(window.location.assign).not.toHaveBeenCalled();

      // Shared refresh can still finish cleanly for other callers.
      resolveSharedRefresh({ access_token: "renewed-token", token_type: "bearer", username: "testuser" });
      await expect(sharedRefresh).resolves.toMatchObject({ access_token: "renewed-token" });
    });

    it("retries a session-control 401 after refreshing the OIDC token", async () => {
      authSession.installLogin(createMockAuthToken({ access_token: "old-oidc-token" }), true);
      const requestRefresh = vi.spyOn(authSession, "requestRefresh").mockImplementation(async () => {
        const renewed = createMockAuthToken({ access_token: "renewed-token" });
        authSession.setAuthenticated(renewed, true);
        return renewed;
      });
      mockAxiosInstance.request.mockResolvedValue({ data: { sessions: [] } });
      const error = {
        response: { status: 401, headers: {} },
        message: "Unauthorized",
        config: await requestHandler?.({ url: "/auth/oidc/sessions", method: "get", headers: {} }),
      };

      await expect(responseErrorHandler?.(error as never)).resolves.toEqual({ data: { sessions: [] } });

      expect(requestRefresh).toHaveBeenCalledOnce();
      expect(mockAxiosInstance.request).toHaveBeenCalledWith(expect.objectContaining({ _oidcRetried: true }));
    });

    it("preserves drafts and redirects after a confirmed reauthentication response to a write", async () => {
      authSession.installLogin(createMockAuthToken({ access_token: "old-oidc-token" }), true);
      const snapshotDrafts = vi.spyOn(draftRecovery, "snapshotRegisteredDrafts");
      const refresh = vi.spyOn(authSession, "requestRefresh");
      const error = {
        response: { status: 401, data: { detail: { code: "oidc_reauthentication_required" } }, headers: {} },
        message: "Unauthorized",
        config: await requestHandler?.({ url: "/auth/change-password", method: "post", headers: {} }),
      };

      await expect(responseErrorHandler?.(error as never)).rejects.toEqual(error);

      expect(snapshotDrafts).toHaveBeenCalledOnce();
      expect(window.location.assign).toHaveBeenCalledWith("/login?return_path=%2F");
      expect(refresh).not.toHaveBeenCalled();
    });

    it("attempts a synchronous snapshot before sign-in without requiring a storage acknowledgement", () => {
      const snapshot = vi.fn(() => {
        expect(window.location.assign).not.toHaveBeenCalled();
        return { saved: false as const, reason: "storage-unavailable" as const };
      });
      const unregister = draftRecovery.registerDraftSnapshot(snapshot);
      try {
        startControlledReauthentication();
        expect(snapshot).toHaveBeenCalledOnce();
        expect(window.location.assign).toHaveBeenCalledOnce();
      } finally {
        unregister();
      }
    });

    it("preserves drafts and the browse return path at a no-refresh deadline", async () => {
      vi.spyOn(authSession, "refreshIfNeeded").mockRestore();
      const originalPathname = window.location.pathname;
      const originalSearch = window.location.search;
      const deadline = Date.now() + 30_000;
      authSession.setAuthenticated(
        createMockAuthToken({
          access_token: "expiring-token",
          token_type: "bearer",
          user_id: "user-1",
          oidc_session_capability: "reauthorization_only",
          oidc_session_expires_at: new Date(deadline).toISOString(),
          access_token_expires_at: new Date(deadline).toISOString(),
        }),
        true
      );
      const snapshotDrafts = vi.spyOn(draftRecovery, "snapshotRegisteredDrafts");
      window.location.pathname = "/browse/smb/demo";
      window.location.search = "?path=notes";
      const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
      try {
        await expect(requestHandler?.({ url: "/settings", method: "post", headers: {} })).rejects.toMatchObject({
          code: "reauthentication-required",
        });
        expect(snapshotDrafts).toHaveBeenCalled();
        expect(window.location.assign).toHaveBeenCalledWith("/login?return_path=%2Fbrowse%2Fsmb%2Fdemo%3Fpath%3Dnotes");
        expect(mockAxiosInstance.request).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
        window.location.pathname = originalPathname;
        window.location.search = originalSearch;
      }
    });
  });

  it("uses a bounded timeout for OIDC finalization", async () => {
    mockAxiosInstance.post.mockResolvedValue({
      data: { configuration_revision: 3, identity_mapping_revision: 2, reauthentication_required: true },
    });

    await apiService.finalizeOidcConfiguration(
      "flow-id",
      {
        no_refresh_session_limit_hours: 8,
        sign_in_mode: "oidc_only",
        interactive_reauthentication_max_age_days: 30,
        admission_mode: "selected_groups",
        admission_groups: ["users"],
        role_assignment_mode: "uniform",
        uniform_role: "editor",
        role_mappings: { admin: ["admins"], editor: [], viewer: [] },
        auto_link_by_username: true,
      },
      [],
      1,
      []
    );

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/admin/auth/oidc/finalize",
      {
        flow_id: "flow-id",
        reviewed_policy: {
          sign_in_mode: "oidc_only",
          interactive_reauthentication_max_age_days: 30,
          no_refresh_session_limit_hours: 8,
          admission_mode: "selected_groups",
          admission_groups: ["users"],
          role_assignment_mode: "uniform",
          uniform_role: "editor",
          role_mappings: { admin: ["admins"], editor: [], viewer: [] },
          auto_link_by_username: true,
        },
        replacement_mappings: [],
        expected_identity_mapping_revision: 1,
        omitted_account_acknowledgements: [],
      },
      { timeout: OIDC_FINALIZATION_REQUEST_TIMEOUT_MS }
    );
  });

  it("phase_10_stabilization_api_requires_a_supplied_idempotency_key", async () => {
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
    } as AxiosResponse);

    await apiService.copyItem("connection", "source.txt", "destination.txt", "00000000-0000-4000-8000-000000000003");

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/browse/connection/copy",
      expect.objectContaining({ idempotency_key: "00000000-0000-4000-8000-000000000003" }),
      expect.anything()
    );
  });

  it("routes a same-provider move with its idempotency key", async () => {
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "mutated", destination: "mutated" } },
    } as AxiosResponse);

    await apiService.moveItem("connection", "source.txt", "destination.txt", "00000000-0000-4000-8000-000000000004");

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/browse/connection/move",
      expect.objectContaining({ idempotency_key: "00000000-0000-4000-8000-000000000004" }),
      expect.anything()
    );
  });

  it("generates secure v4 IDs for copy and move without randomUUID", async () => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(0xff));
    vi.stubGlobal("crypto", { getRandomValues });
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
    } as AxiosResponse);

    expect(randomUuid()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    await apiService.copyItem("connection", "source.txt", "destination.txt", "copy-key");
    await apiService.moveItem("connection", "source.txt", "destination.txt", "move-key");

    expect(getRandomValues).toHaveBeenCalledTimes(3);
    for (const [, body] of mockAxiosInstance.post.mock.calls) {
      expect(body.transfer_attempt_id).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    }
  });

  it("forwards cancellation to a same-provider transfer request", async () => {
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
    } as AxiosResponse);
    const abortController = new AbortController();

    await apiService.copyItem("connection", "source.txt", "destination.txt", "00000000-0000-4000-8000-000000000006", undefined, "ask", {
      signal: abortController.signal,
    });

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/browse/connection/copy",
      expect.anything(),
      expect.objectContaining({ signal: abortController.signal })
    );
  });

  it("cancels an active same-provider transfer attempt when aborted", async () => {
    let resolveCopyResponse: (response: AxiosResponse) => void;
    const copyResponse = new Promise<AxiosResponse>((resolve) => {
      resolveCopyResponse = resolve;
    });
    mockAxiosInstance.post.mockReturnValueOnce(copyResponse).mockResolvedValueOnce({
      data: { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } },
    } as AxiosResponse);
    const abortController = new AbortController();

    const transfer = apiService.copyItem(
      "connection",
      "source.txt",
      "destination.txt",
      "00000000-0000-4000-8000-000000000008",
      undefined,
      "ask",
      { signal: abortController.signal, transferAttemptId: "attempt-123" }
    );

    await vi.waitFor(() => expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1));
    abortController.abort();

    await vi.waitFor(() =>
      expect(mockAxiosInstance.post).toHaveBeenNthCalledWith(
        2,
        "/browse/connection/transfer-attempts/attempt-123/cancel",
        {},
        expect.not.objectContaining({ signal: abortController.signal })
      )
    );

    resolveCopyResponse!({
      data: { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } },
    } as AxiosResponse);
    await expect(transfer).resolves.toMatchObject({ status: "cancelled" });
  });

  it("routes a cross-connection SMB copy through the active backend transfer path", async () => {
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
    } as AxiosResponse);

    await expect(
      apiService.copyItem("source", "source.txt", "destination.txt", "00000000-0000-4000-8000-000000000005", "destination")
    ).resolves.toMatchObject({ status: "completed" });

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/browse/source/copy",
      expect.objectContaining({
        source_path: "source.txt",
        dest_connection_id: "destination",
        dest_path: "destination.txt",
        idempotency_key: "00000000-0000-4000-8000-000000000005",
      }),
      expect.anything()
    );
  });

  it.each(["copy", "move"] as const)("routes a cross-connection SMB directory %s through the staged backend path", async (operation) => {
    mockAxiosInstance.get.mockResolvedValue({
      data: { name: "source", path: "source", type: FileType.DIRECTORY, is_readable: true, is_hidden: false },
    } as AxiosResponse);
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
    } as AxiosResponse);

    await apiService[operation === "copy" ? "copyItem" : "moveItem"](
      "source",
      "source",
      "destination/source",
      "00000000-0000-4000-8000-000000000007",
      "destination"
    );

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      `/browse/source/${operation}`,
      expect.objectContaining({ dest_connection_id: "destination" }),
      expect.anything()
    );
  });

  it.each(["copy", "move"] as const)("routes a cross-drive local %s through the Companion endpoint", async (operation) => {
    localStorage.setItem("companion_secret", "test-companion-secret");
    mockAxiosInstance.post.mockResolvedValue({
      data: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
    } as AxiosResponse);

    await apiService[operation === "copy" ? "copyItem" : "moveItem"](
      "local-drive:c",
      "source.txt",
      "output/source.txt",
      "00000000-0000-4000-8000-000000000006",
      "local-drive:d"
    );

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      `/browse/c/${operation}`,
      expect.objectContaining({ dest_connection_id: "local-drive:d" }),
      expect.anything()
    );
    expect(mockAxiosInstance.post).not.toHaveBeenCalledWith(
      expect.stringContaining("transfer-operations"),
      expect.anything(),
      expect.anything()
    );
  });

  it("relays a cross-provider regular file over WebSocket after ticket issuance", async () => {
    const sockets = installTransferSocketMock();
    const debug = vi.spyOn(logger, "debug");
    try {
      mockAxiosInstance.get.mockResolvedValue({
        data: {
          name: "source.txt",
          path: "source.txt",
          type: FileType.FILE,
          size: 0,
          modified_at: "2026-09-07T12:00:00Z",
          is_readable: true,
          is_hidden: false,
        },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "ticket-1", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(new Response(new ReadableStream({ start: (controller) => controller.close() })));

      await expect(apiService.transferAcrossBackends("copy", "source", "source.txt", "destination", "target.txt")).resolves.toMatchObject({
        status: "completed",
      });

      expect(mockedAxios.get).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "http://localhost:3000/api/browse/destination/transfer-ws/v1/ticket",
        expect.objectContaining({ method: "POST" })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(2, "http://localhost:3000/api/viewer/source/download?path=source.txt", expect.anything());
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.url).toBe("ws://localhost:3000/api/browse/destination/transfer-ws/v1?ticket=ticket-1");
      expect(JSON.parse(sockets[0]!.sent[0] as string)).toEqual({
        type: "start",
        path: "target.txt",
        expected_size: 0,
        source_modified_at: "2026-09-07T12:00:00Z",
        target_resolution_policy: "ask",
      });
      expect(JSON.parse(sockets[0]!.sent[1] as string)).toEqual({ type: "finish", bytes_sent: 0 });
      expect(debug).toHaveBeenCalledWith(
        "Cross-backend transfer startup timing",
        expect.objectContaining({
          milestone: "empty_file_result",
          phaseDurationsMs: expect.objectContaining({ finish: expect.any(Number) }),
        }),
        "file-browser"
      );
    } finally {
      debug.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("publishes a browser file through the staged destination endpoint", async () => {
    const file = new File(["hello"], "report.txt", { lastModified: Date.UTC(2026, 8, 7, 12) });
    file.stream = vi.fn(() => {
      throw new Error("File stream must not be read");
    });

    const result = apiService.publishBrowserFile(file, "destination", "folder/report.txt", "ask");
    await vi.waitFor(() => expect(uploadRequests).toHaveLength(1));
    const request = uploadRequests[0]!;
    request.onload?.();
    await expect(result).resolves.toMatchObject({
      status: "completed",
    });

    expect(request.url).toBe(
      "http://localhost:3000/api/browse/destination/transfer-stream?path=folder%2Freport.txt&target_resolution_policy=ask&expected_size=5&source_modified_at=2026-09-07T12%3A00%3A00.000Z"
    );
    expect(request.body).toBe(file);
    expect(file.stream).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the same File with XHR for HTTP and HTTPS destinations", async () => {
    const file = new File(["hello"], "report.txt");
    file.stream = vi.fn(() => {
      throw new Error("File stream must not be read");
    });
    const baseUrl = vi.spyOn(backendRouter, "getBaseUrl");
    try {
      for (const scheme of ["http", "https"]) {
        baseUrl.mockReturnValue(`${scheme}://example.test/api`);
        const result = apiService.publishBrowserFile(file, "destination", "report.txt");
        await vi.waitFor(() => expect(uploadRequests).toHaveLength(scheme === "http" ? 1 : 2));
        const request = uploadRequests[uploadRequests.length - 1]!;
        expect(request.url).toMatch(new RegExp(`^${scheme}://example\\.test/api/`));
        expect(request.body).toBe(file);
        request.onload?.();
        await expect(result).resolves.toMatchObject({ status: "completed" });
      }
      expect(file.stream).not.toHaveBeenCalled();
    } finally {
      baseUrl.mockRestore();
    }
  });

  it("reports bytes sent and waits for publication confirmation", async () => {
    const file = new File(["hello"], "report.txt");
    const onProgress = vi.fn();
    const onUploadSent = vi.fn();
    const result = apiService.publishBrowserFile(file, "destination", "report.txt", "ask", { onProgress, onUploadSent });
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(uploadRequests).toHaveLength(1));
    const request = uploadRequests[0]!;
    expect(request.headers["Content-Type"]).toBe("application/octet-stream");
    request.upload.onprogress?.({ lengthComputable: false, loaded: 2 } as ProgressEvent);
    request.upload.onprogress?.({ lengthComputable: true, loaded: 2 } as ProgressEvent);
    request.upload.onprogress?.({ lengthComputable: true, loaded: 5 } as ProgressEvent);
    expect(onProgress.mock.calls).toEqual([
      [2, 5],
      [5, 5],
    ]);
    request.upload.onload?.();
    expect(onUploadSent).toHaveBeenCalledOnce();
    expect(settled).toBe(false);
    request.onload?.();
    await expect(result).resolves.toMatchObject({ status: "completed" });
    expect(request.upload.onprogress).toBeNull();
    expect(request.onload).toBeNull();
  });

  it("cancels before sending and treats a network error after sending as uncertain", async () => {
    const file = new File(["hello"], "report.txt");
    const controller = new AbortController();
    controller.abort();
    await expect(
      apiService.publishBrowserFile(file, "destination", "report.txt", "ask", { signal: controller.signal })
    ).resolves.toMatchObject({ status: "cancelled" });
    expect(uploadRequests).toHaveLength(0);

    const result = apiService.publishBrowserFile(file, "destination", "report.txt");
    await vi.waitFor(() => expect(uploadRequests).toHaveLength(1));
    uploadRequests[0]!.onerror?.();
    await expect(result).resolves.toMatchObject({ status: "outcome_unknown", effects: { destination: "unknown" } });
  });

  it("treats a timed-out or zero-status upload as uncertain", async () => {
    for (const fail of ["timeout", "zero-status"]) {
      const result = apiService.publishBrowserFile(new File(["hello"], "report.txt"), "destination", "report.txt");
      await vi.waitFor(() => expect(uploadRequests).toHaveLength(fail === "timeout" ? 1 : 2));
      const request = uploadRequests[uploadRequests.length - 1]!;
      if (fail === "timeout") request.ontimeout?.();
      else {
        request.status = 0;
        request.onload?.();
      }
      await expect(result).resolves.toMatchObject({ status: "outcome_unknown", effects: { destination: "unknown" } });
    }
  });

  it("returns conflict metadata for a browser file without implicit replacement", async () => {
    await getAuthConfig();
    const file = new File([], "report.txt");
    const existing = { name: "report.txt", path: "folder/report.txt", type: FileType.FILE, size: 4, is_readable: true, is_hidden: false };
    mockAxiosInstance.get.mockResolvedValueOnce({ data: existing } as AxiosResponse);
    const result = apiService.publishBrowserFile(file, "destination", "folder/report.txt");
    await vi.waitFor(() => expect(uploadRequests).toHaveLength(1));
    const request = uploadRequests[0]!;
    request.status = 409;
    request.responseText = "Destination already exists";
    request.onload?.();

    await expect(result).rejects.toMatchObject({
      response: { status: 409, data: { detail: { existing_file: existing, incoming_file: { name: "report.txt", size: 0 } } } },
    });
    expect(request.url).toContain("target_resolution_policy=ask");
  });

  it("keeps checked conflict credentials at Axios dispatch instead of substituting the current token", async () => {
    installTransferToken(60_000, "checked-token");
    const config = {
      url: "/browse/destination/info",
      method: "get",
      headers: {} as Record<string, string>,
      _fixedRequestCredentials: {
        epoch: authSession.getIdentity().epoch,
        token: "checked-token",
        deadline: authSession.getCredentialDeadline(),
      },
      _skipAuthRecovery: true,
    };
    installTransferToken(60_000, "replacement-token");
    const proactive = vi.spyOn(authSession, "refreshIfNeeded");
    try {
      await expect(requestHandler?.(config)).resolves.toMatchObject({
        headers: { Authorization: "Bearer checked-token" },
        _authDispatch: { epoch: config._fixedRequestCredentials.epoch, token: "checked-token" },
      });
      expect(proactive).not.toHaveBeenCalled();
    } finally {
      proactive.mockRestore();
    }
  });

  it.each(["unusable", "changed before lookup", "changed during lookup"])(
    "keeps a plain browser upload conflict when credentials are %s",
    async (change) => {
      vi.useFakeTimers();
      installTransferToken(AUTH_DISPATCH_MARGIN_MS + 5_000);
      const refresh = vi.spyOn(authSession, "requestRefresh");
      try {
        const upload = apiService.publishBrowserFile(new File([], "report.txt"), "destination", "report.txt");
        await Promise.resolve();
        const request = uploadRequests[0]!;
        if (change === "unusable") vi.setSystemTime(Date.now() + 5_001);
        else if (change === "changed before lookup") authSession.notifyNewLogin();
        else {
          mockAxiosInstance.get.mockImplementationOnce(async () => {
            authSession.notifyNewLogin();
            return { data: { name: "report.txt", type: FileType.FILE } };
          });
        }
        request.status = 409;
        request.responseText = "Destination already exists";
        request.onload?.();

        await expect(upload).resolves.toMatchObject({ status: "failed", error: { code: "conflict" } });
        expect(mockAxiosInstance.get).toHaveBeenCalledTimes(change === "changed during lookup" ? 1 : 0);
        expect(refresh).not.toHaveBeenCalled();
        expect(mockedAxios.get).not.toHaveBeenCalled();
      } finally {
        refresh.mockRestore();
      }
    }
  );

  it("reports an interrupted browser-file destination request as outcome unknown", async () => {
    const file = new File([], "report.txt");
    const controller = new AbortController();
    const result = apiService.publishBrowserFile(file, "destination", "report.txt", "ask", { signal: controller.signal });
    await vi.waitFor(() => expect(uploadRequests).toHaveLength(1));
    controller.abort();
    await expect(result).resolves.toMatchObject({
      status: "outcome_unknown",
      effects: { destination: "unknown" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requests a selected-root ZIP without putting authentication in the URL", async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Blob(["zip"]), { status: 200 }));
    const save = vi.spyOn(apiService, "saveDownloadBlob").mockImplementation(() => {});
    await apiService.downloadSelectionArchive("destination", ["folder", "file.txt"]);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/api/browse/destination/download-selection",
      expect.objectContaining({ method: "POST", body: '["folder","file.txt"]' })
    );
    expect(save).toHaveBeenCalledWith(expect.any(Blob), "Sambee-download.zip");
  });

  it("aborts preparation before handing a physical file to the browser", async () => {
    const controller = new AbortController();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ url: "/api/viewer/download-intents/scoped-token" }), { status: 200 }));

    const download = apiService.downloadFile("destination", "report.txt", "report.txt", controller.signal);
    controller.abort();
    await download;

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/api/viewer/download-intents",
      expect.objectContaining({ method: "POST", signal: controller.signal })
    );
    expect(click).not.toHaveBeenCalled();
  });

  it("hands a single file to the browser without fetching its bytes", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.href).toBe("http://localhost:3000/api/viewer/download-intents/scoped-token");
      expect(this.download).toBe("report.txt");
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ url: "/api/viewer/download-intents/scoped-token" }), { status: 200 }));

    await apiService.downloadFile("destination", "report.txt", "report.txt");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledOnce();
  });

  it("hands a ZIP member to the browser through a server download intent", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ url: "/api/viewer/download-intents/member-token" }), { status: 200 }));

    await apiService.downloadArchiveMember("destination", "files.zip", "inner/report.txt", "report.txt");

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/api/viewer/download-intents",
      expect.objectContaining({
        body: JSON.stringify({ connection_id: "destination", path: "files.zip", member_path: "inner/report.txt" }),
      })
    );
    expect(click).toHaveBeenCalledOnce();
  });

  it("issues a signed companion intent for a local ZIP member without fetching bytes", async () => {
    const sign = vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValueOnce({ "X-Companion-Secret": "signed" });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.href).toBe("http://localhost:21549/api/download-intents/local-token");
    });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ url: "/api/download-intents/local-token" }), { status: 200 }));

    await apiService.downloadArchiveMember("local-drive:test", "files.zip", "inner/report.txt", "report.txt");

    expect(sign).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:21549/api/download-intents",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ drive: "test", path: "files.zip", member_path: "inner/report.txt" }),
      })
    );
    expect(click).toHaveBeenCalledOnce();
  });

  it("authenticates local selection ZIPs with both Companion and backend sessions", async () => {
    vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValueOnce({
      "X-Companion-Secret": "signed",
      "X-Companion-Timestamp": "123",
    });
    vi.spyOn(authSession, "getAccessToken").mockReturnValueOnce("backend-token");
    fetchMock.mockResolvedValueOnce(new Response(new Blob(["zip"]), { status: 200 }));
    const save = vi.spyOn(apiService, "saveDownloadBlob").mockImplementation(() => {});

    await apiService.downloadSelectionArchive("local-drive:test", ["folder"]);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:21549/api/browse/test/download-selection",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer backend-token", "X-Companion-Secret": "signed" }),
      })
    );
    expect(save).toHaveBeenCalledWith(expect.any(Blob), "Sambee-download.zip");
  });

  it("authenticates local ZIP-member selection with both sessions", async () => {
    vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValueOnce({ "X-Companion-Secret": "signed" });
    vi.spyOn(authSession, "getAccessToken").mockReturnValueOnce("backend-token");
    fetchMock.mockResolvedValueOnce(new Response(new Blob(["zip"]), { status: 200 }));
    const save = vi.spyOn(apiService, "saveDownloadBlob").mockImplementation(() => {});

    await apiService.downloadZipSelectionArchive("local-drive:test", "source.zip", ["folder"]);

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:21549/api/browse/test/archive/download-selection",
      expect.objectContaining({
        method: "POST",
        body: '{"archive_path":"source.zip","paths":["folder"]}',
        headers: expect.objectContaining({ Authorization: "Bearer backend-token", "X-Companion-Secret": "signed" }),
      })
    );
    expect(save).toHaveBeenCalledWith(expect.any(Blob), "Sambee-download.zip");
  });

  it("does not begin a cross-provider relay when the source size is unknown", async () => {
    mockAxiosInstance.get.mockResolvedValue({
      data: { name: "source.txt", path: "source.txt", type: FileType.FILE, is_readable: true, is_hidden: false },
    } as AxiosResponse);

    await expect(apiService.transferAcrossBackends("copy", "source", "source.txt", "destination", "target.txt")).resolves.toMatchObject({
      status: "failed",
      effects: { source: "unchanged", destination: "unchanged" },
      error: { code: "unavailable", reason: "source_size_unknown" },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  interface MockTransferWs {
    url: string;
    readyState: number;
    sent: Array<string | Uint8Array>;
    receivedBytes: number;
    emit(payload: Record<string, unknown>): void;
    close(code?: number): void;
  }

  function installTransferToken(validForMs: number, token = "transfer-token"): AuthToken {
    const grant = createMockAuthToken({
      access_token: token,
      access_token_expires_at: new Date(Date.now() + validForMs).toISOString(),
    });
    authSession.setAuthenticated(grant, true);
    return grant;
  }

  function installTransferSocketMock(
    handlers: {
      blockOpen?: boolean;
      hangOpen?: boolean;
      openDelayMs?: number;
      maxBlockSize?: number;
      onStart?: (socket: MockTransferWs, msg: Record<string, unknown>) => void;
      onBinary?: (socket: MockTransferWs, bytes: Uint8Array, total: number) => void;
      onFinish?: (socket: MockTransferWs, msg: Record<string, unknown>, total: number) => void;
    } = {}
  ) {
    const sockets: MockTransferWs[] = [];
    class MockWs implements MockTransferWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWs.CONNECTING;
      binaryType = "blob";
      onopen: (() => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      sent: Array<string | Uint8Array> = [];
      receivedBytes = 0;
      constructor(public url: string) {
        sockets.push(this);
        if (handlers.hangOpen) {
          return;
        }
        const open = () => {
          if (handlers.blockOpen) {
            this.readyState = MockWs.CLOSED;
            this.onerror?.();
            this.onclose?.({ code: 1006 } as CloseEvent);
            return;
          }
          this.readyState = MockWs.OPEN;
          this.onopen?.();
        };
        if (handlers.openDelayMs !== undefined) setTimeout(open, handlers.openDelayMs);
        else queueMicrotask(open);
      }
      emit(payload: Record<string, unknown>) {
        queueMicrotask(() => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) })));
      }
      send(data: string | Uint8Array) {
        this.sent.push(data);
        if (typeof data === "string") {
          const msg = JSON.parse(data) as Record<string, unknown>;
          if (msg["type"] === "start") {
            if (handlers.onStart) handlers.onStart(this, msg);
            else this.emit({ type: "ready", max_block_size: handlers.maxBlockSize ?? 1048576 });
          } else if (msg["type"] === "finish") {
            if (handlers.onFinish) handlers.onFinish(this, msg, this.receivedBytes);
            else
              this.emit({
                type: "result",
                result: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
              });
          }
        } else {
          this.receivedBytes += data.byteLength;
          if (handlers.onBinary) handlers.onBinary(this, data, this.receivedBytes);
          else this.emit({ type: "ack", bytes_received: this.receivedBytes });
        }
      }
      close(code = 1000) {
        if (this.readyState === MockWs.CLOSED) return;
        this.readyState = MockWs.CLOSED;
        this.onclose?.({ code } as CloseEvent);
      }
    }
    vi.stubGlobal("WebSocket", MockWs);
    return sockets;
  }

  it("coalesces small chunks, splits large chunks, and reports progress only from acknowledged bytes", async () => {
    const sockets = installTransferSocketMock({ maxBlockSize: 4 });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.bin", path: "source.bin", type: FileType.FILE, size: 7, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-split", expires_in_seconds: 30, max_block_size: 4 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream({
              start: (controller) => {
                controller.enqueue(new Uint8Array([1, 2]));
                controller.enqueue(new Uint8Array([3, 4, 5, 6, 7]));
                controller.close();
              },
            })
          )
        );

      const progress: Array<[number, number | null]> = [];
      await expect(
        apiService.transferAcrossBackends("copy", "source", "source.bin", "destination", "target.bin", "ask", {
          onProgress: (bytesTransferred, totalBytes) => progress.push([bytesTransferred, totalBytes]),
        })
      ).resolves.toMatchObject({ status: "completed" });

      const binaryBlocks = sockets[0]!.sent.filter((item): item is Uint8Array => item instanceof Uint8Array);
      expect(binaryBlocks.map((b) => Array.from(b))).toEqual([
        [1, 2, 3, 4],
        [5, 6, 7],
      ]);
      expect(progress).toEqual([
        [4, 7],
        [7, 7],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logs startup and a later streaming failure with separate durations and no transfer identifiers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const debug = vi.spyOn(logger, "debug");
    const warn = vi.spyOn(logger, "warn");
    const sign = vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValue({ "X-Companion-Secret": "private-header" });
    const resolveAfter = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
    try {
      installTransferSocketMock({
        openDelayMs: 11,
        onStart: (socket) => {
          setTimeout(() => socket.emit({ type: "ready", max_block_size: 1 }), 13);
        },
        onBinary: (socket, _bytes, total) => {
          setTimeout(() => socket.emit({ type: "ack", bytes_received: 1 }), total === 1 ? 19 : 23);
        },
      });
      mockAxiosInstance.get.mockImplementationOnce(() =>
        resolveAfter(3, { data: { name: "private-source", path: "private-source", type: FileType.FILE, size: 2 } })
      );
      mockedAxios.get.mockImplementationOnce(() => resolveAfter(5, { data: { sign_in_mode: "none" } }));
      fetchMock
        .mockImplementationOnce(() => resolveAfter(7, new Response(JSON.stringify({ ticket: "private-ticket" }))))
        .mockImplementationOnce(() =>
          resolveAfter(
            17,
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([1, 2]));
                  controller.close();
                },
              })
            )
          )
        );

      const transfer = apiService.transferAcrossBackends("copy", "local-drive:c", "private-source", "smb-dest", "private-dest");
      await vi.advanceTimersByTimeAsync(100);
      await expect(transfer).resolves.toMatchObject({ status: "failed", error: { category: "protocol_error" } });
      const startupLogs = debug.mock.calls.filter(([message]) => message === "Cross-backend transfer startup timing");
      expect(startupLogs).toHaveLength(1);
      expect(startupLogs[0]?.[1]).toEqual({
        direction: "local-to-smb",
        phases: ["source_info", "auth_refresh", "ticket", "ws_connect", "await_ready", "source_download", "streaming"],
        elapsedMs: 75,
        milestone: "first_ack",
        firstBlockAckMs: 19,
        phaseDurationsMs: {
          source_info: 3,
          auth_refresh: 5,
          ticket: 7,
          ws_connect: 11,
          await_ready: 13,
          source_download: 17,
          streaming: 19,
        },
      });
      expect(warn).toHaveBeenCalledWith(
        "Cross-backend transfer failed",
        expect.objectContaining({ phase: "streaming", phaseDurationsMs: expect.objectContaining({ streaming: 42 }) }),
        "file-browser"
      );
    } finally {
      debug.mockRestore();
      warn.mockRestore();
      sign.mockRestore();
    }
  });

  it("reports Companion update required on older Companion 404 without buffering or deleting source", async () => {
    localStorage.setItem("companion_secret", "test-companion-secret");
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false },
    } as AxiosResponse);
    fetchMock.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    await expect(apiService.transferAcrossBackends("move", "source", "source.txt", "local-drive:c", "target.txt")).resolves.toEqual({
      status: "failed",
      replaced: false,
      effects: { source: "unchanged", destination: "unchanged" },
      error: { code: "unavailable", reason: "companion-update-required" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockAxiosInstance.delete).not.toHaveBeenCalled();
  });

  it("reports blocked WebSocket upgrades when ticket returns 200 and WebSocket closes with 1006", async () => {
    installTransferSocketMock({ blockOpen: true });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ticket: "t-blocked", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
      );

      await expect(apiService.transferAcrossBackends("move", "source", "source.txt", "destination", "target.txt")).resolves.toMatchObject({
        status: "failed",
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "transport", category: "websocket_upgrade_blocked" },
      });
      // Source download was never started and source was never deleted.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockAxiosInstance.delete).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports generic connection failure when ticket endpoint is unreachable", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false },
    } as AxiosResponse);
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(apiService.transferAcrossBackends("copy", "source", "source.txt", "destination", "target.txt")).resolves.toMatchObject({
      status: "failed",
      effects: { source: "unchanged", destination: "unchanged" },
      error: { code: "transport", category: "connection_failed" },
    });
  });

  it("cancels before finish without publishing or deleting the source, and cancels the source reader", async () => {
    const abortController = new AbortController();
    let readerCancelled = false;
    installTransferSocketMock({
      maxBlockSize: 2,
      onBinary: (socket) => {
        abortController.abort();
        socket.emit({ type: "ack", bytes_received: 2 });
      },
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 6, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-cancel", expires_in_seconds: 30, max_block_size: 2 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream({
              start: (controller) => {
                controller.enqueue(new Uint8Array([1, 2]));
              },
              cancel: () => {
                readerCancelled = true;
              },
            })
          )
        );

      await expect(
        apiService.transferAcrossBackends("move", "source", "source.txt", "destination", "target.txt", "ask", {
          signal: abortController.signal,
        })
      ).resolves.toMatchObject({ status: "cancelled", effects: { source: "unchanged", destination: "unchanged" } });
      expect(readerCancelled).toBe(true);
      expect(mockAxiosInstance.delete).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports connection loss after finish was sent as outcome_unknown without deleting source", async () => {
    installTransferSocketMock({
      onFinish: (socket) => {
        socket.close(1006);
      },
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-lost", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(new Response(new ReadableStream({ start: (controller) => controller.close() })));

      await expect(apiService.transferAcrossBackends("move", "source", "source.txt", "destination", "target.txt")).resolves.toMatchObject({
        status: "outcome_unknown",
        effects: { source: "unchanged", destination: "unknown" },
      });
      expect(mockAxiosInstance.delete).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("converts a relay target conflict at start into conflict-dialog metadata without downloading source", async () => {
    const source = { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 3, is_readable: true, is_hidden: false };
    const existing = { name: "target.txt", path: "target.txt", type: FileType.FILE, size: 4, is_readable: true, is_hidden: false };
    installTransferSocketMock({
      onStart: (socket) => {
        socket.emit({
          type: "result",
          http_status: 409,
          result: {
            status: "failed",
            replaced: false,
            effects: { source: "unchanged", destination: "unchanged" },
            error: { code: "conflict", detail: "Destination already exists" },
          },
        });
      },
    });
    try {
      mockAxiosInstance.get
        .mockResolvedValueOnce({ data: source } as AxiosResponse)
        .mockResolvedValueOnce({ data: existing } as AxiosResponse);
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ticket: "t-conflict", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
      );

      await expect(apiService.transferAcrossBackends("copy", "source", "source.txt", "destination", "target.txt")).rejects.toMatchObject({
        response: { status: 409, data: { detail: { existing_file: existing, incoming_file: source } } },
      });
      // Ticket was requested, but source download was never started because start returned conflict.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["copy", "move"] as const)(
    "routes a mixed-provider %s facade call over WebSocket and uses remove-verified-file for move",
    async (operation) => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      installTransferSocketMock();
      try {
        mockAxiosInstance.get.mockResolvedValueOnce({
          data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
        } as AxiosResponse);
        fetchMock
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ ticket: "t-facade", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
          )
          .mockResolvedValueOnce(
            new Response(new ReadableStream({ start: (controller) => controller.close() }), {
              headers: { "X-Sambee-Source-Fingerprint": "v1:unix:1:2:0:100" },
            })
          );
        if (operation === "move") {
          fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
        }

        await expect(
          apiService[operation === "copy" ? "copyItem" : "moveItem"](
            "local-drive:c",
            "source.txt",
            "target.txt",
            "00000000-0000-4000-8000-000000000008",
            "destination"
          )
        ).resolves.toMatchObject({
          status: "completed",
          effects: { source: operation === "move" ? "mutated" : "unchanged", destination: "mutated" },
        });

        expect(mockAxiosInstance.delete).not.toHaveBeenCalled();
        if (operation === "move") {
          expect(fetchMock).toHaveBeenNthCalledWith(
            3,
            expect.stringContaining("/browse/c/remove-verified-file"),
            expect.objectContaining({
              method: "POST",
              body: JSON.stringify({ path: "source.txt", fingerprint: "v1:unix:1:2:0:100" }),
            })
          );
        }
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );

  it.each([
    {
      label: "409 source_changed",
      status: 409,
      body: JSON.stringify({ detail: { code: "source_changed", message: "Changed" } }),
      expectedStatus: "completed_with_source_retained",
      expectedSource: "unchanged",
    },
    {
      label: "409 not_a_file",
      status: 409,
      body: JSON.stringify({ detail: { code: "not_a_file", message: "Directory" } }),
      expectedStatus: "completed_with_source_retained",
      expectedSource: "unchanged",
    },
    {
      label: "403 forbidden",
      status: 403,
      body: JSON.stringify({ detail: { code: "file_access_denied", message: "Denied" } }),
      expectedStatus: "completed_with_source_retained",
      expectedSource: "unchanged",
    },
    {
      label: "older Companion 404",
      status: 404,
      body: "Not Found",
      expectedStatus: "completed_with_source_retained",
      expectedSource: "unchanged",
    },
    {
      label: "409 mutation_uncertain",
      status: 409,
      body: JSON.stringify({ detail: { code: "mutation_uncertain", message: "Uncertain" } }),
      expectedStatus: "outcome_unknown",
      expectedSource: "unknown",
    },
    { label: "500 server error", status: 500, body: "Internal error", expectedStatus: "outcome_unknown", expectedSource: "unknown" },
  ])("classifies move remove-verified-file outcome: $label", async ({ status, body, expectedStatus, expectedSource }) => {
    localStorage.setItem("companion_secret", "test-companion-secret");
    installTransferSocketMock();
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-del", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:unix:1:2:0:100" },
          })
        )
        .mockResolvedValueOnce(new Response(body, { status }));

      await expect(
        apiService.transferAcrossBackends("move", "local-drive:c", "source.txt", "destination", "target.txt")
      ).resolves.toMatchObject({
        status: expectedStatus,
        effects: { source: expectedSource, destination: "mutated" },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retains source when move is cancelled after destination confirmation before delete runs", async () => {
    localStorage.setItem("companion_secret", "test-companion-secret");
    const abortController = new AbortController();
    installTransferSocketMock({
      onFinish: (socket) => {
        abortController.abort();
        socket.emit({
          type: "result",
          result: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
        });
      },
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-cancel-del", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:unix:1:2:0:100" },
          })
        );

      await expect(
        apiService.transferAcrossBackends("move", "local-drive:c", "source.txt", "destination", "target.txt", "ask", {
          signal: abortController.signal,
        })
      ).resolves.toMatchObject({
        status: "completed_with_source_retained",
        effects: { source: "unchanged", destination: "mutated" },
      });
      // remove-verified-file was NEVER called because abort happened before delete dispatch.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retains local source when move is cancelled while signing remove-verified-file headers", async () => {
    localStorage.setItem("companion_secret", "test-companion-secret");
    const abortController = new AbortController();
    installTransferSocketMock();
    const signSpy = vi.spyOn(companionSession, "getSigningHeaders").mockImplementation(async (_method, url) => {
      if (url.includes("/remove-verified-file")) {
        abortController.abort();
      }
      return { "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" };
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-sign-cancel", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:unix:1:2:0:100" },
          })
        );

      await expect(
        apiService.transferAcrossBackends("move", "local-drive:c", "source.txt", "destination", "target.txt", "ask", {
          signal: abortController.signal,
        })
      ).resolves.toMatchObject({
        status: "completed_with_source_retained",
        effects: { source: "unchanged", destination: "mutated" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      signSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("uses ready SMB credentials for verified deletion and retains the source if cancelled during required renewal", async () => {
    vi.useFakeTimers();
    localStorage.setItem("companion_secret", "test-companion-secret");
    installTransferSocketMock();
    installTransferToken(AUTH_DISPATCH_MARGIN_MS + 5_000);
    const refreshSpy = vi.spyOn(authSession, "requestRefresh");
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-smb-move", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:smb:7:0:100" },
          })
        )
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await expect(
        apiService.transferAcrossBackends("move", "smb-source", "source.txt", "local-drive:c", "target.txt")
      ).resolves.toMatchObject({
        status: "completed",
        effects: { source: "mutated", destination: "mutated" },
      });
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringContaining("/remove-verified-file"),
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer transfer-token" }) })
      );

      const abortController = new AbortController();
      installTransferSocketMock({
        onFinish: (socket) => {
          vi.setSystemTime(Date.now() + 5_001);
          socket.emit({ type: "result", result: { status: "completed", replaced: false } });
        },
      });
      refreshSpy.mockImplementation(async () => {
        abortController.abort();
        return createMockAuthToken();
      });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-smb-move-2", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:smb:7:0:100" },
          })
        );

      await expect(
        apiService.transferAcrossBackends("move", "smb-source", "source.txt", "local-drive:c", "target.txt", "ask", {
          signal: abortController.signal,
        })
      ).resolves.toMatchObject({
        status: "completed_with_source_retained",
        effects: { source: "unchanged", destination: "mutated" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(5); // 3 from run 1 + 2 from run 2 (no 3rd delete call)
    } finally {
      refreshSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reports the destination terminal result instead of source_read_failed when destination aborts a pending read", async () => {
    let activeSocket: MockTransferWs | null = null;
    installTransferSocketMock({
      onStart: (socket) => {
        activeSocket = socket;
        socket.emit({ type: "ready", max_block_size: 1048576 });
      },
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.bin", path: "source.bin", type: FileType.FILE, size: 10, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-early-fail", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          const stream = new ReadableStream<Uint8Array>({
            pull: (controller) => {
              init?.signal?.addEventListener("abort", () => {
                controller.error(new DOMException("Aborted", "AbortError"));
              });
              // Simulate destination failing with destination_busy while source read is pending.
              activeSocket?.emit({
                type: "result",
                http_status: 503,
                retryable: true,
                category: "destination_busy",
                result: {
                  status: "failed",
                  replaced: false,
                  effects: { source: "unchanged", destination: "unchanged" },
                  error: { code: "transport", detail: "SMB connection retired" },
                },
              });
            },
          });
          return new Response(stream);
        });

      await expect(apiService.transferAcrossBackends("copy", "source", "source.bin", "destination", "target.bin")).resolves.toMatchObject({
        status: "failed",
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "transport", category: "destination_busy", retryable: true },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports the destination error instead of source_read_failed when destination closes while awaiting download headers", async () => {
    let activeSocket: MockTransferWs | null = null;
    installTransferSocketMock({
      onStart: (socket) => {
        activeSocket = socket;
        socket.emit({ type: "ready", max_block_size: 1048576 });
      },
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.bin", path: "source.bin", type: FileType.FILE, size: 10, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-hdr-fail", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockImplementationOnce(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
              activeSocket?.close(1006);
            })
        );

      await expect(apiService.transferAcrossBackends("copy", "source", "source.bin", "destination", "target.bin")).resolves.toMatchObject({
        status: "failed",
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "transport", category: "connection_failed" },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { label: "200 login HTML", response: () => new Response("<html>Login</html>", { status: 200 }) },
    { label: "302 redirect", response: () => new Response(null, { status: 302, headers: { Location: "/login" } }) },
    { label: "opaqueredirect", response: () => ({ status: 0, ok: false, type: "opaqueredirect", text: async () => "" }) as Response },
  ])("does not treat $label from remove-verified-file as deleted and sends redirect: manual", async ({ response }) => {
    localStorage.setItem("companion_secret", "test-companion-secret");
    installTransferSocketMock();
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-redir", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:smb:9:0:100" },
          })
        )
        .mockResolvedValueOnce(response());

      await expect(
        apiService.transferAcrossBackends("move", "smb-source", "source.txt", "local-drive:c", "target.txt")
      ).resolves.toMatchObject({
        status: "outcome_unknown",
        effects: { source: "unknown", destination: "mutated" },
        uncertainPhase: "source_delete",
      });

      expect(fetchMock).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining("/browse/smb-source/remove-verified-file"),
        expect.objectContaining({ method: "POST", redirect: "manual" })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects directory sources at the regular-file relay boundary", async () => {
    mockAxiosInstance.get.mockResolvedValue({
      data: { name: "source", path: "source", type: FileType.DIRECTORY, is_readable: true, is_hidden: false },
    } as AxiosResponse);

    await expect(apiService.transferAcrossBackends("copy", "source", "source", "destination", "output/source")).resolves.toEqual({
      status: "failed",
      replaced: false,
      effects: { source: "unchanged", destination: "unchanged" },
      error: { code: "unavailable", reason: "unsupported" },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockAxiosInstance.post).not.toHaveBeenCalled();
  });

  it("bounds source metadata and cancels conflict lookups with fixed SMB credentials", async () => {
    vi.useFakeTimers();
    authSession.setAuthenticated(
      createMockAuthToken({
        access_token: "usable-token",
        token_type: "bearer",
        access_token_expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      }),
      true
    );

    // Source metadata still permits the bounded 401 safe-read retry.
    mockAxiosInstance.get.mockImplementationOnce(
      (_url: string, config?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          expect(config).toMatchObject({ _fixedRequestCredentials: { token: "usable-token" } });
          expect(config).not.toHaveProperty("_skipAuthRecovery");
          config?.signal?.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError")), { once: true });
        })
    );
    const timeoutPromise = apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt");
    await vi.advanceTimersByTimeAsync(TRANSFER_METADATA_TIMEOUT_MS);
    await expect(timeoutPromise).resolves.toMatchObject({
      status: "failed",
      error: { code: "transport", category: "source_read_failed", retryable: true },
    });

    // 2. Canceling during 409 conflict getFileInfo in handleServerTerminalMessage returns cancelled.
    const abortController = new AbortController();
    installTransferSocketMock({
      onStart: (socket) => {
        socket.emit({
          type: "result",
          http_status: 409,
          result: {
            status: "failed",
            replaced: false,
            effects: { source: "unchanged", destination: "unchanged" },
            error: { code: "conflict", detail: "Exists" },
          },
        });
      },
    });
    mockAxiosInstance.get
      .mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 1, is_readable: true, is_hidden: false },
      } as AxiosResponse)
      .mockImplementationOnce(
        (_url: string, config?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            expect(config).toMatchObject({ _fixedRequestCredentials: { token: "usable-token" }, _skipAuthRecovery: true });
            config?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
            abortController.abort();
          })
      );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: "t-conflict-cancel", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
    );
    await expect(
      apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "destination", "target.txt", "ask", {
        signal: abortController.signal,
      })
    ).resolves.toMatchObject({ status: "cancelled" });

    // 3. resolveTransferResponse (via publishBrowserFile) bounds and cancels its 409 conflict getFileInfo lookup.
    const uploadAbort = new AbortController();
    mockAxiosInstance.get.mockImplementationOnce(
      (_url: string, config?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          expect(config).toMatchObject({ _fixedRequestCredentials: { token: "usable-token" }, _skipAuthRecovery: true });
          config?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          uploadAbort.abort();
        })
    );
    const uploadPromise = apiService.publishBrowserFile(new File(["abc"], "upload.txt"), "destination", "upload.txt", "ask", {
      signal: uploadAbort.signal,
    });
    await Promise.resolve();
    const xhr = uploadRequests[uploadRequests.length - 1]!;
    xhr.status = 409;
    xhr.statusText = "Conflict";
    xhr.responseText = JSON.stringify({ detail: "Conflict" });
    xhr.onload?.();
    await expect(uploadPromise).resolves.toMatchObject({ status: "cancelled" });
  });

  it.each(["unusable", "changed during lookup"])("keeps a plain WebSocket conflict when credentials are %s", async (change) => {
    vi.useFakeTimers();
    installTransferToken(AUTH_DISPATCH_MARGIN_MS + 5_000);
    const refresh = vi.spyOn(authSession, "requestRefresh");
    try {
      installTransferSocketMock({
        onStart: (socket) => {
          if (change === "unusable") vi.setSystemTime(Date.now() + 5_001);
          socket.emit({
            type: "result",
            http_status: 409,
            result: {
              status: "failed",
              replaced: false,
              effects: { source: "unchanged", destination: "unchanged" },
              error: { code: "conflict", detail: "Destination already exists" },
            },
          });
        },
      });
      mockAxiosInstance.get.mockResolvedValueOnce({ data: { name: "source.txt", type: FileType.FILE, size: 5 } });
      if (change === "changed during lookup") {
        mockAxiosInstance.get.mockImplementationOnce(async () => {
          authSession.notifyNewLogin();
          return { data: { name: "target.txt", type: FileType.FILE } };
        });
      }
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ticket: "t-conflict" })));
      await expect(
        apiService.transferAcrossBackends("copy", "local-drive:c", "source.txt", "smb-dest", "target.txt")
      ).resolves.toMatchObject({
        status: "failed",
        error: { code: "conflict" },
      });
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(change === "unusable" ? 1 : 2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(refresh).not.toHaveBeenCalled();
      expect(mockedAxios.get).not.toHaveBeenCalled();
    } finally {
      refresh.mockRestore();
    }
  });

  it("bounds ticket fetch and response body parsing without misclassifying timeout or cancel", async () => {
    vi.useFakeTimers();
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    try {
      const fileInfo = {
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse;

      // 1. Ticket fetch timeout returns retryable connection_failed.
      mockAxiosInstance.get.mockResolvedValueOnce(fileInfo);
      fetchMock.mockImplementationOnce(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          })
      );
      const fetchTimeout = apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt");
      await vi.advanceTimersByTimeAsync(TRANSFER_TICKET_TIMEOUT_MS);
      await expect(fetchTimeout).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "connection_failed", retryable: true },
      });

      // 2. Timed-out 404 body read returns connection_failed, NOT companion-update-required.
      mockAxiosInstance.get.mockResolvedValueOnce(fileInfo);
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: "Not Found",
        text: () => new Promise<string>(() => {}),
      } as Response);
      const errorBodyTimeout = apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt");
      await vi.advanceTimersByTimeAsync(TRANSFER_TICKET_TIMEOUT_MS);
      await expect(errorBodyTimeout).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "connection_failed", retryable: true },
      });

      // 3. Timed-out ticket JSON body read returns connection_failed, NOT protocol_error.
      mockAxiosInstance.get.mockResolvedValueOnce(fileInfo);
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      } as Response);
      const jsonTimeout = apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt");
      await vi.advanceTimersByTimeAsync(TRANSFER_TICKET_TIMEOUT_MS);
      await expect(jsonTimeout).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "connection_failed", retryable: true },
      });

      // 4. Genuine invalid ticket JSON still returns protocol_error.
      mockAxiosInstance.get.mockResolvedValueOnce(fileInfo);
      fetchMock.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
      await expect(
        apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt")
      ).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "protocol_error", retryable: false },
      });
    } finally {
      signSpy.mockRestore();
    }
  });

  it("times out a stalled WebSocket handshake, closes the socket, and logs ws_connect phase", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(logger, "warn");
    const sockets = installTransferSocketMock({ hangOpen: true });
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
    } as AxiosResponse);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: "t-ws-hang", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
    );

    const pending = apiService.transferAcrossBackends("copy", "local-drive:c", "source.txt", "destination", "target.txt");
    await vi.advanceTimersByTimeAsync(TRANSFER_WS_CONNECT_TIMEOUT_MS);

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      error: { code: "transport", category: "connection_failed", retryable: true },
    });
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.readyState).toBe(3);
    expect(warnSpy).toHaveBeenCalledWith(
      "Cross-backend transfer failed",
      expect.objectContaining({
        direction: "local-to-smb",
        phase: TRANSFER_PHASES.WS_CONNECT,
        category: "connection_failed",
        timedOut: true,
      }),
      "file-browser"
    );
    warnSpy.mockRestore();
  });

  it("times out start-to-ready wait at TRANSFER_START_READY_TIMEOUT_MS instead of 180s", async () => {
    vi.useFakeTimers();
    installTransferSocketMock({ onStart: () => {} });
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
    } as AxiosResponse);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: "t-ready-hang", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
    );

    const pending = apiService.transferAcrossBackends("copy", "local-drive:c", "source.txt", "destination", "target.txt");
    await vi.advanceTimersByTimeAsync(TRANSFER_START_READY_TIMEOUT_MS);

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      error: { code: "transport", category: "destination_write_failed", retryable: true },
    });
  });

  it("does not dispatch viewer download when the destination socket closes during post-ready auth", async () => {
    vi.useFakeTimers();
    installTransferToken(AUTH_DISPATCH_MARGIN_MS + 5_000);
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    let activeSocket: MockTransferWs | null = null;
    installTransferSocketMock({
      onStart: (socket) => {
        activeSocket = socket;
        vi.setSystemTime(Date.now() + 5_001);
        socket.emit({ type: "ready", max_block_size: 1048576 });
      },
    });
    const refreshSpy = vi.spyOn(authSession, "requestRefresh").mockImplementation(
      (options) =>
        new Promise<AuthToken>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
          activeSocket?.close(1006);
        })
    );
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 5, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ ticket: "t-close-auth", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
      );

      await expect(
        apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt")
      ).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "connection_failed" },
      });
      // Only ticket fetch ran; viewer/{source}/download was never dispatched.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledOnce();
    } finally {
      refreshSpy.mockRestore();
      signSpy.mockRestore();
    }
  });

  it("uses renewed SMB download credentials after ready and returns auth failure without replaying a raw 401", async () => {
    vi.useFakeTimers();
    installTransferToken(AUTH_DISPATCH_MARGIN_MS + 5_000, "metadata-token");
    const sign = vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValue({ "X-Companion-Secret": "hmac" });
    const refresh = vi.spyOn(authSession, "requestRefresh").mockImplementation(async () => installTransferToken(60_000, "download-token"));
    try {
      installTransferSocketMock({
        onStart: (socket) => {
          vi.setSystemTime(Date.now() + 5_001);
          socket.emit({ type: "ready", max_block_size: 1048576 });
        },
      });
      mockAxiosInstance.get.mockResolvedValueOnce({ data: { name: "source.txt", type: FileType.FILE, size: 5 } });
      fetchMock
        .mockResolvedValueOnce(new Response(JSON.stringify({ ticket: "t-raw-401" })))
        .mockResolvedValueOnce(new Response(null, { status: 401 }));

      await expect(
        apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "local-drive:c", "target.txt")
      ).resolves.toMatchObject({
        status: "failed",
        error: { category: "auth_failed", retryable: false },
      });
      expect(mockAxiosInstance.get).toHaveBeenCalledWith(
        "/browse/smb-source/info",
        expect.objectContaining({ _fixedRequestCredentials: expect.objectContaining({ token: "metadata-token" }) })
      );
      expect(fetchMock).toHaveBeenLastCalledWith(
        expect.stringContaining("/viewer/smb-source/download"),
        expect.objectContaining({ headers: { Authorization: "Bearer download-token" } })
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      refresh.mockRestore();
      sign.mockRestore();
    }
  });

  it("bounds download headers at 70s and keeps the parent abort link active after headers arrive", async () => {
    vi.useFakeTimers();
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    try {
      // 1. Stalled response headers fail at TRANSFER_SOURCE_HEADERS_TIMEOUT_MS.
      installTransferSocketMock();
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.bin", path: "source.bin", type: FileType.FILE, size: 10, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-hdr-timeout", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockImplementationOnce(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Timed out", "AbortError")), { once: true });
            })
        );
      const headersTimeout = apiService.transferAcrossBackends("copy", "smb-source", "source.bin", "local-drive:c", "target.bin");
      await vi.advanceTimersByTimeAsync(TRANSFER_SOURCE_HEADERS_TIMEOUT_MS);
      await expect(headersTimeout).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "source_read_failed", retryable: true },
      });

      // 2. Once headers arrive, clearTimer() does not disconnect parent abort: stream survives past 70s and aborts on user cancel.
      installTransferSocketMock();
      const abortController = new AbortController();
      let streamSignal: AbortSignal | undefined;
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.bin", path: "source.bin", type: FileType.FILE, size: 10, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-hdr-cancel", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockImplementationOnce(async (_url: string, init?: RequestInit) => {
          streamSignal = init?.signal ?? undefined;
          return new Response(new ReadableStream<Uint8Array>({ start: () => {} }));
        });
      const streamCancel = apiService.transferAcrossBackends("copy", "smb-source", "source.bin", "local-drive:c", "target.bin", "ask", {
        signal: abortController.signal,
      });
      await vi.advanceTimersByTimeAsync(TRANSFER_SOURCE_HEADERS_TIMEOUT_MS + 5_000);
      expect(streamSignal?.aborted).toBe(false);
      abortController.abort();
      await expect(streamCancel).resolves.toMatchObject({ status: "cancelled" });
      expect(streamSignal?.aborted).toBe(true);
    } finally {
      signSpy.mockRestore();
    }
  });

  it("enforces block-production deadline with SMB-only ack adjustment and full 120s budget for Companion", async () => {
    vi.useFakeTimers();
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    try {
      // 1. Small trickling chunks do not reset the 120s block-production deadline.
      installTransferSocketMock({ maxBlockSize: 4 });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "trickle.bin", path: "trickle.bin", type: FileType.FILE, size: 4, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      let trickleController!: ReadableStreamDefaultController<Uint8Array>;
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-trickle", expires_in_seconds: 30, max_block_size: 4 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                trickleController = controller;
              },
            })
          )
        );
      const tricklePromise = apiService.transferAcrossBackends("copy", "local-drive:c", "trickle.bin", "destination", "trickle.bin");
      await vi.advanceTimersByTimeAsync(50_000);
      trickleController.enqueue(new Uint8Array([1]));
      await vi.advanceTimersByTimeAsync(50_000);
      trickleController.enqueue(new Uint8Array([2]));
      await vi.advanceTimersByTimeAsync(TRANSFER_SOURCE_BLOCK_DEADLINE_MS - 100_000);
      await expect(tricklePromise).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "source_read_failed", retryable: true },
      });

      // 2. SMB destination: 110s ack leaves 70s on server -> next block times out at 55s (15s margin).
      installTransferSocketMock({
        maxBlockSize: 4,
        onBinary: (socket, _bytes, total) => {
          window.setTimeout(() => socket.emit({ type: "ack", bytes_received: total }), 110_000);
        },
      });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "smb-slow.bin", path: "smb-slow.bin", type: FileType.FILE, size: 8, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-smb-ack", expires_in_seconds: 30, max_block_size: 4 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              },
            })
          )
        );
      const smbSlowPromise = apiService.transferAcrossBackends("copy", "local-drive:c", "smb-slow.bin", "destination", "smb-slow.bin");
      let smbSettled = false;
      void smbSlowPromise.then(() => {
        smbSettled = true;
      });
      await vi.advanceTimersByTimeAsync(110_000);
      await vi.advanceTimersByTimeAsync(54_000);
      expect(smbSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(smbSlowPromise).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "source_read_failed", retryable: true },
      });

      // 3. Companion destination: 150s ack still retains the full 120s budget for the next block.
      installTransferSocketMock({
        maxBlockSize: 4,
        onBinary: (socket, _bytes, total) => {
          window.setTimeout(() => socket.emit({ type: "ack", bytes_received: total }), 150_000);
        },
      });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "local-slow.bin", path: "local-slow.bin", type: FileType.FILE, size: 8, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      let companionStreamController!: ReadableStreamDefaultController<Uint8Array>;
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-local-ack", expires_in_seconds: 30, max_block_size: 4 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                companionStreamController = controller;
                controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              },
            })
          )
        );
      const companionSlowPromise = apiService.transferAcrossBackends(
        "copy",
        "smb-source",
        "local-slow.bin",
        "local-drive:c",
        "local-slow.bin"
      );
      let companionSettled = false;
      void companionSlowPromise.then(() => {
        companionSettled = true;
      });
      await vi.advanceTimersByTimeAsync(150_000);
      await vi.advanceTimersByTimeAsync(119_000);
      expect(companionSettled).toBe(false);
      companionStreamController.enqueue(new Uint8Array([5, 6, 7, 8]));
      companionStreamController.close();
      await vi.advanceTimersByTimeAsync(150_000);
      await expect(companionSlowPromise).resolves.toMatchObject({ status: "completed" });
    } finally {
      signSpy.mockRestore();
    }
  });

  it("disarms the source block deadline before finish so publication keeps the full 180s window", async () => {
    vi.useFakeTimers();
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    try {
      // 1. Exact block-size transfer whose finish result arrives at 150s (>120s source deadline) completes cleanly.
      installTransferSocketMock({
        maxBlockSize: 4,
        onFinish: (socket) => {
          window.setTimeout(() => {
            socket.emit({
              type: "result",
              result: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
            });
          }, 150_000);
        },
      });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "exact.bin", path: "exact.bin", type: FileType.FILE, size: 4, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-finish-ok", expires_in_seconds: 30, max_block_size: 4 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(new Uint8Array([1, 2, 3, 4]));
                controller.close();
              },
            })
          )
        );
      const finishOk = apiService.transferAcrossBackends("copy", "local-drive:c", "exact.bin", "destination", "exact.bin");
      await vi.advanceTimersByTimeAsync(150_000);
      await expect(finishOk).resolves.toMatchObject({ status: "completed" });

      // 2. 0-byte transfer with no finish result within 180s returns outcome_unknown (publication), never source_read_failed.
      installTransferSocketMock({ onFinish: () => {} });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "empty.bin", path: "empty.bin", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-finish-unknown", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(new Response(new ReadableStream({ start: (controller) => controller.close() })));
      const finishUnknown = apiService.transferAcrossBackends("copy", "local-drive:c", "empty.bin", "destination", "empty.bin");
      await vi.advanceTimersByTimeAsync(INACTIVITY_TIMEOUT_MS);
      await expect(finishUnknown).resolves.toMatchObject({
        status: "outcome_unknown",
        uncertainPhase: "publication",
        effects: { source: "unchanged", destination: "unknown" },
      });
    } finally {
      signSpy.mockRestore();
    }
  });

  it("starts local metadata and download without waiting for proactive renewal", async () => {
    vi.useFakeTimers();
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    installTransferToken(AUTH_DISPATCH_MARGIN_MS + 5_000, "usable-token");
    const refreshSpy = vi.spyOn(authSession, "requestRefresh").mockReturnValue(new Promise<AuthToken>(() => {}));
    const proactive = vi.spyOn(authSession, "refreshIfNeeded").mockImplementation(async () => {
      await authSession.requestRefresh();
    });
    try {
      void authSession.refreshIfNeeded();
      installTransferSocketMock({
        onStart: (socket) => {
          vi.setSystemTime(Date.now() + AUTH_DISPATCH_MARGIN_MS + 5_001);
          socket.emit({ type: "ready", max_block_size: 1048576 });
        },
      });
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "ok.txt", path: "ok.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-usable", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(new Response(new ReadableStream({ start: (controller) => controller.close() })));
      await expect(apiService.transferAcrossBackends("copy", "local-drive:c", "ok.txt", "destination", "ok.txt")).resolves.toMatchObject({
        status: "completed",
      });
      expect(proactive).toHaveBeenCalledOnce();
      expect(refreshSpy).toHaveBeenCalledOnce();
      expect(mockAxiosInstance.get.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[0]!);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("/ticket"),
        expect.objectContaining({ headers: { Authorization: "Bearer usable-token" } })
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("/viewer/c/download"),
        expect.objectContaining({ headers: expect.objectContaining({ "X-Companion-Secret": "hmac" }) })
      );
    } finally {
      proactive.mockRestore();
      refreshSpy.mockRestore();
      signSpy.mockRestore();
    }
  });

  it("fails safely when required SMB ticket credentials cannot be obtained", async () => {
    vi.useFakeTimers();
    installTransferToken(AUTH_DISPATCH_MARGIN_MS);
    mockAxiosInstance.get.mockResolvedValue({
      data: { name: "ok.txt", path: "ok.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
    } as AxiosResponse);
    const refreshSpy = vi.spyOn(authSession, "requestRefresh").mockReturnValue(new Promise<AuthToken>(() => {}));
    try {
      const timedOut = apiService.transferAcrossBackends("copy", "local-drive:c", "ok.txt", "destination", "ok.txt");
      await vi.advanceTimersByTimeAsync(OIDC_REFRESH_REQUEST_TIMEOUT_MS);
      await expect(timedOut).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "auth_failed", retryable: true },
      });

      refreshSpy.mockRejectedValueOnce(new AuthSessionError("transient", "Auth service unavailable."));
      await expect(apiService.transferAcrossBackends("copy", "local-drive:c", "ok.txt", "destination", "ok.txt")).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "auth_failed", retryable: true },
      });

      refreshSpy.mockRejectedValueOnce(new AuthSessionError("refresh-uncertain", "Uncertain."));
      await expect(apiService.transferAcrossBackends("copy", "local-drive:c", "ok.txt", "destination", "ok.txt")).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "auth_failed", retryable: false },
      });

      // Renewal must install usable credentials, not just return a successful value.
      refreshSpy.mockResolvedValueOnce(createMockAuthToken());
      await expect(apiService.transferAcrossBackends("copy", "local-drive:c", "ok.txt", "destination", "ok.txt")).resolves.toMatchObject({
        status: "failed",
        error: { code: "transport", category: "auth_failed", retryable: false },
      });
      expect(mockAxiosInstance.get).toHaveBeenCalledTimes(4);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      refreshSpy.mockRestore();
    }
  });

  it("reports a retryable failure if the server auth policy cannot be checked", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({ data: { name: "source.txt", type: FileType.FILE, size: 0 } });
    mockedAxios.get.mockRejectedValueOnce(new Error("Auth policy lookup failed"));
    await expect(apiService.transferAcrossBackends("copy", "local-drive:c", "source.txt", "smb-dest", "target.txt")).resolves.toMatchObject(
      {
        status: "failed",
        error: { code: "transport", category: "auth_failed", retryable: true },
      }
    );
    expect(mockAxiosInstance.get).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not send finish if the session changed after the last block was acknowledged", async () => {
    const sockets = installTransferSocketMock();
    mockAxiosInstance.get.mockResolvedValueOnce({ data: { name: "source.txt", type: FileType.FILE, size: 1 } });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ ticket: "t-stale-finish" })))
      .mockResolvedValueOnce(new Response(new Uint8Array([1])));
    await expect(
      apiService.transferAcrossBackends("copy", "smb-source", "source.txt", "smb-dest", "target.txt", "ask", {
        onProgress: () => authSession.notifyNewLogin(),
      })
    ).resolves.toMatchObject({ status: "failed", error: { category: "auth_failed" } });
    expect(sockets[0]?.sent.filter((item): item is string => typeof item === "string").map((item) => JSON.parse(item).type)).toEqual([
      "start",
      "cancel",
    ]);
  });

  it("retains the source when the session changes after publication", async () => {
    const signSpy = vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValue({ "X-Companion-Secret": "hmac" });
    installTransferSocketMock({
      onFinish: (socket) => {
        authSession.clear();
        socket.emit({
          type: "result",
          result: { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } },
        });
      },
    });
    try {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ticket: "t-session-change" }), { status: 200 })).mockResolvedValueOnce(
        new Response(new ReadableStream({ start: (controller) => controller.close() }), {
          headers: { "X-Sambee-Source-Fingerprint": "v1:smb:7:0:100" },
        })
      );
      await expect(
        apiService.transferAcrossBackends("move", "smb-source", "source.txt", "local-drive:c", "target.txt")
      ).resolves.toMatchObject({
        status: "completed_with_source_retained",
        effects: { source: "unchanged", destination: "mutated" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      signSpy.mockRestore();
    }
  });

  it("bounds verified deletion error body parsing after dispatch and ignores late cancellation", async () => {
    vi.useFakeTimers();
    const signSpy = vi
      .spyOn(companionSession, "getSigningHeaders")
      .mockResolvedValue({ "X-Companion-Secret": "hmac", "X-Companion-Timestamp": "1700000000" });
    installTransferSocketMock();
    try {
      const userAbort = new AbortController();
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { name: "source.txt", path: "source.txt", type: FileType.FILE, size: 0, is_readable: true, is_hidden: false },
      } as AxiosResponse);
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ticket: "t-del-body-timeout", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
        )
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ start: (controller) => controller.close() }), {
            headers: { "X-Sambee-Source-Fingerprint": "v1:unix:1:2:0:100" },
          })
        )
        .mockImplementationOnce(async () => {
          userAbort.abort();
          return {
            ok: false,
            status: 404,
            statusText: "Not Found",
            type: "basic",
            text: () => new Promise<string>(() => {}),
          } as Response;
        });
      const deleteTimeout = apiService.transferAcrossBackends("move", "local-drive:c", "source.txt", "destination", "target.txt", "ask", {
        signal: userAbort.signal,
      });
      await vi.advanceTimersByTimeAsync(TRANSFER_VERIFIED_DELETE_TIMEOUT_MS);
      await expect(deleteTimeout).resolves.toMatchObject({
        status: "outcome_unknown",
        uncertainPhase: "source_delete",
        effects: { source: "unknown", destination: "mutated" },
      });
    } finally {
      signSpy.mockRestore();
    }
  });

  it("logs a privacy-safe warning with phase and elapsed time when user cancels a stalled transfer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const warnSpy = vi.spyOn(logger, "warn");
    const abortController = new AbortController();
    installTransferSocketMock({ onStart: () => {} });
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: {
        name: "secret-file.txt",
        path: "private/secret-file.txt",
        type: FileType.FILE,
        size: 10,
        is_readable: true,
        is_hidden: false,
      },
    } as AxiosResponse);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: "t-cancel-log", expires_in_seconds: 30, max_block_size: 1048576 }), { status: 200 })
    );

    const pending = apiService.transferAcrossBackends(
      "copy",
      "local-drive:c",
      "private/secret-file.txt",
      "destination",
      "private/target.txt",
      "ask",
      { signal: abortController.signal }
    );
    await vi.advanceTimersByTimeAsync(TRANSFER_CANCEL_LOG_THRESHOLD_MS + 500);
    abortController.abort();

    await expect(pending).resolves.toMatchObject({ status: "cancelled" });
    expect(warnSpy).toHaveBeenCalledWith(
      "Cross-backend transfer cancelled",
      expect.objectContaining({
        direction: "local-to-smb",
        phase: TRANSFER_PHASES.AWAIT_READY,
        bytesSent: 0,
        phaseDurationsMs: expect.objectContaining({ await_ready: TRANSFER_CANCEL_LOG_THRESHOLD_MS + 500 }),
      }),
      "file-browser"
    );
    const loggedMeta = warnSpy.mock.calls.find(([msg]) => msg === "Cross-backend transfer cancelled")?.[1];
    expect(JSON.stringify(loggedMeta)).not.toContain("secret-file.txt");
    expect(JSON.stringify(loggedMeta)).not.toContain("private");
    warnSpy.mockRestore();
  });

  it("phase_10_stabilization_no_response_returns_unknown_without_retry", async () => {
    mockAxiosInstance.post.mockRejectedValue({ isAxiosError: true, message: "Network Error" });

    await expect(
      apiService.copyItem("connection", "source.txt", "destination.txt", "00000000-0000-4000-8000-000000000001")
    ).resolves.toEqual({
      status: "outcome_unknown",
      replaced: false,
      effects: { source: "unknown", destination: "unknown" },
    });
    expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: "outcome_unknown", replaced: true, effects: { source: "unknown", destination: "mutated" } },
    { status: "outcome_unknown", replaced: true, effects: { source: "mutated", destination: "mutated" } },
    {
      status: "failed",
      replaced: true,
      effects: { source: "unchanged", destination: "mutated" },
      error: { code: "source_changed", detail: "Source changed after publication" },
    },
  ] as const)("preserves factual transfer response without retry: %j", async (result) => {
    mockAxiosInstance.post.mockResolvedValueOnce({ data: result } as AxiosResponse);
    await expect(
      apiService.moveItem("source", "report.txt", "incoming/report.txt", "00000000-0000-4000-8000-000000000009", "destination", "replace")
    ).resolves.toEqual(result);
    expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1);
  });

  it("phase_10_stabilization_normalizes_unavailable_response", async () => {
    mockAxiosInstance.post.mockResolvedValue({
      data: {
        status: "failed",
        replaced: false,
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "unavailable", detail: "Transfers are unavailable in this release" },
      },
    } as AxiosResponse);

    await expect(
      apiService.copyItem("connection", "source.txt", "destination.txt", "00000000-0000-4000-8000-000000000002")
    ).resolves.toEqual({
      status: "failed",
      replaced: false,
      effects: { source: "unchanged", destination: "unchanged" },
      error: { code: "unavailable", reason: "unsupported" },
    });
  });

  describe("Authentication", () => {
    it("login() returns credentials without installing them", async () => {
      const mockAuthToken: AuthToken = {
        access_token: "test-token",
        token_type: "bearer",
        username: "testuser",
        role: "editor",
      };

      mockAxiosInstance.post.mockResolvedValueOnce({
        data: mockAuthToken,
      } as AxiosResponse);

      const result = await apiService.login("testuser", "password123");

      expect(result).toEqual(mockAuthToken);
      expect(authSession.getAccessToken()).toBeNull();
      expect(mockAxiosInstance.post).toHaveBeenCalledWith("/auth/token", expect.any(FormData));
    });

    it("login() throws on invalid credentials", async () => {
      mockAxiosInstance.post.mockRejectedValueOnce({
        response: { status: 401, data: { detail: "Invalid credentials" } },
      });

      await expect(apiService.login("wrong", "wrong")).rejects.toMatchObject({
        response: { status: 401 },
      });

      expect(localStorage.getItem("access_token")).toBeNull();
    });

    it("getCurrentUser() returns user data", async () => {
      const mockUser: User = {
        username: "testuser",
        role: "editor",
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockUser,
      } as AxiosResponse);

      const result = await apiService.getCurrentUser();

      expect(result).toEqual(mockUser);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/auth/me");
    });

    it("getCurrentUser() preserves role-based admin data without synthesizing legacy flags", async () => {
      const mockUser = {
        username: "adminuser",
        role: "admin" as const,
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockUser,
      } as AxiosResponse);

      const result = await apiService.getCurrentUser();

      expect(result).toEqual({
        username: "adminuser",
        role: "admin",
      });
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/auth/me");
    });

    it("changePassword() sends correct request", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({ data: {} });

      await apiService.changePassword("oldpass", "newpass");

      expect(mockAxiosInstance.post).toHaveBeenCalledWith("/auth/change-password", {
        current_password: "oldpass",
        new_password: "newpass",
      });
    });

    it("getCurrentUserSettings() returns persisted user settings", async () => {
      const mockSettings: CurrentUserSettings = {
        appearance: {
          theme_id: "sambee-dark",
          custom_themes: [
            {
              id: "custom-theme",
              name: "Custom Theme",
              mode: "light",
              primary: { main: "#123456" },
            },
          ],
        },
        localization: {
          language: "en",
          regional_locale: "en-GB",
        },
        browser: {
          quick_nav_include_dot_directories: true,
          quick_bar_shortcut_hint_visibility: "auto",
          touch_friendly_file_selection: "auto",
          file_browser_view_mode: "details",
          pane_mode: "dual",
          selected_connection_id: "conn-123",
          viewer_associations: {},
        },
        text_editor: {
          max_file_size_bytes: 1048576,
          word_wrap_enabled: null,
        },
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockSettings,
      } as AxiosResponse);

      const result = await apiService.getCurrentUserSettings();

      expect(result).toEqual(mockSettings);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/auth/me/settings");
    });

    it("updateCurrentUserSettings() sends the update payload", async () => {
      const update = { field: "appearance.theme_id", value: "sambee-dark" } as const;

      mockAxiosInstance.put.mockResolvedValueOnce({
        data: update,
      } as AxiosResponse);

      const result = await apiService.updateCurrentUserSettings(update);

      expect(result).toEqual(update);
      expect(mockAxiosInstance.put).toHaveBeenCalledWith("/auth/me/settings", update);
    });

    it("updateCurrentUserSettings() forwards an optional cancellation signal", async () => {
      const update = { field: "appearance.theme_id", value: "sambee-dark" } as const;
      const controller = new AbortController();
      mockAxiosInstance.put.mockResolvedValueOnce({ data: update } as AxiosResponse);

      await apiService.updateCurrentUserSettings(update, { signal: controller.signal });

      expect(mockAxiosInstance.put).toHaveBeenCalledWith("/auth/me/settings", update, { signal: controller.signal });
    });
  });

  describe("Connections Management", () => {
    it("getConnections() returns list of connections", async () => {
      const mockConnections: Connection[] = [
        {
          id: "1",
          name: "Test Server",
          slug: "test-server",
          type: "smb",
          host: "192.168.1.100",
          port: 445,
          share_name: "public",
          username: "user",
          path_prefix: "",
          scope: "shared",
          access_mode: "read_write",
          can_manage: true,
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:00:00Z",
        },
        {
          id: "2",
          name: "Backup Server",
          slug: "backup-server",
          type: "smb",
          host: "192.168.1.200",
          port: 445,
          share_name: "backup",
          username: "admin",
          path_prefix: "",
          scope: "shared",
          access_mode: "read_write",
          can_manage: true,
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:00:00Z",
        },
      ];

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockConnections,
      } as AxiosResponse);

      const result = await apiService.getConnections();

      expect(result).toEqual(mockConnections);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/connections");
    });

    it("createConnection() posts data and returns new connection", async () => {
      const newConnection: ConnectionCreate = {
        name: "New Server",
        type: "smb",
        host: "192.168.1.50",
        port: 445,
        share_name: "data",
        username: "user",
        password: "pass",
        path_prefix: "",
        scope: "private",
        access_mode: "read_write",
      };

      const createdConnection: Connection = {
        id: "3",
        name: "New Server",
        slug: "new-server",
        type: "smb",
        host: "192.168.1.50",
        port: 445,
        share_name: "data",
        username: "user",
        path_prefix: "",
        scope: "private",
        access_mode: "read_write",
        can_manage: true,
        created_at: "2024-01-01T00:00:00Z",
        updated_at: "2024-01-01T00:00:00Z",
      };

      mockAxiosInstance.post.mockResolvedValueOnce({
        data: createdConnection,
      } as AxiosResponse);

      const result = await apiService.createConnection(newConnection);

      expect(result).toEqual(createdConnection);
      expect(mockAxiosInstance.post).toHaveBeenCalledWith("/connections", newConnection);
    });

    it("getConnectionVisibilityOptions() returns server-driven visibility metadata", async () => {
      const options = [
        {
          value: "private",
          label: "Private to me",
          description: "Visible only to your account. You can fully manage it.",
          available: true,
          unavailable_reason: null,
        },
        {
          value: "shared",
          label: "Shared with everyone",
          description: "Visible to all users. Only admins can manage it.",
          available: false,
          unavailable_reason: "Shared connections can only be created or updated by admins.",
        },
      ];

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: options,
      } as AxiosResponse);

      const result = await apiService.getConnectionVisibilityOptions();

      expect(result).toEqual(options);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/connections/visibility-options");
    });

    it("updateConnection() updates data and returns updated connection", async () => {
      const updates: Partial<ConnectionCreate> = {
        name: "Updated Server",
        share_name: "newshare",
      };

      const updatedConnection: Connection = {
        id: "1",
        name: "Updated Server",
        slug: "test-server",
        type: "smb",
        host: "192.168.1.100",
        port: 445,
        share_name: "newshare",
        username: "user",
        path_prefix: "",
        scope: "shared",
        access_mode: "read_write",
        can_manage: true,
        created_at: "2024-01-01T00:00:00Z",
        updated_at: "2024-01-02T00:00:00Z",
      };

      mockAxiosInstance.put.mockResolvedValueOnce({
        data: updatedConnection,
      } as AxiosResponse);

      const result = await apiService.updateConnection("1", updates);

      expect(result).toEqual(updatedConnection);
      expect(mockAxiosInstance.put).toHaveBeenCalledWith("/connections/1", updates);
    });

    it("getAdvancedSettings() returns admin advanced settings", async () => {
      const advancedSettings: AdvancedSystemSettings = {
        image_conversion_preference: {
          key: "image_viewer.conversion_preference",
          label: "Image conversion preference",
          description: "Applies to backend image previews, including libvips conversions. Local-drive images are unchanged.",
          value: "speed",
          default_value: "speed",
          source: "default",
        },
        preprocessors: {
          imagemagick: {
            max_file_size_bytes: {
              key: "preprocessors.imagemagick.max_file_size_bytes",
              label: "Maximum file size",
              description: "Largest input file ImageMagick is allowed to preprocess.",
              value: 104857600,
              source: "default",
              default_value: 104857600,
              min_value: 1048576,
              max_value: 1073741824,
              step: 1048576,
            },
            timeout_seconds: {
              key: "preprocessors.imagemagick.timeout_seconds",
              label: "Conversion timeout",
              description: "Maximum time allowed for an ImageMagick preprocessing run.",
              value: 30,
              source: "default",
              default_value: 30,
              min_value: 5,
              max_value: 600,
              step: 1,
            },
          },
        },
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: advancedSettings,
      } as AxiosResponse);

      const result = await apiService.getAdvancedSettings();

      expect(result).toEqual(advancedSettings);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/admin/settings/advanced");
    });

    it("getAboutSettings() returns safe admin runtime information", async () => {
      const aboutSettings = {
        version: "0.9.24",
        build_time: "2026-08-02T10:00:00Z",
        git_commit: "5966e38",
        started_at: "2026-08-02T09:00:00Z",
        architecture: "x86_64",
        logical_cpu_count: 4,
        memory_bytes: 8589934592,
        python_runtime: "CPython 3.13.12",
      };
      mockAxiosInstance.get.mockResolvedValueOnce({ data: aboutSettings } as AxiosResponse);

      const result = await apiService.getAboutSettings();

      expect(result).toEqual(aboutSettings);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/admin/settings/about");
    });

    it("getPublicSupportReport() returns public-safe support text", async () => {
      const supportReport = { content: "# Sambee public support report" };
      mockAxiosInstance.get.mockResolvedValueOnce({ data: supportReport } as AxiosResponse);

      const result = await apiService.getPublicSupportReport();

      expect(result).toEqual(supportReport);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/admin/settings/support-report");
    });

    it("updateAdvancedSettings() forwards one field update", async () => {
      const update = { field: "preprocessors.imagemagick.timeout_seconds", value: 45 };
      mockAxiosInstance.put.mockResolvedValueOnce({ data: update } as AxiosResponse);

      await expect(apiService.updateAdvancedSettings(update)).resolves.toEqual(update);
      expect(mockAxiosInstance.put).toHaveBeenCalledWith("/admin/settings/advanced", update);
    });

    it("gets and updates dedicated SMB settings", async () => {
      const smbSettings: SmbSettings = {
        read_chunk_size_bytes: {
          key: "smb.read_chunk_size_bytes",
          label: "SMB read chunk size",
          description: "Chunk size used when streaming files from SMB shares.",
          value: 4194304,
          source: "default",
          default_value: 4194304,
          min_value: 65536,
          max_value: 16777216,
          step: 65536,
        },
        policy: {
          authentication_mode: "negotiate",
          encryption_mode: "signing_only",
          connection_timeout_seconds: 30,
        },
        require_signing: true,
        require_encryption: false,
      };
      mockAxiosInstance.get.mockResolvedValueOnce({ data: smbSettings } as AxiosResponse);
      const update = { field: "encryption_mode", value: "encryption_required" } as const;
      mockAxiosInstance.put.mockResolvedValueOnce({ data: update } as AxiosResponse);

      await expect(apiService.getSmbSettings()).resolves.toEqual(smbSettings);
      await expect(apiService.updateSmbSettings(update)).resolves.toEqual(update);

      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/admin/settings/smb");
      expect(mockAxiosInstance.put).toHaveBeenCalledWith("/admin/settings/smb", update);
    });

    it("deleteConnection() removes connection", async () => {
      mockAxiosInstance.delete.mockResolvedValueOnce({ data: {} });

      await apiService.deleteConnection("1");

      expect(mockAxiosInstance.delete).toHaveBeenCalledWith("/connections/1");
    });

    it("testConnection() returns status", async () => {
      const mockStatus = {
        status: "success",
        message: "Connection successful",
      };

      mockAxiosInstance.post.mockResolvedValueOnce({
        data: mockStatus,
      } as AxiosResponse);

      const result = await apiService.testConnection("1");

      expect(result).toEqual(mockStatus);
      expect(mockAxiosInstance.post).toHaveBeenCalledWith("/connections/1/test");
    });

    it("getCompanionDownloads() returns backend-managed installer metadata", async () => {
      const metadata: CompanionDownloadMetadata = {
        source: "feed",
        version: "0.5.0",
        published_at: "2026-03-27T12:00:00Z",
        notes: "Release notes",
        assets: {
          "windows-x64": "https://downloads.example.test/Sambee-Companion.exe",
        },
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: metadata,
      } as AxiosResponse);

      const result = await apiService.getCompanionDownloads();

      expect(result).toEqual(metadata);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/companion/downloads");
    });
  });

  describe("Browse Operations", () => {
    it("listDirectory() returns file listing for root path", async () => {
      const mockListing: DirectoryListing = {
        path: "/",
        items: [
          {
            name: "Documents",
            path: "/Documents",
            type: FileType.DIRECTORY,
            size: 0,
            modified_at: "2024-01-01T10:00:00",
            is_readable: true,
            is_hidden: false,
          },
          {
            name: "file.txt",
            path: "/file.txt",
            type: FileType.FILE,
            size: 1024,
            modified_at: "2024-01-01T11:00:00",
            is_readable: true,
            is_hidden: false,
          },
        ],
        total: 2,
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockListing,
      } as AxiosResponse);

      const result = await apiService.listDirectory("conn1", "");

      expect(result).toEqual(mockListing);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/conn1/list", {
        params: { path: "" },
        timeout: 40000,
      });
    });

    it("listDirectory() handles nested paths correctly", async () => {
      const mockListing: DirectoryListing = {
        path: "/Documents/Work",
        items: [
          {
            name: "report.pdf",
            path: "/Documents/Work/report.pdf",
            type: FileType.FILE,
            size: 2048,
            modified_at: "2024-01-02T10:00:00",
            is_readable: true,
            is_hidden: false,
          },
        ],
        total: 1,
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockListing,
      } as AxiosResponse);

      const result = await apiService.listDirectory("conn1", "/Documents/Work");

      expect(result).toEqual(mockListing);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/conn1/list", {
        params: { path: "/Documents/Work" },
        timeout: 40000,
      });
    });

    it("listDirectory() accepts a custom timeout", async () => {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { path: "/", items: [], total: 0 },
      } as AxiosResponse);

      await apiService.listDirectory("conn1", "/", { timeoutMs: 1500 });

      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/conn1/list", {
        params: { path: "/" },
        timeout: 1500,
      });
    });

    it("getFileInfo() returns file metadata", async () => {
      const mockFileInfo = {
        name: "document.pdf",
        path: "/document.pdf",
        type: FileType.FILE,
        size: 5120,
        modified_at: "2024-01-03T10:00:00",
        is_readable: true,
        is_hidden: false,
      };

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: mockFileInfo,
      } as AxiosResponse);

      const result = await apiService.getFileInfo("conn1", "/document.pdf");

      expect(result).toEqual(mockFileInfo);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/conn1/info", {
        params: { path: "/document.pdf" },
      });
    });

    it("resolveLocalActivation() resolves through the Companion API", async () => {
      const resolution = {
        drive_id: "d",
        path: "Documents/report.pdf",
        item: {
          name: "report.pdf",
          path: "Documents/report.pdf",
          type: FileType.FILE,
          is_readable: true,
          is_hidden: false,
        },
      };
      localStorage.setItem("companion_secret", "test-companion-secret");
      mockAxiosInstance.get.mockResolvedValueOnce({ data: resolution } as AxiosResponse);

      const result = await apiService.resolveLocalActivation("local-drive:c", "Links/report.lnk");

      expect(result).toEqual(resolution);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/c/resolve-activation", {
        params: { path: "Links/report.lnk" },
      });
    });

    it("listLocalLinkTargets() requests deferred Companion link metadata", async () => {
      const listing = {
        items: [
          {
            source_path: "Links/report.lnk",
            state: "resolved",
            target: { name: "report.pdf", path: "C:\\Users\\sambee\\Documents\\report.pdf", type: "file" },
          },
        ],
      };
      localStorage.setItem("companion_secret", "test-companion-secret");
      mockAxiosInstance.get.mockResolvedValueOnce({ data: listing } as AxiosResponse);

      const result = await apiService.listLocalLinkTargets("local-drive:c", "Links");

      expect(result).toEqual(listing);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/c/link-targets", {
        params: { path: "Links" },
        timeout: 15_000,
      });
    });

    it("starts a direct-local archive creation lifecycle execution", async () => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      mockAxiosInstance.post.mockResolvedValueOnce({
        data: { execution_id: "create-1", kind: "create", phase: "accepted", revision: 1, cancellation_requested: false },
      } as AxiosResponse);

      await expect(
        apiService.startLocalArchiveCreation("local-drive:c", ["Documents/report.txt"], "Archives/backup.zip")
      ).resolves.toMatchObject({
        execution_id: "create-1",
        kind: "create",
      });

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/browse/c/archive/v2/executions",
        { contract_version: "v2", kind: "create", source_paths: ["Documents/report.txt"], target_path: "Archives/backup.zip" },
        {}
      );
    });

    it("authenticates SMB-to-local archive extraction with the browser token", async () => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      authSession.setAuthenticated({ access_token: "browser-token", token_type: "bearer", username: "testuser" }, false);
      mockAxiosInstance.post.mockResolvedValueOnce({ data: { members_completed: 1 } } as AxiosResponse);

      await apiService.extractSmbArchiveToLocal("local-drive:c", "output", "operation-id");

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/browse/c/archive/v2/relay/extraction",
        { contract_version: "v2", destination_path: "output", operation_id: "operation-id" },
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer browser-token" }) })
      );
    });

    it("retries local archive cancellation after a stale progress revision", async () => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      mockAxiosInstance.post.mockRejectedValueOnce({ response: { status: 409 } }).mockResolvedValueOnce({
        data: { execution_id: "create-1", kind: "create", phase: "streaming", revision: 3, cancellation_requested: true },
      } as AxiosResponse);
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: { execution_id: "create-1", kind: "create", phase: "streaming", revision: 2, cancellation_requested: false },
      } as AxiosResponse);

      await expect(apiService.cancelLocalArchiveExecutionWithRevisionRetry("local-drive:c", "create-1", 1)).resolves.toMatchObject({
        revision: 3,
        cancellation_requested: true,
      });

      expect(mockAxiosInstance.post.mock.calls.slice(-2)).toEqual([
        ["/browse/c/archive/v2/executions/create-1/cancellation", { contract_version: "v2", expected_revision: 1 }, {}],
        ["/browse/c/archive/v2/executions/create-1/cancellation", { contract_version: "v2", expected_revision: 2 }, {}],
      ]);
    });
  });

  describe("Viewer Operations", () => {
    it("getViewUrl() constructs a token-free server URL", async () => {
      const url = await apiService.getViewUrl("conn1", "/test.pdf");

      expect(url).toContain("/viewer/conn1/file");
      expect(url).toContain("path=%2Ftest.pdf");
      expect(url).not.toContain("token=");
    });

    it("getDownloadUrl() constructs a token-free server URL", async () => {
      const url = await apiService.getDownloadUrl("conn1", "/data.zip");

      expect(url).toContain("/viewer/conn1/download");
      expect(url).toContain("path=%2Fdata.zip");
      expect(url).not.toContain("token=");
    });

    it("getOriginalFileBlob() fetches untransformed bytes from the download endpoint", async () => {
      authSession.setAuthenticated({ access_token: "download-token", token_type: "bearer", username: "testuser" }, false);
      const controller = new AbortController();
      const blob = new Blob(["original"]);
      fetchMock.mockResolvedValueOnce({ ok: true, blob: vi.fn().mockResolvedValueOnce(blob) });

      await expect(apiService.getOriginalFileBlob("conn1", "/photos/image.jxl", { signal: controller.signal })).resolves.toBe(blob);

      expect(fetchMock).toHaveBeenCalledWith("http://localhost:3000/api/viewer/conn1/download?path=%2Fphotos%2Fimage.jxl", {
        headers: { Authorization: "Bearer download-token" },
        signal: controller.signal,
      });
    });

    it("uses device-pixel viewport dimensions for physical and archive images", async () => {
      vi.stubGlobal("devicePixelRatio", 2);
      mockAxiosInstance.get
        .mockResolvedValueOnce({ data: new Blob(["archive"]), headers: {} } as AxiosResponse)
        .mockResolvedValueOnce({ data: new ArrayBuffer(0), headers: {} } as AxiosResponse);

      await apiService.getArchiveMember("conn1", "photos.zip", "photos/image.jxl", {
        request: { kind: "image", viewportWidth: 640, viewportHeight: 360 },
      });
      await apiService.getImageBlob("conn1", "photos/image.jxl", { viewportWidth: 640, viewportHeight: 360 });

      expect(mockAxiosInstance.get).toHaveBeenNthCalledWith(
        1,
        "/archive/v2/inspection/member",
        expect.objectContaining({
          params: expect.objectContaining({ contract_version: "v2", connection_id: "conn1", viewport_width: 1280, viewport_height: 720 }),
          responseType: "blob",
        })
      );
      expect(mockAxiosInstance.get).toHaveBeenNthCalledWith(
        2,
        "/viewer/conn1/file",
        expect.objectContaining({
          params: expect.objectContaining({ path: "photos/image.jxl", viewport_width: 1280, viewport_height: 720 }),
          responseType: "arraybuffer",
        })
      );
    });

    it("uses the Companion raw archive-member contract for local drives", async () => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      mockAxiosInstance.get.mockResolvedValueOnce({ data: new Blob(["archive"]), headers: {} } as AxiosResponse);

      await apiService.getArchiveMember("local-drive:c", "photos.zip", "photos/image.png", {
        request: { kind: "image", viewportWidth: 640, viewportHeight: 360 },
      });

      expect(mockAxiosInstance.get).toHaveBeenCalledWith(
        "/viewer/c/archive/v2/member",
        expect.objectContaining({
          params: {
            contract_version: "v2",
            archive_path: "photos.zip",
            member_path: "photos/image.png",
            download: false,
          },
          responseType: "blob",
        })
      );
    });

    it.each(["conn1", "local-drive:c"])("preserves configured conversion-limit errors for %s", async (connectionId) => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      const data = { detail: "PDF exceeds the configured source size limit" };
      mockAxiosInstance.get.mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 413, data: new Blob([JSON.stringify(data)]) },
      });

      await expect(apiService.getArchiveMember(connectionId, "files.zip", "large.pdf", { request: { kind: "pdf" } })).rejects.toMatchObject(
        {
          response: { status: 413, data },
        }
      );
    });

    it.each(["conn1", "local-drive:c"])("returns large archive preview content for %s", async (connectionId) => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      const blob = new Blob([new Uint8Array(6 * 1024 * 1024)]);
      mockAxiosInstance.get.mockResolvedValueOnce({ data: blob, headers: {} } as AxiosResponse);

      await expect(apiService.getArchiveMember(connectionId, "files.zip", "large.pdf", { request: { kind: "pdf" } })).resolves.toBe(blob);
    });

    it("does not classify an archive download limit as a preview limit", async () => {
      const error = { isAxiosError: true, response: { status: 413, data: { detail: "Download exceeds its size limit" } } };
      mockAxiosInstance.get.mockRejectedValueOnce(error);

      await expect(apiService.getArchiveMember("conn1", "files.zip", "large.pdf", { download: true })).rejects.toBe(error);
    });

    it("getFileContent() fetches file content as text", async () => {
      localStorage.setItem("access_token", "content-token");

      mockAxiosInstance.get.mockResolvedValueOnce({
        data: "File content here",
      } as AxiosResponse);

      const result = await apiService.getFileContent("conn1", "/readme.txt");

      expect(result).toBe("File content here");
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/viewer/conn1/file", {
        params: { path: "/readme.txt" },
        responseType: "text",
      });
    });

    it("supportsEditLocks() reports server and Companion-local support", () => {
      expect(apiService.supportsEditLocks("conn1")).toBe(true);
      expect(apiService.supportsEditLocks("local-drive:c")).toBe(true);
    });

    it("saveTextFile() uploads text content to the same path", async () => {
      authSession.setAuthenticated({ access_token: "save-token", token_type: "bearer", username: "testuser" }, false);
      fetchMock.mockResolvedValueOnce({
        ok: true,
      });

      await apiService.saveTextFile("conn1", "/notes/readme.md", "# Updated\n");

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, options] = fetchMock.mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: FormData }];
      expect(url).toBe("http://localhost:3000/api/browse/conn1/upload?path=%2Fnotes%2Freadme.md");
      expect(options.method).toBe("POST");
      expect(options.headers).toEqual({ Authorization: "Bearer save-token" });
      expect(options.body).toBeInstanceOf(FormData);

      const uploadedFile = options.body.get("file");
      expect(uploadedFile).toBeInstanceOf(File);
      expect((uploadedFile as File).name).toBe("readme.md");
      expect((uploadedFile as File).type).toBe("text/plain;charset=utf-8");
      expect((uploadedFile as File).size).toBeGreaterThan(0);
    });

    it.each([
      [404, { detail: { code: "item_not_found", message: "private SMB path" } }, "missing"],
      [404, { code: "item_not_found", detail: "private OS path" }, "missing"],
      [403, { code: "file_access_denied", detail: "private identity" }, "access_denied"],
      [409, { code: "not_a_file", detail: "private path" }, "not_file"],
      [504, { code: "file_timeout", detail: "private server" }, "timeout"],
      [404, { detail: "private unknown failure" }, "unknown"],
    ])("preserves a classified %s editor upload failure without raw details", async (status, data, kind) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));
      const request = apiService.writeTextWithEditLock("conn1", "/notes/readme.md", "# Unsaved draft\n", {
        lock_id: "lock-1",
        lock_capability: "capability-1",
        operation_id: "operation-1",
      });
      await expect(request).rejects.toMatchObject({ failure: { kind } });
      await expect(request).rejects.not.toThrow(/private/);
      await expect(request).rejects.not.toBeInstanceOf(ExpiredEditLockError);
    });

    it("classifies an expired edit lock upload response with a nested error code", async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: { code: "edit_lock_lost", message: "Lock not found or expired" } }), { status: 404 })
      );

      await expect(
        apiService.writeTextWithEditLock("conn1", "/notes/readme.md", "# Updated\n", {
          lock_id: "lock-1",
          lock_capability: "capability-1",
          operation_id: "operation-1",
        })
      ).rejects.toBeInstanceOf(ExpiredEditLockError);
    });

    it.each([404, 403])("classifies an expired edit lock upload response with a top-level error code on %s", async (status) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "edit_lock_lost" }), { status }));

      await expect(
        apiService.writeTextWithEditLock("conn1", "/notes/readme.md", "# Updated\n", {
          lock_id: "lock-1",
          lock_capability: "capability-1",
          operation_id: "operation-1",
        })
      ).rejects.toBeInstanceOf(ExpiredEditLockError);
    });

    it("does not classify a string-only expired edit lock response", async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Lock not found or expired" }), { status: 404 }));

      await expect(
        apiService.writeTextWithEditLock("conn1", "/notes/readme.md", "# Updated\n", {
          lock_id: "lock-1",
          lock_capability: "capability-1",
          operation_id: "operation-1",
        })
      ).rejects.not.toBeInstanceOf(ExpiredEditLockError);
    });

    it("acquireEditLock() calls the companion lock endpoint for server connections", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({
        data: {
          lock_id: "lock-1",
          lock_capability: "cap-1",
          operation_id: "op-1",
          file_path: "/docs/readme.md",
          locked_by: "alice",
          locked_at: "2026-03-23T12:00:00Z",
        },
      } as AxiosResponse);

      const result = await apiService.acquireEditLock("conn1", "/docs/readme.md", "session-1");

      expect(result).toEqual({
        lock_id: "lock-1",
        lock_capability: "cap-1",
        operation_id: "op-1",
        file_path: "/docs/readme.md",
        locked_by: "alice",
        locked_at: "2026-03-23T12:00:00Z",
      });
      expect(mockAxiosInstance.post).toHaveBeenCalledWith("/browse/conn1/lock", undefined, {
        params: { path: "/docs/readme.md", check_write_access: true },
      });
    });

    it("heartbeatEditLock() refreshes the server-side lock heartbeat", async () => {
      mockAxiosInstance.post.mockResolvedValueOnce({ data: { status: "ok" } } as AxiosResponse);

      await apiService.heartbeatEditLock("conn1", "/docs/readme.md", {
        lock_id: "lock-1",
        lock_capability: "cap-1",
        operation_id: "op-1",
        file_path: "/docs/readme.md",
        locked_by: "alice",
        locked_at: "2026-03-23T12:00:00Z",
      });

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/browse/conn1/lock/heartbeat",
        {
          operation_id: "op-1",
          lock_id: "lock-1",
          lock_capability: "cap-1",
        },
        {
          params: { path: "/docs/readme.md" },
        }
      );
    });

    it.each([
      { status: 404, shape: "nested", connectionId: "conn1" },
      { status: 404, shape: "top-level", connectionId: "conn1" },
      { status: 403, shape: "top-level", connectionId: "local-drive:c" },
    ])("classifies a $status heartbeat response with a $shape lock-loss code", async ({ status, shape, connectionId }) => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      const detail = { code: "edit_lock_lost" };
      mockAxiosInstance.post.mockRejectedValueOnce({
        isAxiosError: true,
        response: { status, data: shape === "nested" ? { detail } : detail },
      });
      await expect(
        apiService.heartbeatEditLock(connectionId, "/docs/readme.md", {
          lock_id: "lock-1",
          lock_capability: "cap-1",
          operation_id: "op-1",
          file_path: "/docs/readme.md",
          locked_by: "alice",
          locked_at: "2026-10-19T12:00:00Z",
        })
      ).rejects.toBeInstanceOf(ExpiredEditLockError);
    });

    it.each([
      { isAxiosError: true, response: { status: 404, data: { detail: "Not found" } } },
      { isAxiosError: true, response: { status: 403, data: { detail: "Context mismatch" } } },
      new Error("Network unavailable"),
    ])("preserves non-expiry heartbeat failures: %j", async (error) => {
      mockAxiosInstance.post.mockRejectedValueOnce(error);
      await expect(
        apiService.heartbeatEditLock("conn1", "/docs/readme.md", {
          lock_id: "lock-1",
          lock_capability: "cap-1",
          operation_id: "op-1",
          file_path: "/docs/readme.md",
          locked_by: "alice",
          locked_at: "2026-10-19T12:00:00Z",
        })
      ).rejects.toBe(error);
    });

    it("releaseEditLock() releases the server-side lock", async () => {
      mockAxiosInstance.delete.mockResolvedValueOnce({ data: { status: "ok" } } as AxiosResponse);

      await apiService.releaseEditLock("conn1", "/docs/readme.md", {
        lock_id: "lock-1",
        lock_capability: "cap-1",
        operation_id: "op-1",
        file_path: "/docs/readme.md",
        locked_by: "alice",
        locked_at: "2026-03-23T12:00:00Z",
      });

      expect(mockAxiosInstance.delete).toHaveBeenCalledWith("/browse/conn1/lock", {
        params: { path: "/docs/readme.md" },
        data: {
          operation_id: "op-1",
          lock_id: "lock-1",
          lock_capability: "cap-1",
        },
      });
    });

    it("getEditLockStatus() reads server-side lock state", async () => {
      mockAxiosInstance.get.mockResolvedValueOnce({
        data: {
          locked: true,
          locked_by: "alice",
          locked_at: "2026-03-23T12:00:00Z",
        },
      } as AxiosResponse);

      const result = await apiService.getEditLockStatus("conn1", "/docs/readme.md");

      expect(result).toEqual({
        locked: true,
        locked_by: "alice",
        locked_at: "2026-03-23T12:00:00Z",
      });
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/conn1/lock-status", {
        params: { path: "/docs/readme.md" },
      });
    });

    it("getEditLockStatus() reads Companion-local lock state", async () => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      mockAxiosInstance.get.mockResolvedValueOnce({ data: { locked: true, locked_by: "alice" } } as AxiosResponse);

      const result = await apiService.getEditLockStatus("local-drive:c", "/docs/readme.md");

      expect(result).toEqual({ locked: true, locked_by: "alice" });
      expect(mockAxiosInstance.get).toHaveBeenCalledWith(
        "/browse/c/lock-status",
        expect.objectContaining({ params: { path: "/docs/readme.md" } })
      );
    });

    it("edit lock mutations use Companion-local routes", async () => {
      localStorage.setItem("companion_secret", "test-companion-secret");
      const lockInfo = {
        lock_id: "lock-1",
        lock_capability: "cap-1",
        operation_id: "op-1",
        file_path: "/docs/readme.md",
        locked_by: "alice",
        locked_at: "2026-03-23T12:00:00Z",
      };
      mockAxiosInstance.post.mockResolvedValue({ data: lockInfo } as AxiosResponse);
      mockAxiosInstance.delete.mockResolvedValue({ data: { status: "ok" } } as AxiosResponse);

      await expect(apiService.acquireEditLock("local-drive:c", "/docs/readme.md", "session-1")).resolves.toEqual(lockInfo);
      await apiService.heartbeatEditLock("local-drive:c", "/docs/readme.md", lockInfo);
      await apiService.releaseEditLock("local-drive:c", "/docs/readme.md", lockInfo);

      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/browse/c/lock",
        undefined,
        expect.objectContaining({ params: { path: "/docs/readme.md", check_write_access: true } })
      );
      expect(mockAxiosInstance.post).toHaveBeenCalledWith(
        "/browse/c/lock/heartbeat",
        {
          operation_id: "op-1",
          lock_id: "lock-1",
          lock_capability: "cap-1",
        },
        expect.objectContaining({ params: { path: "/docs/readme.md" } })
      );
      expect(mockAxiosInstance.delete).toHaveBeenCalledWith(
        "/browse/c/lock",
        expect.objectContaining({
          params: { path: "/docs/readme.md" },
          data: {
            operation_id: "op-1",
            lock_id: "lock-1",
            lock_capability: "cap-1",
          },
        })
      );
    });
  });

  describe("Error Handling", () => {
    it("network errors are propagated", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce(new Error("Network error"));

      await expect(apiService.getConnections()).rejects.toThrow("Network error");
    });

    it("500 errors are propagated", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce({
        response: { status: 500, data: { detail: "Server error" } },
      });

      await expect(apiService.listDirectory("conn1", "/")).rejects.toMatchObject({
        response: { status: 500 },
      });
    });

    it("marks the backend reconnecting on the first connectivity failure", async () => {
      const networkError = { code: "ERR_NETWORK", message: "Network error" };

      expect(responseErrorHandler).toBeDefined();
      await expect(responseErrorHandler?.(networkError)).rejects.toEqual(networkError);
      expect(getBackendAvailabilitySnapshot()).toMatchObject({
        status: "reconnecting",
        lastErrorMessage: "Network error",
      });
    });

    it("does not mark the backend reconnecting for viewer blob network failures", async () => {
      const networkError = {
        code: "ERR_NETWORK",
        message: "Network error",
        config: {
          method: "get",
          url: "/viewer/5532865d-cb5b-4fb1-9232-6716970f97db/file",
        },
      };

      expect(responseErrorHandler).toBeDefined();
      await expect(responseErrorHandler?.(networkError as never)).rejects.toEqual(networkError);
      expect(getBackendAvailabilitySnapshot()).toMatchObject({
        status: "available",
        lastErrorMessage: null,
      });
    });

    it("does not log an API error for a signal-aborted viewer blob request surfaced as a network error", async () => {
      const errorSpy = vi.spyOn(logger, "error");
      const networkError = {
        code: "ERR_NETWORK",
        message: "Network Error",
        config: {
          method: "get",
          url: "/viewer/5532865d-cb5b-4fb1-9232-6716970f97db/file",
          signal: { aborted: true },
        },
      };

      expect(responseErrorHandler).toBeDefined();
      await expect(responseErrorHandler?.(networkError as never)).rejects.toEqual(networkError);
      expect(errorSpy).not.toHaveBeenCalledWith("API request failed", expect.anything(), "api");
    });

    it("does not log an API error for a transient viewer blob network failure", async () => {
      const errorSpy = vi.spyOn(logger, "error");
      const networkError = {
        code: "ERR_NETWORK",
        message: "Network Error",
        config: {
          method: "get",
          url: "/viewer/5532865d-cb5b-4fb1-9232-6716970f97db/file",
        },
      };

      expect(responseErrorHandler).toBeDefined();
      await expect(responseErrorHandler?.(networkError as never)).rejects.toEqual(networkError);
      expect(errorSpy).not.toHaveBeenCalledWith("API request failed", expect.anything(), "api");
    });

    it("keeps the backend unavailable after another connectivity failure while already unavailable", async () => {
      const networkError = { code: "ERR_NETWORK", message: "Still offline" };

      markBackendUnavailable("Initial outage");

      expect(responseErrorHandler).toBeDefined();
      await expect(responseErrorHandler?.(networkError)).rejects.toEqual(networkError);
      expect(getBackendAvailabilitySnapshot()).toMatchObject({
        status: "unavailable",
        lastErrorMessage: "Still offline",
      });
    });

    it("marks the backend available again after a successful response", async () => {
      const response = {
        data: {},
        status: 200,
        statusText: "OK",
        headers: {},
        config: {
          method: "get",
          url: "/connections",
          headers: {},
        } as AxiosResponse["config"],
      } as AxiosResponse;

      markBackendUnavailable("Initial outage");

      expect(responseSuccessHandler).toBeDefined();
      expect(responseSuccessHandler?.(response)).toBe(response);
      expect(getBackendAvailabilitySnapshot()).toMatchObject({
        status: "available",
        lastErrorMessage: null,
      });
    });

    it("does not clear the token or redirect on 401 while backend recovery is active", async () => {
      const networkErrorHandler = responseErrorHandler;
      authSession.installLogin(createMockAuthToken({ access_token: "token-123" }), true);
      const authError = {
        response: { status: 401, data: { detail: "Unauthorized" }, headers: {} },
        message: "Unauthorized",
        config: await requestHandler?.({ url: "/auth/me", method: "get", headers: {} }),
      };

      markBackendUnavailable("Recovery in progress");

      await expect(networkErrorHandler?.(authError as never)).rejects.toEqual(authError);
      expect(authSession.getAccessToken()).toBe("token-123");
      expect(getBackendAvailabilitySnapshot()).toMatchObject({
        status: "reconnecting",
        recoveryLock: true,
      });
      expect(window.location.href).not.toBe("/login");
    });
  });

  describe("Convenience Functions", () => {
    it("login() convenience function works", async () => {
      const authResponse: AxiosResponse<AuthToken> = {
        data: {
          access_token: "token123",
          token_type: "bearer",
          username: "testuser",
          role: "editor",
        },
        status: 200,
        statusText: "OK",
        headers: {},
        config: {
          headers: {},
        } as unknown as AxiosResponse["config"],
      };
      mockAxiosInstance.post.mockResolvedValueOnce(authResponse);

      const { login } = await import("../api");
      const result = await login("user", "pass");

      expect(result).toEqual(authResponse.data);
      expect(authSession.getAccessToken()).toBeNull();
    });

    it("browseFiles() convenience function returns items from first connection", async () => {
      const connections: Connection[] = [
        {
          id: "conn1",
          name: "Test",
          slug: "test",
          type: "smb",
          host: "192.168.1.100",
          port: 445,
          share_name: "share",
          username: "user",
          path_prefix: "/",
          scope: "shared",
          access_mode: "read_write",
          can_manage: true,
          created_at: "2024-01-01T00:00:00",
          updated_at: "2024-01-01T00:00:00",
        },
      ];

      const listing: DirectoryListing = {
        path: "/test",
        items: [
          {
            name: "file.txt",
            path: "/test/file.txt",
            type: FileType.FILE,
            size: 1024,
            is_readable: true,
            is_hidden: false,
            modified_at: "2024-01-01T00:00:00",
          },
        ],
        total: 1,
      };

      mockAxiosInstance.get.mockResolvedValueOnce({ data: connections } as unknown as AxiosResponse<Connection[]>).mockResolvedValueOnce({
        data: listing,
      } as AxiosResponse<DirectoryListing>);

      const { browseFiles } = await import("../api");
      const result = await browseFiles("/test", "token");

      expect(result).toEqual(listing.items);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/connections");
      expect(mockAxiosInstance.get).toHaveBeenCalledWith("/browse/conn1/list", {
        params: { path: "/test" },
        timeout: 40000,
      });
    });

    it("browseFiles() returns empty array when no connections exist", async () => {
      mockAxiosInstance.get.mockResolvedValueOnce({ data: [] } as unknown as AxiosResponse<Connection[]>);

      const { browseFiles } = await import("../api");
      const result = await browseFiles("/test", "token");

      expect(result).toEqual([]);
    });

    it("browseFiles() returns empty array on error", async () => {
      mockAxiosInstance.get.mockRejectedValueOnce(new Error("Network error"));

      const { browseFiles } = await import("../api");

      const result = await browseFiles("/test", "token");

      expect(result).toEqual([]);
      // Note: Error logging is suppressed during tests, so we don't check for it
    });
  });
});
