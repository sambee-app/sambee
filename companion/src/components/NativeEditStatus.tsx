import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { getCurrentRegionalLocale, translate } from "../i18n";
import { log } from "../lib/logger";
import type {
  NativeEditAction,
  NativeEditMigrationStatus,
  NativeEditRemovalResult,
  NativeEditSessionStatus,
  NativeEditStatusResponse,
} from "../types";
import { ModalDialog } from "./ModalDialog";
import "../styles/native-edit-status.css";

const STATUS_REFRESH_INTERVAL_MS = 5_000;

type ActionFeedback = { message: string; error: boolean } | null;
type PendingConfirmation =
  | { kind: "session"; session: NativeEditSessionStatus; action: NativeEditAction }
  | { kind: "migration"; migrationId: string }
  | { kind: "storage" }
  | null;

const COMMAND_BY_ACTION: Record<Exclude<NativeEditAction, "download_edited_copy">, string> = {
  stop_watching: "stop_native_edit_watching",
  resume_watching: "resume_native_edit_watching",
  retry_sync: "retry_native_edit_sync",
  check_publication_status: "check_native_edit_receipt",
  save_as_copy: "save_native_edit_as_copy",
  discard_local_edits: "discard_native_edit_local_edits",
  keep_local_copy_only: "keep_native_edit_local_only",
  resume_editing_session: "resume_native_edit_editing_session",
  remove_local_copy: "remove_native_edit_local_copy",
};

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" && error ? error : translate("nativeEditStatus.errors.actionFailed");
}

function formatBytes(bytes: number): string {
  const formatter = new Intl.NumberFormat(getCurrentRegionalLocale(), {
    maximumFractionDigits: 1,
  });
  if (bytes < 1024) return translate("nativeEditStatus.storage.bytes", { value: formatter.format(bytes) });
  if (bytes < 1024 ** 2) return translate("nativeEditStatus.storage.kib", { value: formatter.format(bytes / 1024) });
  if (bytes < 1024 ** 3) return translate("nativeEditStatus.storage.mib", { value: formatter.format(bytes / 1024 ** 2) });
  return translate("nativeEditStatus.storage.gib", { value: formatter.format(bytes / 1024 ** 3) });
}

function actionNeedsConfirmation(session: NativeEditSessionStatus, action: NativeEditAction): boolean {
  return (
    action === "discard_local_edits" ||
    action === "keep_local_copy_only" ||
    action === "remove_local_copy" ||
    (action === "resume_editing_session" && session.hasLocalOnlyPause)
  );
}

function isActionSafeToShow(session: NativeEditSessionStatus, action: NativeEditAction): boolean {
  return action !== "discard_local_edits" || Boolean(session.discardVersion);
}

function actionLabel(action: NativeEditAction): string {
  return translate(`nativeEditStatus.actions.${action}`);
}

function sessionStateLabel(session: NativeEditSessionStatus): string {
  return translate(`nativeEditStatus.sessionStates.${session.state}`);
}

function attentionText(reason: NativeEditSessionStatus["needsAttention"]): string {
  return reason ? translate(`nativeEditStatus.attention.${reason}`) : translate("nativeEditStatus.errors.unavailable");
}

function removalReasonText(reasonCode: string | null): string {
  switch (reasonCode) {
    case "watching":
      return translate("nativeEditStatus.storage.reasons.watching");
    case "working_file_missing":
      return translate("nativeEditStatus.storage.reasons.working_file_missing");
    case "digest_mismatch":
      return translate("nativeEditStatus.storage.reasons.digest_mismatch");
    case "app_in_use":
      return translate("nativeEditStatus.storage.reasons.app_in_use");
    case "check_inconclusive":
      return translate("nativeEditStatus.storage.reasons.check_inconclusive");
    case "pending_capture":
      return translate("nativeEditStatus.storage.reasons.pending_capture");
    case "pending_snapshot":
      return translate("nativeEditStatus.storage.reasons.pending_snapshot");
    case "uncertain_publication":
      return translate("nativeEditStatus.storage.reasons.uncertain_publication");
    case "local_only_pause":
      return translate("nativeEditStatus.storage.reasons.local_only_pause");
    case "needs_attention":
      return translate("nativeEditStatus.storage.reasons.needs_attention");
    case "no_confirmed_baseline":
      return translate("nativeEditStatus.storage.reasons.no_confirmed_baseline");
    case "already_removed":
      return translate("nativeEditStatus.storage.reasons.already_removed");
    default:
      return translate("nativeEditStatus.storage.reasons.unknown");
  }
}

function stateChangedText(session: NativeEditSessionStatus): string {
  return translate("nativeEditStatus.session.changedAt", {
    time: new Date(session.stateChangedAtEpochSeconds * 1000).toLocaleString(getCurrentRegionalLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
    }),
  });
}

function needsVerifiedLocalCopy(action: NativeEditAction): boolean {
  return action === "remove_local_copy" || action === "discard_local_edits";
}

function isDestructiveAction(action: NativeEditAction): boolean {
  return action === "discard_local_edits" || action === "remove_local_copy";
}

function sessionNeedsAttention(session: NativeEditSessionStatus): boolean {
  return (
    session.state === "needs_attention" ||
    session.needsAttention !== null ||
    session.hasUncertainPublication ||
    session.hasLocalOnlyPause ||
    session.syncPhase === "needs_attention"
  );
}

function sessionExplanation(session: NativeEditSessionStatus): string {
  if (session.needsAttention) return attentionText(session.needsAttention);
  if (session.hasLocalOnlyPause) return translate("nativeEditStatus.messages.localOnly");
  if (session.hasUncertainPublication) return translate("nativeEditStatus.messages.uncertainPublication");
  if (session.waitingForWriter) return translate("nativeEditStatus.messages.waitingForApp");
  switch (session.state) {
    case "sync_complete":
      return translate("nativeEditStatus.session.syncCompleteExplanation");
    case "syncing":
      return translate("nativeEditStatus.session.syncingExplanation");
    case "waiting_to_sync":
      return translate("nativeEditStatus.session.waitingExplanation");
    case "not_watching":
      return translate("nativeEditStatus.session.stoppedExplanation");
    case "removed":
      return translate("nativeEditStatus.session.removedExplanation");
    default:
      return translate("nativeEditStatus.session.watchingExplanation");
  }
}

function mergeSessionWithDetails(
  session: NativeEditSessionStatus,
  previousById: Map<string, NativeEditSessionStatus>
): NativeEditSessionStatus {
  const prior = previousById.get(session.sessionId);
  if (!prior) return session;
  const priorHasDetails = prior.appUseAvailable || prior.localSafety !== "unavailable";
  const nextHasDetails = session.appUseAvailable || session.localSafety !== "unavailable";
  if (
    nextHasDetails ||
    !priorHasDetails ||
    !session.fileVersion ||
    prior.fileVersion !== session.fileVersion ||
    prior.observation !== session.observation ||
    prior.needsAttention !== session.needsAttention ||
    prior.pendingSnapshots !== session.pendingSnapshots ||
    prior.stateChangedAtEpochSeconds !== session.stateChangedAtEpochSeconds
  ) {
    return session;
  }
  const detailActions = prior.actions.filter((action) => needsVerifiedLocalCopy(action) && !session.actions.includes(action));
  const preservedState = prior.state === "sync_complete" && session.state === "watching" ? prior.state : session.state;
  return {
    ...session,
    state: preservedState,
    localSafety: prior.localSafety,
    appNames: prior.appNames,
    appUseAvailable: prior.appUseAvailable,
    reclaimableBytes: prior.reclaimableBytes,
    discardReclaimableBytes: prior.discardReclaimableBytes,
    discardVersion: prior.discardVersion,
    conflictCopyConfirmed: prior.discardVersion ? prior.conflictCopyConfirmed : session.conflictCopyConfirmed,
    actions: [...session.actions, ...detailActions],
  };
}

function mergeBasicStatus(previous: NativeEditStatusResponse | null, next: NativeEditStatusResponse): NativeEditStatusResponse {
  if (!previous) return next;
  const previousById = new Map<string, NativeEditSessionStatus>();
  for (const session of previous.retainedCopies ?? []) {
    previousById.set(session.sessionId, session);
  }
  for (const session of previous.sessions) {
    previousById.set(session.sessionId, session);
  }
  const sessions = next.sessions.map((session) => mergeSessionWithDetails(session, previousById));
  const retainedCopies = next.retainedCopies?.map((session) => mergeSessionWithDetails(session, previousById));
  const mergedForTotal = retainedCopies ?? sessions;
  const reclaimableBytes = mergedForTotal.reduce((sum, session) => sum + (session.reclaimableBytes ?? 0), 0);
  return {
    ...next,
    sessions,
    ...(retainedCopies ? { retainedCopies } : {}),
    reclaimableBytes,
  };
}

export function NativeEditStatus() {
  const [status, setStatus] = useState<NativeEditStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkingAppUse, setCheckingAppUse] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation>(null);
  const [discardConfirmed, setDiscardConfirmed] = useState(false);
  const [removalResult, setRemovalResult] = useState<NativeEditRemovalResult | null>(null);
  const [search, setSearch] = useState("");
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({});
  const mounted = useRef(false);
  const visibilityEpoch = useRef(0);
  const activeRefresh = useRef<{ epoch: number; includeDialogDetails: boolean; result: Promise<void> } | null>(null);

  const refresh = useCallback(async (options: { includeDialogDetails?: boolean; clearFeedback?: boolean } = {}) => {
    if (!mounted.current || document.visibilityState !== "visible") return;
    const includeDialogDetails = options.includeDialogDetails ?? false;
    const clearFeedback = options.clearFeedback ?? false;
    const epoch = visibilityEpoch.current;
    const isCurrent = () => visibilityEpoch.current === epoch && document.visibilityState === "visible";
    if (activeRefresh.current) {
      if (activeRefresh.current.epoch === epoch && (!includeDialogDetails || activeRefresh.current.includeDialogDetails)) {
        return activeRefresh.current.result;
      }
      await activeRefresh.current.result;
      if (!isCurrent()) return;
    }

    setLoading(true);
    if (includeDialogDetails) setCheckingAppUse(true);
    const result = invoke<NativeEditStatusResponse>("get_native_edit_status", { includeDialogDetails })
      .then((nextStatus) => {
        if (isCurrent()) {
          setStatus((previous) => (includeDialogDetails ? nextStatus : mergeBasicStatus(previous, nextStatus)));
          if (clearFeedback) setFeedback(null);
        }
      })
      .catch((error) => {
        log.error("Failed to read native-edit status:", error);
        if (isCurrent()) setFeedback({ message: errorMessage(error), error: true });
      })
      .finally(() => {
        activeRefresh.current = null;
        if (isCurrent()) {
          setLoading(false);
          if (includeDialogDetails) setCheckingAppUse(false);
        }
      });
    activeRefresh.current = { epoch, includeDialogDetails, result };
    return result;
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    mounted.current = true;
    const onVisibilityChange = () => {
      visibilityEpoch.current += 1;
      window.clearInterval(timer);
      if (document.visibilityState === "visible") {
        // Show sync and storage state immediately, then run one dialog-open
        // Restart Manager check without polling Restart Manager in the background.
        void refresh({ includeDialogDetails: false }).then(() => refresh({ includeDialogDetails: true }));
        timer = window.setInterval(() => void refresh({ includeDialogDetails: false }), STATUS_REFRESH_INTERVAL_MS);
      }
    };
    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    const unlisten = listen("automatic-native-edit-status-changed", () => {
      void refresh({ includeDialogDetails: false });
    }).catch((error) => {
      log.warn("Failed to subscribe to native-edit status changes:", error);
      return null;
    });
    return () => {
      mounted.current = false;
      visibilityEpoch.current += 1;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      void unlisten.then((dispose) => dispose?.());
    };
  }, [refresh]);

  const runAction = async (session: NativeEditSessionStatus, action: NativeEditAction, confirmedDiscardWithoutCopy = false) => {
    const key = `${session.sessionId}:${action}`;
    setBusy(key);
    setFeedback(null);
    try {
      if (action === "download_edited_copy") {
        const exported = await invoke<boolean | undefined>("export_native_edit_copy", { sessionId: session.sessionId });
        if (exported !== false) {
          setFeedback({ message: translate("nativeEditStatus.messages.exportFinished", { name: session.originalName }), error: false });
        }
      } else {
        const args: Record<string, unknown> = { sessionId: session.sessionId };
        if (action === "discard_local_edits") {
          args.discardVersion = session.discardVersion;
          args.confirmedDiscardWithoutCopy = confirmedDiscardWithoutCopy;
        }
        if (action === "remove_local_copy") args.confirmed = true;
        const result = await invoke<{ destinationPath?: string | null } | undefined>(COMMAND_BY_ACTION[action], args);
        const destinationPath = action === "save_as_copy" ? result?.destinationPath : null;
        setFeedback({
          message: destinationPath
            ? translate("nativeEditStatus.messages.conflictCopyCreated", { path: destinationPath })
            : translate("nativeEditStatus.messages.actionCompleted"),
          error: false,
        });
      }
      await refresh({
        includeDialogDetails: action === "stop_watching" || action === "remove_local_copy" || action === "discard_local_edits",
        clearFeedback: false,
      });
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
      if (action === "discard_local_edits") {
        await refresh({ includeDialogDetails: true, clearFeedback: false });
      }
    } finally {
      setBusy(null);
      setPendingConfirmation(null);
      setDiscardConfirmed(false);
    }
  };

  const requestAction = (session: NativeEditSessionStatus, action: NativeEditAction) => {
    if (actionNeedsConfirmation(session, action)) {
      setDiscardConfirmed(false);
      setPendingConfirmation({ kind: "session", session, action });
      return;
    }
    void runAction(session, action);
  };

  const openStatusOnlyCommands = (status: NativeEditStatusResponse | null) =>
    status?.sessions.reduce(
      (count, session) => count + session.actions.filter((action) => isActionSafeToShow(session, action)).length,
      0
    ) ?? 0;

  const exportMigration = async (migration: NativeEditMigrationStatus) => {
    setBusy(`migration:${migration.migrationId}`);
    setFeedback(null);
    try {
      const exported = await invoke<boolean | undefined>("export_native_edit_migration", { migrationId: migration.migrationId });
      if (exported !== false) {
        setFeedback({ message: translate("nativeEditStatus.messages.exportFinished", { name: migration.originalName }), error: false });
      }
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(null);
    }
  };

  const discardMigration = async (migrationId: string) => {
    setBusy(`migration:${migrationId}`);
    try {
      await invoke("discard_native_edit_migration", { migrationId, confirmed: true });
      await refresh({ includeDialogDetails: false });
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(null);
      setPendingConfirmation(null);
    }
  };

  const removeStoppedCopies = async () => {
    setBusy("storage:remove-stopped");
    setRemovalResult(null);
    try {
      setRemovalResult(await invoke<NativeEditRemovalResult>("remove_stopped_native_edit_copies", { confirmed: true }));
      await refresh({ includeDialogDetails: true });
    } catch (error) {
      setFeedback({ message: errorMessage(error), error: true });
    } finally {
      setBusy(null);
      setPendingConfirmation(null);
    }
  };

  const toggleRow = (sessionId: string, currentlyExpanded: boolean) => {
    setExpandedOverrides((prev) => ({ ...prev, [sessionId]: !currentlyExpanded }));
  };

  const renderSession = (session: NativeEditSessionStatus) => {
    const removed = session.state === "removed";
    const attention = !removed && sessionNeedsAttention(session);
    const stopped = !removed && session.observation === "not_watching";
    const expanded = expandedOverrides[session.sessionId] ?? attention;
    const detailsId = `native-edit-details-${session.sessionId}`;
    const safeActions = session.actions.filter((action) => isActionSafeToShow(session, action));
    const inlineActions = attention ? [] : safeActions;
    const detailActions = attention ? safeActions : [];
    const showAppUse =
      !removed &&
      (session.waitingForWriter || stopped || attention) &&
      (session.appNames.length > 0 || checkingAppUse || !session.appUseAvailable);
    const metadata = [
      stateChangedText(session),
      !removed &&
        session.sizeBytes !== null &&
        (stopped && session.reclaimableBytes !== null
          ? translate("nativeEditStatus.session.storage", {
              size: formatBytes(session.sizeBytes),
              reclaimable: formatBytes(session.reclaimableBytes),
            })
          : translate("nativeEditStatus.session.retainedSize", { size: formatBytes(session.sizeBytes) })),
    ].filter(Boolean);

    return (
      <article
        key={session.sessionId}
        class={`native-edit-status__row native-edit-status__row--${session.state}${expanded ? " native-edit-status__row--expanded" : ""}`}
      >
        <div class="native-edit-status__row-header">
          <button
            type="button"
            class="native-edit-status__disclosure"
            title={session.originalName}
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            onClick={() => toggleRow(session.sessionId, expanded)}
          >
            <span class={`native-edit-status__chevron${expanded ? " native-edit-status__chevron--expanded" : ""}`} aria-hidden="true">
              &#9656;
            </span>
            <bdi dir="auto" class="native-edit-status__filename">
              {session.originalName}
            </bdi>
            <span class={`native-edit-status__state${attention ? " native-edit-status__state--attention" : ""}`}>
              {sessionStateLabel(session)}
              {attention && !expanded && <span class="native-edit-status__review-cue">{translate("nativeEditStatus.session.review")}</span>}
            </span>
          </button>
          {inlineActions.length > 0 && (
            <div class="native-edit-status__row-actions">
              {inlineActions.map((action) => (
                <button
                  key={action}
                  type="button"
                  class={`dialog-btn native-edit-status__row-btn ${isDestructiveAction(action) ? "dialog-btn--danger" : "dialog-btn--ghost"}`}
                  disabled={busy !== null}
                  onClick={() => requestAction(session, action)}
                >
                  {busy === `${session.sessionId}:${action}` ? translate("nativeEditStatus.actions.working") : actionLabel(action)}
                </button>
              ))}
            </div>
          )}
        </div>
        {expanded && (
          <div id={detailsId} class="native-edit-status__details">
            <p class={attention ? "native-edit-status__warning-text" : "native-edit-status__detail"}>{sessionExplanation(session)}</p>
            {stopped && <p class="native-edit-status__detail">{translate("nativeEditStatus.session.staleCopy")}</p>}
            {session.localNameAdjusted && session.localName !== session.originalName && (
              <p class="native-edit-status__detail">{translate("nativeEditStatus.session.localName", { name: session.localName })}</p>
            )}
            {!removed && session.localSafety !== "verified_safe" && (
              <p class={session.localSafety === "unavailable" ? "native-edit-status__safety-warning" : "native-edit-status__detail"}>
                {translate(`nativeEditStatus.localSafety.${session.localSafety}`)}
              </p>
            )}
            {showAppUse && (
              <p class="native-edit-status__detail">
                {session.appNames.length > 0
                  ? translate("nativeEditStatus.appUse.inUse", { names: session.appNames.join(", ") })
                  : checkingAppUse && !session.appUseAvailable
                    ? translate("nativeEditStatus.appUse.checking")
                    : translate(session.appUseAvailable ? "nativeEditStatus.appUse.none" : "nativeEditStatus.appUse.unavailable")}
              </p>
            )}
            {metadata.length > 0 && <p class="native-edit-status__detail">{metadata.join(" \u00b7 ")}</p>}
            {detailActions.length > 0 && (
              <div class="native-edit-status__actions">
                {detailActions.map((action) => (
                  <button
                    key={action}
                    type="button"
                    class={`dialog-btn native-edit-status__row-btn ${isDestructiveAction(action) ? "dialog-btn--danger" : "dialog-btn--ghost"}`}
                    disabled={busy !== null}
                    onClick={() => requestAction(session, action)}
                  >
                    {busy === `${session.sessionId}:${action}` ? translate("nativeEditStatus.actions.working") : actionLabel(action)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  const currentById = new Map<string, NativeEditSessionStatus>();
  for (const session of status?.sessions ?? []) {
    if (session.state !== "removed") currentById.set(session.sessionId, session);
  }
  for (const session of status?.retainedCopies ?? []) {
    if (session.state !== "removed" && !currentById.has(session.sessionId)) {
      currentById.set(session.sessionId, session);
    }
  }
  const currentSessions = Array.from(currentById.values()).sort(
    (left, right) => Number(sessionNeedsAttention(right)) - Number(sessionNeedsAttention(left))
  );
  const recentSessions = (status?.sessions ?? []).filter((session) => session.state === "removed" && !currentById.has(session.sessionId));
  const regionalLocale = getCurrentRegionalLocale();
  const normalizeName = (name: string) => name.normalize().toLocaleLowerCase(regionalLocale);
  const query = normalizeName(search.trim());
  const matchesName = (session: NativeEditSessionStatus) =>
    !query ||
    normalizeName(session.originalName).includes(query) ||
    (session.localNameAdjusted && normalizeName(session.localName).includes(query));
  const currentMatches = currentSessions.filter(matchesName);
  const recentMatches = recentSessions.filter(matchesName);
  const hasActivity = currentSessions.length > 0 || recentSessions.length > 0;
  const showRecent = Boolean(query) || recentExpanded;
  const totalReclaimableBytes =
    status?.reclaimableBytes ?? currentSessions.reduce((sum, session) => sum + (session.reclaimableBytes ?? 0), 0);
  const hasSessionAttention = currentSessions.some(sessionNeedsAttention);
  const isLegacyRecoveryOnlyAttention =
    status?.overall === "needs_attention" &&
    status.migrations.length > 0 &&
    (status.startupRecoveryIssueCount ?? 0) === 0 &&
    !hasSessionAttention;

  const confirmationSession = pendingConfirmation?.kind === "session" ? pendingConfirmation.session : undefined;
  const confirmationChanged =
    pendingConfirmation?.kind === "session" &&
    needsVerifiedLocalCopy(pendingConfirmation.action) &&
    !currentSessions.some(
      (session) =>
        session.sessionId === pendingConfirmation.session.sessionId &&
        session.fileVersion === pendingConfirmation.session.fileVersion &&
        session.discardVersion === pendingConfirmation.session.discardVersion &&
        session.conflictCopyConfirmed === pendingConfirmation.session.conflictCopyConfirmed &&
        session.actions.includes(pendingConfirmation.action)
    );
  useEffect(() => {
    if (confirmationChanged && !busy) {
      setPendingConfirmation(null);
      setDiscardConfirmed(false);
      setFeedback({ message: translate("nativeEditStatus.messages.copyChanged"), error: true });
    }
  }, [busy, confirmationChanged]);

  const requiresExplicitDiscardCheckbox =
    pendingConfirmation?.kind === "session" &&
    pendingConfirmation.action === "discard_local_edits" &&
    confirmationSession !== undefined &&
    !confirmationSession.conflictCopyConfirmed;
  const isDestructiveConfirmation =
    pendingConfirmation?.kind === "storage" ||
    pendingConfirmation?.kind === "migration" ||
    (pendingConfirmation?.kind === "session" && isDestructiveAction(pendingConfirmation.action));
  const pendingEstimatedReclaimedBytes =
    pendingConfirmation?.kind === "session" && confirmationSession
      ? pendingConfirmation.action === "discard_local_edits"
        ? (confirmationSession.discardReclaimableBytes ?? confirmationSession.sizeBytes)
        : (confirmationSession.reclaimableBytes ?? confirmationSession.sizeBytes)
      : pendingConfirmation?.kind === "storage"
        ? totalReclaimableBytes
        : null;

  return (
    <main class="native-edit-status">
      <header class="native-edit-status__header companion-action-row">
        <div class="companion-action-row__content">
          <h1 class="companion-window-title">{translate("nativeEditStatus.title")}</h1>
          <p>{translate("nativeEditStatus.subtitle")}</p>
        </div>
        <button
          type="button"
          class="dialog-btn dialog-btn--ghost companion-action-row__action"
          onClick={() => void refresh({ includeDialogDetails: true, clearFeedback: true })}
          disabled={loading}
        >
          {loading ? translate("nativeEditStatus.actions.refreshing") : translate("nativeEditStatus.actions.refresh")}
        </button>
      </header>

      {openStatusOnlyCommands(status) === 0 && status && status.runtimeAvailable && currentSessions.length > 0 && (
        <p class="native-edit-status__detail">{translate("nativeEditStatus.noActionsNeeded")}</p>
      )}

      {loading && !status ? (
        <p role="status">{translate("nativeEditStatus.loading")}</p>
      ) : (
        <>
          <section class={`native-edit-status__summary native-edit-status__summary--${status?.overall ?? "ready"}`}>
            <div>
              <strong>
                {isLegacyRecoveryOnlyAttention
                  ? translate("nativeEditStatus.overall.legacy_recovery_needs_attention")
                  : translate(`nativeEditStatus.overall.${status?.overall ?? "ready"}`)}
              </strong>
              <p>
                {!status?.runtimeAvailable
                  ? translate("nativeEditStatus.runtimeUnavailable")
                  : isLegacyRecoveryOnlyAttention
                    ? translate("nativeEditStatus.legacyRecoverySummary")
                    : status?.automaticSmbSupported
                      ? translate("nativeEditStatus.summary")
                      : translate("nativeEditStatus.windowsOnly")}
              </p>
            </div>
          </section>

          {(status?.startupRecoveryIssueCount ?? 0) > 0 && (
            <section class="native-edit-status__recovery-warning" role="alert">
              <h2>{translate("nativeEditStatus.recovery.title")}</h2>
              <p>{translate("nativeEditStatus.recovery.description", { count: status?.startupRecoveryIssueCount ?? 0 })}</p>
            </section>
          )}

          {status && status.migrations.length > 0 && (
            <section>
              <h2>{translate("nativeEditStatus.migrations.title")}</h2>
              {status.migrations.map((migration) => (
                <article key={migration.migrationId} class="native-edit-status__migration">
                  <strong>{migration.originalName}</strong>
                  <p>{migration.reason || translate("nativeEditStatus.migrations.description")}</p>
                  <div class="native-edit-status__actions">
                    <button
                      type="button"
                      class="dialog-btn dialog-btn--ghost native-edit-status__row-btn"
                      disabled={busy !== null || !migration.recoverable}
                      onClick={() => void exportMigration(migration)}
                    >
                      {translate("nativeEditStatus.actions.download_edited_copy")}
                    </button>
                    <button
                      type="button"
                      class="dialog-btn dialog-btn--danger native-edit-status__row-btn"
                      disabled={busy !== null || !migration.recoverable}
                      onClick={() => setPendingConfirmation({ kind: "migration", migrationId: migration.migrationId })}
                    >
                      {translate("nativeEditStatus.migrations.discard")}
                    </button>
                  </div>
                </article>
              ))}
            </section>
          )}

          <section>
            {hasActivity ? (
              <>
                <div class="native-edit-status__toolbar">
                  <h2>{translate("nativeEditStatus.sessions.titleCount", { total: currentSessions.length })}</h2>
                  <div class="native-edit-status__search-group">
                    {query && (
                      <span role="status" class="native-edit-status__match-count">
                        {translate("nativeEditStatus.sessions.matches", {
                          matched: currentMatches.length,
                          total: currentSessions.length,
                        })}
                      </span>
                    )}
                    <div class="native-edit-status__search-wrap">
                      <input
                        type="search"
                        class="native-edit-status__search-input"
                        aria-label={translate("nativeEditStatus.sessions.search")}
                        placeholder={translate("nativeEditStatus.sessions.search")}
                        value={search}
                        onInput={(event) => setSearch(event.currentTarget.value)}
                      />
                      {search && (
                        <button
                          type="button"
                          class="native-edit-status__search-clear"
                          aria-label={translate("nativeEditStatus.sessions.clearSearch")}
                          onClick={() => setSearch("")}
                        >
                          <span aria-hidden="true">&times;</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
                {currentMatches.length > 0 && <div class="native-edit-status__list">{currentMatches.map(renderSession)}</div>}
                {recentMatches.length > 0 && (
                  <div>
                    <button
                      type="button"
                      class="native-edit-status__recent-toggle"
                      aria-expanded={showRecent}
                      onClick={() => setRecentExpanded((value) => !value)}
                    >
                      <span
                        class={`native-edit-status__chevron${showRecent ? " native-edit-status__chevron--expanded" : ""}`}
                        aria-hidden="true"
                      >
                        &#9656;
                      </span>
                      {translate("nativeEditStatus.sessions.recentCount", { total: recentMatches.length })}
                    </button>
                    {showRecent && <div class="native-edit-status__list">{recentMatches.map(renderSession)}</div>}
                  </div>
                )}
                {query && currentMatches.length === 0 && recentMatches.length === 0 && (
                  <p role="status" class="native-edit-status__empty">
                    {translate("nativeEditStatus.sessions.noMatches")}
                  </p>
                )}
              </>
            ) : (
              <>
                <h2>{translate("nativeEditStatus.sessions.title")}</h2>
                <p class="native-edit-status__empty">{translate("nativeEditStatus.sessions.empty")}</p>
              </>
            )}
          </section>

          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              class={feedback.error ? "native-edit-status__error" : "native-edit-status__success"}
            >
              {feedback.message}
            </p>
          )}

          {status?.storage && (
            <section class="native-edit-status__storage">
              <div class="companion-action-row">
                <div class="native-edit-status__storage-meta companion-action-row__content">
                  <h2>{translate("nativeEditStatus.storage.title")}</h2>
                  <p>
                    {translate("nativeEditStatus.storage.usage", {
                      used: formatBytes(status.storage.totalCharged),
                      budget:
                        status.storage.budgetBytes === null
                          ? translate("nativeEditStatus.storage.unavailable")
                          : formatBytes(status.storage.budgetBytes),
                    })}
                  </p>
                  <p class="native-edit-status__detail">
                    {translate("nativeEditStatus.storage.breakdown", {
                      siblings: formatBytes(status.storage.siblings),
                      reclaimable: formatBytes(totalReclaimableBytes),
                    })}
                  </p>
                </div>
                <button
                  type="button"
                  class="dialog-btn dialog-btn--danger companion-action-row__action"
                  disabled={busy !== null}
                  onClick={() => {
                    setDiscardConfirmed(false);
                    setPendingConfirmation({ kind: "storage" });
                  }}
                >
                  {translate("nativeEditStatus.actions.remove_stopped_local_copies")}
                </button>
              </div>
              <p class="native-edit-status__detail">{translate("nativeEditStatus.storage.help")}</p>
              {removalResult?.outcomes.map((outcome) => (
                <p key={outcome.sessionId} class="native-edit-status__detail">
                  {translate(outcome.result === "removed" ? "nativeEditStatus.storage.removed" : "nativeEditStatus.storage.kept", {
                    name: outcome.originalName,
                    reason: removalReasonText(outcome.reasonCode),
                  })}
                </p>
              ))}
            </section>
          )}
        </>
      )}

      {pendingConfirmation && (
        <ModalDialog
          role="alertdialog"
          titleId="native-edit-confirm-title"
          onRequestClose={() => {
            setPendingConfirmation(null);
            setDiscardConfirmed(false);
          }}
          panelClassName="native-edit-status__confirm"
        >
          <h2 id="native-edit-confirm-title">{translate("nativeEditStatus.confirm.title")}</h2>
          <p>{translate("nativeEditStatus.confirm.body")}</p>
          {(pendingConfirmation.kind === "storage" ||
            (pendingConfirmation.kind === "session" &&
              (pendingConfirmation.action === "remove_local_copy" || pendingConfirmation.action === "discard_local_edits"))) && (
            <>
              <p class="native-edit-status__detail">{translate("nativeEditStatus.confirm.closeDocumentsFirst")}</p>
              {pendingConfirmation.kind === "session" && pendingConfirmation.action === "discard_local_edits" && confirmationSession && (
                <p>{translate("nativeEditStatus.confirm.localVersionToDiscard", { name: confirmationSession.localName })}</p>
              )}
              {pendingEstimatedReclaimedBytes !== null && (
                <p class="native-edit-status__detail">
                  {translate("nativeEditStatus.confirm.estimatedReclaimed", {
                    size: formatBytes(pendingEstimatedReclaimedBytes),
                  })}
                </p>
              )}
            </>
          )}
          {pendingConfirmation.kind === "session" && confirmationSession && <strong>{confirmationSession.originalName}</strong>}
          {requiresExplicitDiscardCheckbox && (
            <label class="native-edit-status__detail native-edit-status__confirm-checkbox">
              <input type="checkbox" checked={discardConfirmed} onChange={(event) => setDiscardConfirmed(event.currentTarget.checked)} />
              <span>{translate("nativeEditStatus.confirm.discardWithoutCopyAck")}</span>
            </label>
          )}
          <div class="native-edit-status__actions native-edit-status__actions--end">
            <button
              type="button"
              class="dialog-btn dialog-btn--ghost"
              onClick={() => {
                setPendingConfirmation(null);
                setDiscardConfirmed(false);
              }}
              disabled={busy !== null}
            >
              {translate("common.actions.cancel")}
            </button>
            <button
              type="button"
              class={`dialog-btn ${isDestructiveConfirmation ? "dialog-btn--danger" : "dialog-btn--primary"}`}
              disabled={busy !== null || confirmationChanged || (requiresExplicitDiscardCheckbox && !discardConfirmed)}
              onClick={() => {
                if (pendingConfirmation.kind === "session" && confirmationSession) {
                  void runAction(confirmationSession, pendingConfirmation.action, discardConfirmed);
                } else if (pendingConfirmation.kind === "migration") {
                  void discardMigration(pendingConfirmation.migrationId);
                } else if (pendingConfirmation.kind === "storage") {
                  void removeStoppedCopies();
                }
              }}
            >
              {translate("nativeEditStatus.confirm.continue")}
            </button>
          </div>
        </ModalDialog>
      )}
    </main>
  );
}
