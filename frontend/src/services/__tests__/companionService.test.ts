import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthSessionError, authSession } from "../authSession";
import {
  COMPANION_AUTH_PROTOCOL_VERSION,
  COMPANION_PAIR_CONFIRMATION_PENDING_CODE,
  COMPANION_PAIR_CONFIRMATION_PENDING_DETAIL,
  default as companionService,
  getCompanionAuthProtocolStatus,
  isCompanionPairingMissing,
} from "../companion";
import { companionSession } from "../companionSession";
import { getLocalDrivePairingErrorKind } from "../localDrivePairing";
import { logger } from "../logger";

describe("companion authentication protocol", () => {
  it("distinguishes older, matching, and newer Companion versions", () => {
    const health = { status: "healthy", paired: true };
    expect(getCompanionAuthProtocolStatus(health)).toBe("companion_update_required");
    expect(getCompanionAuthProtocolStatus({ ...health, auth_protocol_version: COMPANION_AUTH_PROTOCOL_VERSION - 1 })).toBe(
      "companion_update_required"
    );
    expect(getCompanionAuthProtocolStatus({ ...health, auth_protocol_version: COMPANION_AUTH_PROTOCOL_VERSION })).toBe("compatible");
    expect(getCompanionAuthProtocolStatus({ ...health, auth_protocol_version: COMPANION_AUTH_PROTOCOL_VERSION + 1 })).toBe(
      "browser_update_required"
    );
  });

  it("identifies a missing origin pairing without treating other forbidden responses as pairing errors", () => {
    expect(isCompanionPairingMissing({ response: { status: 403, data: { code: "companion_pairing_not_found" } } })).toBe(true);
    expect(isCompanionPairingMissing({ response: { status: 403, data: { detail: "Not paired with this origin" } } })).toBe(true);
    expect(isCompanionPairingMissing({ response: { status: 403, data: { detail: "Permission denied" } } })).toBe(false);
    expect(isCompanionPairingMissing({ response: { status: 500, data: { code: "companion_pairing_not_found" } } })).toBe(false);
  });
});

describe("local drive listing pairing errors", () => {
  beforeEach(() => localStorage.clear());

  it("does not classify errors from remote connections", () => {
    expect(getLocalDrivePairingErrorKind("remote-connection", new Error("Network Error"))).toBeNull();
  });

  it("prioritizes rejected signatures even when no secret is stored", () => {
    expect(
      getLocalDrivePairingErrorKind("local-drive:c", {
        response: { status: 403, data: { code: "companion_auth_signature_mismatch" } },
      })
    ).toBe("signature");
  });

  it("requires pairing when the secret is missing or the companion reports a missing pairing", () => {
    expect(getLocalDrivePairingErrorKind("local-drive:c", new Error("Network Error"))).toBe("pairing_required");

    localStorage.setItem("companion_secret", "shared-secret");
    expect(
      getLocalDrivePairingErrorKind("local-drive:c", {
        response: { status: 403, data: { code: "companion_pairing_not_found" } },
      })
    ).toBe("pairing_required");
    expect(getLocalDrivePairingErrorKind("local-drive:c", new Error("Network Error"))).toBeNull();
  });
});

describe("companion request signatures", () => {
  it("binds method and URL while normalizing query order", async () => {
    localStorage.setItem("companion_secret", "shared-secret");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const first = await companionSession.getSigningHeaders("GET", "http://localhost:21549/api/viewer/root/file?z=2&A=1");
      const reordered = await companionSession.getSigningHeaders("GET", "http://localhost:21549/api/viewer/root/file?A=1&z=2");
      const differentPath = await companionSession.getSigningHeaders("GET", "http://localhost:21549/api/viewer/root/download?A=1&z=2");
      const differentMethod = await companionSession.getSigningHeaders("DELETE", "http://localhost:21549/api/viewer/root/file?A=1&z=2");
      expect(first["X-Companion-Secret"]).toBe("2213e964861fc8d4db9ae41c96188ce038ed113c0d064d8d6c96c5314c033d33");
      expect(first["X-Companion-Secret"]).toBe(reordered["X-Companion-Secret"]);
      expect(first["X-Companion-Secret"]).not.toBe(differentPath["X-Companion-Secret"]);
      expect(first["X-Companion-Secret"]).not.toBe(differentMethod["X-Companion-Secret"]);
    } finally {
      clock.mockRestore();
    }
  });
});

const { mockAxiosInstance } = vi.hoisted(() => ({
  mockAxiosInstance: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { baseURL: "http://localhost:21549/api" },
    interceptors: {
      request: { use: vi.fn(), eject: vi.fn() },
      response: { use: vi.fn(), eject: vi.fn() },
    },
  },
}));

vi.mock("axios", () => ({
  default: {
    create: vi.fn(() => mockAxiosInstance),
  },
}));

describe("companionService.initiatePairing", () => {
  it("does not log the pairing identity, code, or nonces", async () => {
    const pairingId = "private-pairing-identity";
    const nonceCompanion = "private-companion-nonce";
    mockAxiosInstance.post.mockResolvedValueOnce({ data: { pairing_id: pairingId, nonce_companion: nonceCompanion } });
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const result = await companionService.initiatePairing();
    expect(result.pairingId).toBe(pairingId);
    expect(result.pairingCode).toHaveLength(6);
    expect(info).toHaveBeenCalledWith("Pairing initiated", {}, "companion");
    const logged = JSON.stringify(info.mock.calls);
    for (const privateValue of [pairingId, result.pairingCode, result.nonceBrowser, nonceCompanion]) {
      expect(logged).not.toContain(privateValue);
    }
  });
});

describe("companionService.confirmPairing", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("retries while the companion is still waiting for local approval", async () => {
    mockAxiosInstance.post
      .mockRejectedValueOnce({
        response: {
          data: {
            code: COMPANION_PAIR_CONFIRMATION_PENDING_CODE,
            detail: COMPANION_PAIR_CONFIRMATION_PENDING_DETAIL,
          },
        },
      })
      .mockRejectedValueOnce({
        response: {
          data: {
            code: COMPANION_PAIR_CONFIRMATION_PENDING_CODE,
            detail: COMPANION_PAIR_CONFIRMATION_PENDING_DETAIL,
          },
        },
      })
      .mockResolvedValueOnce({ data: { secret: "shared-secret" } });

    await companionService.confirmPairing("pair-1");

    expect(mockAxiosInstance.post).toHaveBeenCalledTimes(3);
    expect(mockAxiosInstance.post).toHaveBeenNthCalledWith(
      1,
      "/pair/confirm",
      expect.objectContaining({
        pairing_id: "pair-1",
        origin: window.location.origin,
      })
    );
    expect(localStorage.getItem("companion_secret")).toBe("shared-secret");
  });

  it("fails immediately for non-retriable confirmation errors", async () => {
    const error = { response: { data: { detail: "Pairing has expired" } } };
    mockAxiosInstance.post.mockRejectedValueOnce(error);

    await expect(companionService.confirmPairing("pair-2")).rejects.toBe(error);
    expect(mockAxiosInstance.post).toHaveBeenCalledTimes(1);
  });

  it("still retries when the companion returns only the stable pending code", async () => {
    mockAxiosInstance.post
      .mockRejectedValueOnce({
        response: {
          data: {
            code: COMPANION_PAIR_CONFIRMATION_PENDING_CODE,
            detail: "A different message should not break the retry",
          },
        },
      })
      .mockResolvedValueOnce({ data: { secret: "shared-secret" } });

    await companionService.confirmPairing("pair-3");

    expect(mockAxiosInstance.post).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem("companion_secret")).toBe("shared-secret");
  });
});

describe("companionService.getPairStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("includes the current browser origin as a query fallback", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: {
        current_origin: window.location.origin,
        current_origin_paired: false,
        status: "unpaired",
      },
    });

    await companionService.getPairStatus();

    expect(mockAxiosInstance.get).toHaveBeenCalledWith("/pair/status", {
      params: { origin: window.location.origin },
    });
  });
});

describe("companionService shared settings", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    localStorage.setItem("companion_secret", "shared-secret");
  });

  it.each(["status", "challenge", "redeem"] as const)("keeps backend query options out of the signed %s request", async (operation) => {
    const signal = new AbortController().signal;
    const options = { signal, params: { browser_language: "de", browser_regional_locale: "de-CH" } };
    mockAxiosInstance.get.mockResolvedValue({ data: {} });
    mockAxiosInstance.post.mockResolvedValue({ data: {} });
    const signing = vi.spyOn(companionSession, "getSigningHeaders");

    try {
      if (operation === "status") await companionService.getSettingsStatus(options);
      else if (operation === "challenge") await companionService.requestSettingsChallenge(options);
      else await companionService.redeemSettingsGrant("opaque-grant", options);

      const [path, config] =
        operation === "status"
          ? mockAxiosInstance.get.mock.calls[0]!
          : [mockAxiosInstance.post.mock.calls[0]![0], mockAxiosInstance.post.mock.calls[0]![2]];
      expect(signing).toHaveBeenCalledWith(operation === "status" ? "GET" : "POST", `http://localhost:21549/api${path}`);
      expect(config).toEqual({
        headers: expect.objectContaining({
          "X-Companion-Secret": expect.any(String),
          "X-Companion-Timestamp": expect.any(String),
        }),
        signal,
      });
    } finally {
      signing.mockRestore();
    }
  });

  it("sends an authenticated opaque grant without browser settings values", async () => {
    mockAxiosInstance.post.mockResolvedValueOnce({
      data: {
        applied: true,
        language: "en-XA",
        regional_locale: "en-GB",
        updated_at: "2026-03-22T12:00:00.000Z",
        source_origin: "http://localhost:5173",
      },
    });

    await companionService.redeemSettingsGrant("opaque-grant");
    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/settings/redeem",
      {
        version: 1,
        grant: "opaque-grant",
      },
      {
        headers: expect.objectContaining({
          "X-Companion-Secret": expect.any(String),
          "X-Companion-Timestamp": expect.any(String),
        }),
      }
    );
  });
});

describe("companionService.createArchive", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    localStorage.setItem("companion_secret", "shared-secret");
  });

  it("forwards an abort signal for direct local archive creation", async () => {
    const controller = new AbortController();
    mockAxiosInstance.post.mockResolvedValueOnce({
      data: { files_created: 1, directories_created: 0, source_bytes: 4 },
    });

    await companionService.createArchive("c", ["source.txt"], "archive.zip", controller.signal);

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/browse/c/archive",
      { source_paths: ["source.txt"], target_path: "archive.zip" },
      {
        headers: expect.objectContaining({
          "X-Companion-Secret": expect.any(String),
          "X-Companion-Timestamp": expect.any(String),
        }),
        signal: controller.signal,
      }
    );
  });
});

describe("companionService native-edit status", () => {
  const scope = { accountId: "account-1", serverUrl: "https://sambee.example.com" };
  const rawStatus = {
    contract_version: 1,
    account_id: scope.accountId,
    server_url: `${scope.serverUrl}/`,
    generated_at: "2026-12-09T12:00:00Z",
    fresh_until: "2999-12-09T12:05:00Z",
    overall_status: "watching",
    connection: {
      state: "connected",
      reason_code: "connected",
      reason: "Companion is connected.",
    },
    capability: {
      automatic_sync: true,
      platform: "windows",
      server_contract_version: 1,
      companion_contract_version: 1,
      reason_code: "supported",
      reason: "Automatic sync is supported.",
    },
    sessions: [
      {
        session_id: "session-1",
        connection_id: "conn-1",
        original_name: "report.docx",
        local_name: "report.docx",
        local_name_adjusted: false,
        local_name_reason: null,
        state: "watching",
        observation_state: "watching",
        sync_phase: "idle",
        reason_code: "watching",
        reason: "Watching the retained local copy.",
        state_changed_at: "2026-12-09T12:00:00Z",
        local_safety: "verified_safe",
        app_use: "in_use",
        app_names: ["Microsoft Word"],
        size_bytes: 10,
        reclaimable_bytes: 10,
        actions: [{ id: "stop_watching", safe: true, confirmation_required: false }],
      },
    ],
    recent_sessions: [],
    storage: {
      used_bytes: 10,
      budget_bytes: 1000,
      siblings_bytes: 4,
      reclaimable_bytes: 10,
      retained_copies: [],
      actions: [
        {
          id: "remove_stopped_local_copies",
          safe: true,
          confirmation_required: true,
        },
      ],
    },
  };

  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    localStorage.setItem("companion_secret", "shared-secret");
    vi.spyOn(authSession, "getAccessToken").mockReturnValue("sambee-browser-token");
  });

  afterEach(() => vi.restoreAllMocks());

  it("uses the scoped, authenticated v1 status endpoint and removes unknown response fields", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { ...rawStatus, local_working_path: "C:/private/report.docx", secret: "never-return" },
    });

    const result = await companionService.getNativeEditStatus(scope);

    expect(mockAxiosInstance.get).toHaveBeenCalledWith("/native-edit/v1/status", {
      headers: expect.objectContaining({
        "X-Companion-Secret": expect.any(String),
        "X-Companion-Timestamp": expect.any(String),
        Authorization: "Bearer sambee-browser-token",
      }),
      params: { account_id: "account-1", server_url: "https://sambee.example.com" },
    });
    expect(result.accountId).toBe("account-1");
    expect(result.sessions[0]?.originalName).toBe("report.docx");
    expect(result.sessions[0]?.appUse).toBe("in_use");
    expect(result.sessions[0]?.appNames).toEqual(["Microsoft Word"]);
    expect(result.storage?.actions[0]?.id).toBe("remove_stopped_local_copies");
    expect(result).not.toHaveProperty("local_working_path");
    expect(result.sessions[0]).not.toHaveProperty("secret");
    expect(result.pendingSyncCount).toBeUndefined();
  });

  it("parses optional pending_sync_count and rejects invalid values", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { ...rawStatus, pending_sync_count: 3 },
    });

    const parsed = await companionService.getNativeEditStatus(scope);
    expect(parsed.pendingSyncCount).toBe(3);

    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { ...rawStatus, pending_sync_count: -1 },
    });
    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "malformed" });
  });

  it.each([false, true])("waits for token renewal before sending status (aborted: %s)", async (aborted) => {
    let finishRefresh!: () => void;
    vi.spyOn(authSession, "refreshIfNeeded").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRefresh = resolve;
        })
    );
    const controller = new AbortController();
    const status = companionService.getNativeEditStatus(scope, { signal: controller.signal });
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();

    vi.mocked(authSession.getAccessToken).mockReturnValue("renewed-browser-token");
    if (aborted) controller.abort();
    finishRefresh();
    if (aborted) {
      await expect(status).rejects.toMatchObject({ name: "AbortError" });
      expect(mockAxiosInstance.get).not.toHaveBeenCalled();
    } else {
      mockAxiosInstance.get.mockResolvedValueOnce({ data: rawStatus });
      await status;
      expect(mockAxiosInstance.get).toHaveBeenCalledWith(
        "/native-edit/v1/status",
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer renewed-browser-token" }) })
      );
    }
  });

  it.each(["transient", "refresh-uncertain"] as const)(
    "uses a still-usable token when proactive renewal fails with %s, and rethrows when unusable",
    async (code) => {
      vi.spyOn(authSession, "refreshIfNeeded").mockRejectedValueOnce(new AuthSessionError(code, "Temporary failure"));
      vi.spyOn(authSession, "hasUsableAccessToken").mockReturnValueOnce(true);
      mockAxiosInstance.get.mockResolvedValueOnce({ data: rawStatus });

      await companionService.getNativeEditStatus(scope);
      expect(mockAxiosInstance.get).toHaveBeenCalledWith(
        "/native-edit/v1/status",
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer sambee-browser-token" }) })
      );

      vi.spyOn(authSession, "refreshIfNeeded").mockRejectedValueOnce(new AuthSessionError(code, "Temporary failure"));
      vi.spyOn(authSession, "hasUsableAccessToken").mockReturnValueOnce(false);
      await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code });
    }
  );

  it("rethrows reauthentication-required even if hasUsableAccessToken returns true", async () => {
    vi.spyOn(authSession, "refreshIfNeeded").mockRejectedValueOnce(
      new AuthSessionError("reauthentication-required", "OIDC sign-in is required.")
    );
    vi.spyOn(authSession, "hasUsableAccessToken").mockReturnValueOnce(true);

    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "reauthentication-required" });
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
  });

  it("rejects an account-mismatched status response", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { ...rawStatus, account_id: "another-account" },
    });

    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "scope_mismatch" });
  });

  it("rejects stale activity instead of treating it as current", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: { ...rawStatus, fresh_until: "2020-01-01T00:00:00Z" },
    });

    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "stale" });
  });

  it("sends session actions through the authenticated v1 action endpoint with per-action timeouts", async () => {
    mockAxiosInstance.post.mockResolvedValueOnce({
      data: {
        accepted: true,
        message: "Watching stopped.",
        smb_result_path: null,
        status: rawStatus,
      },
    });

    const result = await companionService.performNativeEditAction(scope, "session-1", "stop_watching");

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/native-edit/v1/sessions/session-1/action",
      {
        account_id: "account-1",
        server_url: "https://sambee.example.com",
        contract_version: 1,
        action: "stop_watching",
      },
      {
        headers: expect.objectContaining({
          "X-Companion-Secret": expect.any(String),
          "X-Companion-Timestamp": expect.any(String),
          Authorization: "Bearer sambee-browser-token",
        }),
        timeout: 30_000,
      }
    );
    expect(result.message).toBe("Watching stopped.");

    mockAxiosInstance.post.mockResolvedValueOnce({
      data: {
        accepted: true,
        message: "Published conflict copy.",
        smb_result_path: "docs/report (conflict copy).docx",
        status: rawStatus,
      },
    });
    const copyResult = await companionService.performNativeEditAction(scope, "session-1", "save_as_copy");
    expect(mockAxiosInstance.post).toHaveBeenLastCalledWith(
      "/native-edit/v1/sessions/session-1/action",
      expect.objectContaining({ action: "save_as_copy" }),
      expect.objectContaining({ timeout: 700_000 })
    );
    expect(copyResult.resultPath).toBe("docs/report (conflict copy).docx");
  });

  it("mints a single-use streaming download intent URL with the original SMB file name", async () => {
    mockAxiosInstance.post.mockResolvedValueOnce({
      data: { url: "/api/download-intents/intent-token-123" },
    });

    const result = await companionService.downloadNativeEditSnapshot(scope, {
      sessionId: "session-1",
      originalName: "Original Report.docx",
    });

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/native-edit/v1/sessions/session-1/download-intent",
      {
        account_id: "account-1",
        server_url: "https://sambee.example.com",
        contract_version: 1,
      },
      {
        headers: expect.objectContaining({
          "X-Companion-Secret": expect.any(String),
          "X-Companion-Timestamp": expect.any(String),
          Authorization: "Bearer sambee-browser-token",
        }),
        timeout: 30_000,
      }
    );
    expect(result).toEqual({
      url: "http://localhost:21549/api/download-intents/intent-token-123",
      fileName: "Original Report.docx",
    });

    mockAxiosInstance.post.mockResolvedValueOnce({
      data: { url: "https://evil.example/steal" },
    });
    await expect(
      companionService.downloadNativeEditSnapshot(scope, {
        sessionId: "session-1",
        originalName: "Original Report.docx",
      })
    ).rejects.toMatchObject({ code: "malformed" });
  });

  it("rejects application paths instead of returning them as display names", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: {
        ...rawStatus,
        sessions: [{ ...rawStatus.sessions[0], app_names: ["C:\\Users\\private\\WINWORD.EXE"] }],
      },
    });

    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "malformed" });
  });

  it("rejects a destructive storage action without a required confirmation", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: {
        ...rawStatus,
        storage: {
          ...rawStatus.storage,
          actions: [{ ...rawStatus.storage.actions[0], confirmation_required: false }],
        },
      },
    });

    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "malformed" });
  });

  it("rejects inconsistent in-use app status without display names", async () => {
    mockAxiosInstance.get.mockResolvedValueOnce({
      data: {
        ...rawStatus,
        sessions: [{ ...rawStatus.sessions[0], app_names: [] }],
      },
    });

    await expect(companionService.getNativeEditStatus(scope)).rejects.toMatchObject({ code: "malformed" });
  });

  it("sends only a Companion-declared global storage action and parses safe results", async () => {
    mockAxiosInstance.post.mockResolvedValueOnce({
      data: {
        accepted: true,
        message: "Removed 1 stopped local copy and kept 1 copy.",
        outcomes: [
          {
            session_id: "session-1",
            original_name: "report.docx",
            result: "removed",
            reason_code: null,
            reason: "The copy was stopped and confirmed clean.",
          },
          {
            session_id: "session-2",
            original_name: "draft.docx",
            result: "kept",
            reason_code: "needs_attention",
            reason: "The local edit needs attention.",
          },
        ],
        status: rawStatus,
      },
    });

    const result = await companionService.performNativeEditStorageAction(scope, "remove_stopped_local_copies");

    expect(mockAxiosInstance.post).toHaveBeenCalledWith(
      "/native-edit/v1/storage/action",
      {
        account_id: "account-1",
        server_url: "https://sambee.example.com",
        contract_version: 1,
        action: "remove_stopped_local_copies",
      },
      {
        headers: expect.objectContaining({
          "X-Companion-Secret": expect.any(String),
          "X-Companion-Timestamp": expect.any(String),
          Authorization: "Bearer sambee-browser-token",
        }),
        timeout: 60_000,
      }
    );
    expect(result.outcomes).toEqual([
      {
        sessionId: "session-1",
        originalName: "report.docx",
        result: "removed",
        reasonCode: null,
        reason: "The copy was stopped and confirmed clean.",
      },
      {
        sessionId: "session-2",
        originalName: "draft.docx",
        result: "kept",
        reasonCode: "needs_attention",
        reason: "The local edit needs attention.",
      },
    ]);
  });

  it("requires a current Sambee access token for every localhost native-edit operation", async () => {
    vi.mocked(authSession.getAccessToken).mockReturnValue(null);

    const attempts = [
      () => companionService.getNativeEditStatus(scope),
      () => companionService.performNativeEditAction(scope, "session-1", "stop_watching"),
      () => companionService.performNativeEditStorageAction(scope, "remove_stopped_local_copies"),
      () =>
        companionService.downloadNativeEditSnapshot(scope, {
          sessionId: "session-1",
          originalName: "report.docx",
        }),
    ];

    for (const attempt of attempts) {
      await expect(attempt()).rejects.toMatchObject({
        code: "authentication_required",
        message: "Sign in to Sambee again before accessing Companion native-edit status or recovery.",
      });
    }
    expect(mockAxiosInstance.get).not.toHaveBeenCalled();
    expect(mockAxiosInstance.post).not.toHaveBeenCalled();
    expect(authSession.getAccessToken).toHaveBeenCalledTimes(attempts.length);
  });

  it("rejects a storage outcome that exposes a local path as a file name", async () => {
    mockAxiosInstance.post.mockResolvedValueOnce({
      data: {
        accepted: true,
        message: null,
        outcomes: [
          {
            session_id: "session-1",
            original_name: "C:\\Users\\private\\report.docx",
            result: "kept",
            reason: "The local edit needs attention.",
          },
        ],
        status: rawStatus,
      },
    });

    await expect(companionService.performNativeEditStorageAction(scope, "remove_stopped_local_copies")).rejects.toMatchObject({
      code: "malformed",
    });
  });
});
