import { useEffect, useRef } from "react";
import { isOidcExchangePending } from "../services/api";
import { type AuthDispatch, AuthSessionError, authSession } from "../services/authSession";
import {
  type BackendAvailabilityStatus,
  getBackendAvailabilitySnapshot,
  markBackendAvailable,
  markBackendReconnecting,
  markBackendUnavailable,
} from "../services/backendAvailability";
import {
  getBackendAuthCheck,
  isCurrentBackendProbe,
  probeBackend,
  subscribeBackendProbeAuthRejection,
} from "../services/backendRecoveryProbe";
import { logger } from "../services/logger";
import { getRequestCredentials, invalidateAnonymousAuthPolicy } from "../services/requestCredentials";

const PROBE_FAILURES_BEFORE_UNAVAILABLE = 3;
const RECOVERY_RETRY_DELAYS_MS = [500, 750, 1_250, 2_000] as const;
const PROACTIVE_PROBE_MIN_INTERVAL_MS = 30_000;
const RECOVERY_SUCCESS_REASON = "health-probe-success";
const PROACTIVE_RECOVERY_REASONS = new Set(["visibility-visible", "window-focus", "window-online", "window-pageshow"]);

interface BackendRecoveryMonitorOptions {
  enabled?: boolean;
  status: BackendAvailabilityStatus;
  onRecovered?: (reason: string, availabilityChanged: boolean) => void;
  onReconnectNow?: (reason: string) => void;
}

export function useBackendRecoveryMonitor({ enabled = true, status, onRecovered, onReconnectNow }: BackendRecoveryMonitorOptions): void {
  const callbacks = useRef({ onRecovered, onReconnectNow });
  callbacks.current = { onRecovered, onReconnectNow };
  const applyStatus = useRef<(status: BackendAvailabilityStatus) => void>(() => undefined);

  useEffect(() => {
    if (!enabled) return;

    const lifetime = new AbortController();
    const { signal } = lifetime;
    let timer: number | null = null;
    let inFlight: AuthDispatch | null = null;
    let deferredAuthProbe: AuthDispatch | null = null;
    let failures = 0;
    let lastStartedAt = -Infinity;

    const clearTimer = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };

    const scheduleProbe = (delay: number, reason: string) => {
      timer = window.setTimeout(() => {
        timer = null;
        void runProbe(reason);
      }, delay);
    };

    const drainAuthProbe = (): boolean => {
      if (signal.aborted || inFlight || !deferredAuthProbe || document.visibilityState !== "visible") return false;
      const credentials = deferredAuthProbe;
      deferredAuthProbe = null;
      if (!isCurrentBackendProbe(credentials) || getBackendAuthCheck(credentials) !== "rejected") return false;
      void runProbe("notification-auth-rejected");
      return true;
    };

    const runProbe = async (reason: string) => {
      if (signal.aborted || inFlight) return;

      lastStartedAt = Date.now();
      clearTimer();

      const { epoch } = authSession.getIdentity();
      const credentials = { epoch, token: authSession.getAccessToken() };
      inFlight = credentials;
      const hadAuthRejection = getBackendAuthCheck(credentials) !== "not-required";
      let dispatchedCredentials = credentials;
      const exchangePendingAtDispatch = isOidcExchangePending();
      const stillActive = () => !signal.aborted && authSession.getIdentity().epoch === epoch;
      const canRecoverAuth = () => stillActive() && !exchangePendingAtDispatch && !isOidcExchangePending();
      let refreshed = false;

      try {
        let response = await probeBackend(credentials, signal);
        if (!stillActive() || !isCurrentBackendProbe(credentials)) return;

        if (response.status === 401) {
          if (!canRecoverAuth()) return;
          if (credentials.token === null) {
            invalidateAnonymousAuthPolicy();
          } else if (!authSession.canRecoverRejectedAccess(credentials, response.authCode)) {
            return;
          } else {
            if (document.visibilityState !== "visible") {
              deferredAuthProbe = credentials;
              return;
            }
            refreshed = true;
            await authSession.requestRefresh({ signal });
            if (!canRecoverAuth()) return;

            const replacement = await getRequestCredentials(epoch, { signal, renew: false, checkPolicy: false });
            if (!canRecoverAuth()) return;
            if (!replacement?.token || replacement.token === credentials.token) {
              throw new Error("Backend recovery did not obtain a new usable access token.");
            }
            dispatchedCredentials = replacement;
            inFlight = replacement;
            response = await probeBackend(replacement, signal);
            if (!canRecoverAuth() || !isCurrentBackendProbe(replacement)) return;
            if (response.status === 401 && !authSession.canRecoverRejectedAccess(replacement, response.authCode)) return;
          }
        }

        if (!response.ok) throw new Error(`Backend recovery probe failed with status ${response.status}`);

        // A public health response can restore reachability, but it does not check protected access.
        const checkedAnonymous =
          credentials.token === null ? await getRequestCredentials(epoch, { signal, renew: false }).catch(() => null) : null;
        if (!stillActive() || (credentials.token === null && !isCurrentBackendProbe(credentials))) return;
        const availabilityChanged = getBackendAvailabilitySnapshot().status !== "available";
        const recovered = availabilityChanged || failures > 0 || refreshed || hadAuthRejection;
        failures = 0;
        markBackendAvailable();

        if (recovered && (credentials.token !== null || checkedAnonymous?.token === null)) {
          callbacks.current.onReconnectNow?.(RECOVERY_SUCCESS_REASON);
        }
        if (recovered || PROACTIVE_RECOVERY_REASONS.has(reason)) {
          logger.info("Backend recovery probe succeeded", { reason }, "backend-recovery");
          callbacks.current.onRecovered?.(RECOVERY_SUCCESS_REASON, availabilityChanged);
        }
      } catch (error) {
        if (!canRecoverAuth() || (!refreshed && !isCurrentBackendProbe(credentials))) return;
        if (error instanceof AuthSessionError && error.code === "refresh-uncertain" && !authSession.canRecoverRejectedAccess(credentials))
          return;
        if (error instanceof AuthSessionError && error.code !== "transient" && error.code !== "refresh-uncertain") {
          // The auth manager handles terminal OIDC errors and any necessary redirect.
          return;
        }

        failures += 1;
        const delay = RECOVERY_RETRY_DELAYS_MS[Math.min(failures - 1, RECOVERY_RETRY_DELAYS_MS.length - 1)] ?? RECOVERY_RETRY_DELAYS_MS[0];
        scheduleProbe(delay, "retry-after-failure");
        if (failures >= PROBE_FAILURES_BEFORE_UNAVAILABLE) {
          markBackendUnavailable("Backend health checks are still failing.");
        } else {
          markBackendReconnecting("Backend recovery check in progress.");
        }
        logger.warn("Backend recovery probe failed", { reason, failures, error }, "backend-recovery");
      } finally {
        inFlight = null;
        if (
          !drainAuthProbe() &&
          !signal.aborted &&
          timer === null &&
          getBackendAvailabilitySnapshot().status !== "available" &&
          !isCurrentBackendProbe(dispatchedCredentials)
        ) {
          scheduleProbe(RECOVERY_RETRY_DELAYS_MS[0], "credentials-changed");
        }
      }
    };

    applyStatus.current = (nextStatus) => {
      if (nextStatus === "available") {
        clearTimer();
        failures = 0;
      } else if (timer === null) {
        void runProbe("backend-status-change");
      }
    };

    const triggerProbe = (reason: string) => {
      if (drainAuthProbe()) return;
      const available = getBackendAvailabilitySnapshot().status === "available";
      if (!available || Date.now() - lastStartedAt >= PROACTIVE_PROBE_MIN_INTERVAL_MS) void runProbe(reason);
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") triggerProbe("visibility-visible");
    };
    const handleFocus = () => triggerProbe("window-focus");
    const handleOnline = () => triggerProbe("window-online");
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) triggerProbe("window-pageshow");
    };
    const unsubscribeAuthRejection = subscribeBackendProbeAuthRejection((credentials) => {
      if (inFlight?.epoch === credentials.epoch && inFlight.token === credentials.token) return;
      deferredAuthProbe = credentials;
      drainAuthProbe();
    });

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", handleOnline);
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      lifetime.abort();
      clearTimer();
      applyStatus.current = () => undefined;
      unsubscribeAuthRejection();
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [enabled]);

  useEffect(() => {
    if (enabled) applyStatus.current(status);
  }, [enabled, status]);
}

export default useBackendRecoveryMonitor;
