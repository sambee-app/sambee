import { Alert, Box, Button } from "@mui/material";
import type { ComponentProps, Ref } from "react";
import { useTranslation } from "react-i18next";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import type { ViewerNotice } from "./ViewerNotifications";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const DOT_SIZE_PX = { phone: 7, desktop: 8 } as const;

/** Tells next to the file name that there are unsaved changes. */
export function UnsavedChangesDot({ color, isMobile }: { color: string; isMobile: boolean }) {
  const { t } = useTranslation();
  const size = isMobile ? DOT_SIZE_PX.phone : DOT_SIZE_PX.desktop;
  return (
    <Box
      component="span"
      role="status"
      aria-label={t("viewer.edit.unsavedIndicatorAria")}
      title={t("viewer.edit.unsavedIndicator")}
      sx={{
        width: size,
        height: size,
        borderRadius: "50%",
        backgroundColor: color,
        opacity: 1,
        flexShrink: 0,
        alignSelf: "flex-start",
        mt: "-0.26em",
      }}
    />
  );
}

interface UnsavedChangesDialogProps
  extends Pick<ComponentProps<typeof ResponsiveDialogShell>, "onKeyDown" | "onTransitionEntered" | "onTransitionExited"> {
  open: boolean;
  /** Without this, the text is about the edit mode of a viewer. */
  description?: string;
  isSaving: boolean;
  /** False if the lock is missing. */
  canSave: boolean;
  /** Why the last save failed. */
  error: string | null;
  lockNotice: ViewerNotice | null;
  cancelButtonRef?: Ref<HTMLButtonElement>;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}

/** Asks what to do with the unsaved changes before they get lost. */
export function UnsavedChangesDialog({
  open,
  description,
  isSaving,
  canSave,
  error,
  lockNotice,
  cancelButtonRef,
  onCancel,
  onDiscard,
  onSave,
  ...shellProps
}: UnsavedChangesDialogProps) {
  const { t } = useTranslation();
  return (
    <ResponsiveDialogShell
      {...shellProps}
      container={viewerFullscreenContainer}
      open={open}
      onClose={onCancel}
      title={t("viewer.edit.unsavedChangesTitle")}
      description={description ?? t("viewer.edit.unsavedChangesExitMessage")}
      actionNotice={
        error || lockNotice ? (
          <Alert severity={error ? "error" : "info"} role={error ? "alert" : "status"}>
            {error || lockNotice?.message}
          </Alert>
        ) : null
      }
      maxWidth="xs"
      disableAutoFocus
      disableEnforceFocus
      disableRestoreFocus
      actions={
        <>
          <Button ref={cancelButtonRef} onClick={onCancel} disabled={isSaving} autoFocus variant="outlined" sx={settingsUtilityButtonSx}>
            {t("common.actions.cancel")}
          </Button>
          <Button onClick={onDiscard} disabled={isSaving} color="error" variant="contained">
            {t("common.actions.discard")}
          </Button>
          <Button onClick={onSave} disabled={isSaving || !canSave} variant="contained">
            {t("common.actions.save")}
          </Button>
        </>
      }
    >
      {null}
    </ResponsiveDialogShell>
  );
}

interface FileConflictDialogProps extends Pick<ComponentProps<typeof ResponsiveDialogShell>, "onTransitionExited"> {
  open: boolean;
  /** Without this, the text is about the draft in an editor. */
  description?: string;
  onUseSavedFile: () => void;
  onKeepDraft: () => void;
}

/** Another program changed the file, so the user must choose one of the two versions. */
export function FileConflictDialog({ open, description, onUseSavedFile, onKeepDraft, ...shellProps }: FileConflictDialogProps) {
  const { t } = useTranslation();
  return (
    <ResponsiveDialogShell
      {...shellProps}
      container={viewerFullscreenContainer}
      open={open}
      onClose={() => {}}
      disableClose
      title={t("viewer.text.conflictTitle")}
      description={description ?? t("viewer.text.conflictDescription")}
      maxWidth="xs"
      actions={
        open ? (
          <>
            <Button variant="outlined" autoFocus onClick={onUseSavedFile}>
              {t("viewer.text.useSavedFile")}
            </Button>
            <Button variant="contained" onClick={onKeepDraft}>
              {t("viewer.text.keepDraft")}
            </Button>
          </>
        ) : null
      }
    >
      {null}
    </ResponsiveDialogShell>
  );
}
