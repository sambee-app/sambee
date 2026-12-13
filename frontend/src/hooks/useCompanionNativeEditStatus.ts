import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AuthIdentity, authSession } from "../services/authSession";
import companionService, {
  assertCompanionNativeEditStatusCurrent,
  CompanionNativeEditResponseError,
  hasStoredSecret,
  isCompanionPairingRejected,
} from "../services/companion";
import { getCurrentSambeeServerUrl, normalizeSambeeServerUrl } from "../services/sambeeServerScope";
import { isApiError } from "../types";
import {
  COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
  type CompanionNativeEditActionId,
  type CompanionNativeEditActionOptions,
  type CompanionNativeEditActionResult,
  type CompanionNativeEditDownload,
  type CompanionNativeEditStatus,
  type CompanionNativeEditStorageActionId,
  type CompanionNativeEditStorageActionResult,
  NATIVE_SMB_UNSUPPORTED_PLATFORM_MESSAGE,
  type NativeSmbEditCapability,
} from "../types/companionNativeEdit";
import { type CompanionDesktopPlatform, getCompanionDesktopPlatform } from "../utils/platform";
import type { CompanionStatus } from "./useCompanion";

export type CompanionNativeEditDisplayStatus =
  | "needs_attention"
  | "syncing"
  | "waiting"
  | "watching"
  | "ready"
  | "not_paired"
  | "unreachable"
  | "pairing_required"
  | "update_required"
  | "checking"
  | "unavailable";

export interface CompanionNativeEditConnectionView {
  status: CompanionNativeEditDisplayStatus;
  reasonCode?: string;
  reason: string;
}

interface CompanionConnectionSnapshot {
  status: CompanionStatus;
  refresh: () => Promise<void>;
  loading: boolean;
}

export interface UseCompanionNativeEditStatusResult {
  status: CompanionNativeEditConnectionView;
  activity: CompanionNativeEditStatus | null;
  lastKnownActivity: CompanionNativeEditStatus | null;
  scope: { accountId: string; serverUrl: string } | null;
  loading: boolean;
  nativeSmbEditCapability: NativeSmbEditCapability;
  refresh(options?: { includeAppUse?: boolean }): Promise<void>;
  performAction(
    sessionId: string,
    action: CompanionNativeEditActionId,
    options?: CompanionNativeEditActionOptions
  ): Promise<CompanionNativeEditActionResult>;
  performStorageAction(action: CompanionNativeEditStorageActionId): Promise<CompanionNativeEditStorageActionResult>;
  download(sessionId: string): Promise<CompanionNativeEditDownload>;
}

type StatusFailure = "unreachable" | "pairing_required" | "update_required" | "unavailable" | null;
type StatusFailureDetails = { kind: Exclude<StatusFailure, null>; reason: string; retainSnapshot?: boolean };

const STATUS_POLL_INTERVAL_MS = 5_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function apiErrorReason(error: unknown): string | null {
  if (!isApiError(error)) return error instanceof Error && error.message ? error.message : null;
  const detail = error.response?.data?.detail;
  if (typeof detail === "string") return detail;
  if (
    typeof detail === "object" &&
    detail !== null &&
    "message" in detail &&
    typeof detail.message === "string" &&
    detail.message.length > 0
  ) {
    return detail.message;
  }
  return typeof error.response?.data?.code === "string" ? error.response.data.code : null;
}

function classifyStatusFailure(error: unknown): StatusFailureDetails {
  if (isCompanionPairingRejected(error)) {
    return { kind: "pairing_required", reason: apiErrorReason(error) ?? "The saved Companion pairing needs repair." };
  }
  if (error instanceof CompanionNativeEditResponseError) {
    if (error.code === "contract_mismatch") return { kind: "update_required", reason: error.message };
    return { kind: "unavailable", reason: error.message, retainSnapshot: error.code === "stale" };
  }
  if (isApiError(error)) {
    const status = error.response?.status;
    if ("code" in error && (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT")) {
      return { kind: "unavailable", reason: "The Companion activity request timed out.", retainSnapshot: true };
    }
    if (!status) return { kind: "unreachable", reason: "Sambee Companion could not be reached.", retainSnapshot: true };
    if (status === 404 || status === 405 || status === 501) {
      return { kind: "update_required", reason: "Sambee Companion does not report automatic native-edit status." };
    }
    return {
      kind: "unavailable",
      reason: apiErrorReason(error) ?? "Sambee Companion status is unavailable.",
      retainSnapshot: status >= 500,
    };
  }
  return { kind: "unreachable", reason: apiErrorReason(error) ?? "Sambee Companion could not be reached.", retainSnapshot: true };
}

function requireCurrentActivity(
  activity: CompanionNativeEditStatus | null,
  scope: NonNullable<UseCompanionNativeEditStatusResult["scope"]>
): CompanionNativeEditStatus {
  if (!activity) throw new CompanionNativeEditResponseError("stale", "Refresh Background sync before trying this action again.");
  assertCompanionNativeEditStatusCurrent(activity, scope);
  return activity;
}

export function deriveCompanionNativeEditDisplayStatus(
  companionStatus: CompanionStatus,
  activity: CompanionNativeEditStatus | null,
  failure: StatusFailure
): CompanionNativeEditConnectionView {
  if (activity?.connection.state === "connected" && failure === null) {
    const allActive = [...activity.sessions, ...(activity.storage?.retainedCopies ?? [])];
    const needsAttention = allActive.find((session) => session.state === "needs_attention" || session.syncPhase === "needs_attention");
    if (activity.overallStatus === "needs_attention" || needsAttention) {
      const reason = needsAttention?.reason || "A native edit needs attention.";
      return { status: "needs_attention", reasonCode: needsAttention?.reasonCode ?? "needs_attention", reason };
    }
    if (
      activity.overallStatus === "syncing" ||
      allActive.some((session) => session.state === "syncing" || session.syncPhase === "publishing")
    ) {
      return { status: "syncing", reasonCode: "syncing", reason: "Companion is syncing a saved local change." };
    }
    const waiting = allActive.find(
      (session) => session.state === "waiting_to_sync" || session.syncPhase === "waiting" || session.syncPhase === "capturing"
    );
    if (activity.overallStatus === "waiting" || waiting) {
      const reason = waiting?.reason || "A saved local change is waiting to sync.";
      return { status: "waiting", reasonCode: waiting?.reasonCode ?? "waiting_to_sync", reason };
    }
    if (activity.overallStatus === "watching" || allActive.some((session) => session.observationState === "watching")) {
      return { status: "watching", reasonCode: "watching", reason: "Companion is watching a local working copy." };
    }
    return { status: "ready", reasonCode: "ready", reason: "Companion has no pending sync work." };
  }

  if (activity && failure === null) {
    if (activity.connection.state === "unpaired") {
      return { status: "not_paired", reasonCode: activity.connection.reasonCode, reason: activity.connection.reason };
    }
    if (activity.connection.state === "pairing_required") {
      return { status: "pairing_required", reasonCode: activity.connection.reasonCode, reason: activity.connection.reason };
    }
    if (activity.connection.state === "update_required") {
      return {
        status: "update_required",
        reasonCode: activity.capability.reasonCode || activity.connection.reasonCode,
        reason: activity.connection.reason,
      };
    }
    return {
      status: "unavailable",
      reasonCode: activity.capability.reasonCode || activity.connection.reasonCode,
      reason: activity.connection.reason,
    };
  }

  if (failure === "pairing_required") {
    return { status: "pairing_required", reasonCode: "pairing_required", reason: "Pair this browser with Sambee Companion again." };
  }
  if (failure === "update_required") {
    return {
      status: "update_required",
      reasonCode: "update_required",
      reason: "Update Sambee Companion to show current native-edit status.",
    };
  }
  if (failure === "unreachable") {
    return { status: "unreachable", reasonCode: "unreachable", reason: "Sambee Companion could not be reached." };
  }
  if (failure === "unavailable") {
    return { status: "unavailable", reasonCode: "unavailable", reason: "Current Companion activity is unavailable." };
  }

  if (companionStatus === "update_required") {
    return {
      status: "update_required",
      reasonCode: "update_required",
      reason: "Sambee and Companion use incompatible protocol versions.",
    };
  }
  if (companionStatus === "needs_repair" || companionStatus === "pending_local_approval") {
    return { status: "pairing_required", reasonCode: "pairing_required", reason: "Pairing or local approval is required." };
  }
  if (companionStatus === "unavailable" || companionStatus === "reconnecting") {
    return hasStoredSecret()
      ? {
          status: "unreachable",
          reasonCode: "unreachable",
          reason: "A saved pairing exists, but Sambee Companion could not be reached.",
        }
      : { status: "not_paired", reasonCode: "not_paired", reason: "This browser is not paired with Sambee Companion." };
  }
  if (companionStatus === "unpaired") {
    return { status: "not_paired", reasonCode: "not_paired", reason: "This browser is not paired with Sambee Companion." };
  }
  if (companionStatus === "paired") {
    return { status: "checking", reasonCode: "checking", reason: "Checking Companion activity." };
  }
  return { status: "checking", reasonCode: "checking", reason: "Checking Sambee Companion availability." };
}

export function deriveNativeSmbEditCapability(
  activity: CompanionNativeEditStatus | null,
  platform: CompanionDesktopPlatform | null,
  fallbackReason = "Checking the automatic native-edit contract."
): NativeSmbEditCapability {
  if (platform !== "windows") {
    return {
      state: "unavailable",
      code: "unsupported_platform",
      reason: NATIVE_SMB_UNSUPPORTED_PLATFORM_MESSAGE,
    };
  }
  if (!activity) return { state: "checking", reason: fallbackReason };
  if (
    activity.capability.automaticSync &&
    activity.capability.platform === "windows" &&
    activity.capability.serverContractVersion === COMPANION_NATIVE_EDIT_CONTRACT_VERSION &&
    activity.capability.companionContractVersion === COMPANION_NATIVE_EDIT_CONTRACT_VERSION
  ) {
    return {
      state: "supported",
      contractVersion: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
      reason: activity.capability.reason,
    };
  }
  return {
    state: "unavailable",
    code: activity.capability.reasonCode,
    reason: activity.capability.reason,
  };
}

function identityMatches(left: AuthIdentity, right: AuthIdentity): boolean {
  return left.epoch === right.epoch && left.userId === right.userId;
}

export function useCompanionNativeEditStatus(companion: CompanionConnectionSnapshot, enabled = true): UseCompanionNativeEditStatusResult {
  const [identity, setIdentity] = useState(() => authSession.getIdentity());
  const [snapshot, setSnapshot] = useState<CompanionNativeEditStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<StatusFailureDetails | null>(null);
  const requestIdRef = useRef(0);
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const serverUrl = getCurrentSambeeServerUrl();
  const scope = useMemo(
    () => (enabled && identity.userId ? { accountId: identity.userId, serverUrl } : null),
    [enabled, identity.userId, serverUrl]
  );
  const scopedSnapshot =
    companion.status === "paired" &&
    scope &&
    snapshot?.accountId === scope.accountId &&
    normalizeSambeeServerUrl(snapshot.serverUrl) === scope.serverUrl
      ? snapshot
      : null;
  const activity = failure === null ? scopedSnapshot : null;
  const lastKnownActivity = failure?.retainSnapshot && scopedSnapshot?.connection.state === "connected" ? scopedSnapshot : null;

  useEffect(() => {
    return authSession.subscribeToIdentity((nextIdentity) => {
      requestIdRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
      setIdentity(nextIdentity);
      setSnapshot(null);
      setFailure(null);
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      requestRef.current?.abort();
    };
  }, []);

  const requestStatus = useCallback(
    async (options?: { includeAppUse?: boolean }) => {
      if (!enabled || companion.status !== "paired" || !scope) {
        requestRef.current?.abort();
        requestRef.current = null;
        setSnapshot(null);
        setLoading(false);
        setFailure(null);
        return;
      }

      const requestIdentity = authSession.getIdentity();
      if (requestIdentity.userId !== scope.accountId || !identityMatches(requestIdentity, identity)) return;
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      const requestId = ++requestIdRef.current;
      setLoading(true);
      try {
        const next = await companionService.getNativeEditStatus(scope, {
          signal: controller.signal,
          ...(options?.includeAppUse ? { includeAppUse: true } : {}),
        });
        assertCompanionNativeEditStatusCurrent(next, scope);
        const currentIdentity = authSession.getIdentity();
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          requestId !== requestIdRef.current ||
          !identityMatches(currentIdentity, requestIdentity) ||
          currentIdentity.userId !== scope.accountId
        ) {
          return;
        }
        setSnapshot(next);
        setFailure(null);
      } catch (error) {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          requestId !== requestIdRef.current ||
          (typeof error === "object" && error !== null && "name" in error && error.name === "CanceledError")
        ) {
          return;
        }
        const classified = classifyStatusFailure(error);
        if (!classified.retainSnapshot) setSnapshot(null);
        setFailure(classified);
      } finally {
        if (mountedRef.current && requestId === requestIdRef.current) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [companion.status, enabled, identity, scope]
  );

  const refresh = useCallback(
    async (options?: { includeAppUse?: boolean }) => {
      await companion.refresh();
      await requestStatus(options);
    },
    [companion.refresh, requestStatus]
  );

  useEffect(() => {
    if (!enabled) return;
    void requestStatus();

    let pollTimer: number | null = null;
    const clearPoll = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };
    const startPoll = () => {
      clearPoll();
      if (companion.status === "paired" && document.visibilityState !== "hidden") {
        pollTimer = window.setInterval(() => {
          if (!requestRef.current) void requestStatus();
        }, STATUS_POLL_INTERVAL_MS);
      }
    };
    const handleFocus = () => {
      if (document.visibilityState !== "hidden") {
        void refresh();
        startPoll();
      }
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        clearPoll();
        requestRef.current?.abort();
      } else {
        void refresh();
        startPoll();
      }
    };
    startPoll();
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      clearPoll();
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [companion.status, enabled, refresh, requestStatus]);

  useEffect(() => {
    if (!activity) return;
    const remaining = Date.parse(activity.freshUntil) - Date.now();
    if (remaining > MAX_TIMEOUT_MS) return;
    const timer = window.setTimeout(
      () => {
        if (!mountedRef.current) return;
        setFailure(
          (current) => current ?? { kind: "unavailable", reason: "The Companion status response is stale.", retainSnapshot: true }
        );
      },
      Math.max(0, remaining)
    );
    return () => window.clearTimeout(timer);
  }, [activity]);

  useEffect(() => {
    if (!enabled || !activity?.sessions.some((session) => session.appUse === "checking")) return;
    const timer = window.setTimeout(() => {
      if (mountedRef.current && document.visibilityState !== "hidden") {
        void requestStatus();
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [activity, enabled, requestStatus]);

  const performAction = useCallback(
    async (sessionId: string, action: CompanionNativeEditActionId, options?: CompanionNativeEditActionOptions) => {
      if (!scope) throw new Error("No authenticated Companion status scope is available.");
      const current = requireCurrentActivity(activity, scope);
      const session =
        current.sessions.find((candidate) => candidate.sessionId === sessionId) ??
        current.storage?.retainedCopies.find((candidate) => candidate.sessionId === sessionId) ??
        current.recentSessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session?.actions.some((candidate) => candidate.id === action && candidate.safe)) {
        throw new Error("Companion did not declare this action safe for the current session.");
      }
      const requestIdentity = authSession.getIdentity();
      const result = await companionService.performNativeEditAction(scope, sessionId, action, options);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the action completed.");
      }
      if (result.status) {
        assertCompanionNativeEditStatusCurrent(result.status, scope);
        setSnapshot(result.status);
      } else {
        await requestStatus();
      }
      return result;
    },
    [activity, requestStatus, scope]
  );

  const download = useCallback(
    async (sessionId: string) => {
      if (!scope) throw new Error("No authenticated Companion status scope is available.");
      const current = requireCurrentActivity(activity, scope);
      const session =
        current.sessions.find((candidate) => candidate.sessionId === sessionId) ??
        current.storage?.retainedCopies.find((candidate) => candidate.sessionId === sessionId) ??
        current.recentSessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session?.actions.some((candidate) => candidate.id === "download_edited_copy" && candidate.safe)) {
        throw new Error("Companion did not declare an edited-copy download safe for the current session.");
      }
      const requestIdentity = authSession.getIdentity();
      const result = await companionService.downloadNativeEditSnapshot(scope, session);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the download completed.");
      }
      return result;
    },
    [activity, scope]
  );

  const performStorageAction = useCallback(
    async (action: CompanionNativeEditStorageActionId) => {
      if (!scope) throw new Error("No authenticated Companion status scope is available.");
      const current = requireCurrentActivity(activity, scope);
      if (!current.storage?.actions.some((candidate) => candidate.id === action && candidate.safe)) {
        throw new Error("Companion did not declare this storage action safe.");
      }
      const requestIdentity = authSession.getIdentity();
      const result = await companionService.performNativeEditStorageAction(scope, action);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the storage action completed.");
      }
      if (result.status) {
        assertCompanionNativeEditStatusCurrent(result.status, scope);
        setSnapshot(result.status);
      } else {
        await requestStatus();
      }
      return result;
    },
    [activity, requestStatus, scope]
  );

  const isChecking = loading || companion.loading;
  let display = deriveCompanionNativeEditDisplayStatus(companion.status, activity, failure?.kind ?? null);
  if (display.status === "checking" && !isChecking) {
    display = { status: "unavailable", reasonCode: "unavailable", reason: "Sambee could not load edit or sync activity." };
  } else if (failure) {
    display.reason = failure.reason;
  }
  const desktopPlatform = getCompanionDesktopPlatform();
  const nativeSmbEditCapability = useMemo(
    () => deriveNativeSmbEditCapability(activity, desktopPlatform, display.reason),
    [activity, desktopPlatform, display.reason]
  );

  return {
    status: display,
    activity,
    lastKnownActivity,
    scope,
    loading: isChecking,
    nativeSmbEditCapability,
    refresh,
    performAction,
    performStorageAction,
    download,
  };
}
