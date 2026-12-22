import type { TFunction } from "i18next";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { CompanionLifecycleStatus } from "../components/FileBrowser/FileBrowserAlerts";
import api from "../services/api";
import { authSession } from "../services/authSession";
import { isLocalDrive } from "../services/backendRouter";
import companionService, {
  hasStoredSecret,
  isCompanionCapacityUnsupported,
  isCompanionPairingRejected,
  isCompanionTimestampRejected,
} from "../services/companion";
import { companionSession } from "../services/companionSession";
import { subscribeHealthMonitoringSettingsChanged } from "../services/healthMonitoringEvents";
import { logger } from "../services/logger";
import {
  type AggregateHealthSeverity,
  type CompanionDriveCapacityItem,
  type HealthMonitoringClientPolicy,
  type HealthMonitoringSnapshot,
  type HealthMonitoringThresholds,
  type HealthSeverity,
  isApiError,
  type MetricAvailability,
  type StorageMetric,
} from "../types";
import { createHealthPoll, HEALTH_TICK_MS, healthRequest, type PollResult } from "./healthPolling";
import {
  getPollingRecoveryPresence,
  hasPollingGap,
  movePollingRecoveryBudget,
  type PollingRecoveryBudget,
  type PollingRecoveryPresence,
  readPollingClock,
  startPollingRecoveryBudget,
} from "./pollingRecovery";
import type { CompanionStatus } from "./useCompanion";

const SUMMARY_POLL_MS = 15_000;
const DIALOG_POLL_MS = 5_000;
const POLICY_REFRESH_MS = 60_000;
const POLICY_MAX_AGE_MS = 120_000;
const INITIAL_CHECK_MS = 15_000;
const HOST_REFRESH_LEAD_MS = 2 * HEALTH_TICK_MS;
const STORAGE_HYSTERESIS_TENTHS_PERCENT = 20;
const VISIBILITY_HINT_KEY = "sambee:system-health-visible";

function visibilityHintKey(): string | null {
  const userId = authSession.getUserId();
  if (userId !== null) return `${VISIBILITY_HINT_KEY}:${userId}`;
  // Sign-in-free deployments can confirm visibility without an account ID.
  return authSession.getAccessToken() === null ? VISIBILITY_HINT_KEY : null;
}

function readVisibilityHint(): boolean {
  const key = visibilityHintKey();
  if (key === null) return false;
  try {
    return sessionStorage.getItem(key) === "true";
  } catch (error) {
    logger.warn("Cannot read the saved system health icon visibility", { error }, "browser");
    return false;
  }
}

function saveVisibilityHint(key: string | null, visible: boolean): void {
  if (key === null) return;
  try {
    sessionStorage.setItem(key, String(visible));
  } catch (error) {
    logger.warn("Cannot save the system health icon visibility", { error }, "browser");
  }
}

const DEFAULT_THRESHOLDS: HealthMonitoringThresholds = {
  memory_warning_tenths_percent: 850,
  memory_error_tenths_percent: 950,
  load_warning_hundredths: 75,
  load_error_hundredths: 90,
  available_space_warning_tenths_percent: 100,
  available_space_error_tenths_percent: 50,
};

interface LocalDriveEvaluationTracker {
  signature: string;
  committedSeverity: HealthSeverity;
  warningClearStreak: number;
  errorClearStreak: number;
  lastReadingKey: string | null;
}

export interface SystemHealthViewState {
  visible: boolean;
  checkingVisibility?: boolean;
  severity: AggregateHealthSeverity;
  headline: string;
  incompleteCoverage: boolean;
  coverageNotes: string[];
  smbCoverageNotes?: string[];
  lastUpdatedAt: string | null;
  backendUnavailable: boolean;
  snapshot: HealthMonitoringSnapshot | null;
  localDrives: StorageMetric[];
  companionUpdateRequired: boolean;
  refreshing?: boolean;
  checking?: boolean;
  retryNotes?: string[];
}

interface UseSystemHealthMonitoringOptions {
  authenticated: boolean;
  activeConnectionIds: readonly string[];
  dialogOpen: boolean;
  companionStatus: CompanionStatus;
  companionLifecycleStatus: CompanionLifecycleStatus | null;
}

function evaluateLocalDriveThresholds(
  tracker: LocalDriveEvaluationTracker,
  availableBytes: number,
  totalBytes: number,
  warningTenths: number,
  errorTenths: number,
  readingKey: string
): { severity: HealthSeverity; recoveryPending: boolean } {
  const signature = `${warningTenths}:${errorTenths}`;
  if (tracker.signature !== signature) {
    tracker.signature = signature;
    tracker.committedSeverity = "ok";
    tracker.warningClearStreak = 0;
    tracker.errorClearStreak = 0;
    tracker.lastReadingKey = null;
  }

  const isNewReading = tracker.lastReadingKey !== readingKey;
  tracker.lastReadingKey = readingKey;

  const lhs = 1000 * availableBytes;
  const isError = availableBytes === 0 || lhs <= errorTenths * totalBytes;
  const isWarning = !isError && lhs <= warningTenths * totalBytes;
  const clearWarning = Math.min(1000, warningTenths + STORAGE_HYSTERESIS_TENTHS_PERCENT);
  const clearError = Math.min(warningTenths, errorTenths + STORAGE_HYSTERESIS_TENTHS_PERCENT);
  const clearWarningMet = availableBytes > 0 && lhs >= clearWarning * totalBytes;
  const clearErrorMet = availableBytes > 0 && lhs > clearError * totalBytes;

  if (tracker.committedSeverity === "ok" || tracker.committedSeverity === "unknown" || tracker.committedSeverity === "informational") {
    tracker.warningClearStreak = 0;
    tracker.errorClearStreak = 0;
    if (isError) {
      tracker.committedSeverity = "error";
    } else if (isWarning) {
      tracker.committedSeverity = "warning";
    } else {
      tracker.committedSeverity = "ok";
    }
  } else if (tracker.committedSeverity === "warning") {
    tracker.errorClearStreak = 0;
    if (isError) {
      tracker.committedSeverity = "error";
      tracker.warningClearStreak = 0;
    } else if (clearWarningMet) {
      if (isNewReading) {
        tracker.warningClearStreak += 1;
      }
      if (tracker.warningClearStreak >= 2) {
        tracker.committedSeverity = "ok";
        tracker.warningClearStreak = 0;
      }
    } else {
      tracker.warningClearStreak = 0;
    }
  } else if (tracker.committedSeverity === "error") {
    if (isError) {
      tracker.errorClearStreak = 0;
      tracker.warningClearStreak = 0;
    } else {
      if (isNewReading) {
        tracker.errorClearStreak = clearErrorMet ? tracker.errorClearStreak + 1 : 0;
        tracker.warningClearStreak = clearWarningMet ? tracker.warningClearStreak + 1 : 0;
      } else {
        if (!clearErrorMet) tracker.errorClearStreak = 0;
        if (!clearWarningMet) tracker.warningClearStreak = 0;
      }
      if (tracker.errorClearStreak >= 2 && tracker.warningClearStreak >= 2) {
        tracker.committedSeverity = "ok";
        tracker.errorClearStreak = 0;
        tracker.warningClearStreak = 0;
      } else if (tracker.errorClearStreak >= 2) {
        tracker.committedSeverity = "warning";
        tracker.errorClearStreak = 0;
      }
    }
  }

  const recoveryPending =
    (tracker.committedSeverity === "warning" && tracker.warningClearStreak > 0) ||
    (tracker.committedSeverity === "error" && tracker.errorClearStreak > 0);
  return { severity: tracker.committedSeverity, recoveryPending };
}

export function extractActiveSmbConnectionIds(connectionIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of connectionIds) {
    if (!id || isLocalDrive(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(id);
    if (result.length >= 2) {
      break;
    }
  }
  return result;
}

type TimedMetric = {
  availability: MetricAvailability;
  is_stale: boolean;
  age_seconds: number | null;
  sampled_at: string | null;
};

function isReading(metric: TimedMetric) {
  return metric.availability === "available" && !metric.is_stale;
}

type BackendReadings = Omit<HealthMonitoringSnapshot, "summary" | "smb_storage">;

interface SmbScope {
  key: string;
  ids: readonly string[];
  marker: number;
}

interface SmbChecks {
  scope: SmbScope;
  rows: StorageMetric[];
  pending: readonly string[];
  invalidated: readonly string[];
  retry: readonly string[];
}

interface WakeBadge {
  severity: AggregateHealthSeverity;
  scopeMarker: number;
}

interface PendingSources {
  backend: boolean;
  companion: boolean;
}

interface WakeRecovery {
  badge: WakeBadge;
  budget: PollingRecoveryBudget;
  pending: PendingSources;
  afterPolicyExpiry: boolean;
}

const emptySmbChecks = (scope: SmbScope): SmbChecks => ({ scope, rows: [], pending: scope.ids, invalidated: [], retry: [] });
const COMPLETE_ADDED_DRIVE_CHECKS = { checking: false, missing: false };

function belongsTo(row: StorageMetric, ids: readonly string[]) {
  return row.connection_id != null && ids.includes(row.connection_id);
}

function deniedSmbReading(row: StorageMetric): StorageMetric {
  return {
    ...row,
    available_bytes: null,
    total_bytes: null,
    actual_free_bytes: null,
    available_tenths_percent: null,
    available_percent: null,
    severity: "unknown",
    sampled_at: null,
    age_seconds: null,
    is_stale: false,
    recovery_pending: false,
    message: null,
    action: null,
  };
}

function hostMetrics(readings: BackendReadings) {
  return [readings.host_memory, readings.system_load, readings.cpu_temperature, readings.container_memory];
}

function backendMetrics(readings: BackendReadings) {
  return [...hostMetrics(readings), ...readings.application_storage];
}

function mapBackendReadings(
  { generated_at, thresholds, host_memory, system_load, cpu_temperature, container_memory, application_storage }: BackendReadings,
  map: <T extends TimedMetric>(metric: T, storage: boolean, previous?: T) => T,
  previous?: BackendReadings | null
): BackendReadings {
  return {
    generated_at,
    thresholds,
    host_memory: map(host_memory, false, previous?.host_memory),
    system_load: map(system_load, false, previous?.system_load),
    cpu_temperature: map(cpu_temperature, false, previous?.cpu_temperature),
    container_memory: map(container_memory, false, previous?.container_memory),
    application_storage: application_storage.map((item) =>
      map(
        item,
        true,
        previous?.application_storage.find((value) => value.id === item.id)
      )
    ),
  };
}

function shouldRetry(metric: TimedMetric) {
  return !isReading(metric) && metric.availability !== "permission_denied" && metric.availability !== "unsupported";
}

function retryResult(failed: TimedMetric[]): PollResult {
  if (failed.some((metric) => metric.availability === "collecting" || metric.availability === "stale")) return "collecting";
  return failed.length > 0 ? "retry" : "ok";
}

function aggregateSeverity(metrics: { severity: HealthSeverity }[], missing: boolean): AggregateHealthSeverity {
  if (metrics.some((metric) => metric.severity === "error")) return "error";
  if (metrics.some((metric) => metric.severity === "warning")) return "warning";
  if (missing || metrics.some((metric) => metric.severity === "unknown") || !metrics.some((metric) => metric.severity === "ok")) {
    return "unknown";
  }
  return "ok";
}

function latestReading(metrics: TimedMetric[]) {
  return metrics.reduce<string | null>(
    (latest, { sampled_at }) => (sampled_at && (!latest || sampled_at > latest) ? sampled_at : latest),
    null
  );
}

function storageHeadline(t: TFunction, severity: "warning" | "error", count: number) {
  return t(severity === "error" ? "systemHealth.summary.storageErrorHeadline" : "systemHealth.summary.storageWarningHeadline", { count });
}

function summarizeBackend(t: TFunction, readings: BackendReadings, smb: StorageMetric[], smbMissing: boolean, smbNotes: string[]) {
  const hosts = hostMetrics(readings);
  const storage = [...readings.application_storage, ...smb];
  const metrics = [...hosts, ...storage];
  const severity = aggregateSeverity(metrics, smbMissing);
  const notes = [...smbNotes];
  const hostLabels = [
    t("systemHealth.metrics.hostMemory"),
    t("systemHealth.overview.systemLoad"),
    t("systemHealth.metrics.cpuTemperature"),
    t("systemHealth.overview.containerMemory"),
  ];
  hosts.forEach((metric, index) => {
    if (metric.severity === "unknown" || !isReading(metric)) {
      notes.push(`${hostLabels[index]}: ${t(`systemHealth.availability.${metric.availability}`)}`);
    } else if (metric === readings.cpu_temperature && (metric.incomplete_coverage || metric.severity === "informational")) {
      notes.push(`${hostLabels[index]}: ${t("systemHealth.overview.partialChecks")}`);
    }
  });
  if (readings.application_storage.some((item) => item.severity === "unknown")) {
    notes.push(`${t("systemHealth.overview.container")}: ${t("systemHealth.overview.partialChecks")}`);
  }

  let headline: string = t(`systemHealth.overview.${severity}`);
  if (severity === "warning" || severity === "error") {
    const count = storage.filter((item) => item.severity === severity).length;
    const hostFaults = hostLabels.filter((_, index) => hosts[index]?.severity === severity);
    if (count > 0 && hostFaults.length === 0) {
      headline = storageHeadline(t, severity, count);
    } else if (count === 0 && hostFaults.length === 1) {
      headline = `${hostFaults[0]}: ${t(`systemHealth.statuses.${severity}`)}`;
    }
  } else if (severity === "ok" && notes.length > 0) {
    headline = t("systemHealth.overview.partialChecks");
  }
  return { severity, headline, coverage_notes: notes, incomplete_coverage: notes.length > 0, last_updated_at: latestReading(metrics) };
}

function isAccessDenied(error: unknown) {
  return isApiError(error) && (error.response?.status === 401 || error.response?.status === 403);
}

const subscribeCompanion = (listener: () => void) => companionSession.subscribe(listener);
const getCompanionPairingRevision = () => companionSession.getPairingRevision();

export function useSystemHealthMonitoring({
  authenticated,
  activeConnectionIds,
  dialogOpen,
  companionStatus,
  companionLifecycleStatus,
}: UseSystemHealthMonitoringOptions): SystemHealthViewState {
  const { t } = useTranslation();
  const [visibilityCheck, setVisibilityCheck] = useState<"startup" | "renewal" | null>(() =>
    authenticated && readVisibilityHint() ? "startup" : null
  );
  const [policy, setPolicy] = useState<HealthMonitoringClientPolicy | null>(null);
  const smbConnectionIds = useMemo(() => extractActiveSmbConnectionIds(activeConnectionIds).sort(), [activeConnectionIds]);
  const smbIdsKey = JSON.stringify(smbConnectionIds);
  const smbScope = useRef<SmbScope>({ key: smbIdsKey, ids: smbConnectionIds, marker: 0 });
  const [smb, setSmb] = useState(() => emptySmbChecks(smbScope.current));
  const [backendReadings, setBackendReadings] = useState<BackendReadings | null>(null);
  const [backendRetry, setBackendRetry] = useState(false);
  const [companionRetry, setCompanionRetry] = useState(false);
  const [policyRetry, setPolicyRetry] = useState(false);
  const [rawLocalDrives, setRawLocalDrives] = useState<CompanionDriveCapacityItem[]>([]);
  const [addedDriveCoverage, setAddedDriveCoverage] = useState(COMPLETE_ADDED_DRIVE_CHECKS);
  const [companionUpdateRequired, setCompanionUpdateRequired] = useState(false);
  const [companionRejected, setCompanionRejected] = useState(false);
  const [companionReady, setCompanionReady] = useState(false);
  const [now, setNow] = useState(() => performance.now());
  const [startup, setStartup] = useState<{ until: number; scopeMarker: number } | null>(null);
  const [localCheckUntil, setLocalCheckUntil] = useState<number | null>(null);
  const [recovery, setRecovery] = useState<WakeRecovery | null>(null);
  const [wakeGeneration, setWakeGeneration] = useState(0);
  const currentGeneration = useRef(0);
  const timings = useRef(new WeakMap<TimedMetric, { expiresAt: number; generation: number }>()).current;
  const driveTrackersRef = useRef<Map<string, LocalDriveEvaluationTracker>>(new Map());
  const pairingRevision = useSyncExternalStore(subscribeCompanion, getCompanionPairingRevision);
  const lastSeverity = useRef<AggregateHealthSeverity>("unknown");
  const hiddenWakeBadge = useRef<WakeBadge | null>(null);
  const pollControl = useRef<{ dialogChanged: (open: boolean) => void; observeClock: () => void; refreshScope: () => void } | null>(null);
  const readDialogOpen = useEffectEvent(() => dialogOpen);

  const policyRef = useRef<HealthMonitoringClientPolicy | null>(null);
  const policyValidUntil = useRef(0);
  const lastTick = useRef(readPollingClock());
  const requiresCompanion = companionStatus === "paired";
  const hasPairingSecret = useSyncExternalStore(subscribeCompanion, () => !requiresCompanion || hasStoredSecret());
  const noLocalAccess =
    !hasPairingSecret ||
    companionStatus === "needs_repair" ||
    companionLifecycleStatus === "renewal_required" ||
    companionLifecycleStatus === "auth_failed";

  const permitted = useCallback(
    (at = performance.now()) => Boolean(policyRef.current?.enabled && policyRef.current.permitted && at < policyValidUntil.current),
    []
  );
  const samePairing = useCallback(() => pairingRevision === getCompanionPairingRevision() && hasStoredSecret(), [pairingRevision]);
  const newLocalCheckDeadline = useCallback(
    (at: number) =>
      requiresCompanion && !noLocalAccess && document.visibilityState !== "hidden" && permitted(at) && samePairing()
        ? at + INITIAL_CHECK_MS
        : null,
    [noLocalAccess, permitted, requiresCompanion, samePairing]
  );
  const startVisibleLocalCheck = useEffectEvent((at: number) => {
    if (localCheckUntil !== null) return;
    const until = newLocalCheckDeadline(at);
    if (until !== null) setLocalCheckUntil((current) => current ?? until);
  });
  const nextExpiry = useEffectEvent((at: number) => {
    const metrics = [...(backendReadings ? backendMetrics(backendReadings) : []), ...smb.rows, ...rawLocalDrives];
    if (
      [startup?.until, localCheckUntil, ...metrics.map((metric) => timings.get(metric)?.expiresAt)].some(
        (time) => time != null && time > now && time <= at
      )
    ) {
      setNow(at);
    }
  });

  const discardWakeBadge = useCallback(() => {
    setRecovery(null);
    lastSeverity.current = "unknown";
    hiddenWakeBadge.current = null;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The saved badge only applies to the same pairing and access.
  useLayoutEffect(() => {
    discardWakeBadge();
  }, [discardWakeBadge, noLocalAccess, pairingRevision, requiresCompanion]);

  useLayoutEffect(() => {
    setLocalCheckUntil(newLocalCheckDeadline(performance.now()));
    setRawLocalDrives([]);
    setAddedDriveCoverage(COMPLETE_ADDED_DRIVE_CHECKS);
    setCompanionRejected(false);
    setCompanionReady(false);
    setCompanionRetry(false);
    setCompanionUpdateRequired(companionStatus === "update_required");
    driveTrackersRef.current.clear();
  }, [companionStatus, newLocalCheckDeadline]);

  useEffect(() => {
    const uncheckedLocalDrives = new Map<string, "checking" | "missing">();
    let reportedLocalDriveIds = new Set<string>();
    const publishAddedDriveCoverage = () => {
      const statuses = [...uncheckedLocalDrives.values()];
      setAddedDriveCoverage({ checking: statuses.includes("checking"), missing: statuses.includes("missing") });
    };
    const finishAddedDriveChecks = (reported?: ReadonlySet<string>) => {
      if (uncheckedLocalDrives.size === 0) return false;
      for (const id of uncheckedLocalDrives.keys()) {
        if (reported?.has(id)) uncheckedLocalDrives.delete(id);
        else uncheckedLocalDrives.set(id, "missing");
      }
      publishAddedDriveCoverage();
      return uncheckedLocalDrives.size > 0;
    };
    const clearMetrics = (preserveWakeBadge = false) => {
      setBackendReadings(null);
      setSmb(emptySmbChecks(smbScope.current));
      setRawLocalDrives([]);
      reportedLocalDriveIds.clear();
      setCompanionReady(false);
      setCompanionRejected(false);
      setBackendRetry(false);
      setCompanionRetry(false);
      setPolicyRetry(false);
      setStartup(null);
      setLocalCheckUntil(null);
      driveTrackersRef.current.clear();
      if (preserveWakeBadge) {
        for (const id of uncheckedLocalDrives.keys()) uncheckedLocalDrives.set(id, "checking");
        publishAddedDriveCoverage();
        setRecovery((active) => (active ? { ...active, afterPolicyExpiry: true } : null));
      } else {
        uncheckedLocalDrives.clear();
        setAddedDriveCoverage(COMPLETE_ADDED_DRIVE_CHECKS);
        discardWakeBadge();
      }
    };
    const updatePolicy = (next: HealthMonitoringClientPolicy | null) => {
      policyRef.current = next;
      setPolicy(next);
    };
    if (!authenticated) {
      setVisibilityCheck(null);
      updatePolicy(null);
      policyValidUntil.current = 0;
      clearMetrics();
      return;
    }

    let disposed = false;
    let sessionCleared = false;
    let companionUnsupported = false;
    let dialogOpenToken = 0;
    let recheckUnsupportedToken: number | null = null;
    let hostRefreshIn = Infinity;
    const visible = () => !disposed && !sessionCleared && document.visibilityState !== "hidden";
    const canRead = () => visible() && !policyPoll.running && permitted();
    const interval = () => {
      const currentPolicy = policyRef.current;
      return readDialogOpen()
        ? (currentPolicy?.dialog_poll_seconds ?? DIALOG_POLL_MS / 1000) * 1000
        : (currentPolicy?.summary_poll_seconds ?? SUMMARY_POLL_MS / 1000) * 1000;
    };
    const limit = (storage: boolean) =>
      storage ? (policyRef.current?.storage_stale_seconds ?? 180) * 1000 : (policyRef.current?.host_stale_seconds ?? 15) * 1000;
    const retain = <T extends TimedMetric>(metric: T, storage: boolean, previous: T | undefined, at: number, generation: number): T => {
      const priorTiming = previous && timings.get(previous);
      if (isReading(metric)) {
        const deadline = at + Math.max(0, limit(storage) - (metric.age_seconds ?? 0) * 1000);
        const priorDeadline = metric.sampled_at === previous?.sampled_at ? priorTiming?.expiresAt : undefined;
        timings.set(metric, { expiresAt: Math.min(deadline, priorDeadline ?? deadline), generation });
      } else if (
        metric.availability !== "unsupported" &&
        metric.availability !== "permission_denied" &&
        previous &&
        priorTiming?.generation === generation &&
        priorTiming.expiresAt > at
      ) {
        return previous;
      }
      return metric;
    };
    const invalidatePolicy = (preserveWakeBadge = false) => {
      backendPoll.cancel();
      localPoll.cancel();
      clearMetrics(preserveWakeBadge);
      policyValidUntil.current = 0;
      updatePolicy(null);
    };
    const deny = () => {
      invalidatePolicy();
      setVisibilityCheck(null);
    };
    const tickSources = () => {
      const elapsed = performance.now();
      backendPoll.tick(elapsed, canRead);
      localPoll.tick(elapsed, canReadLocal);
    };
    const finishWakeRefresh = (source: keyof PendingSources) => {
      setRecovery((active) => {
        if (!active?.pending[source]) return active;
        const pending = { ...active.pending, [source]: false };
        return pending.backend || pending.companion ? { ...active, pending } : null;
      });
    };
    const policyPoll = createHealthPoll(
      async (signal) => {
        const hintKey = visibilityHintKey();
        try {
          const next = await healthRequest(signal, () => api.getHealthMonitoringClientPolicy({ signal }));
          signal.throwIfAborted();
          setVisibilityCheck(null);
          saveVisibilityHint(hintKey, next.enabled && next.permitted);
          const wasPermitted = Boolean(policyRef.current?.enabled && policyRef.current.permitted);
          if (!next.enabled || !next.permitted) deny();
          updatePolicy(next);
          const at = performance.now();
          policyValidUntil.current = at + POLICY_MAX_AGE_MS;
          setPolicyRetry(false);
          if (!wasPermitted && next.enabled && next.permitted) {
            setStartup({ until: at + INITIAL_CHECK_MS, scopeMarker: smbScope.current.marker });
            setLocalCheckUntil(newLocalCheckDeadline(at));
            backendPoll.refresh();
            localPoll.refresh();
          }
          return "ok";
        } catch (error) {
          if (disposed || sessionCleared || (signal.aborted && signal.reason?.name !== "TimeoutError")) return "ok";
          if (isAccessDenied(error)) {
            deny();
            return "ok";
          }
          setVisibilityCheck((check) => (check === "startup" ? null : check));
          setPolicyRetry(true);
          return "retry";
        }
      },
      () => POLICY_REFRESH_MS,
      tickSources
    );
    const backendPoll = createHealthPoll(
      async (signal) => {
        observeClock();
        const generation = currentGeneration.current;
        const scope = smbScope.current;
        try {
          const next = await healthRequest(signal, () => api.getHealthMonitoringSnapshot([...scope.ids], { signal }));
          signal.throwIfAborted();
          const at = observeClock().elapsed;
          if (!permitted()) return null;
          const currentWake = generation === currentGeneration.current;
          const currentScope = scope.marker === smbScope.current.marker;
          const rows = next.smb_storage.filter((row) => belongsTo(row, scope.ids));
          const invalidated = scope.ids.filter(
            (id) => !rows.some((row) => row.connection_id === id && row.availability !== "permission_denied")
          );
          const smbFailures = rows.filter(shouldRetry);
          if (currentWake && currentScope) {
            setSmb((previous) => ({
              scope,
              rows: rows.map((row) =>
                row.availability === "permission_denied"
                  ? deniedSmbReading(row)
                  : retain(
                      row,
                      true,
                      previous.rows.find((item) => item.connection_id === row.connection_id),
                      at,
                      generation
                    )
              ),
              pending: [],
              invalidated,
              retry: scope.ids.filter((id) => smbFailures.some((row) => row.connection_id === id)),
            }));
          } else if (invalidated.length > 0) {
            // Superseded responses can revoke access, but cannot publish SMB readings or labels.
            setSmb((previous) => {
              const removed = previous.scope.ids.filter((id) => invalidated.includes(id));
              if (removed.length === 0) return previous;
              return {
                ...previous,
                rows: previous.rows.filter((row) => !belongsTo(row, removed)),
                pending: previous.pending.filter((id) => !removed.includes(id)),
                invalidated: [...new Set([...previous.invalidated, ...removed])],
                retry: previous.retry.filter((id) => !removed.includes(id)),
              };
            });
          }
          if (!currentWake) return null;
          setBackendReadings((previous) =>
            mapBackendReadings(next, (metric, storage, prior) => retain(metric, storage, prior, at, generation), previous)
          );
          // A host sample may already be several seconds old when it reaches the browser.
          // Refresh before the oldest host reading expires, even in summary mode.
          const hostRemaining = hostMetrics(next)
            .filter((metric) => isReading(metric) && metric.severity !== "informational")
            .map((metric) => limit(false) - (metric.age_seconds ?? 0) * 1000);
          hostRefreshIn = Math.max(HEALTH_TICK_MS, Math.min(...hostRemaining) - HOST_REFRESH_LEAD_MS);
          const failed = backendMetrics(next).filter((metric) => metric.severity === "unknown" && shouldRetry(metric));
          setBackendRetry(failed.length > 0);
          if (!failed.length) finishWakeRefresh("backend");
          setStartup(null);
          setNow(at);
          return { primary: retryResult(failed), secondary: currentScope ? retryResult(smbFailures) : null };
        } catch (error) {
          if (disposed || sessionCleared || (signal.aborted && signal.reason?.name !== "TimeoutError")) return null;
          const at = observeClock().elapsed;
          if (isAccessDenied(error)) {
            deny();
            policyPoll.cancel(performance.now() + POLICY_REFRESH_MS);
            return null;
          }
          if (!permitted() || generation !== currentGeneration.current) return null;
          if (scope.marker === smbScope.current.marker) setSmb((previous) => ({ ...previous, pending: [] }));
          setBackendRetry(true);
          setStartup(null);
          setNow(at);
          return "retry";
        }
      },
      () => Math.min(interval(), hostRefreshIn)
    );
    const canReadLocal = () =>
      canRead() && requiresCompanion && !noLocalAccess && (!companionUnsupported || recheckUnsupportedToken !== null) && samePairing();
    const finishUnsupportedRecheck = (token: number | null) => {
      // A result from an earlier dialog opening cannot use up the next opening's recheck.
      if (recheckUnsupportedToken === token) recheckUnsupportedToken = null;
    };
    const localPoll = createHealthPoll(async (signal) => {
      observeClock();
      const generation = currentGeneration.current;
      const recheckToken = recheckUnsupportedToken;
      try {
        const getCapacity = () => healthRequest(signal, () => companionService.getDrivesCapacity({ signal }));
        const listing = await getCapacity().catch((error: unknown) => {
          observeClock();
          if (!isCompanionPairingRejected(error) || generation !== currentGeneration.current || !samePairing() || !permitted()) {
            throw error;
          }
          return getCapacity();
        });
        signal.throwIfAborted();
        const at = observeClock().elapsed;
        if (!samePairing() || !permitted() || generation !== currentGeneration.current) return null;
        finishUnsupportedRecheck(recheckToken);
        companionUnsupported = false;
        reportedLocalDriveIds = new Set(listing.items.map(({ id }) => id));
        const addedDriveMissing = finishAddedDriveChecks(reportedLocalDriveIds);
        setRawLocalDrives((previous) =>
          listing.items.map((metric) =>
            retain(
              metric,
              true,
              previous.find((item) => item.id === metric.id),
              at,
              generation
            )
          )
        );
        setCompanionRejected(false);
        setCompanionUpdateRequired(false);
        setCompanionReady(true);
        const failed = listing.items.filter(shouldRetry);
        const result = retryResult(failed);
        setCompanionRetry(result !== "ok" || addedDriveMissing);
        if (result === "ok" && !addedDriveMissing) finishWakeRefresh("companion");
        setNow(at);
        return result === "ok" && addedDriveMissing ? "retry" : result;
      } catch (error) {
        if (disposed || sessionCleared || (signal.aborted && signal.reason?.name !== "TimeoutError")) return null;
        const at = observeClock().elapsed;
        if (!samePairing() || !permitted()) return null;
        const denied = isCompanionPairingRejected(error) || (isAccessDenied(error) && !isCompanionTimestampRejected(error));
        const unsupported = isCompanionCapacityUnsupported(error);
        const currentWake = generation === currentGeneration.current;
        if (currentWake) {
          finishUnsupportedRecheck(recheckToken);
          finishAddedDriveChecks();
        }
        if (denied || (unsupported && currentWake)) {
          companionUnsupported ||= unsupported;
          setCompanionRejected(denied);
          if (unsupported) setCompanionUpdateRequired(true);
          setRawLocalDrives([]);
          reportedLocalDriveIds.clear();
          setCompanionReady(false);
          driveTrackersRef.current.clear();
          setCompanionRetry(false);
          discardWakeBadge();
          return currentWake ? "ok" : null;
        }
        if (!currentWake) return null;
        if (companionUnsupported) {
          logger.warn("Could not recheck Companion drive capacity", { error }, "browser");
          return null;
        }
        setCompanionRetry(true);
        setNow(at);
        return "retry";
      }
    }, interval);

    let lastDrives = companionSession.getSnapshot().drives;
    const updateLocalDrives = () => {
      const { status, drives } = companionSession.getSnapshot();
      if (status !== "paired" || drives === lastDrives || !samePairing()) return;
      const driveIds = new Set(drives.map(({ driveId }) => driveId));
      const previousIds = new Set(lastDrives.map(({ driveId }) => driveId));
      const removedIds = new Set([...previousIds].filter((id) => !driveIds.has(id)));
      lastDrives = drives;
      if (removedIds.size > 0) {
        setRawLocalDrives((readings) => readings.filter(({ id }) => !removedIds.has(id)));
        for (const id of removedIds) {
          driveTrackersRef.current.delete(id);
          reportedLocalDriveIds.delete(id);
          uncheckedLocalDrives.delete(id);
        }
      }
      for (const id of driveIds) {
        if (!previousIds.has(id) && !reportedLocalDriveIds.has(id)) uncheckedLocalDrives.set(id, "checking");
      }
      publishAddedDriveCoverage();
      // A pending capacity response may still contain a drive removed from the list.
      localPoll.cancel();
      localPoll.tick(performance.now(), canReadLocal);
    };

    const adjustRecovery = (
      elapsed: number,
      presence: PollingRecoveryPresence,
      beforeGap: number | undefined,
      wake?: Pick<WakeRecovery, "badge" | "pending">
    ) => {
      setRecovery((active) => {
        if (!active) return wake ? { ...wake, budget: startPollingRecoveryBudget(elapsed, presence), afterPolicyExpiry: false } : null;
        const budget = movePollingRecoveryBudget(active.budget, elapsed, presence, beforeGap);
        if (!budget) return null;
        if (budget === active.budget && !wake) return active;
        return { ...active, budget, pending: wake?.pending ?? active.pending };
      });
    };
    const observeClock = () => {
      const current = readPollingClock();
      if (disposed || sessionCleared) return current;
      const isVisible = visible();
      const previous = lastTick.current;
      const gap = hasPollingGap(previous, current);
      let wake: Pick<WakeRecovery, "badge" | "pending"> | undefined;
      if (gap) {
        setWakeGeneration(++currentGeneration.current);
        setNow(current.elapsed);
        const badge = hiddenWakeBadge.current ?? { severity: lastSeverity.current, scopeMarker: smbScope.current.marker };
        if (isVisible) {
          wake = {
            badge,
            pending: { backend: true, companion: requiresCompanion && !noLocalAccess && !companionUnsupported && samePairing() },
          };
        } else hiddenWakeBadge.current = badge;
      }
      adjustRecovery(current.elapsed, getPollingRecoveryPresence(), gap ? previous.elapsed : undefined, wake);
      if (isVisible) {
        hiddenWakeBadge.current = null;
        lastTick.current = current;
        if (gap) {
          requestRefresh(true);
          policyPoll.tick(current.elapsed, visible);
        }
      }
      return current;
    };
    const tick = () => {
      if (!visible()) return;
      const current = observeClock();
      if (policyRef.current?.enabled && policyRef.current.permitted && current.elapsed >= policyValidUntil.current) {
        // Keep only the recovery window, not readings or the saved severity.
        invalidatePolicy(true);
        setVisibilityCheck("renewal");
      }
      startVisibleLocalCheck(current.elapsed);
      nextExpiry(current.elapsed);
      policyPoll.tick(current.elapsed, visible);
      tickSources();
    };
    const requestRefresh = (recheckPolicy: boolean) => {
      if (!visible()) return;
      if (recheckPolicy) policyPoll.refresh();
      backendPoll.refresh();
      localPoll.refresh();
    };
    const refresh = (recheckPolicy: boolean) => {
      requestRefresh(recheckPolicy);
      tick();
    };
    const onReturn = () => refresh(false);
    const onBlur = () => {
      const current = readPollingClock();
      const previous = lastTick.current;
      adjustRecovery(current.elapsed, getPollingRecoveryPresence(false), hasPollingGap(previous, current) ? previous.elapsed : undefined);
    };
    const onVisibility = () => {
      if (visible()) refresh(true);
      else onBlur();
    };
    const resetSession = () => {
      sessionCleared = true;
      policyPoll.cancel();
      deny();
    };
    const bootstrap = () => {
      sessionCleared = false;
      refresh(true);
    };
    const unsubClear = authSession.subscribeToClear(resetSession);
    const unsubIdentity = authSession.subscribeToIdentity((identity) => {
      resetSession();
      if (identity.userId !== null) bootstrap();
    });
    const unsubBootstrap = authSession.subscribeToBootstrap(bootstrap);
    const unsubSettings = subscribeHealthMonitoringSettingsChanged(() => refresh(true));
    const unsubDrives = requiresCompanion && !noLocalAccess ? companionSession.subscribe(updateLocalDrives) : undefined;
    pollControl.current = {
      observeClock,
      refreshScope: () => {
        backendPoll.refreshSecondary();
        tick();
      },
      dialogChanged: (open) => {
        recheckUnsupportedToken = open ? ++dialogOpenToken : null;
        refresh(open);
      },
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onReturn);
    window.addEventListener("blur", onBlur);
    window.addEventListener("online", onReturn);
    window.addEventListener("pageshow", onReturn);
    tick();
    const timer = window.setInterval(tick, HEALTH_TICK_MS);
    return () => {
      disposed = true;
      pollControl.current = null;
      window.clearInterval(timer);
      policyPoll.cancel();
      backendPoll.cancel();
      localPoll.cancel();
      unsubClear();
      unsubIdentity();
      unsubBootstrap();
      unsubSettings();
      unsubDrives?.();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onReturn);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("online", onReturn);
      window.removeEventListener("pageshow", onReturn);
    };
  }, [authenticated, discardWakeBadge, newLocalCheckDeadline, noLocalAccess, permitted, requiresCompanion, samePairing, timings]);

  useLayoutEffect(() => {
    const previous = smbScope.current;
    if (previous.key === smbIdsKey) return;
    pollControl.current?.observeClock();
    const scope = { key: smbIdsKey, ids: smbConnectionIds, marker: previous.marker + 1 };
    smbScope.current = scope;
    setSmb((checks) => ({
      scope,
      rows: checks.rows.filter((row) => belongsTo(row, scope.ids)),
      pending: scope.ids.filter((id) => !checks.scope.ids.includes(id) || checks.pending.includes(id)),
      invalidated: checks.invalidated.filter((id) => scope.ids.includes(id)),
      retry: checks.retry.filter((id) => scope.ids.includes(id)),
    }));
    pollControl.current?.refreshScope();
  }, [smbConnectionIds, smbIdsKey]);

  const previousDialog = useRef(dialogOpen);
  useEffect(() => {
    if (previousDialog.current !== dialogOpen) pollControl.current?.dialogChanged(dialogOpen);
    previousDialog.current = dialogOpen;
  }, [dialogOpen]);

  const refreshing = recovery !== null;
  const refreshingInScope = refreshing && recovery.badge.scopeMarker === smb.scope.marker && smb.scope.key === smbIdsKey;
  const monitoringVisible = Boolean(authenticated && policy?.enabled && policy?.permitted);
  const backendChecking = startup !== null && now < startup.until;
  const companionChecking =
    monitoringVisible &&
    requiresCompanion &&
    !noLocalAccess &&
    !companionReady &&
    !companionRetry &&
    !companionRejected &&
    !companionUpdateRequired &&
    (localCheckUntil === null || now < localCheckUntil);
  const expired = useCallback(
    <T extends TimedMetric>(metric: T): T => {
      const timing = timings.get(metric);
      return isReading(metric) && timing && (timing.expiresAt <= now || timing.generation !== wakeGeneration)
        ? { ...metric, availability: "stale", is_stale: true, severity: "unknown", recovery_pending: false }
        : metric;
    },
    [now, wakeGeneration, timings]
  );
  const smbRows = useMemo(
    () => smb.rows.filter((row) => belongsTo(row, smbConnectionIds)).map(expired),
    [smb.rows, smbConnectionIds, expired]
  );
  const smbCheckFailed =
    smb.invalidated.length > 0 ||
    smbRows.some(({ availability }) => availability !== "available" && availability !== "collecting" && availability !== "stale");
  const uncheckedSmbIds = smbConnectionIds.filter((id) => !smbRows.some((row) => row.connection_id === id && isReading(row)));
  const startupSmbExpired = startup?.scopeMarker === smb.scope.marker && !backendChecking;
  const isPendingSmb = (id: string) => !smb.scope.ids.includes(id) || (!startupSmbExpired && smb.pending.includes(id));
  const smbChecking = uncheckedSmbIds.some(isPendingSmb);
  const smbMissing = uncheckedSmbIds.some((id) => !isPendingSmb(id));
  const showSmbMissing = smbMissing && (!refreshingInScope || smbCheckFailed || !backendReadings);
  const smbCoverageNotes = useMemo(
    () => [
      ...(smbChecking ? [t("systemHealth.summary.smbChecking")] : []),
      ...(showSmbMissing ? [t("systemHealth.summary.smbMissing")] : []),
    ],
    [smbChecking, showSmbMissing, t]
  );
  const snapshot = useMemo((): HealthMonitoringSnapshot | null => {
    if (!backendReadings) return null;
    const readings = mapBackendReadings(backendReadings, expired);
    return {
      ...readings,
      smb_storage: smbRows,
      summary: summarizeBackend(t, readings, smbRows, smbMissing, smbCoverageNotes),
    };
  }, [backendReadings, expired, smbRows, smbMissing, smbCoverageNotes, t]);
  const backendUnavailable = backendRetry && !snapshot;

  const thresholds = snapshot?.thresholds ?? policy?.thresholds ?? DEFAULT_THRESHOLDS;

  const evaluatedLocalDrives: StorageMetric[] = useMemo(() => {
    let placeholder: Pick<StorageMetric, "id" | "severity" | "availability" | "message" | "action"> | null = null;
    if (companionUpdateRequired) {
      placeholder = {
        id: "companion-update-required",
        severity: "unknown",
        availability: "unsupported",
        message: t("systemHealth.metrics.updateCompanion"),
        action: t("systemHealth.metrics.updateCompanion"),
      };
    } else if (noLocalAccess || companionRejected || companionStatus === "reconnecting" || (requiresCompanion && !companionReady)) {
      placeholder = {
        id: "companion-unavailable",
        severity: "unknown",
        availability: companionRejected || noLocalAccess || !companionChecking ? "unavailable" : "collecting",
        message: companionRejected || noLocalAccess ? t("systemHealth.metrics.pairingLost") : t("systemHealth.summary.companionRetrying"),
        action: companionRejected || noLocalAccess ? t("systemHealth.metrics.pairingLost") : null,
      };
    } else if (companionStatus !== "paired") {
      placeholder = {
        id: "companion-not-connected",
        severity: "informational",
        availability: "unsupported",
        message: t("systemHealth.overview.localDriveHelp"),
        action: t("systemHealth.overview.localDriveHelp"),
      };
    }

    if (placeholder) {
      return [
        {
          ...placeholder,
          kind: "local_drive",
          label: t("systemHealth.overview.localDrives"),
          is_placeholder: true,
          source: "Companion localhost:21549",
          semantics: "posix_unprivileged_blocks",
          available_bytes: null,
          total_bytes: null,
          available_tenths_percent: null,
          available_percent: null,
          warning_tenths_percent: thresholds.available_space_warning_tenths_percent,
          error_tenths_percent: thresholds.available_space_error_tenths_percent,
          recovery_pending: false,
          sampled_at: null,
          age_seconds: null,
          is_stale: false,
        },
      ];
    }

    return rawLocalDrives.map((sample): StorageMetric => {
      const drive = expired(sample);
      const warnTenths = thresholds.available_space_warning_tenths_percent;
      const errTenths = thresholds.available_space_error_tenths_percent;
      const sourceLabel = `Companion (${drive.drive_type})`;

      if (
        drive.availability !== "available" ||
        drive.is_stale ||
        drive.total_bytes === null ||
        drive.total_bytes <= 0 ||
        drive.available_bytes === null
      ) {
        const availPercent =
          drive.total_bytes && drive.total_bytes > 0 && drive.available_bytes !== null
            ? Math.round((1000 * drive.available_bytes) / drive.total_bytes) / 10
            : null;
        const availTenths =
          drive.total_bytes && drive.total_bytes > 0 && drive.available_bytes !== null
            ? Math.floor((1000 * drive.available_bytes) / drive.total_bytes)
            : null;
        return {
          id: `local-drive-${drive.id}`,
          kind: "local_drive",
          label: drive.name,
          source: sourceLabel,
          semantics: drive.semantics,
          severity: drive.availability === "unsupported" ? "informational" : "unknown",
          availability: drive.availability as MetricAvailability,
          available_bytes: drive.available_bytes,
          total_bytes: drive.total_bytes,
          actual_free_bytes: drive.actual_free_bytes ?? null,
          available_tenths_percent: availTenths,
          available_percent: availPercent,
          warning_tenths_percent: warnTenths,
          error_tenths_percent: errTenths,
          recovery_pending: false,
          sampled_at: drive.sampled_at,
          age_seconds: drive.age_seconds,
          is_stale: drive.is_stale,
          message: drive.message ?? null,
          action: null,
        };
      }

      let tracker = driveTrackersRef.current.get(drive.id);
      if (!tracker) {
        tracker = {
          signature: "",
          committedSeverity: "ok",
          warningClearStreak: 0,
          errorClearStreak: 0,
          lastReadingKey: null,
        };
        driveTrackersRef.current.set(drive.id, tracker);
      }

      const readingKey = `${drive.sampled_at ?? ""}:${drive.available_bytes}:${drive.total_bytes}`;
      const { severity, recoveryPending } = evaluateLocalDriveThresholds(
        tracker,
        drive.available_bytes,
        drive.total_bytes,
        warnTenths,
        errTenths,
        readingKey
      );
      const availTenths = Math.floor((1000 * drive.available_bytes) / drive.total_bytes);
      const availPercent = Math.round((1000 * drive.available_bytes) / drive.total_bytes) / 10;

      return {
        id: `local-drive-${drive.id}`,
        kind: "local_drive",
        label: drive.name,
        source: sourceLabel,
        semantics: drive.semantics,
        severity,
        availability: "available",
        available_bytes: drive.available_bytes,
        total_bytes: drive.total_bytes,
        actual_free_bytes: drive.actual_free_bytes ?? null,
        available_tenths_percent: availTenths,
        available_percent: availPercent,
        warning_tenths_percent: warnTenths,
        error_tenths_percent: errTenths,
        recovery_pending: recoveryPending,
        sampled_at: drive.sampled_at,
        age_seconds: drive.age_seconds,
        is_stale: false,
        message: null,
        action: severity === "warning" || severity === "error" ? t("systemHealth.metrics.localDriveAction") : null,
      };
    });
  }, [
    expired,
    companionChecking,
    companionRejected,
    companionReady,
    companionStatus,
    companionUpdateRequired,
    rawLocalDrives,
    noLocalAccess,
    requiresCompanion,
    t,
    thresholds.available_space_error_tenths_percent,
    thresholds.available_space_warning_tenths_percent,
  ]);

  const joined = useMemo(() => {
    if (!monitoringVisible) {
      return {
        visible: false,
        severity: "unknown" as AggregateHealthSeverity,
        headline: "",
        incompleteCoverage: false,
        coverageNotes: [] as string[],
        lastUpdatedAt: null as string | null,
        checking: false,
      };
    }

    const notes = [...(snapshot?.summary.coverage_notes ?? smbCoverageNotes)];
    const localErrors = evaluatedLocalDrives.filter((d) => d.severity === "error");
    const localWarnings = evaluatedLocalDrives.filter((d) => d.severity === "warning");
    const localUnknowns = evaluatedLocalDrives.filter((d) => d.severity === "unknown");
    const localOptional = evaluatedLocalDrives.filter((d) => d.severity === "informational");

    const localMissing =
      addedDriveCoverage.missing || localUnknowns.some((item) => !item.is_placeholder || item.availability !== "collecting");
    if (companionUpdateRequired) {
      notes.push(t("systemHealth.metrics.updateCompanion"));
    } else if (localUnknowns.length > 0 || addedDriveCoverage.missing) {
      notes.push(t("systemHealth.summary.localDriveUnknownHeadline"));
    }
    if (addedDriveCoverage.checking && !companionUpdateRequired && !companionRejected) {
      notes.push(`${t("systemHealth.overview.localDrives")}: ${t("systemHealth.overview.checking")}`);
    }
    if (localOptional.length > 0) {
      notes.push(`${localOptional.map((d) => d.label).join(", ")}: ${t("systemHealth.statuses.notAvailable")}`);
    }
    if (backendUnavailable) {
      notes.unshift(t("systemHealth.summary.backendUnavailableHeadline"));
    }

    const backendSeverity = snapshot?.summary.severity ?? "unknown";
    const missing = smbMissing || localMissing || (snapshot ? backendSeverity === "unknown" : !backendChecking);
    const requiredSourceNotReady = !snapshot || (requiresCompanion && !companionReady);

    const liveSeverity = aggregateSeverity(
      [...(snapshot ? [snapshot.summary] : []), ...evaluatedLocalDrives.filter((item) => item.severity !== "unknown")],
      missing || requiredSourceNotReady || addedDriveCoverage.checking
    );
    let severity = liveSeverity;
    const knownUnavailable =
      smbCheckFailed ||
      addedDriveCoverage.missing ||
      companionRejected ||
      noLocalAccess ||
      companionUpdateRequired ||
      (snapshot && backendMetrics(snapshot).some((item) => item.availability === "permission_denied")) ||
      evaluatedLocalDrives.some((item) => item.availability === "permission_denied");
    if (
      refreshingInScope &&
      recovery &&
      !recovery.afterPolicyExpiry &&
      !requiredSourceNotReady &&
      !knownUnavailable &&
      (!addedDriveCoverage.checking || recovery.badge.severity !== "ok")
    ) {
      if (
        severity === "unknown" ||
        (severity !== "error" && recovery.badge.severity === "error") ||
        (severity === "ok" && recovery.badge.severity === "warning")
      )
        severity = recovery.badge.severity;
    }

    const checkingDuringRecovery =
      refreshingInScope && (recovery?.afterPolicyExpiry || addedDriveCoverage.checking) && severity === "unknown";
    const checking =
      !knownUnavailable &&
      (checkingDuringRecovery ||
        (!missing &&
          (backendChecking || companionChecking || smbChecking || addedDriveCoverage.checking) &&
          (severity === "ok" || severity === "unknown")));
    let headline = snapshot?.summary.headline ?? t("systemHealth.summary.neverUpdated");
    if (backendUnavailable && severity === "unknown") {
      headline = t("systemHealth.summary.backendUnavailableHeadline");
    } else if (severity === "error" || severity === "warning") {
      const count = severity === "error" ? localErrors.length : localWarnings.length;
      if (count > 0) {
        if (snapshot && backendSeverity === severity) {
          const backendStorageCount = [...snapshot.application_storage, ...smbRows].filter((item) => item.severity === severity).length;
          headline = hostMetrics(snapshot).some((metric) => metric.severity === severity)
            ? t(`systemHealth.overview.${severity}`)
            : storageHeadline(t, severity, backendStorageCount + count);
        } else if (severity === "error") {
          headline =
            count === 1 ? t("systemHealth.summary.localDriveErrorHeadline") : t("systemHealth.summary.localDriveErrorsHeadline", { count });
        } else {
          headline =
            count === 1
              ? t("systemHealth.summary.localDriveWarningHeadline")
              : t("systemHealth.summary.localDriveWarningsHeadline", { count });
        }
      }
    } else if (severity === "unknown" && backendSeverity === "ok" && (localUnknowns.length > 0 || addedDriveCoverage.missing)) {
      headline = companionUpdateRequired ? t("systemHealth.metrics.updateCompanion") : t("systemHealth.summary.localDriveUnknownHeadline");
      if (companionRejected || noLocalAccess) headline = t("systemHealth.metrics.pairingLost");
    }
    if (checking) headline = t("systemHealth.overview.checking");
    else if (refreshing && !knownUnavailable && (severity !== liveSeverity || (!smbMissing && severity === "ok"))) {
      headline = t("systemHealth.summary.refreshing");
    }

    return {
      visible: true,
      severity,
      headline,
      incompleteCoverage: notes.length > 0 || missing || checking,
      coverageNotes: notes,
      lastUpdatedAt: latestReading([...(snapshot ? backendMetrics(snapshot) : []), ...smbRows, ...evaluatedLocalDrives]),
      checking,
    };
  }, [
    addedDriveCoverage,
    backendChecking,
    backendUnavailable,
    companionChecking,
    companionReady,
    companionRejected,
    companionUpdateRequired,
    evaluatedLocalDrives,
    monitoringVisible,
    noLocalAccess,
    recovery,
    refreshing,
    refreshingInScope,
    requiresCompanion,
    smbCheckFailed,
    smbChecking,
    smbCoverageNotes,
    smbMissing,
    smbRows,
    snapshot,
    t,
  ]);

  useLayoutEffect(() => {
    lastSeverity.current = joined.severity;
  });

  return {
    visible: joined.visible,
    checkingVisibility: authenticated && visibilityCheck !== null,
    severity: joined.severity,
    headline: joined.headline,
    incompleteCoverage: joined.incompleteCoverage,
    coverageNotes: joined.coverageNotes,
    smbCoverageNotes: joined.visible ? smbCoverageNotes : [],
    lastUpdatedAt: joined.lastUpdatedAt,
    backendUnavailable,
    snapshot,
    localDrives: evaluatedLocalDrives,
    companionUpdateRequired,
    refreshing,
    checking: joined.checking,
    retryNotes: [
      ...(policyRetry ? [t("systemHealth.summary.policyRetrying")] : []),
      ...(backendRetry || (smb.scope.key === smbIdsKey && smb.retry.length > 0) ? [t("systemHealth.summary.backendRetrying")] : []),
      ...(companionRetry || companionStatus === "reconnecting" ? [t("systemHealth.summary.companionRetrying")] : []),
    ],
  };
}
