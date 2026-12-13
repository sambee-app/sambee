import ClearIcon from "@mui/icons-material/Clear";
import DeleteForeverOutlinedIcon from "@mui/icons-material/DeleteForeverOutlined";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import SettingsOutlinedIcon from "@mui/icons-material/SettingsOutlined";
import {
  Box,
  Button,
  Checkbox,
  CircularProgress,
  FormControlLabel,
  IconButton,
  InputAdornment,
  Stack,
  TextField,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UseCompanionNativeEditStatusResult } from "../../hooks/useCompanionNativeEditStatus";
import { formatFileSize } from "../../pages/FileBrowser/formatters";
import { authSession } from "../../services/authSession";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import type {
  CompanionNativeEditAction,
  CompanionNativeEditActionOptions,
  CompanionNativeEditSession,
  CompanionNativeEditStorageAction,
  CompanionNativeEditStorageActionOutcome,
} from "../../types/companionNativeEdit";
import { isCompanionTimeoutError } from "../../utils/companionErrors";
import { getActiveCompanionEditsById } from "../../utils/companionNativeEdit";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { FormSurface, formOutlinedControlSx } from "../Form/FormLayout";
import { settingsDestructiveButtonSx, settingsPrimaryButtonSx, settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import {
  type CompanionEditActionFocus,
  CompanionEditRow,
  companionEditDestructiveColor,
  companionEditWideGridSx,
} from "./CompanionEditRow";
import { CompanionStatusIcon } from "./CompanionStatusIcon";

interface CompanionStatusDialogProps {
  open: boolean;
  onClose: () => void;
  status: UseCompanionNativeEditStatusResult;
  restoreFocusEl?: HTMLElement | null;
  onOpenLocalDrivesSettings: () => void;
}

type PendingConfirmation =
  | { kind: "session"; session: CompanionNativeEditSession; action: CompanionNativeEditAction }
  | { kind: "storage"; action: CompanionNativeEditStorageAction };

const SERVER_UPDATE_REASON_CODES = new Set(["companion_server_update_required", "server_contract_unsupported", "server_contract_invalid"]);
const DOWNLOAD_IFRAME_CLEANUP_MS = 60_000;
const WIDE_ACTIVITY_QUERY = "(min-width: 48rem)";
const COMPACT_SEARCH_PADDING_Y = "7px";

const ACTION_LABEL_KEYS = {
  stop_watching: "fileBrowser.companionStatus.actions.stop_watching",
  resume_watching: "fileBrowser.companionStatus.actions.resume_watching",
  retry_sync: "fileBrowser.companionStatus.actions.retry_sync",
  check_publication_status: "fileBrowser.companionStatus.actions.check_publication_status",
  download_edited_copy: "fileBrowser.companionStatus.actions.download_edited_copy",
  save_as_copy: "fileBrowser.companionStatus.actions.save_as_copy",
  discard_local_edits: "fileBrowser.companionStatus.actions.discard_local_edits",
  keep_local_copy_only: "fileBrowser.companionStatus.actions.keep_local_copy_only",
  resume_editing_session: "fileBrowser.companionStatus.actions.resume_editing_session",
  remove_local_copy: "fileBrowser.companionStatus.actions.remove_local_copy",
  remove_stopped_local_copies: "fileBrowser.companionStatus.actions.remove_stopped_local_copies",
} as const;

const SESSION_REASON_KEYS = {
  local_copy_removed: "fileBrowser.companionStatus.sessionReasons.local_copy_removed",
  local_copy_auto_removed: "fileBrowser.companionStatus.sessionReasons.local_copy_auto_removed",
  working_file_missing: "fileBrowser.companionStatus.sessionReasons.working_file_missing",
  working_file_unreadable: "fileBrowser.companionStatus.sessionReasons.working_file_unreadable",
  snapshot_missing: "fileBrowser.companionStatus.sessionReasons.snapshot_missing",
  local_journal_recovery_required: "fileBrowser.companionStatus.sessionReasons.local_journal_recovery_required",
  authorization_recovery_required: "fileBrowser.companionStatus.sessionReasons.authorization_recovery_required",
  write_access_revoked: "fileBrowser.companionStatus.sessionReasons.write_access_revoked",
  destination_revision_changed: "fileBrowser.companionStatus.sessionReasons.destination_revision_changed",
  content_conflict: "fileBrowser.companionStatus.sessionReasons.content_conflict",
  remote_state_unverified: "fileBrowser.companionStatus.sessionReasons.remote_state_unverified",
  storage_budget_unavailable: "fileBrowser.companionStatus.sessionReasons.storage_budget_unavailable",
  storage_budget_invalid: "fileBrowser.companionStatus.sessionReasons.storage_budget_invalid",
  storage_free_space_unavailable: "fileBrowser.companionStatus.sessionReasons.storage_free_space_unavailable",
  publication_kept_local_only: "fileBrowser.companionStatus.sessionReasons.publication_kept_local_only",
  publication_receipt_uncertain: "fileBrowser.companionStatus.sessionReasons.publication_receipt_uncertain",
  syncing: "fileBrowser.companionStatus.sessionReasons.syncing",
  capturing_local_changes: "fileBrowser.companionStatus.sessionReasons.capturing_local_changes",
  waiting_for_application: "fileBrowser.companionStatus.sessionReasons.waiting_for_application",
  waiting_to_sync: "fileBrowser.companionStatus.sessionReasons.waiting_to_sync",
  watching_stopped: "fileBrowser.companionStatus.sessionReasons.watching_stopped",
  sync_complete: "fileBrowser.companionStatus.sessionReasons.sync_complete",
  watching: "fileBrowser.companionStatus.sessionReasons.watching",
} as const;

const SUMMARY_REASON_KEYS = {
  needs_attention: "fileBrowser.companionStatus.summaryReasons.needs_attention",
  syncing: "fileBrowser.companionStatus.summaryReasons.syncing",
  waiting: "fileBrowser.companionStatus.summaryReasons.waiting",
  watching: "fileBrowser.companionStatus.summaryReasons.watching",
  ready: "fileBrowser.companionStatus.summaryReasons.ready",
} as const;

const CAPABILITY_REASON_KEYS = {
  companion_server_update_required: "fileBrowser.companionStatus.capabilityReasons.companion_server_update_required",
  server_contract_unsupported: "fileBrowser.companionStatus.capabilityReasons.server_contract_unsupported",
  server_contract_invalid: "fileBrowser.companionStatus.capabilityReasons.server_contract_invalid",
  server_contract_unavailable: "fileBrowser.companionStatus.capabilityReasons.server_contract_unavailable",
  server_contract_redirected: "fileBrowser.companionStatus.capabilityReasons.server_contract_redirected",
  companion_update_required: "fileBrowser.companionStatus.capabilityReasons.companion_update_required",
  new_publications_disabled: "fileBrowser.companionStatus.capabilityReasons.new_publications_disabled",
  receipt_lookup_unavailable: "fileBrowser.companionStatus.capabilityReasons.receipt_lookup_unavailable",
  runtime_unavailable: "fileBrowser.companionStatus.capabilityReasons.runtime_unavailable",
} as const;

const STORAGE_REASON_KEYS = {
  watching: "fileBrowser.companionStatus.storageReasons.watching",
  working_file_missing: "fileBrowser.companionStatus.storageReasons.working_file_missing",
  digest_mismatch: "fileBrowser.companionStatus.storageReasons.digest_mismatch",
  app_in_use: "fileBrowser.companionStatus.storageReasons.app_in_use",
  check_inconclusive: "fileBrowser.companionStatus.storageReasons.check_inconclusive",
  pending_capture: "fileBrowser.companionStatus.storageReasons.pending_capture",
  pending_snapshot: "fileBrowser.companionStatus.storageReasons.pending_snapshot",
  uncertain_publication: "fileBrowser.companionStatus.storageReasons.uncertain_publication",
  local_only_pause: "fileBrowser.companionStatus.storageReasons.local_only_pause",
  needs_attention: "fileBrowser.companionStatus.storageReasons.needs_attention",
  no_confirmed_baseline: "fileBrowser.companionStatus.storageReasons.no_confirmed_baseline",
  already_removed: "fileBrowser.companionStatus.storageReasons.already_removed",
} as const;

const ACTION_SUCCESS_KEYS = {
  stop_watching: "fileBrowser.companionStatus.actionMessages.stop_watching",
  resume_watching: "fileBrowser.companionStatus.actionMessages.resume_watching",
  retry_sync: "fileBrowser.companionStatus.actionMessages.retry_sync",
  check_publication_status: "fileBrowser.companionStatus.actionMessages.check_publication_status",
  save_as_copy: "fileBrowser.companionStatus.actionMessages.save_as_copy",
  discard_local_edits: "fileBrowser.companionStatus.actionMessages.discard_local_edits",
  keep_local_copy_only: "fileBrowser.companionStatus.actionMessages.keep_local_copy_only",
  resume_editing_session: "fileBrowser.companionStatus.actionMessages.resume_editing_session",
  remove_local_copy: "fileBrowser.companionStatus.actionMessages.remove_local_copy",
} as const;

function lookupTranslationKey<T extends Record<string, string>>(map: T, code: string | null | undefined): T[keyof T] | undefined {
  if (!code || !Object.hasOwn(map, code)) return undefined;
  return map[code as keyof T];
}

function actionLabelKey(
  action: CompanionNativeEditAction["id"] | CompanionNativeEditStorageAction["id"]
): (typeof ACTION_LABEL_KEYS)[CompanionNativeEditAction["id"] | CompanionNativeEditStorageAction["id"]] {
  return ACTION_LABEL_KEYS[action];
}

function actionErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function getStatusColor(status: UseCompanionNativeEditStatusResult["status"]["status"]): string {
  if (status === "needs_attention") return "error.main";
  if (status === "pairing_required" || status === "update_required" || status === "unreachable") return "warning.main";
  return status === "ready" || status === "watching" ? "success.main" : "text.secondary";
}

function needsAttention(session: CompanionNativeEditSession): boolean {
  return session.state === "needs_attention" || session.syncPhase === "needs_attention";
}

export function CompanionStatusDialog({
  open,
  onClose,
  status,
  restoreFocusEl = null,
  onOpenLocalDrivesSettings,
}: CompanionStatusDialogProps) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const matchesWideActivity = useMediaQuery(WIDE_ACTIVITY_QUERY);
  const wideLayout = !isMobile && matchesWideActivity;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ sessionId: string; message: string; error: boolean } | null>(null);
  const [storageFeedback, setStorageFeedback] = useState<{
    message: string;
    outcomes: readonly CompanionNativeEditStorageActionOutcome[];
    error: boolean;
  } | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const [discardConfirmed, setDiscardConfirmed] = useState(false);
  const [navigatingToLocalDrives, setNavigatingToLocalDrives] = useState(false);
  const [search, setSearch] = useState("");
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [sessionOrder, setSessionOrder] = useState<ReadonlyMap<string, number>>(() => new Map());
  const recentListId = useId();
  // Keep the focus owner when the responsive shell replaces the rows during a resize.
  const actionFocusRef = useRef<CompanionEditActionFocus | null>(null);
  const downloadFramesRef = useRef<Set<HTMLIFrameElement>>(new Set());
  const downloadTimersRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    const frames = downloadFramesRef.current;
    const timers = downloadTimersRef.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
      for (const frame of frames) frame.remove();
      frames.clear();
    };
  }, []);

  // The scope values intentionally reset stale confirmation state after an account or server change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: The scope values are lifecycle reset keys, not captured data.
  useEffect(() => {
    if (open) {
      setNavigatingToLocalDrives(false);
      void status.refresh({ includeAppUse: true });
    }
    setBusyAction(null);
    setFeedback(null);
    setStorageFeedback(null);
    setPendingConfirmation(null);
    setDiscardConfirmed(false);
    setSearch("");
    setRecentExpanded(false);
    setSessionOrder(new Map());
    actionFocusRef.current = null;
  }, [open, status.scope?.accountId, status.scope?.serverUrl]);

  const activity = status.activity ?? status.lastKnownActivity;
  const isLastKnown = status.activity === null && activity !== null;
  const hasCurrentActivity = status.activity !== null;
  useEffect(() => {
    if (!open || !activity) return;
    setSessionOrder((order) => {
      const sessions = activity.sessions.concat(activity.storage?.retainedCopies ?? [], activity.recentSessions);
      if (sessions.every((session) => order.has(session.sessionId))) return order;
      const next = new Map(order);
      for (const { sessionId } of sessions) {
        if (!next.has(sessionId)) next.set(sessionId, next.size);
      }
      return next;
    });
  }, [open, activity]);

  useEffect(() => {
    if (!hasCurrentActivity) {
      setPendingConfirmation(null);
      setDiscardConfirmed(false);
    }
  }, [hasCurrentActivity]);

  const localizeSessionReason = (reasonCode: string, fallback: string): string => {
    const key = lookupTranslationKey(SESSION_REASON_KEYS, reasonCode);
    return key ? t(key) : fallback;
  };

  const localizeCapabilityReason = (reasonCode: string, fallback: string): string => {
    if (reasonCode === "unsupported_platform") {
      return t("fileBrowser.chrome.alerts.nativeSmbEditingUnsupported");
    }
    const key = lookupTranslationKey(CAPABILITY_REASON_KEYS, reasonCode);
    return key ? t(key) : fallback;
  };

  const localizeStorageOutcomeReason = (outcome: CompanionNativeEditStorageActionOutcome): string => {
    const key = lookupTranslationKey(STORAGE_REASON_KEYS, outcome.reasonCode);
    return key ? t(key) : outcome.reason;
  };

  const download = async (session: CompanionNativeEditSession) => {
    const requestIdentity = authSession.getIdentity();
    const expectedAccountId = status.scope?.accountId ?? null;
    if (!expectedAccountId || requestIdentity.userId !== expectedAccountId) {
      throw new Error(t("fileBrowser.companionStatus.messages.downloadAccountChanged"));
    }
    const result = await status.download(session.sessionId);
    // Re-verify the active browser identity immediately before redeeming the download intent.
    const currentIdentity = authSession.getIdentity();
    if (
      currentIdentity.epoch !== requestIdentity.epoch ||
      currentIdentity.userId !== requestIdentity.userId ||
      currentIdentity.userId !== expectedAccountId
    ) {
      throw new Error(t("fileBrowser.companionStatus.messages.downloadAccountChanged"));
    }
    // Redeem the single-use download intent inside a hidden sandboxed iframe so
    // an expired or missing token (404) never navigates the top-level Sambee SPA.
    const iframe = document.createElement("iframe");
    iframe.hidden = true;
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    iframe.setAttribute("sandbox", "allow-downloads");
    iframe.referrerPolicy = "no-referrer";
    iframe.src = result.url;
    document.body.append(iframe);
    downloadFramesRef.current.add(iframe);
    const cleanupTimer = window.setTimeout(() => {
      iframe.remove();
      downloadFramesRef.current.delete(iframe);
      downloadTimersRef.current.delete(cleanupTimer);
    }, DOWNLOAD_IFRAME_CLEANUP_MS);
    downloadTimersRef.current.add(cleanupTimer);
  };

  const executeAction = async (
    session: CompanionNativeEditSession,
    action: CompanionNativeEditAction,
    options?: CompanionNativeEditActionOptions
  ) => {
    const actionKey = `${session.sessionId}:${action.id}`;
    setBusyAction(actionKey);
    setFeedback(null);
    try {
      if (action.id === "download_edited_copy") {
        await download(session);
        setFeedback({
          sessionId: session.sessionId,
          message: t("fileBrowser.companionStatus.messages.downloadStarted", { name: session.originalName }),
          error: false,
        });
      } else {
        const result = options
          ? await status.performAction(session.sessionId, action.id, options)
          : await status.performAction(session.sessionId, action.id);
        const successKey = lookupTranslationKey(ACTION_SUCCESS_KEYS, action.id);
        setFeedback({
          sessionId: session.sessionId,
          message: result.resultPath
            ? t("fileBrowser.companionStatus.messages.conflictCopyCreated", { path: result.resultPath })
            : successKey
              ? t(successKey)
              : t("fileBrowser.companionStatus.messages.actionCompleted"),
          error: false,
        });
      }
    } catch (error) {
      if (action.id === "save_as_copy" && isCompanionTimeoutError(error)) {
        setFeedback({
          sessionId: session.sessionId,
          message: t("fileBrowser.companionStatus.messages.saveAsCopyTimeoutOutcomeUnknown"),
          error: true,
        });
        void status.refresh({ includeAppUse: true });
      } else {
        setFeedback({
          sessionId: session.sessionId,
          message: actionErrorMessage(error, t("fileBrowser.companionStatus.messages.actionFailed")),
          error: true,
        });
        if (action.id === "discard_local_edits") void status.refresh({ includeAppUse: true });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const requestAction = (session: CompanionNativeEditSession, action: CompanionNativeEditAction) => {
    if (!action.safe || (action.id === "discard_local_edits" && !session.discardVersion)) return;
    if (action.confirmationRequired) {
      setDiscardConfirmed(false);
      setPendingConfirmation({ kind: "session", session, action });
      return;
    }
    void executeAction(session, action);
  };

  const executeStorageAction = async (action: CompanionNativeEditStorageAction) => {
    const actionKey = `storage:${action.id}`;
    setBusyAction(actionKey);
    setStorageFeedback(null);
    try {
      const result = await status.performStorageAction(action.id);
      const removed = result.outcomes.filter((outcome) => outcome.result === "removed").length;
      const kept = result.outcomes.length - removed;
      setStorageFeedback({
        message:
          result.outcomes.length > 0
            ? t("fileBrowser.companionStatus.storageResults.summary", { removed, kept })
            : t("fileBrowser.companionStatus.messages.storageActionCompleted"),
        outcomes: result.outcomes,
        error: false,
      });
    } catch (error) {
      if (isCompanionTimeoutError(error)) {
        setStorageFeedback({
          message: t("fileBrowser.companionStatus.messages.storageActionTimeoutOutcomeUnknown"),
          outcomes: [],
          error: true,
        });
        void status.refresh({ includeAppUse: true });
      } else {
        setStorageFeedback({
          message: actionErrorMessage(error, t("fileBrowser.companionStatus.messages.actionFailed")),
          outcomes: [],
          error: true,
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const requestStorageAction = (action: CompanionNativeEditStorageAction) => {
    if (!action.safe) return;
    if (action.confirmationRequired || action.id === "remove_stopped_local_copies") {
      setPendingConfirmation({ kind: "storage", action });
      return;
    }
    void executeStorageAction(action);
  };

  const renderSession = (session: CompanionNativeEditSession) => {
    const reason = localizeSessionReason(session.reasonCode, session.reason);
    return (
      <CompanionEditRow
        key={session.sessionId}
        session={session}
        needsAttention={needsAttention(session)}
        wideLayout={wideLayout}
        reason={reason}
        shortReason={session.reasonCode === "content_conflict" ? t("fileBrowser.companionStatus.session.conflictSummary") : reason}
        isLastKnown={isLastKnown}
        actionsAvailable={hasCurrentActivity}
        busyAction={busyAction}
        actionFocusRef={actionFocusRef}
        feedback={feedback?.sessionId === session.sessionId ? feedback : null}
        actionLabel={(action) => t(actionLabelKey(action.id))}
        onAction={requestAction}
      />
    );
  };

  const storage = activity?.storage;
  const retainedCopies = storage?.retainedCopies ?? [];
  const storageActions = hasCurrentActivity && storage && retainedCopies.length > 0 ? storage.actions.filter((action) => action.safe) : [];
  const currentById = getActiveCompanionEditsById(activity);
  const recentSessions = activity?.recentSessions.filter((session) => !currentById.has(session.sessionId)) ?? [];
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const normalizeName = (name: string) => name.normalize().toLocaleLowerCase(locale);
  const query = normalizeName(search.trim());
  const matchesName = (session: CompanionNativeEditSession) =>
    !query ||
    normalizeName(session.originalName).includes(query) ||
    (session.localNameAdjusted && normalizeName(session.localName).includes(query));
  const bySeenOrder = (a: CompanionNativeEditSession, b: CompanionNativeEditSession) =>
    (sessionOrder.get(a.sessionId) ?? sessionOrder.size) - (sessionOrder.get(b.sessionId) ?? sessionOrder.size);
  const currentMatches = Array.from(currentById.values())
    .filter(matchesName)
    .sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || bySeenOrder(a, b));
  const recentMatches = recentSessions.filter(matchesName).sort(bySeenOrder);
  const recentLabel = t("fileBrowser.companionStatus.sections.recentCount", { total: formatLocalizedNumber(recentMatches.length) });
  const showRecent = Boolean(query) || recentExpanded;
  const showFeedbackOutsideRows =
    feedback &&
    !currentMatches.some((session) => session.sessionId === feedback.sessionId) &&
    !(showRecent && recentMatches.some((session) => session.sessionId === feedback.sessionId));
  const feedbackOutsideRows = showFeedbackOutsideRows && (
    <Typography
      role={feedback.error ? "alert" : "status"}
      variant="body2"
      color={feedback.error ? "error.main" : "text.secondary"}
      sx={{ overflowWrap: "anywhere" }}
    >
      {feedback.message}
    </Typography>
  );
  const hasActivity = currentById.size > 0 || recentSessions.length > 0;
  const fixedDesktopHeight = !isMobile && hasActivity;
  const rtl = i18n.dir() === "rtl";
  const searchLabelOffset = rtl ? "-14px" : "14px";
  const statusColor = getStatusColor(status.status.status);
  const connectionStatus = status.status.status;
  const showLocalDrives =
    connectionStatus === "not_paired" ||
    connectionStatus === "pairing_required" ||
    connectionStatus === "unreachable" ||
    connectionStatus === "unavailable";
  const isServerUpdateRequired =
    connectionStatus === "update_required" &&
    status.activity?.connection.state === "update_required" &&
    SERVER_UPDATE_REASON_CODES.has(status.activity.capability.reasonCode);
  const localizedConnectedSummaryReason = (() => {
    const sessionKey = lookupTranslationKey(SESSION_REASON_KEYS, status.status.reasonCode);
    if (sessionKey) return t(sessionKey);
    const summaryKey = lookupTranslationKey(SUMMARY_REASON_KEYS, status.status.reasonCode);
    if (summaryKey) return t(summaryKey);
    const statusKey = lookupTranslationKey(SUMMARY_REASON_KEYS, connectionStatus);
    return statusKey ? t(statusKey) : status.status.reason;
  })();
  const statusReasons: Partial<Record<typeof connectionStatus, string>> = {
    not_paired: t("fileBrowser.companionStatus.pairingHelp"),
    pairing_required: t("fileBrowser.companionStatus.pairingHelp"),
    unreachable: t("fileBrowser.companionStatus.unreachableHelp"),
    unavailable: t("fileBrowser.companionStatus.liveDataUnavailable"),
    update_required: isServerUpdateRequired
      ? localizeCapabilityReason(status.activity?.capability.reasonCode ?? "", status.status.reason)
      : t("fileBrowser.companionStatus.updateHelp"),
  };
  const closeButton = !isMobile && (
    <Button
      variant={showLocalDrives ? "outlined" : "contained"}
      sx={showLocalDrives ? settingsUtilityButtonSx : settingsPrimaryButtonSx}
      onClick={onClose}
    >
      {t("common.actions.close")}
    </Button>
  );
  const requiresExplicitDiscardCheckbox =
    pendingConfirmation?.kind === "session" &&
    pendingConfirmation.action.id === "discard_local_edits" &&
    (pendingConfirmation.action.requiresExplicitDiscardConfirmation ?? !pendingConfirmation.session.conflictCopyConfirmed);
  const isMissingFileRemoval =
    pendingConfirmation?.kind === "session" &&
    pendingConfirmation.action.id === "remove_local_copy" &&
    pendingConfirmation.session.reasonCode === "working_file_missing" &&
    pendingConfirmation.session.sizeBytes === null;
  const pendingReclaimedBytes =
    pendingConfirmation?.kind === "session"
      ? pendingConfirmation.action.id === "discard_local_edits"
        ? (pendingConfirmation.session.discardReclaimableBytes ?? pendingConfirmation.session.sizeBytes)
        : (pendingConfirmation.session.reclaimableBytes ?? pendingConfirmation.session.sizeBytes)
      : pendingConfirmation?.kind === "storage"
        ? (storage?.reclaimableBytes ?? null)
        : null;
  const confirmationDescription = (() => {
    if (!pendingConfirmation) return t("fileBrowser.companionStatus.confirm.description");
    if (pendingConfirmation.kind === "storage") {
      return t("fileBrowser.companionStatus.confirm.removeStoppedLocalCopies");
    }
    const { action, session } = pendingConfirmation;
    switch (action.id) {
      case "remove_local_copy":
        return isMissingFileRemoval
          ? t("fileBrowser.companionStatus.confirm.removeMissingLocalCopy", { name: session.originalName })
          : t("fileBrowser.companionStatus.confirm.removeLocalCopy", { name: session.originalName });
      case "discard_local_edits":
        return t("fileBrowser.companionStatus.confirm.discardLocalEdits", { name: session.originalName });
      case "keep_local_copy_only":
        return t("fileBrowser.companionStatus.confirm.keepLocalCopyOnly");
      case "resume_editing_session":
        return t("fileBrowser.companionStatus.confirm.resumeEditingSession");
      default:
        return t("fileBrowser.companionStatus.confirm.description");
    }
  })();

  return (
    <>
      <ResponsiveDialogShell
        open={open}
        onClose={onClose}
        restoreFocusEl={restoreFocusEl}
        disableRestoreFocus={navigatingToLocalDrives}
        maxWidth="md"
        paperSx={fixedDesktopHeight ? { height: "min(640px, calc(100dvh - 64px))" } : undefined}
        contentSx={fixedDesktopHeight ? { scrollbarGutter: "stable" } : undefined}
        title={t("fileBrowser.companionStatus.dialogTitle")}
        description={t("fileBrowser.companionStatus.dialogDescription")}
        actions={
          showLocalDrives ? (
            <>
              {closeButton}
              <Button
                variant="contained"
                sx={settingsPrimaryButtonSx}
                onClick={() => {
                  setNavigatingToLocalDrives(true);
                  onClose();
                  onOpenLocalDrivesSettings();
                }}
                startIcon={<SettingsOutlinedIcon />}
              >
                {t("fileBrowser.companionStatus.openLocalDrives")}
              </Button>
            </>
          ) : (
            closeButton
          )
        }
      >
        <Stack spacing={1.5}>
          <FormSurface testId="companion-status-summary">
            <Stack role="status" spacing={0.5}>
              <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1, color: statusColor }}>
                <Typography variant="subtitle2" component="h3" sx={{ fontWeight: 700, overflowWrap: "anywhere", minWidth: 0 }}>
                  {connectionStatus === "ready"
                    ? t(SUMMARY_REASON_KEYS.ready)
                    : t(`fileBrowser.companionStatus.statuses.${connectionStatus}`)}
                </Typography>
                {connectionStatus === "checking" ? (
                  <CircularProgress size={20} color="inherit" aria-hidden sx={{ flexShrink: 0 }} />
                ) : (
                  <CompanionStatusIcon status={connectionStatus} fontSize="small" sx={{ flexShrink: 0 }} />
                )}
              </Box>
              {connectionStatus !== "checking" && connectionStatus !== "ready" && (
                <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                  {statusReasons[connectionStatus] ?? localizedConnectedSummaryReason}
                </Typography>
              )}
              {isLastKnown && (
                <Typography variant="body2" color="text.secondary">
                  {t("fileBrowser.companionStatus.lastKnownActivity")}
                </Typography>
              )}
            </Stack>
          </FormSurface>

          {status.nativeSmbEditCapability.state === "unavailable" && (
            <FormSurface testId="companion-native-edit-capability">
              <Stack spacing={0.5}>
                <Typography variant="subtitle2" component="h3" sx={{ fontWeight: 700 }}>
                  {t("fileBrowser.companionStatus.nativeEditUnavailableTitle")}
                </Typography>
                <Typography variant="body2">
                  {localizeCapabilityReason(status.nativeSmbEditCapability.code, status.nativeSmbEditCapability.reason)}
                </Typography>
              </Stack>
            </FormSurface>
          )}

          {hasActivity ? (
            <Box>
              <Box
                sx={{
                  display: "flex",
                  flexDirection: wideLayout ? "row" : "column",
                  flexWrap: wideLayout ? "wrap" : "nowrap",
                  alignItems: wideLayout ? "center" : "stretch",
                  justifyContent: "space-between",
                  gap: 1,
                  mb: 1.5,
                }}
              >
                <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 700, overflowWrap: "anywhere" }}>
                  {t("fileBrowser.companionStatus.sections.currentCount", { total: formatLocalizedNumber(currentById.size) })}
                </Typography>
                <Box
                  sx={{
                    display: "flex",
                    flexDirection: wideLayout ? "row" : "column",
                    alignItems: wideLayout ? "center" : "stretch",
                    justifyContent: "flex-end",
                    gap: wideLayout ? 1.5 : 0.5,
                    minWidth: 0,
                  }}
                >
                  {wideLayout && query && (
                    <Typography role="status" variant="body2" color="text.secondary" sx={{ whiteSpace: "nowrap" }}>
                      {t("fileBrowser.companionStatus.sections.currentMatches", {
                        matched: formatLocalizedNumber(currentMatches.length),
                        total: formatLocalizedNumber(currentById.size),
                      })}
                    </Typography>
                  )}
                  <TextField
                    type="search"
                    label={t("fileBrowser.companionStatus.sections.search")}
                    size="small"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    slotProps={{
                      input: {
                        endAdornment: search ? (
                          <InputAdornment position="end">
                            <IconButton aria-label={t("common.search.clear")} edge="end" size="small" onClick={() => setSearch("")}>
                              <ClearIcon fontSize="small" />
                            </IconButton>
                          </InputAdornment>
                        ) : undefined,
                      },
                    }}
                    sx={{
                      ...formOutlinedControlSx,
                      width: wideLayout ? "15rem" : "100%",
                      maxWidth: "100%",
                      "& input::-webkit-search-cancel-button": { display: "none" },
                      ...(rtl && {
                        "& .MuiInputLabel-root": { left: "auto", insetInlineStart: 0, transformOrigin: "top right" },
                        "& .MuiInputLabel-root:not(.MuiInputLabel-shrink)": { transform: `translate(${searchLabelOffset}, 9px) scale(1)` },
                        "& .MuiInputLabel-root.MuiInputLabel-shrink": {
                          ...formOutlinedControlSx["& .MuiInputLabel-root.MuiInputLabel-shrink"],
                          ml: 0,
                          mr: -0.5,
                          transform: `translate(${searchLabelOffset}, -9px) scale(0.75)`,
                        },
                        "& .MuiOutlinedInput-notchedOutline": {
                          ...formOutlinedControlSx["& .MuiOutlinedInput-notchedOutline"],
                          textAlign: "start",
                        },
                      }),
                      [theme.breakpoints.up("sm")]: {
                        "& .MuiOutlinedInput-root, & .MuiInputLabel-root": { fontSize: "0.875rem" },
                        "& .MuiOutlinedInput-input": { py: COMPACT_SEARCH_PADDING_Y },
                        "& .MuiInputLabel-root:not(.MuiInputLabel-shrink)": {
                          transform: `translate(${searchLabelOffset}, ${COMPACT_SEARCH_PADDING_Y}) scale(1)`,
                        },
                      },
                    }}
                  />
                  {!wideLayout && query && (
                    <Typography role="status" variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                      {t("fileBrowser.companionStatus.sections.currentMatches", {
                        matched: formatLocalizedNumber(currentMatches.length),
                        total: formatLocalizedNumber(currentById.size),
                      })}
                    </Typography>
                  )}
                </Box>
              </Box>
              {feedbackOutsideRows}
              {currentMatches.length > 0 && (
                <>
                  {wideLayout && (
                    <Box
                      aria-hidden="true"
                      sx={{
                        ...companionEditWideGridSx,
                        py: 0.5,
                        color: "text.secondary",
                        borderBottom: 1,
                        borderColor: "divider",
                        overflowWrap: "anywhere",
                      }}
                    >
                      <Typography variant="caption" sx={{ gridArea: "file", paddingInlineStart: 3.5 }}>
                        {t("fileBrowser.companionStatus.sections.file")}
                      </Typography>
                      <Typography variant="caption" sx={{ gridArea: "status" }}>
                        {t("fileBrowser.companionStatus.sections.status")}
                      </Typography>
                      <Typography variant="caption" sx={{ gridArea: "actions", textAlign: "end" }}>
                        {t("fileBrowser.companionStatus.sections.actions")}
                      </Typography>
                    </Box>
                  )}
                  <Box component="ul" aria-label={t("fileBrowser.companionStatus.sections.current")} sx={{ listStyle: "none", m: 0, p: 0 }}>
                    {currentMatches.map(renderSession)}
                  </Box>
                </>
              )}
              {recentMatches.length > 0 && (
                <Box sx={{ mt: 0.5 }}>
                  <Typography component="h3" variant="subtitle1" sx={{ fontWeight: 700 }}>
                    {query ? (
                      recentLabel
                    ) : (
                      <Button
                        color="inherit"
                        aria-expanded={showRecent}
                        aria-controls={showRecent ? recentListId : undefined}
                        endIcon={<ExpandMoreIcon sx={{ transform: showRecent ? "rotate(180deg)" : undefined }} />}
                        sx={{ minHeight: TOUCH_TARGET_MIN_SIZE_PX, maxWidth: "100%", overflowWrap: "anywhere" }}
                        onClick={() => setRecentExpanded((expanded) => !expanded)}
                      >
                        {recentLabel}
                      </Button>
                    )}
                  </Typography>
                  {showRecent && (
                    <Box
                      id={recentListId}
                      component="ul"
                      aria-label={t("fileBrowser.companionStatus.sections.recent")}
                      sx={{ listStyle: "none", m: 0, p: 0 }}
                    >
                      {recentMatches.map(renderSession)}
                    </Box>
                  )}
                </Box>
              )}
              {query && currentMatches.length === 0 && recentMatches.length === 0 && (
                <Typography variant="body2" color="text.secondary" role="status">
                  {t("fileBrowser.companionStatus.sections.noMatches")}
                </Typography>
              )}
            </Box>
          ) : activity ? (
            <>
              {feedbackOutsideRows}
              <Typography variant="body2" color="text.secondary">
                {t("fileBrowser.companionStatus.noActivity")}
              </Typography>
            </>
          ) : (
            feedbackOutsideRows
          )}

          {storage && (
            <FormSurface testId="companion-storage-summary">
              <Stack spacing={0.5}>
                <Box
                  sx={{
                    display: "flex",
                    flexDirection: { xs: "column", sm: "row" },
                    flexWrap: "wrap",
                    alignItems: "flex-start",
                    gap: 1,
                  }}
                >
                  <Stack spacing={0.5} sx={{ minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}>
                    <Typography variant="subtitle2" component="h3" sx={{ fontWeight: 700 }}>
                      {t("fileBrowser.companionStatus.storage.title")}
                    </Typography>
                    <Typography variant="body2">
                      {t("fileBrowser.companionStatus.storage.usage", {
                        used:
                          storage.usedBytes === null
                            ? t("fileBrowser.companionStatus.storage.unavailable")
                            : formatFileSize(storage.usedBytes),
                        budget:
                          storage.budgetBytes === null
                            ? t("fileBrowser.companionStatus.storage.unavailable")
                            : formatFileSize(storage.budgetBytes),
                      })}
                    </Typography>
                    <Typography variant="caption" component="div" color="text.secondary">
                      {t("fileBrowser.companionStatus.storage.breakdown", {
                        siblings: formatFileSize(storage.siblingsBytes),
                        reclaimable: formatFileSize(storage.reclaimableBytes),
                      })}
                    </Typography>
                  </Stack>
                  {storageActions.length > 0 && (
                    <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, maxWidth: "100%", marginInlineStart: { sm: "auto" } }}>
                      {storageActions.map((action) => {
                        const busy = busyAction === `storage:${action.id}`;
                        return (
                          <Button
                            key={action.id}
                            variant="outlined"
                            color="error"
                            sx={{
                              ...settingsDestructiveButtonSx,
                              color: companionEditDestructiveColor,
                              whiteSpace: "normal",
                              overflowWrap: "anywhere",
                              minHeight: TOUCH_TARGET_MIN_SIZE_PX,
                            }}
                            disabled={busyAction !== null}
                            onClick={() => requestStorageAction(action)}
                            startIcon={busy ? <CircularProgress size={14} color="inherit" /> : <DeleteForeverOutlinedIcon />}
                          >
                            {t(actionLabelKey(action.id))}
                          </Button>
                        );
                      })}
                    </Box>
                  )}
                </Box>
                <Typography variant="caption" color="text.secondary">
                  {t("fileBrowser.companionStatus.storage.help")}
                </Typography>
                {storageFeedback && (
                  <Box sx={{ pt: 0.5 }}>
                    <Typography
                      role={storageFeedback.error ? "alert" : "status"}
                      variant="caption"
                      component="div"
                      sx={{ color: storageFeedback.error ? "error.main" : "text.secondary", overflowWrap: "anywhere" }}
                    >
                      {storageFeedback.message}
                    </Typography>
                    {storageFeedback.outcomes.length > 0 && (
                      <Stack spacing={0.25} sx={{ mt: 0.5 }}>
                        {storageFeedback.outcomes.map((outcome) => (
                          <Typography key={outcome.sessionId} variant="caption" component="div" sx={{ overflowWrap: "anywhere" }}>
                            {outcome.result === "removed"
                              ? t("fileBrowser.companionStatus.storageResults.removed", { name: outcome.originalName })
                              : t("fileBrowser.companionStatus.storageResults.kept", {
                                  name: outcome.originalName,
                                  reason: localizeStorageOutcomeReason(outcome),
                                })}
                          </Typography>
                        ))}
                      </Stack>
                    )}
                  </Box>
                )}
              </Stack>
            </FormSurface>
          )}
        </Stack>
      </ResponsiveDialogShell>

      <ResponsiveDialogShell
        open={hasCurrentActivity && pendingConfirmation !== null}
        onClose={() => {
          setPendingConfirmation(null);
          setDiscardConfirmed(false);
        }}
        maxWidth="xs"
        title={t("fileBrowser.companionStatus.confirm.title")}
        actions={
          <>
            <Button
              variant="outlined"
              sx={settingsUtilityButtonSx}
              onClick={() => {
                setPendingConfirmation(null);
                setDiscardConfirmed(false);
              }}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button
              variant="contained"
              color={
                pendingConfirmation?.action.id === "discard_local_edits" ||
                pendingConfirmation?.action.id === "remove_local_copy" ||
                pendingConfirmation?.action.id === "remove_stopped_local_copies"
                  ? "error"
                  : "primary"
              }
              disabled={!hasCurrentActivity || busyAction !== null || (requiresExplicitDiscardCheckbox && !discardConfirmed)}
              onClick={() => {
                const pending = pendingConfirmation;
                const confirmedWithoutCopy = discardConfirmed;
                if (!pending || !hasCurrentActivity) return;
                setPendingConfirmation(null);
                setDiscardConfirmed(false);
                if (pending.kind === "session") {
                  void executeAction(
                    pending.session,
                    pending.action,
                    pending.action.id === "discard_local_edits" && pending.session.discardVersion
                      ? { confirmedDiscardWithoutCopy: confirmedWithoutCopy, discardVersion: pending.session.discardVersion }
                      : undefined
                  );
                } else {
                  void executeStorageAction(pending.action);
                }
              }}
            >
              {pendingConfirmation ? t(actionLabelKey(pendingConfirmation.action.id)) : t("fileBrowser.companionStatus.confirm.continue")}
            </Button>
          </>
        }
      >
        <Stack spacing={1.25}>
          <Typography variant="body2">{confirmationDescription}</Typography>
          {pendingConfirmation?.action.id === "resume_editing_session" && (
            <Typography variant="body2" color="text.secondary">
              {t("fileBrowser.companionStatus.workingCopyHelp")}
            </Typography>
          )}
          {((pendingConfirmation?.action.id === "remove_local_copy" && !isMissingFileRemoval) ||
            pendingConfirmation?.action.id === "remove_stopped_local_copies" ||
            pendingConfirmation?.action.id === "discard_local_edits") && (
            <>
              <Typography variant="body2" color="text.secondary">
                {t("fileBrowser.companionStatus.confirm.closeDocumentsFirst")}
              </Typography>
              {pendingConfirmation?.kind === "session" && pendingConfirmation.action.id === "discard_local_edits" && (
                <>
                  <Typography variant="body2">
                    {t("fileBrowser.companionStatus.confirm.localVersionToDiscard", {
                      name: pendingConfirmation.session.localName,
                    })}
                  </Typography>
                  {pendingConfirmation.session.conflictCopyConfirmed && (
                    <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                      {pendingConfirmation.session.confirmedConflictCopyPath
                        ? t("fileBrowser.companionStatus.confirm.conflictCopyAlreadyConfirmedAtPath", {
                            path: pendingConfirmation.session.confirmedConflictCopyPath,
                          })
                        : t("fileBrowser.companionStatus.confirm.conflictCopyAlreadyConfirmed")}
                    </Typography>
                  )}
                </>
              )}
              {pendingReclaimedBytes !== null && (
                <Typography variant="body2" color="text.secondary">
                  {t("fileBrowser.companionStatus.confirm.estimatedReclaimed", {
                    size: formatFileSize(pendingReclaimedBytes),
                  })}
                </Typography>
              )}
            </>
          )}
          {requiresExplicitDiscardCheckbox && (
            <FormControlLabel
              control={<Checkbox checked={discardConfirmed} onChange={(event) => setDiscardConfirmed(event.target.checked)} />}
              label={t("fileBrowser.companionStatus.confirm.discardWithoutCopyAck")}
            />
          )}
        </Stack>
      </ResponsiveDialogShell>
    </>
  );
}
