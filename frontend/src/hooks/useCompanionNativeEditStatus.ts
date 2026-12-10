import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type AuthIdentity, authSession } from "../services/authSession";
import companionService, {
  assertCompanionNativeEditStatusCurrent,
  CompanionNativeEditResponseError,
  hasStoredSecret,
  isCompanionPairingRejected,
} from "../services/companion";
import { getCurrentSambeeServerUrl } from "../services/sambeeServerScope";
import { isApiError } from "../types";
import {
  COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
  type CompanionNativeEditActionId,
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
  scope: { accountId: string; serverUrl: string } | null;
  loading: boolean;
  nativeSmbEditCapability: NativeSmbEditCapability;
  getNativeSmbEditCapability(connectionId: string): NativeSmbEditCapability;
  refresh(options?: { includeAppUse?: boolean }): Promise<void>;
  performAction(sessionId: string, action: CompanionNativeEditActionId): Promise<CompanionNativeEditActionResult>;
  performStorageAction(action: CompanionNativeEditStorageActionId): Promise<CompanionNativeEditStorageActionResult>;
  download(sessionId: string): Promise<CompanionNativeEditDownload>;
}

type StatusFailure = "unreachable" | "pairing_required" | "update_required" | "unavailable" | null;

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

function classifyStatusFailure(error: unknown): { kind: Exclude<StatusFailure, null>; reason: string } {
  if (isCompanionPairingRejected(error)) {
    return { kind: "pairing_required", reason: apiErrorReason(error) ?? "The saved Companion pairing needs repair." };
  }
  if (error instanceof CompanionNativeEditResponseError) {
    if (error.code === "contract_mismatch") return { kind: "update_required", reason: error.message };
    if (error.code === "authentication_required") return { kind: "unavailable", reason: error.message };
    return { kind: "unavailable", reason: error.message };
  }
  if (isApiError(error)) {
    const status = error.response?.status;
    if (!status) return { kind: "unreachable", reason: "Sambee Companion could not be reached." };
    if (status === 404 || status === 405 || status === 501) {
      return { kind: "update_required", reason: "Sambee Companion does not report automatic native-edit status." };
    }
    return { kind: "unavailable", reason: apiErrorReason(error) ?? "Sambee Companion status is unavailable." };
  }
  return { kind: "unreachable", reason: apiErrorReason(error) ?? "Sambee Companion could not be reached." };
}

export function deriveCompanionNativeEditDisplayStatus(
  companionStatus: CompanionStatus,
  activity: CompanionNativeEditStatus | null,
  failure: StatusFailure
): CompanionNativeEditConnectionView {
  if (activity?.connection.state === "connected" && failure === null) {
    const needsAttention = activity.sessions.find(
      (session) => session.state === "needs_attention" || session.syncPhase === "needs_attention"
    );
    if (needsAttention) {
      const reason = needsAttention.reason || "A native edit needs attention.";
      return { status: "needs_attention", reason };
    }
    if (activity.sessions.some((session) => session.state === "syncing" || session.syncPhase === "publishing")) {
      return { status: "syncing", reason: "Companion is syncing a saved local change." };
    }
    const waiting = activity.sessions.find(
      (session) => session.state === "waiting_to_sync" || session.syncPhase === "waiting" || session.syncPhase === "capturing"
    );
    if (waiting) {
      const reason = waiting.reason || "A saved local change is waiting to sync.";
      return { status: "waiting", reason };
    }
    if (activity.sessions.some((session) => session.observationState === "watching")) {
      return { status: "watching", reason: "Companion is watching a local working copy." };
    }
    return { status: "ready", reason: "Companion has no pending sync work." };
  }

  if (activity && failure === null) {
    if (activity.connection.state === "unpaired") return { status: "not_paired", reason: activity.connection.reason };
    if (activity.connection.state === "pairing_required") {
      return { status: "pairing_required", reason: activity.connection.reason };
    }
    if (activity.connection.state === "update_required") {
      return { status: "update_required", reason: activity.connection.reason };
    }
    return { status: "unavailable", reason: activity.connection.reason };
  }

  if (failure === "pairing_required") return { status: "pairing_required", reason: "Pair this browser with Sambee Companion again." };
  if (failure === "update_required")
    return { status: "update_required", reason: "Update Sambee Companion to show current native-edit status." };
  if (failure === "unreachable") return { status: "unreachable", reason: "Sambee Companion could not be reached." };
  if (failure === "unavailable") return { status: "unavailable", reason: "Current Companion activity is unavailable." };

  if (companionStatus === "update_required") {
    return { status: "update_required", reason: "Sambee and Companion use incompatible protocol versions." };
  }
  if (companionStatus === "needs_repair" || companionStatus === "pending_local_approval") {
    return { status: "pairing_required", reason: "Pairing or local approval is required." };
  }
  if (companionStatus === "unavailable" || companionStatus === "reconnecting") {
    return hasStoredSecret()
      ? { status: "unreachable", reason: "A saved pairing exists, but Sambee Companion could not be reached." }
      : { status: "not_paired", reason: "This browser is not paired with Sambee Companion." };
  }
  if (companionStatus === "unpaired") {
    return { status: "not_paired", reason: "This browser is not paired with Sambee Companion." };
  }
  if (companionStatus === "paired") return { status: "checking", reason: "Checking Companion activity." };
  return { status: "checking", reason: "Checking Sambee Companion availability." };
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

export function deriveNativeSmbEditConnectionCapability(
  activity: CompanionNativeEditStatus | null,
  platform: CompanionDesktopPlatform | null,
  connectionId: string
): NativeSmbEditCapability {
  const globalCapability = deriveNativeSmbEditCapability(activity, platform);
  if (globalCapability.state !== "supported") return globalCapability;
  const connection = activity?.connectionCapabilities.find((candidate) => candidate.connectionId === connectionId);
  if (!connection) return globalCapability;
  if (connection.automaticSync && connection.serverContractVersion === COMPANION_NATIVE_EDIT_CONTRACT_VERSION) {
    return {
      state: "supported",
      contractVersion: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
      reason: connection.reason,
    };
  }
  return { state: "unavailable", code: connection.reasonCode, reason: connection.reason };
}

function identityMatches(left: AuthIdentity, right: AuthIdentity): boolean {
  return left.epoch === right.epoch && left.userId === right.userId;
}

export function useCompanionNativeEditStatus(companion: CompanionConnectionSnapshot, enabled = true): UseCompanionNativeEditStatusResult {
  const [identity, setIdentity] = useState(() => authSession.getIdentity());
  const [activity, setActivity] = useState<CompanionNativeEditStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<StatusFailure>(null);
  const [failureReason, setFailureReason] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const serverUrl = getCurrentSambeeServerUrl();
  const scope = useMemo(
    () => (enabled && identity.userId ? { accountId: identity.userId, serverUrl } : null),
    [enabled, identity.userId, serverUrl]
  );

  useEffect(() => {
    return authSession.subscribeToIdentity((nextIdentity) => {
      requestIdRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
      setIdentity(nextIdentity);
      setActivity(null);
      setFailure(null);
      setFailureReason(null);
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
        setActivity(null);
        setLoading(false);
        setFailure(null);
        setFailureReason(null);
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
        setActivity(next);
        setFailure(null);
        setFailureReason(null);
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
        setActivity(null);
        setFailure(classified.kind);
        setFailureReason(classified.reason);
      } finally {
        if (mountedRef.current && requestId === requestIdRef.current) setLoading(false);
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
        pollTimer = window.setInterval(() => void requestStatus(), STATUS_POLL_INTERVAL_MS);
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
        setActivity(null);
        setFailure("unavailable");
        setFailureReason("The Companion status response is stale.");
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
    async (sessionId: string, action: CompanionNativeEditActionId) => {
      if (!scope) throw new Error("No authenticated Companion status scope is available.");
      const session =
        activity?.sessions.find((candidate) => candidate.sessionId === sessionId) ??
        activity?.recentSessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session?.actions.some((candidate) => candidate.id === action && candidate.safe)) {
        throw new Error("Companion did not declare this action safe for the current session.");
      }
      const requestIdentity = authSession.getIdentity();
      const result = await companionService.performNativeEditAction(scope, sessionId, action);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the action completed.");
      }
      if (result.status) {
        assertCompanionNativeEditStatusCurrent(result.status, scope);
        setActivity(result.status);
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
      const session =
        activity?.sessions.find((candidate) => candidate.sessionId === sessionId) ??
        activity?.recentSessions.find((candidate) => candidate.sessionId === sessionId);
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
      if (!activity?.storage?.actions.some((candidate) => candidate.id === action && candidate.safe)) {
        throw new Error("Companion did not declare this storage action safe.");
      }
      const requestIdentity = authSession.getIdentity();
      const result = await companionService.performNativeEditStorageAction(scope, action);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the storage action completed.");
      }
      if (result.status) {
        assertCompanionNativeEditStatusCurrent(result.status, scope);
        setActivity(result.status);
      } else {
        await requestStatus();
      }
      return result;
    },
    [activity, requestStatus, scope]
  );

  const display = deriveCompanionNativeEditDisplayStatus(companion.status, activity, failure);
  if (activity && failure === null) {
    // A current response is authoritative, including a connection-specific reason.
  } else if (failureReason && failure !== null) {
    display.reason = failureReason;
  }
  const desktopPlatform = getCompanionDesktopPlatform();
  const nativeSmbEditCapability = useMemo(
    () => deriveNativeSmbEditCapability(activity, desktopPlatform, display.reason),
    [activity, desktopPlatform, display.reason]
  );
  const getNativeSmbEditCapability = useCallback(
    (connectionId: string) => deriveNativeSmbEditConnectionCapability(activity, desktopPlatform, connectionId),
    [activity, desktopPlatform]
  );

  return {
    status: display,
    activity,
    scope,
    loading: loading || companion.loading,
    nativeSmbEditCapability,
    getNativeSmbEditCapability,
    refresh,
    performAction,
    performStorageAction,
    download,
  };
}
