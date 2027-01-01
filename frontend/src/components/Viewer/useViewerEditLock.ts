import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ContentEditSession } from "../../pages/FileBrowser/contentProviders";
import { publishMissingPhysicalFile } from "../../services/fileRecoveryEvents";
import { logger } from "../../services/logger";
import { ExpiredEditLockError } from "../../services/storageContracts";
import { isApiError } from "../../types";
import { classifyFileFailure, getApiErrorMessage } from "../../utils/apiErrors";
import { VIEWER_EDIT_HEARTBEAT_FAILURE_THRESHOLD, VIEWER_EDIT_HEARTBEAT_MS, type ViewerReadOnlyReason } from "./ViewerNotifications";

type LockLossReason = Extract<ViewerReadOnlyReason, "lost" | "permission-denied" | "locked" | "unavailable">;

/** The user can try again after these reasons. */
export const canRetryEditing = (reason: ViewerReadOnlyReason | null): boolean =>
  reason === "locked" || reason === "unavailable" || reason === "lost";

interface ViewerEditLockOptions {
  connectionId: string;
  path: string;
  isEditing: boolean;
  /** The last moment to store the unsaved text before the lock goes away. */
  onLockLost?: () => void;
}

/**
 * The lock of the file that the user edits. This keeps the lock while the editor is open, and releases it at the end. The
 * editor gets the lock itself, because it must read the file at the same time.
 */
export function useViewerEditLock({ connectionId, path, isEditing, onLockLost }: ViewerEditLockOptions) {
  const { t } = useTranslation();
  const [session, setSession] = useState<ContentEditSession | null>(null);
  const [readOnlyReason, setReadOnlyReason] = useState<ViewerReadOnlyReason | null>(null);
  const [heartbeatWarning, setHeartbeatWarning] = useState(false);
  /** Increases if the same reason occurs again, so that the user sees its message again. */
  const [noticeOccurrence, setNoticeOccurrence] = useState(0);
  const sessionRef = useRef<ContentEditSession | null>(null);
  /** A new lock must wait for the release of the old one. */
  const releasing = useRef<Promise<void> | null>(null);
  /** Changes with each new attempt, and when the user gives up an attempt. */
  const activation = useRef(0);
  const recovery = useRef<{ session: ContentEditSession; activation: number } | null>(null);
  const reportLoss = useEffectEvent(() => onLockLost?.());

  const release = useCallback((): Promise<void> => {
    if (releasing.current) return releasing.current;
    const current = sessionRef.current;
    if (!current) return Promise.resolve();
    sessionRef.current = null;
    const pending = current
      .release()
      .catch((error) => logger.error("Failed to release the edit lock", { error, path, connectionId }, "viewer"))
      .finally(() => {
        setSession((shown) => (shown === current ? null : shown));
        releasing.current = null;
      });
    releasing.current = pending;
    return pending;
  }, [connectionId, path]);

  const start = useCallback((next: ContentEditSession) => {
    sessionRef.current = next;
    setSession(next);
  }, []);

  const showReason = useCallback((reason: ViewerReadOnlyReason) => {
    setReadOnlyReason(reason);
    setNoticeOccurrence((previous) => previous + 1);
  }, []);

  /** The lock is not valid anymore. */
  const invalidate = useCallback(
    async (lost: ContentEditSession | null, reason: LockLossReason): Promise<void> => {
      if (!lost) return;
      if (sessionRef.current !== lost) {
        // An in-flight Save can report a terminal failure after the heartbeat releases its session.
        if (reason === "lost" || recovery.current?.session !== lost || recovery.current.activation !== activation.current) return;
      }
      recovery.current = reason === "lost" ? { session: lost, activation: activation.current } : null;
      setReadOnlyReason(reason);
      await release();
    },
    [release]
  );

  useEffect(() => {
    if (!isEditing || !session) return;
    let active = true;
    let pending = false;
    let consecutiveFailures = 0;
    const intervalId = window.setInterval(() => {
      if (!active || pending) return;
      pending = true;
      void session
        .heartbeat()
        .then(() => {
          consecutiveFailures = 0;
          if (active) setHeartbeatWarning(false);
        })
        .catch((error) => {
          if (!active || sessionRef.current !== session) return;
          const isExpired = error instanceof ExpiredEditLockError;
          if (isExpired || (isApiError(error) && error.response?.status === 403)) {
            reportLoss();
            void invalidate(session, isExpired ? "lost" : "permission-denied");
          } else {
            consecutiveFailures += 1;
            setHeartbeatWarning(consecutiveFailures >= VIEWER_EDIT_HEARTBEAT_FAILURE_THRESHOLD);
          }
          logger.error("Failed to refresh the edit lock", { error, path, connectionId }, "viewer");
        })
        .finally(() => {
          pending = false;
        });
    }, VIEWER_EDIT_HEARTBEAT_MS);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [connectionId, invalidate, isEditing, path, session]);

  useEffect(() => {
    return () => {
      activation.current += 1;
      sessionRef.current
        ?.release()
        .catch((error) => logger.error("Failed to release the edit lock during cleanup", { error, path, connectionId }, "viewer"));
    };
  }, [connectionId, path]);

  /**
   * Gives up the lock if the failure makes more saves impossible. Returns the message for the user. `isWriting` is false if
   * the save failed before its request.
   */
  const handleSaveFailure = useCallback(
    async (error: unknown, { title, isWriting }: { title: string; isWriting: boolean }): Promise<string> => {
      const failure = classifyFileFailure(error, path);
      const isExpired = error instanceof ExpiredEditLockError;
      const status = isApiError(error) ? error.response?.status : undefined;
      if (failure.kind === "missing") {
        publishMissingPhysicalFile({ connectionId, path });
        await invalidate(session, "unavailable");
      } else if (isExpired) await invalidate(session, "lost");
      else if (status === 403) await invalidate(session, "permission-denied");
      else if (status === 409) await invalidate(session, "locked");
      if (isExpired) return t("viewer.text.saveFailedLockExpired");
      return isWriting ? `${title} ${failure.message}` : getApiErrorMessage(error, title, { includeOriginalMessage: true });
    },
    [connectionId, invalidate, path, session, t]
  );

  return {
    session,
    sessionRef,
    releasing,
    activation,
    recovery,
    readOnlyReason,
    setReadOnlyReason,
    heartbeatWarning,
    setHeartbeatWarning,
    noticeOccurrence,
    start,
    showReason,
    release,
    invalidate,
    handleSaveFailure,
  };
}

type ViewerEditLock = ReturnType<typeof useViewerEditLock>;

interface LostLockRecoveryOptions {
  isEditing: boolean;
  isSaving: boolean;
  /** The user must answer a question first, or leaves the editor. */
  blocked: boolean;
  /** Gets a new lock for the same text. */
  recover: () => void;
}

/** A lock can expire, for example while the computer sleeps. This tries one time to get it again. */
export function useLostLockRecovery(lock: ViewerEditLock, { isEditing, isSaving, blocked, recover }: LostLockRecoveryOptions): void {
  const { session, recovery, activation, readOnlyReason } = lock;
  const recoverNow = useEffectEvent(recover);
  useEffect(() => {
    const lost = recovery.current;
    if (session || isSaving || !lost) return;
    recovery.current = null;
    if (lost.activation !== activation.current || !isEditing || readOnlyReason !== "lost" || blocked) return;
    recoverNow();
  }, [session, recovery, activation, readOnlyReason, isEditing, isSaving, blocked]);
}
