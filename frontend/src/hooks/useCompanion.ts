/**
 * useCompanion — React hook for companion detection and drive management.
 *
 * Probes the companion on mount, manages pairing state, and provides
 * the list of local drives to merge into the connection selector.
 *
 * Usage in FileBrowser:
 * ```tsx
 * const companion = useCompanion();
 * const allConnections = mergeConnections(serverConnections, companion.drives);
 * ```
 */

import { useCallback, useEffect, useRef, useState } from "react";
import companionService, {
  type DriveInfo,
  getCompanionAuthProtocolStatus,
  hasStoredSecret,
  isCompanionPairingRejected,
} from "../services/companion";
import { companionSession } from "../services/companionSession";
import { logger } from "../services/logger";
import { healthRetryDelay } from "./healthPolling";

/** Companion availability and pairing status. */
export type CompanionStatus =
  /** Not running or unreachable. */
  | "unavailable"
  /** A saved pairing could not be checked yet. */
  | "reconnecting"
  /** Reachable but not yet paired. */
  | "unpaired"
  /** A pairing is in progress and waiting for local approval in the companion. */
  | "pending_local_approval"
  /** The companion still recognizes this origin, but the browser secret is missing or invalid. */
  | "needs_repair"
  /** Companion uses an incompatible authentication protocol. */
  | "update_required"
  /** Paired and ready for authenticated requests. */
  | "paired"
  /** Currently performing initial detection. */
  | "detecting";

export type CompanionProbeOutcome = { ok: true; drives: DriveInfo[]; status: CompanionStatus } | { ok: false; status: CompanionStatus };

export interface UseCompanionResult {
  /** Current companion availability/pairing status. */
  status: CompanionStatus;
  /** Drives from the companion (empty unless status is "paired"). */
  drives: DriveInfo[];
  /** Start the pairing flow; returns the 6-char code for user confirmation. */
  initiatePairing: () => Promise<{ pairingId: string; pairingCode: string }>;
  /** Confirm pairing after user verifies the code matches on both sides. */
  confirmPairing: (pairingId: string) => Promise<void>;
  /** Re-probe the companion (e.g., after pairing completes). */
  refresh: () => Promise<void>;
  /** Start a fresh probe that bypasses any in-flight shared probe and reports an explicit outcome. */
  refreshFresh: (options?: { clearDrives?: boolean }) => Promise<CompanionProbeOutcome>;
  /** Whether a detection/refresh is in progress. */
  loading: boolean;
}

function haveSameDrives(left: readonly DriveInfo[], right: readonly DriveInfo[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (drive, index) => drive.id === right[index]?.id && drive.name === right[index]?.name && drive.drive_type === right[index]?.drive_type
    )
  );
}

/**
 * Hook that manages the companion lifecycle:
 * 1. On mount, probes `GET /api/health` with a short timeout.
 * 2. If paired, fetches drives immediately.
 * 3. Provides pairing initiators for the UI dialog.
 */
export function useCompanion(): UseCompanionResult {
  const [status, setStatus] = useState<CompanionStatus>("detecting");
  const [drives, setDrives] = useState<DriveInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const mountedRef = useRef(true);
  const initialDetectionStartedRef = useRef(false);
  const detectionRef = useRef<Promise<void> | null>(null);
  const probeSeqRef = useRef(0);
  const statusRef = useRef<CompanionStatus>("detecting");
  statusRef.current = status;
  const [retryCount, setRetryCount] = useState(0);
  const setDrivesIfChanged = useCallback((nextDrives: DriveInfo[]) => {
    setDrives((currentDrives) => (haveSameDrives(currentDrives, nextDrives) ? currentDrives : nextDrives));
  }, []);

  /**
   * Run a probe attempt. Only the latest probe sequence may publish state or clear loading.
   */
  const runProbe = useCallback(
    async (options?: { clearDrives?: boolean }): Promise<CompanionProbeOutcome> => {
      const seq = probeSeqRef.current + 1;
      probeSeqRef.current = seq;
      const isCurrent = () => mountedRef.current && probeSeqRef.current === seq;

      if (options?.clearDrives) {
        setDrivesIfChanged([]);
        setRetryCount(0);
      }

      const transientFailure = (): CompanionProbeOutcome => {
        const hasPairing = hasStoredSecret();
        const nextStatus: CompanionStatus =
          statusRef.current === "paired" && hasPairing ? "paired" : hasPairing ? "reconnecting" : "unavailable";
        if (isCurrent()) {
          setStatus(nextStatus);
          if (hasPairing) setRetryCount((count) => count + 1);
        }
        return { ok: false, status: nextStatus };
      };

      if (isCurrent()) {
        setLoading(true);
      }
      try {
        const health = await companionService.checkHealth();

        if (!isCurrent()) {
          return { ok: false, status: statusRef.current };
        }

        if (!health) {
          return transientFailure();
        }

        if (getCompanionAuthProtocolStatus(health) !== "compatible") {
          setStatus("update_required");
          setDrivesIfChanged([]);
          setRetryCount(0);
          return { ok: true, drives: [], status: "update_required" };
        }

        const storedSecret = hasStoredSecret();
        const pairStatus = await companionService.getPairStatus();
        if (!isCurrent()) {
          return { ok: false, status: statusRef.current };
        }
        const currentOriginPaired = pairStatus.status === "paired";

        if (pairStatus.status === "pending_local_approval") {
          setStatus("pending_local_approval");
          setDrivesIfChanged([]);
          setRetryCount(0);
          return { ok: true, drives: [], status: "pending_local_approval" };
        }

        // Companion is reachable and the browser already has a shared secret.
        // Even if the companion's health flag is stale, a successful authenticated
        // drive fetch proves the pairing is still valid.
        if (storedSecret && currentOriginPaired) {
          try {
            const driveList = await companionService.getDrives().catch((error: unknown) => {
              if (!isCompanionPairingRejected(error)) throw error;
              return companionService.getDrives();
            });
            if (!isCurrent()) {
              return { ok: false, status: statusRef.current };
            }
            setStatus("paired");
            setDrivesIfChanged(driveList);
            setRetryCount(0);
            return { ok: true, drives: driveList, status: "paired" };
          } catch (err) {
            if (!isCurrent()) {
              return { ok: false, status: statusRef.current };
            }
            if (isCompanionPairingRejected(err)) {
              logger.warn("Companion rejected pairing verification", { error: err }, "companion");
              setStatus("needs_repair");
              setDrivesIfChanged([]);
              setRetryCount(0);
              return { ok: true, drives: [], status: "needs_repair" };
            }
            logger.warn("Could not verify the Companion drive list; will retry", { error: err }, "companion");
            return transientFailure();
          }
        }

        if (currentOriginPaired) {
          logger.warn("Companion reported this origin as paired but no usable browser secret was available", {}, "companion");
          setStatus("needs_repair");
          setDrivesIfChanged([]);
          setRetryCount(0);
          return { ok: true, drives: [], status: "needs_repair" };
        }

        setStatus("unpaired");
        setDrivesIfChanged([]);
        setRetryCount(0);
        return { ok: true, drives: [], status: "unpaired" };
      } catch (error) {
        logger.warn("Could not verify Companion availability", { error }, "companion");
        return transientFailure();
      } finally {
        if (isCurrent()) {
          setLoading(false);
        }
      }
    },
    [setDrivesIfChanged]
  );

  /**
   * Probe the companion and, if paired, load drives. Shares an in-flight probe for polling.
   */
  const detect = useCallback(() => {
    if (detectionRef.current) return detectionRef.current;
    const attempt: Promise<void> = runProbe()
      .then(() => undefined)
      .finally(() => {
        if (detectionRef.current === attempt) {
          detectionRef.current = null;
        }
      });
    detectionRef.current = attempt;
    return attempt;
  }, [runProbe]);

  /**
   * Always starts a new probe attempt, invalidating any earlier in-flight probe.
   * Shares the new probe via detectionRef so background detect() cannot preempt it.
   * When clearDrives is true (confirmed unpairing), clears drives immediately before probing.
   */
  const refreshFresh = useCallback(
    (options?: { clearDrives?: boolean }): Promise<CompanionProbeOutcome> => {
      const outcomePromise = runProbe(options);
      const sharedAttempt: Promise<void> = outcomePromise
        .then(() => undefined)
        .finally(() => {
          if (detectionRef.current === sharedAttempt) {
            detectionRef.current = null;
          }
        });
      detectionRef.current = sharedAttempt;
      return outcomePromise;
    },
    [runProbe]
  );

  // Detect on mount
  useEffect(() => {
    mountedRef.current = true;
    if (!initialDetectionStartedRef.current) {
      initialDetectionStartedRef.current = true;
      void detect();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [detect]);

  useEffect(() => {
    if (!retryCount) return;
    const retry = () => {
      if (document.visibilityState !== "hidden") void detect();
    };
    const timer = window.setTimeout(retry, healthRetryDelay(retryCount));
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("focus", retry);
    window.addEventListener("online", retry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", retry);
      window.removeEventListener("focus", retry);
      window.removeEventListener("online", retry);
    };
  }, [detect, retryCount]);

  useEffect(() => {
    const sessionStatus =
      status === "paired"
        ? "paired"
        : status === "detecting" || status === "pending_local_approval"
          ? "pairing"
          : status === "unavailable" || status === "reconnecting"
            ? "unavailable"
            : "unpaired";
    companionSession.setState(
      sessionStatus,
      drives.map((drive) => ({ driveId: drive.id, name: drive.name, path: "" }))
    );
  }, [drives, status]);

  /**
   * Start pairing — returns the code for the UI to display.
   */
  const initiatePairing = useCallback(async () => {
    const result = await companionService.initiatePairing();
    return { pairingId: result.pairingId, pairingCode: result.pairingCode };
  }, []);

  /**
   * Complete pairing — stores the shared secret and refreshes drives.
   */
  const confirmPairing = useCallback(
    async (pairingId: string) => {
      await companionService.confirmPairing(pairingId);
      // After pairing, re-detect to load drives
      await detect();
    },
    [detect]
  );

  return {
    status,
    drives,
    initiatePairing,
    confirmPairing,
    refresh: detect,
    refreshFresh,
    loading,
  };
}
