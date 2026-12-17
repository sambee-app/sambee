import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type AuthIdentity, AuthSessionError, authSession } from "../services/authSession";
import companionService, {
  assertCompanionNativeEditStatusCurrent,
  CompanionNativeEditResponseError,
  hasStoredSecret,
  isCompanionPairingRejected,
  isCompanionTimestampRejected,
} from "../services/companion";
import { companionSession } from "../services/companionSession";
import { logger } from "../services/logger";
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
import { healthRequest } from "./healthPolling";
import { hasPollingGap, POLLING_RECOVERY_MS, readPollingClock } from "./pollingRecovery";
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
  toolbar: {
    status: CompanionNativeEditDisplayStatus;
    headline: string;
    pendingSyncCount: number | null;
    refreshing: boolean;
  };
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
type ConfirmedStatus = { activity: CompanionNativeEditStatus; pairingRevision: number };
type ToolbarRecovery = { confirmed: ConfirmedStatus; until: number | null; remainingMs: number };
type ObservedStatus = {
  confirmed: ConfirmedStatus | null;
  failure: StatusFailureDetails | null;
  recovery: ToolbarRecovery | null;
};

const EMPTY_STATUS: ObservedStatus = { confirmed: null, failure: null, recovery: null };
const STATUS_POLL_INTERVAL_MS = 5_000;
const STATUS_REQUEST_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const CONTRACT_UNAVAILABLE_REASON = "contract_unavailable";
const SERVER_BEARER_UNVERIFIED_CODE = "native_edit_bearer_invalid";
const SERVER_CONTRACT_REDIRECTED_REASON = "server_contract_redirected";

const subscribeCompanion = (listener: () => void) => companionSession.subscribe(listener);
const getCompanionPairingRevision = () => companionSession.getPairingRevision();

function isTransientBackendUnavailable(status: CompanionNativeEditStatus): boolean {
  return (
    status.connection.state === "unavailable" &&
    status.connection.reasonCode === CONTRACT_UNAVAILABLE_REASON &&
    status.capability.reasonCode !== SERVER_CONTRACT_REDIRECTED_REASON
  );
}

function isToolbarInForeground(): boolean {
  return document.visibilityState !== "hidden" && document.hasFocus();
}

function remainingRecoveryMs(recovery: ToolbarRecovery, nowElapsed: number, sleepGap: boolean, lastTickElapsed: number): number {
  if (recovery.until === null) return recovery.remainingMs;
  const elapsedAtPause = sleepGap ? lastTickElapsed : nowElapsed;
  return Math.min(recovery.remainingMs, Math.max(0, recovery.until - elapsedAtPause));
}

function retainToolbarStatus(
  { confirmed, failure, recovery }: ObservedStatus,
  nowElapsed: number,
  foreground: boolean,
  canStart: boolean,
  sleepGap = false,
  lastTickElapsed = nowElapsed
): ToolbarRecovery | null {
  if (recovery) {
    if (!foreground) {
      if (recovery.until === null) return recovery;
      // The window can stay visible and keep polling while another app has focus.
      const remainingMs = remainingRecoveryMs(recovery, nowElapsed, sleepGap, lastTickElapsed);
      return remainingMs > 0 ? { ...recovery, until: null, remainingMs } : null;
    }
    if (recovery.until === null) {
      return { ...recovery, until: nowElapsed + recovery.remainingMs };
    }
    if (sleepGap) {
      const remainingMs = remainingRecoveryMs(recovery, nowElapsed, true, lastTickElapsed);
      return remainingMs > 0 ? { ...recovery, until: nowElapsed + remainingMs, remainingMs } : null;
    }
    return recovery;
  }
  if (!canStart || failure || confirmed?.activity.connection.state !== "connected") return null;
  return { confirmed, until: foreground ? nowElapsed + POLLING_RECOVERY_MS : null, remainingMs: POLLING_RECOVERY_MS };
}

function scopeActivity(
  status: CompanionStatus,
  scope: UseCompanionNativeEditStatusResult["scope"],
  snapshot?: CompanionNativeEditStatus
): CompanionNativeEditStatus | null {
  return status === "paired" &&
    scope &&
    snapshot?.accountId === scope.accountId &&
    normalizeSambeeServerUrl(snapshot.serverUrl) === scope.serverUrl
    ? snapshot
    : null;
}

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
  if (isCompanionTimestampRejected(error)) {
    return { kind: "unavailable", reason: "The Companion status request expired. Retry to get the current status.", retainSnapshot: true };
  }
  if (error instanceof AuthSessionError) {
    if (error.code === "transient" || error.code === "refresh-uncertain") {
      return {
        kind: "unavailable",
        reason: "Sambee could not refresh your session. Check your connection and try again.",
        retainSnapshot: true,
      };
    }
    return { kind: "unavailable", reason: "Sign in to Sambee again to check Companion activity." };
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return { kind: "unavailable", reason: "The Companion activity request timed out.", retainSnapshot: true };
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
      retainSnapshot: status >= 500 || (status === 401 && error.response?.data?.code === SERVER_BEARER_UNVERIFIED_CODE),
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
  const [{ confirmed, failure, recovery }, setObserved] = useState(EMPTY_STATUS);
  const [loading, setLoading] = useState(false);
  const pairingRevision = useSyncExternalStore(subscribeCompanion, getCompanionPairingRevision);
  const requestIdRef = useRef(0);
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const lastPollTick = useRef(readPollingClock());
  const serverUrl = getCurrentSambeeServerUrl();
  const scope = useMemo(
    () => (enabled && identity.userId ? { accountId: identity.userId, serverUrl } : null),
    [enabled, identity.userId, serverUrl]
  );
  const currentConfirmed = confirmed?.pairingRevision === pairingRevision ? confirmed : null;
  const scopedSnapshot = scopeActivity(companion.status, scope, currentConfirmed?.activity);
  const activity = failure === null ? scopedSnapshot : null;
  const lastKnownActivity = failure?.retainSnapshot && scopedSnapshot?.connection.state === "connected" ? scopedSnapshot : null;
  const beginRecovery = useCallback(
    (elapsed: number, foreground: boolean, canStart = true, sleepGap = false, previousElapsed = elapsed) => {
      setObserved((current) => {
        const next = retainToolbarStatus(current, elapsed, foreground, canStart, sleepGap, previousElapsed);
        return next === current.recovery ? current : { ...current, recovery: next };
      });
    },
    []
  );
  const checkPollGap = useCallback((recordTick: boolean) => {
    const previous = lastPollTick.current;
    const now = readPollingClock();
    const gap = hasPollingGap(previous, now, STATUS_POLL_INTERVAL_MS);
    if (recordTick) lastPollTick.current = now;
    return { gap, elapsed: now.elapsed, previousElapsed: previous.elapsed };
  }, []);
  const reportFailure = useCallback(
    (next: StatusFailureDetails, expired?: CompanionNativeEditStatus) => {
      const hidden = document.visibilityState === "hidden";
      const foreground = isToolbarInForeground();
      const { gap, elapsed, previousElapsed } = checkPollGap(false);
      setObserved((current) => {
        if (expired && (current.failure || current.confirmed?.activity !== expired)) return current;
        if (!next.retainSnapshot) return { ...EMPTY_STATUS, failure: next };
        // A late response or expiry timer can run before the browser sends focus.
        return {
          ...current,
          failure: next,
          recovery: retainToolbarStatus(current, elapsed, foreground, hidden || gap, gap, previousElapsed),
        };
      });
    },
    [checkPollGap]
  );
  const saveConfirmed = useCallback(
    (next: CompanionNativeEditStatus, revision: number) => {
      const observed = { ...EMPTY_STATUS, confirmed: { activity: next, pairingRevision: revision } };
      if (!isTransientBackendUnavailable(next)) {
        setObserved(observed);
        return;
      }
      // Companion can reply with fresh recovery data even when it cannot reach the Sambee backend.
      const hidden = document.visibilityState === "hidden";
      const foreground = isToolbarInForeground();
      const { gap, elapsed, previousElapsed } = checkPollGap(false);
      setObserved((current) => ({
        ...observed,
        recovery: retainToolbarStatus(current, elapsed, foreground, hidden || gap, gap, previousElapsed),
      }));
    },
    [checkPollGap]
  );

  useEffect(() => {
    return authSession.subscribeToIdentity((nextIdentity) => {
      requestIdRef.current += 1;
      requestRef.current?.abort();
      requestRef.current = null;
      setIdentity(nextIdentity);
      setObserved(EMPTY_STATUS);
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
        setObserved(EMPTY_STATUS);
        setLoading(false);
        return;
      }

      const requestIdentity = authSession.getIdentity();
      if (requestIdentity.userId !== scope.accountId || !identityMatches(requestIdentity, identity)) return;
      const requestRevision = getCompanionPairingRevision();
      requestRef.current?.abort();
      const controller = new AbortController();
      requestRef.current = controller;
      const requestId = ++requestIdRef.current;
      const deadline = window.setTimeout(
        () => controller.abort(new DOMException("The Companion activity request timed out.", "TimeoutError")),
        STATUS_REQUEST_TIMEOUT_MS
      );
      setLoading(true);
      try {
        const next = await healthRequest(controller.signal, () =>
          companionService.getNativeEditStatus(scope, {
            signal: controller.signal,
            ...(options?.includeAppUse ? { includeAppUse: true } : {}),
          })
        );
        assertCompanionNativeEditStatusCurrent(next, scope);
        const currentIdentity = authSession.getIdentity();
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          requestId !== requestIdRef.current ||
          getCompanionPairingRevision() !== requestRevision ||
          !identityMatches(currentIdentity, requestIdentity) ||
          currentIdentity.userId !== scope.accountId
        ) {
          return;
        }
        saveConfirmed(next, requestRevision);
      } catch (error) {
        const timedOut = controller.signal.aborted && controller.signal.reason?.name === "TimeoutError";
        if (
          !mountedRef.current ||
          requestId !== requestIdRef.current ||
          getCompanionPairingRevision() !== requestRevision ||
          (!timedOut &&
            (controller.signal.aborted ||
              (typeof error === "object" && error !== null && "name" in error && error.name === "CanceledError")))
        ) {
          return;
        }
        reportFailure(classifyStatusFailure(timedOut ? controller.signal.reason : error));
      } finally {
        window.clearTimeout(deadline);
        if (mountedRef.current && requestId === requestIdRef.current) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [companion.status, enabled, identity, reportFailure, saveConfirmed, scope]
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
    let automaticRefresh: Promise<void> | null = null;
    const visible = () => document.visibilityState !== "hidden";
    const refreshOnReturn = () => {
      if (automaticRefresh) return;
      const attempt = companion
        .refresh()
        .then(() => {
          if (automaticRefresh === attempt && visible()) return requestStatus();
        })
        .catch((error: unknown) => {
          logger.warn("Could not refresh Companion after returning to Sambee", { error }, "companion");
        })
        .finally(() => {
          if (automaticRefresh === attempt) automaticRefresh = null;
        });
      automaticRefresh = attempt;
    };
    const clearPoll = () => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };
    const startPoll = () => {
      if (pollTimer === null && companion.status === "paired" && visible()) {
        pollTimer = window.setInterval(() => {
          const { gap, elapsed, previousElapsed } = checkPollGap(true);
          if (gap) {
            beginRecovery(elapsed, isToolbarInForeground(), true, true, previousElapsed);
            refreshOnReturn();
          } else if (!automaticRefresh && !requestRef.current) {
            void requestStatus();
          }
        }, STATUS_POLL_INTERVAL_MS);
      }
    };
    const handleReturn = () => {
      if (!visible()) return;
      const { gap, elapsed, previousElapsed } = checkPollGap(true);
      beginRecovery(elapsed, isToolbarInForeground(), true, gap, previousElapsed);
      refreshOnReturn();
      startPoll();
    };
    // Pause an active recovery on blur without hiding normal outages on a visible unfocused window.
    const handleBlur = () => {
      const { gap, elapsed, previousElapsed } = checkPollGap(false);
      beginRecovery(elapsed, false, false, gap, previousElapsed);
    };
    const handleVisibility = () => {
      if (!visible()) {
        const { gap, elapsed, previousElapsed } = checkPollGap(false);
        beginRecovery(elapsed, false, true, gap, previousElapsed);
        clearPoll();
        automaticRefresh = null;
        requestRef.current?.abort();
      } else {
        handleReturn();
      }
    };
    lastPollTick.current = readPollingClock();
    startPoll();
    window.addEventListener("focus", handleReturn);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      clearPoll();
      automaticRefresh = null;
      window.removeEventListener("focus", handleReturn);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [beginRecovery, checkPollGap, companion.refresh, companion.status, enabled, requestStatus]);

  useEffect(() => {
    if (!activity) return;
    const remaining = Date.parse(activity.freshUntil) - Date.now();
    if (remaining > MAX_TIMEOUT_MS) return;
    const timer = window.setTimeout(
      () => {
        if (!mountedRef.current) return;
        reportFailure({ kind: "unavailable", reason: "The Companion status response is stale.", retainSnapshot: true }, activity);
      },
      Math.max(0, remaining)
    );
    return () => window.clearTimeout(timer);
  }, [activity, reportFailure]);

  useEffect(() => {
    if (recovery?.until == null) return;
    const timer = window.setTimeout(
      () => {
        const { gap, elapsed, previousElapsed } = checkPollGap(false);
        setObserved((current) => {
          if (current.recovery !== recovery) return current;
          if (!gap) return { ...current, recovery: null };
          const next = retainToolbarStatus(current, elapsed, isToolbarInForeground(), false, true, previousElapsed);
          return next === current.recovery ? current : { ...current, recovery: next };
        });
      },
      Math.max(0, recovery.until - performance.now())
    );
    return () => window.clearTimeout(timer);
  }, [checkPollGap, recovery]);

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
      const requestRevision = getCompanionPairingRevision();
      const result = await companionService.performNativeEditAction(scope, sessionId, action, options);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the action completed.");
      }
      if (result.status && getCompanionPairingRevision() === requestRevision) {
        assertCompanionNativeEditStatusCurrent(result.status, scope);
        saveConfirmed(result.status, requestRevision);
      } else {
        await requestStatus();
      }
      return result;
    },
    [activity, requestStatus, saveConfirmed, scope]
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
      const requestRevision = getCompanionPairingRevision();
      const result = await companionService.performNativeEditStorageAction(scope, action);
      if (!identityMatches(requestIdentity, authSession.getIdentity()) || authSession.getUserId() !== scope.accountId) {
        throw new CompanionNativeEditResponseError("scope_mismatch", "The account changed before the storage action completed.");
      }
      if (result.status && getCompanionPairingRevision() === requestRevision) {
        assertCompanionNativeEditStatusCurrent(result.status, scope);
        saveConfirmed(result.status, requestRevision);
      } else {
        await requestStatus();
      }
      return result;
    },
    [activity, requestStatus, saveConfirmed, scope]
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
  const retained =
    recovery?.confirmed.pairingRevision === pairingRevision ? scopeActivity(companion.status, scope, recovery.confirmed.activity) : null;
  const toolbarDisplay = retained ? deriveCompanionNativeEditDisplayStatus(companion.status, retained, null) : display;
  const toolbarActivity = retained ?? activity;

  return {
    status: display,
    toolbar: {
      status: toolbarDisplay.status,
      headline: toolbarDisplay.reason,
      pendingSyncCount: toolbarActivity?.connection.state === "connected" ? (toolbarActivity.pendingSyncCount ?? null) : null,
      refreshing: retained !== null && recovery?.until != null,
    },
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
