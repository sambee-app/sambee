import DeleteForeverOutlinedIcon from "@mui/icons-material/DeleteForeverOutlined";
import DownloadOutlinedIcon from "@mui/icons-material/DownloadOutlined";
import SettingsOutlinedIcon from "@mui/icons-material/SettingsOutlined";
import {
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Divider,
  FormControlLabel,
  Stack,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { UseCompanionNativeEditStatusResult } from "../../hooks/useCompanionNativeEditStatus";
import { formatDate, formatFileSize } from "../../pages/FileBrowser/formatters";
import type {
  CompanionNativeEditAction,
  CompanionNativeEditActionOptions,
  CompanionNativeEditSession,
  CompanionNativeEditStorageAction,
  CompanionNativeEditStorageActionOutcome,
} from "../../types/companionNativeEdit";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { FormSurface } from "../Form/FormLayout";
import { settingsFormSurfaceUtilityButtonSx, settingsPrimaryButtonSx, settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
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

export function CompanionStatusDialog({
  open,
  onClose,
  status,
  restoreFocusEl = null,
  onOpenLocalDrivesSettings,
}: CompanionStatusDialogProps) {
  const { t } = useTranslation();
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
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
  }, [open, status.scope?.accountId, status.scope?.serverUrl]);

  const download = async (session: CompanionNativeEditSession) => {
    const result = await status.download(session.sessionId);
    const url = URL.createObjectURL(result.blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = result.fileName;
    anchor.hidden = true;
    document.body.append(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
      URL.revokeObjectURL(url);
    }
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
        setFeedback({
          sessionId: session.sessionId,
          message: result.resultPath
            ? t("fileBrowser.companionStatus.messages.conflictCopyCreated", { path: result.resultPath })
            : (result.message ?? t("fileBrowser.companionStatus.messages.actionCompleted")),
          error: false,
        });
      }
    } catch (error) {
      setFeedback({
        sessionId: session.sessionId,
        message: actionErrorMessage(error, t("fileBrowser.companionStatus.messages.actionFailed")),
        error: true,
      });
      if (action.id === "discard_local_edits") void status.refresh({ includeAppUse: true });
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
      setStorageFeedback({
        message: result.message ?? t("fileBrowser.companionStatus.messages.storageActionCompleted"),
        outcomes: result.outcomes,
        error: false,
      });
    } catch (error) {
      setStorageFeedback({
        message: actionErrorMessage(error, t("fileBrowser.companionStatus.messages.actionFailed")),
        outcomes: [],
        error: true,
      });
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
    const sessionFeedback = feedback?.sessionId === session.sessionId ? feedback : null;
    const safeActions = session.actions.filter((action) => action.safe && (action.id !== "discard_local_edits" || session.discardVersion));
    return (
      <FormSurface key={session.sessionId} testId={`companion-session-${session.sessionId}`}>
        <Stack spacing={0.75}>
          <Box>
            <Typography variant="subtitle2" sx={{ fontWeight: 700, overflowWrap: "anywhere" }}>
              {session.originalName}
            </Typography>
            {session.localNameAdjusted && (
              <Typography variant="caption" component="div" color="text.secondary" sx={{ overflowWrap: "anywhere" }}>
                {t("fileBrowser.companionStatus.session.localName", {
                  name: session.localName,
                  reason: session.localNameReason ?? t("fileBrowser.companionStatus.session.localNameGenericReason"),
                })}
              </Typography>
            )}
          </Box>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {t(`fileBrowser.companionStatus.sessionStates.${session.state}`)}
          </Typography>
          <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
            {session.reason}
          </Typography>
          <Typography variant="caption" component="div" color="text.secondary">
            {t("fileBrowser.companionStatus.session.changedAt", { timestamp: formatDate(session.stateChangedAt) })}
          </Typography>
          <Typography variant="caption" component="div" color={session.localSafety === "unavailable" ? "warning.main" : "text.secondary"}>
            {t(`fileBrowser.companionStatus.localSafety.${session.localSafety}`)}
          </Typography>
          <Typography
            variant="caption"
            component="div"
            color="text.secondary"
            sx={{ display: "flex", alignItems: "center", gap: 0.75, overflowWrap: "anywhere" }}
          >
            {session.appUse === "checking" && <CircularProgress size={12} color="inherit" />}
            {session.appUse === "in_use"
              ? t("fileBrowser.companionStatus.appUse.inUse", { names: session.appNames.join(", ") })
              : t(`fileBrowser.companionStatus.appUse.${session.appUse}`)}
          </Typography>
          {session.sizeBytes !== null && (
            <Typography variant="caption" component="div" color="text.secondary">
              {t("fileBrowser.companionStatus.session.storage", {
                size: formatFileSize(session.sizeBytes),
                reclaimable:
                  session.reclaimableBytes === null
                    ? t("fileBrowser.companionStatus.storage.unavailable")
                    : formatFileSize(session.reclaimableBytes),
              })}
            </Typography>
          )}
          {safeActions.length > 0 && (
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, pt: 0.5 }}>
              {safeActions.map((action) => {
                const actionKey = `${session.sessionId}:${action.id}`;
                const busy = busyAction === actionKey;
                const isDestructive = action.id === "discard_local_edits" || action.id === "remove_local_copy";
                return (
                  <Button
                    key={action.id}
                    size="small"
                    variant="outlined"
                    color={isDestructive ? "error" : "primary"}
                    sx={isDestructive ? undefined : settingsFormSurfaceUtilityButtonSx}
                    disabled={busyAction !== null}
                    onClick={() => requestAction(session, action)}
                    startIcon={
                      busy ? (
                        <CircularProgress size={14} color="inherit" />
                      ) : action.id === "download_edited_copy" ? (
                        <DownloadOutlinedIcon />
                      ) : undefined
                    }
                  >
                    {t(actionLabelKey(action.id))}
                  </Button>
                );
              })}
            </Box>
          )}
          {sessionFeedback && (
            <Typography
              role={sessionFeedback.error ? "alert" : "status"}
              variant="caption"
              component="div"
              sx={{ color: sessionFeedback.error ? "error.main" : "text.secondary", overflowWrap: "anywhere" }}
            >
              {sessionFeedback.message}
            </Typography>
          )}
        </Stack>
      </FormSurface>
    );
  };

  const activeSessions = status.activity?.sessions ?? [];
  const recentSessions = status.activity?.recentSessions ?? [];
  const retainedCopies = status.activity?.storage?.retainedCopies ?? activeSessions;
  const activeSessionIds = new Set(activeSessions.map((session) => session.sessionId));
  const extraRetainedCopies = retainedCopies.filter((session) => !activeSessionIds.has(session.sessionId));
  const hasActivity = activeSessions.length > 0 || recentSessions.length > 0 || extraRetainedCopies.length > 0;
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
  const statusReasons: Partial<Record<typeof connectionStatus, string>> = {
    not_paired: t("fileBrowser.companionStatus.pairingHelp"),
    pairing_required: t("fileBrowser.companionStatus.pairingHelp"),
    unreachable: t("fileBrowser.companionStatus.unreachableHelp"),
    unavailable: t("fileBrowser.companionStatus.liveDataUnavailable"),
    update_required: isServerUpdateRequired ? status.status.reason : t("fileBrowser.companionStatus.updateHelp"),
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
  const pendingReclaimedBytes =
    pendingConfirmation?.kind === "session"
      ? pendingConfirmation.action.id === "discard_local_edits"
        ? (pendingConfirmation.session.discardReclaimableBytes ?? pendingConfirmation.session.sizeBytes)
        : (pendingConfirmation.session.reclaimableBytes ?? pendingConfirmation.session.sizeBytes)
      : pendingConfirmation?.kind === "storage"
        ? (status.activity?.storage?.reclaimableBytes ?? null)
        : null;

  return (
    <>
      <ResponsiveDialogShell
        open={open}
        onClose={onClose}
        restoreFocusEl={restoreFocusEl}
        disableRestoreFocus={navigatingToLocalDrives}
        maxWidth="sm"
        title={t("fileBrowser.companionStatus.dialogTitle")}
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
            <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1 }}>
              {connectionStatus === "checking" ? (
                <CircularProgress size={24} color="inherit" aria-hidden sx={{ flexShrink: 0 }} />
              ) : (
                <CompanionStatusIcon status={connectionStatus} sx={{ color: statusColor, flexShrink: 0 }} />
              )}
              <Box sx={{ minWidth: 0 }}>
                <Box role="status">
                  <Typography variant="subtitle1" sx={{ fontWeight: 700, color: statusColor }}>
                    {t(`fileBrowser.companionStatus.statuses.${status.status.status}`)}
                  </Typography>
                  {connectionStatus !== "checking" && (
                    <Typography variant="body2" sx={{ overflowWrap: "anywhere" }}>
                      {statusReasons[connectionStatus] ?? status.status.reason}
                    </Typography>
                  )}
                  {status.activity && (
                    <Typography variant="caption" component="div" color="text.secondary" sx={{ mt: 0.5 }}>
                      {t("fileBrowser.companionStatus.lastUpdated", { timestamp: formatDate(status.activity.generatedAt) })}
                    </Typography>
                  )}
                </Box>
              </Box>
            </Box>
          </FormSurface>

          {status.nativeSmbEditCapability.state === "unavailable" && (
            <FormSurface testId="companion-native-edit-capability">
              <Stack spacing={0.5}>
                <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
                  {t("fileBrowser.companionStatus.nativeEditUnavailableTitle")}
                </Typography>
                <Typography variant="body2">
                  {status.nativeSmbEditCapability.code === "unsupported_platform"
                    ? t("fileBrowser.chrome.alerts.nativeSmbEditingUnsupported")
                    : status.nativeSmbEditCapability.reason}
                </Typography>
              </Stack>
            </FormSurface>
          )}

          {status.activity?.storage && (
            <FormSurface testId="companion-storage-summary">
              <Stack spacing={0.5}>
                <Typography variant="subtitle2">{t("fileBrowser.companionStatus.storage.title")}</Typography>
                <Typography variant="body2">
                  {t("fileBrowser.companionStatus.storage.usage", {
                    used:
                      status.activity.storage.usedBytes === null
                        ? t("fileBrowser.companionStatus.storage.unavailable")
                        : formatFileSize(status.activity.storage.usedBytes),
                    budget:
                      status.activity.storage.budgetBytes === null
                        ? t("fileBrowser.companionStatus.storage.unavailable")
                        : formatFileSize(status.activity.storage.budgetBytes),
                  })}
                </Typography>
                <Typography variant="caption" component="div" color="text.secondary">
                  {t("fileBrowser.companionStatus.storage.breakdown", {
                    siblings: formatFileSize(status.activity.storage.siblingsBytes),
                    reclaimable: formatFileSize(status.activity.storage.reclaimableBytes),
                  })}
                </Typography>
                {extraRetainedCopies.length > 0 && (
                  <Box sx={{ pt: 0.75 }}>
                    <Typography variant="caption" component="div" sx={{ fontWeight: 700 }}>
                      {t("fileBrowser.companionStatus.storage.additionalRetainedTitle", { count: extraRetainedCopies.length })}
                    </Typography>
                    <Stack spacing={1} sx={{ mt: 0.5 }}>
                      {extraRetainedCopies.map(renderSession)}
                    </Stack>
                  </Box>
                )}
                {status.activity.storage.actions.some((action) => action.safe) && (
                  <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1, pt: 0.5 }}>
                    {status.activity.storage.actions
                      .filter((action) => action.safe)
                      .map((action) => {
                        const actionKey = `storage:${action.id}`;
                        const busy = busyAction === actionKey;
                        return (
                          <Button
                            key={action.id}
                            size="small"
                            variant="outlined"
                            color="error"
                            disabled={busyAction !== null}
                            onClick={() => requestStorageAction(action)}
                            startIcon={
                              busy ? <CircularProgress size={14} color="inherit" /> : <DeleteForeverOutlinedIcon fontSize="small" />
                            }
                          >
                            {t(actionLabelKey(action.id))}
                          </Button>
                        );
                      })}
                  </Box>
                )}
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
                                  reason: outcome.reason,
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

          {status.activity && (
            <Stack spacing={1.25}>
              {activeSessions.length > 0 && (
                <Box>
                  <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 700 }}>
                    {t("fileBrowser.companionStatus.sections.current")}
                  </Typography>
                  {activeSessions.some((session) => session.observationState === "watching") && (
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                      {t("fileBrowser.companionStatus.workingCopyHelp")}
                    </Typography>
                  )}
                  <Stack spacing={1} sx={{ mt: 1 }}>
                    {activeSessions.map(renderSession)}
                  </Stack>
                </Box>
              )}
              {recentSessions.length > 0 && (
                <>
                  {activeSessions.length > 0 && <Divider />}
                  <Box>
                    <Typography variant="subtitle1" component="h3" sx={{ fontWeight: 700 }}>
                      {t("fileBrowser.companionStatus.sections.recent")}
                    </Typography>
                    <Stack spacing={1} sx={{ mt: 1 }}>
                      {recentSessions.map(renderSession)}
                    </Stack>
                  </Box>
                </>
              )}
              {!hasActivity && (
                <Typography variant="body2" color="text.secondary">
                  {t("fileBrowser.companionStatus.noActivity")}
                </Typography>
              )}
            </Stack>
          )}
        </Stack>
      </ResponsiveDialogShell>

      <ResponsiveDialogShell
        open={pendingConfirmation !== null}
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
              disabled={busyAction !== null || (requiresExplicitDiscardCheckbox && !discardConfirmed)}
              onClick={() => {
                const pending = pendingConfirmation;
                const confirmedWithoutCopy = discardConfirmed;
                if (!pending) return;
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
          <Typography variant="body2">
            {pendingConfirmation?.action.confirmationMessage ?? t("fileBrowser.companionStatus.confirm.description")}
          </Typography>
          {(pendingConfirmation?.action.id === "remove_local_copy" ||
            pendingConfirmation?.action.id === "remove_stopped_local_copies" ||
            pendingConfirmation?.action.id === "discard_local_edits") && (
            <>
              <Typography variant="body2" color="text.secondary">
                {t("fileBrowser.companionStatus.confirm.closeDocumentsFirst")}
              </Typography>
              {pendingConfirmation?.kind === "session" && pendingConfirmation.action.id === "discard_local_edits" && (
                <Typography variant="body2">
                  {t("fileBrowser.companionStatus.confirm.localVersionToDiscard", {
                    name: pendingConfirmation.session.localName,
                  })}
                </Typography>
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
