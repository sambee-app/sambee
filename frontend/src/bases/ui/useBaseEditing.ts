import { useEffect, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { saveUnlessChanged, type VersionedText } from "../../components/Viewer/saveUnlessChanged";
import { useOutsideFileChanges } from "../../components/Viewer/useOutsideFileChanges";
import { canRetryEditing, useLostLockRecovery, useViewerEditLock } from "../../components/Viewer/useViewerEditLock";
import { useViewerLockNotice, useViewerOperationError, type ViewerNotice } from "../../components/Viewer/ViewerNotifications";
import { useRoutedViewerEditing, type ViewerNavigation } from "../../hooks/useRoutedViewerEditing";
import { beginViewerTextEdit, readExactViewerText, useContentProviderRegistry } from "../../pages/FileBrowser/contentProviders";
import type { FileRevision } from "../../services/fileRevision";
import { logger } from "../../services/logger";
import { isApiError } from "../../types";
import { getApiErrorMessage } from "../../utils/apiErrors";
import { type BaseEdit, editBase } from "../editBase";
import { BASE_EDIT_VIEW_ENABLED } from "../editView";
import { BaseFileError, parseBase } from "../engine/format/file";
import type { Base } from "../engine/query/base";
import type { NoteLocation } from "../noteIndexProtocol";
import type { NotesBaseSource } from "../notesBaseSource";

const LOG_COMPONENT = "bases";

/** What the table needs for **Edit view**. */
export interface BaseEditing {
  /** The base with the unsaved changes. `null` outside of **Edit view**. */
  base: Base | null;
  isStarting: boolean;
  isSaving: boolean;
  isDirty: boolean;
  canStart: boolean;
  /** The lock is missing, but the user can try to get it again. */
  canRetry: boolean;
  /** False while a save runs, and while the lock is missing. */
  canChange: boolean;
  /** The lock is missing in **Edit view**. */
  isReadOnly: boolean;
  /** Also gets a missing lock again. */
  start: () => void;
  save: () => void;
  /** Asks the user first if there are unsaved changes. */
  leave: () => void;
  /** Changes the unsaved base, and returns it. `null`: the change is not possible, and the user got the reason. */
  change: (edit: BaseEdit) => Base | null;
  /** The names of the properties in the notes, with the most common ones first. */
  propertyNames: () => Promise<readonly string[]>;
}

interface EditState {
  /** With the unsaved changes. */
  text: string;
  base: Base;
  /** The content of the file as Sambee knows it. */
  saved: string;
}

/** A write would damage the characters of the file. */
class NotUtf8Error extends Error {}

interface BaseEditingOptions {
  location: NoteLocation;
  source: NotesBaseSource;
  readOnly: boolean;
  navigation: ViewerNavigation | undefined;
  onGuardChange: ViewerNavigation["onGuardChange"];
  /** A note opens now. */
  busy: boolean;
}

/**
 * **Edit view**: the user changes the base, and the table shows each change immediately. Only **Save** writes the file. As in
 * the Markdown editor, the file is locked during this time.
 */
export function useBaseEditing({ location, source, readOnly, navigation, onGuardChange, busy }: BaseEditingOptions) {
  const { connectionId, path } = location;
  const { t } = useTranslation();
  const registry = useContentProviderRegistry();
  const [state, setState] = useState<EditState | null>(null);
  /** Two changes can come before the next render. */
  const latest = useRef<EditState | null>(null);
  const revision = useRef<FileRevision | null>(null);
  const [hasConflict, setHasConflict] = useState(false);
  const [isAsking, setIsAsking] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const starting = useRef(false);
  const [error, setError, errorOccurrence] = useViewerOperationError();
  // Strict Mode repeats the mount. During this time, do not start an edit.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const isEditing = state !== null;
  const isDirty = state !== null && state.text !== state.saved;
  const lock = useViewerEditLock({ connectionId, path, isEditing });
  const { readOnlyReason, setReadOnlyReason } = lock;

  const read = async (signal?: AbortSignal): Promise<VersionedText> => {
    const { text, revision: version } = await readExactViewerText(connectionId, path, { signal }, registry);
    if (text === null) throw new NotUtf8Error(t("bases.editView.notUtf8"));
    return { text, revision: version };
  };
  const setLatest = (next: EditState | null) => {
    latest.current = next;
    setState(next);
  };
  const show = (text: string, base: Base, saved: string) => {
    setLatest({ text, base, saved });
    source.showDraft(text);
  };

  const end = async () => {
    lock.activation.current += 1;
    void lock.release();
    if (latest.current) source.endDraft(latest.current.saved);
    setLatest(null);
    setHasConflict(false);
    setIsAsking(false);
    setError(null);
    setReadOnlyReason(null);
    lock.setHeartbeatWarning(false);
  };
  const endNow = useEffectEvent(() => {
    // The data of the base stays in memory for the return from a note.
    if (latest.current) source.endDraft(latest.current.saved);
  });
  useEffect(() => () => endNow(), []);

  /** Another program changed the file while Sambee had no unsaved changes, or the user chose the version of this program. */
  const showSaved = (text: string) => {
    try {
      show(text, parseBase(text), text);
    } catch (problem) {
      if (!(problem instanceof BaseFileError)) throw problem;
      // The table shows where the error is. Without the flush, the guard would still ask about the unsaved changes.
      if (latest.current) latest.current = { ...latest.current, saved: text };
      flushSync(() => void end());
      setError(t("bases.editView.invalidFile"));
      navigation?.onModeChange("view");
    }
  };

  const describeStartFailure = (problem: unknown): string => {
    if (problem instanceof BaseFileError) return t("bases.editView.invalidFile");
    if (problem instanceof NotUtf8Error) return problem.message;
    setReadOnlyReason(isApiError(problem) && problem.response?.status === 403 ? "permission-denied" : "unavailable");
    return t("viewer.text.lockFailed", {
      message: getApiErrorMessage(problem, t("viewer.text.lockFailedReason"), { includeOriginalMessage: true }),
    });
  };

  const start = async ({ keepError = false } = {}): Promise<boolean> => {
    if (lock.sessionRef.current || starting.current) return lock.sessionRef.current !== null;
    if (readOnly || isSaving || busy) return false;
    if (!keepError) setError(null);
    lock.activation.current += 1;
    const activation = lock.activation.current;
    const isCancelled = () => activation !== lock.activation.current;
    starting.current = true;
    setIsStarting(true);
    let unusedLock: { release: () => Promise<void> } | null = null;
    try {
      await lock.releasing.current;
      // In **Edit view**, the user cannot solve the problems of a cell.
      await source.savesSettled();
      if (isCancelled()) return false;
      if (source.failedEdits > 0) {
        setError(t("bases.editView.unsavedCells"));
        return false;
      }
      const result = await beginViewerTextEdit(connectionId, path, registry);
      if (result.kind !== "acquired") {
        if (!isCancelled()) lock.showReason(result.kind);
        return false;
      }
      unusedLock = result.session;
      const file = await read();
      if (isCancelled()) return false;
      const known = latest.current;
      const draft = known && known.text !== known.saved && known.text !== file.text ? known : null;
      const base = draft ? draft.base : parseBase(file.text);
      unusedLock = null;
      lock.start(result.session);
      lock.setHeartbeatWarning(false);
      revision.current = file.revision ?? result.session.revision;
      const isConflict = draft !== null && draft.saved !== file.text;
      setHasConflict(isConflict);
      setReadOnlyReason(isConflict ? "conflict" : null);
      show(draft ? draft.text : file.text, base, file.text);
      navigation?.onModeChange("edit");
      return true;
    } catch (problem) {
      if (isCancelled()) return false;
      logger.error("Edit view could not start", { error: problem, connectionId, path }, LOG_COMPONENT);
      setError(describeStartFailure(problem));
      return false;
    } finally {
      await unusedLock?.release().catch((problem: unknown) => {
        logger.error("Failed to release an unused edit lock", { error: problem, connectionId, path }, LOG_COMPONENT);
      });
      starting.current = false;
      setIsStarting(false);
    }
  };

  const routed = useRoutedViewerEditing({
    // The guard for the cells asks the one for **Edit view**.
    navigation: BASE_EDIT_VIEW_ENABLED && navigation ? { ...navigation, onGuardChange } : undefined,
    isEditing,
    isSaving,
    isAcquiring: isStarting,
    loading: !mounted || busy,
    dirty: isDirty,
    enterEdit: start,
    exitEdit: end,
    cancelAcquisition: () => {
      lock.activation.current += 1;
    },
    requestUnsavedChanges: () => setIsAsking(true),
  });

  const canChange = lock.session !== null && readOnlyReason === null && isEditing && !isStarting && !isSaving && !busy && !routed.isExiting;

  /** A change can come from a handler that is older than the start of a save, for example at the end of a drag. */
  const canChangeNow = useRef(canChange);
  canChangeNow.current = canChange;
  const change = (edit: BaseEdit): Base | null => {
    const known = latest.current;
    if (!known || !canChangeNow.current) return null;
    const text = editBase(known.text, edit);
    if (text === null) {
      setError(t("bases.editView.layout"));
      return null;
    }
    setError(null);
    const base = parseBase(text);
    show(text, base, known.saved);
    return base;
  };

  const save = async (): Promise<boolean> => {
    const known = latest.current;
    if (!known || !lock.session || !canChange) return false;
    if (known.text === known.saved) return true;
    setError(null);
    setIsSaving(true);
    try {
      const outcome = await saveUnlessChanged({
        session: lock.session,
        path,
        text: known.text,
        known: { text: known.saved, revision: revision.current },
        read: () => read(),
      });
      if (outcome.status === "changed") {
        revision.current = outcome.current.revision;
        setLatest({ ...known, saved: outcome.current.text });
        setHasConflict(true);
        setReadOnlyReason("conflict");
        return false;
      }
      revision.current = outcome.revision;
      setLatest({ ...known, saved: known.text });
      return true;
    } catch (problem) {
      setError(await lock.handleSaveFailure(problem, { title: t("bases.editView.saveFailed"), isWriting: true }));
      logger.error("A base was not saved", { error: problem, connectionId, path }, LOG_COMPONENT);
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  useLostLockRecovery(lock, {
    isEditing,
    isSaving,
    blocked: hasConflict || isAsking || routed.isExiting || navigation?.mode === "view",
    recover: () => void start({ keepError: true }),
  });

  const changedOutside = useOutsideFileChanges({
    connectionId,
    path,
    enabled: isEditing,
    busy: isSaving || isStarting || hasConflict || busy,
    dirty: isDirty,
    isDirty: () => latest.current !== null && latest.current.text !== latest.current.saved,
    text: state?.saved ?? "",
    revision,
    read,
    onChange: showSaved,
  });

  const shownLockNotice = useViewerLockNotice(readOnlyReason, error, errorOccurrence + lock.noticeOccurrence);
  // Outside of **Edit view**, there is no button to try again.
  const lockNotice =
    shownLockNotice && !isEditing && readOnlyReason === "locked"
      ? { ...shownLockNotice, message: t("bases.editView.locked"), content: undefined }
      : shownLockNotice;
  const notices: ViewerNotice[] = [];
  if (lockNotice) notices.push(lockNotice);
  else if (error) notices.push({ id: "edit-error", message: error, severity: "error", occurrence: errorOccurrence });
  if (changedOutside && !hasConflict) {
    notices.push({ id: "changed-outside", message: t("viewer.text.changedOutside"), severity: "warning" });
  }
  if (lock.heartbeatWarning && readOnlyReason === null) {
    notices.push({ id: "heartbeat", message: t("viewer.text.heartbeatFailed"), severity: "warning" });
  }

  const stopAsking = () => {
    routed.cancelNavigation();
    setIsAsking(false);
  };
  const endConflict = () => {
    setHasConflict(false);
    setReadOnlyReason((reason) => (reason === "conflict" ? null : reason));
  };
  const editing: BaseEditing = {
    base: state?.base ?? null,
    isStarting,
    isSaving,
    isDirty,
    canStart: !isEditing && !isStarting && !busy && (readOnlyReason === null || canRetryEditing(readOnlyReason)),
    canRetry: isEditing && canRetryEditing(readOnlyReason) && !isStarting && !isSaving && !busy,
    canChange,
    isReadOnly: isEditing && readOnlyReason !== null,
    start: () => void start(),
    save: () => void save(),
    leave: () => navigation?.onModeChange("view"),
    change,
    propertyNames: () => source.propertyNames(),
  };
  return {
    /** `undefined` if the user cannot change the base. */
    editing: BASE_EDIT_VIEW_ENABLED && navigation && !readOnly ? editing : undefined,
    notices,
    question: {
      open: isAsking,
      isSaving,
      canSave: canChange,
      error,
      lockNotice,
      onCancel: stopAsking,
      onDiscard: () => void routed.completeNavigation(),
      onSave: () => {
        void save().then((isSaved) => {
          if (isSaved) void routed.completeNavigation();
        });
      },
    },
    conflict: {
      open: hasConflict,
      onUseSavedFile: () => {
        // The question about unsaved changes has no purpose now.
        stopAsking();
        endConflict();
        if (latest.current) showSaved(latest.current.saved);
      },
      onKeepDraft: endConflict,
    },
  };
}
